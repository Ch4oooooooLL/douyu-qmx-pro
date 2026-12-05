/**
 * @file PrewarmSignal.js
 * @description 在后台工作页中观察星推荐组件是否完成房间初始化，并通知控制页。
 *
 * 新版斗鱼页面是 Next.js 应用，星推荐组件通常要在页面打开数秒后才请求
 * `redbag/room/list`。只按固定 3 秒关闭工作页时，组件往往还没初始化，
 * 服务端也不会记录本次红包参与上下文，后续 snatch 会一直返回未就绪。
 * 因此工作页在检测到自身发出 `redbag/room/list` 请求后写一个 GM 标记，
 * 控制页看到标记后开始计算领取时间；工作页保持到领取结束再关闭。
 */

import { GM_setValue, unsafeWindow } from '$';
import { Utils } from '../utils/utils';

export const PREWARM_READY_KEY_PREFIX = 'douyu_qmx_prewarm_ready_';
export const PREWARM_DATA_KEY_PREFIX = 'douyu_qmx_prewarm_data_';
export const PREWARM_ALIVE_KEY_PREFIX = 'douyu_qmx_prewarm_alive_';

/** 页面自身加载星推荐红包列表时必定会请求该接口。 */
const READY_URL_PATTERN = /\/anchorstardiscover\/redbag\/room\/list(?:[?#]|$)/;
/** 等请求真正完成后，再给页面一点时间建立后续状态/订阅。 */
const READY_GRACE_MS = 800;
const RESOURCE_POLL_INTERVAL_MS = 1000;
const MAX_RESOURCE_POLLS = 60;

/**
 * 保存工作页自己拿到的 room/list 响应。服务端按“本次页面请求时刻 + waitSec”
 * 建立领取倒计时，因此这份响应里的 waitSec 比控制页探测时的值更接近服务端状态。
 */
const persistPrewarmData = (dataKey, text) => {
    let payload;
    try {
        payload = JSON.parse(text);
    } catch {
        return;
    }
    const redBagList = payload?.data?.redBagList;
    if (Number(payload?.error) !== 0 || !Array.isArray(redBagList)) return;

    const data = {
        receivedAt: Date.now(),
        rid: payload?.data?.rid,
        redBagList,
    };
    try {
        GM_setValue(dataKey, data);
    } catch {
        // GM 存储失败时仍尝试 localStorage。
    }
    try {
        globalThis.localStorage?.setItem(dataKey, JSON.stringify(data));
    } catch {
        // localStorage 不可用时只保留 GM 存储。
    }
};

export const getPrewarmToken = () => {
    try {
        return new URL(window.location.href).searchParams.get('qmxPrewarm') || '';
    } catch {
        return '';
    }
};

/** 工作页会在后台保留较长时间，静音播放器避免直播间声音打扰用户。 */
const keepWorkPageQuiet = () => {
    const mute = (target) => {
        try {
            if (target && 'muted' in target) target.muted = true;
        } catch {
            // 播放器对象被冻结时忽略。
        }
    };
    try {
        document.addEventListener('play', (event) => mute(event.target), true);
        document.querySelectorAll('video, audio').forEach(mute);
        const timer = setInterval(() => {
            document.querySelectorAll('video, audio').forEach(mute);
        }, 2_000);
        setTimeout(() => clearInterval(timer), 60_000);
    } catch {
        // 工作页没有可静音的媒体元素时不影响初始化信号。
    }
};

const hasRoomListRequest = () => {
    try {
        return performance.getEntriesByType('resource')
            .some((entry) => READY_URL_PATTERN.test(entry.name));
    } catch {
        return false;
    }
};

const readXhrText = (xhr) => {
    try {
        if (xhr.responseType === '' || xhr.responseType === 'text') {
            return xhr.responseText || '';
        }
        if (xhr.responseType === 'json') {
            return xhr.response ? JSON.stringify(xhr.response) : '';
        }
    } catch {
        // responseType 为 blob/arraybuffer 时无法读取文本，放弃抓取。
    }
    return '';
};

const installXhrHook = (pageWindow, signal, capture) => {
    try {
        const prototype = pageWindow?.XMLHttpRequest?.prototype;
        if (!prototype || prototype.__qmxPrewarmHooked) return;

        const originalOpen = prototype.open;
        prototype.open = function patchedOpen(method, url, ...rest) {
            try {
                if (READY_URL_PATTERN.test(String(url))) {
                    this.addEventListener('loadend', () => {
                        signal('xhr');
                        capture(readXhrText(this));
                    }, { once: true });
                }
            } catch {
                // 页面对象被冻结时只依赖 resource timing 兜底。
            }
            return originalOpen.call(this, method, url, ...rest);
        };
        Object.defineProperty(prototype, '__qmxPrewarmHooked', {
            value: true,
            configurable: true,
        });
    } catch (error) {
        Utils.log(`[预热] 无法挂接工作页 XHR: ${String(error?.message || error)}`);
    }
};

const installFetchHook = (pageWindow, signal, capture) => {
    try {
        const originalFetch = pageWindow?.fetch;
        if (typeof originalFetch !== 'function' || pageWindow.__qmxPrewarmFetchHooked) return;

        pageWindow.fetch = function patchedFetch(input) {
            const url = typeof input === 'string' ? input : input?.url;
            const request = originalFetch.apply(this, arguments);
            if (READY_URL_PATTERN.test(String(url || ''))) {
                Promise.resolve(request).then(
                    (response) => {
                        signal('fetch');
                        try {
                            response?.clone?.().text?.().then(capture).catch(() => {});
                        } catch {
                            // 响应体已被业务代码读取且不可克隆时，只保留就绪信号。
                        }
                    },
                    () => signal('fetch'),
                );
            }
            return request;
        };
        Object.defineProperty(pageWindow, '__qmxPrewarmFetchHooked', {
            value: true,
            configurable: true,
        });
    } catch (error) {
        Utils.log(`[预热] 无法挂接工作页 fetch: ${String(error?.message || error)}`);
    }
};

/**
 * 工作页入口：只有带 qmxPrewarm 参数时才生效。
 * @returns {boolean} 当前页面是否为预热工作页
 */
export const installPrewarmSignal = () => {
    const token = getPrewarmToken();
    if (!token) return false;

    keepWorkPageQuiet();

    const pageWindow = (typeof unsafeWindow !== 'undefined' && unsafeWindow?.fetch)
        ? unsafeWindow
        : window;
    const readyKey = `${PREWARM_READY_KEY_PREFIX}${token}`;
    const dataKey = `${PREWARM_DATA_KEY_PREFIX}${token}`;
    const aliveKey = `${PREWARM_ALIVE_KEY_PREFIX}${token}`;
    let signaled = false;
    let pollCount = 0;
    let pollTimer = null;

    // 控制页用它判断工作页是否仍然存活/被浏览器冻结，便于解释 12006 是否来自页面不在场。
    const heartbeat = () => {
        const now = Date.now();
        try {
            GM_setValue(aliveKey, now);
        } catch {
            // GM 存储失败时仍写 localStorage。
        }
        try {
            globalThis.localStorage?.setItem(aliveKey, String(now));
        } catch {
            // localStorage 不可用时只保留 GM 存储。
        }
    };
    heartbeat();
    const aliveTimer = setInterval(heartbeat, 5_000);
    setTimeout(() => clearInterval(aliveTimer), 60 * 60 * 1000);

    const signal = (source) => {
        if (signaled) return;
        signaled = true;
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
        window.setTimeout(() => {
            const readyAt = Date.now();
            GM_setValue(readyKey, readyAt);
            try {
                globalThis.localStorage?.setItem(readyKey, String(readyAt));
            } catch {
                // localStorage 不可用时依赖 GM_setValue 跨标签页同步。
            }
            Utils.log(`[预热] 工作页星推荐组件初始化完成 (${source})`);
        }, READY_GRACE_MS);
    };
    const capture = (text) => {
        if (text) persistPrewarmData(dataKey, text);
    };

    installXhrHook(pageWindow, signal, capture);
    installFetchHook(pageWindow, signal, capture);

    // 用户脚本可能在组件请求之后才注入；resource timing 可补上这种情况。
    if (hasRoomListRequest()) {
        signal('resource-timing');
    } else {
        pollTimer = setInterval(() => {
            pollCount += 1;
            if (hasRoomListRequest()) {
                signal('resource-timing');
            } else if (pollCount >= MAX_RESOURCE_POLLS) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
        }, RESOURCE_POLL_INTERVAL_MS);
    }

    return true;
};
