/**
 * @file PageLoader.js
 * @description 管理领取任务所需的短时后台开页。
 */

import { Utils } from '../utils/utils';
import { GM_deleteValue, GM_getValue, GM_openInTab } from '$';
import {
    PREWARM_ALIVE_KEY_PREFIX,
    PREWARM_DATA_KEY_PREFIX,
    PREWARM_READY_KEY_PREFIX,
} from './PrewarmSignal';

const READY_POLL_INTERVAL_MS = 250;
const DEFAULT_MAX_WAIT_MS = 20_000;

const readLocalStorage = (key) => {
    try {
        return globalThis.localStorage?.getItem(key) || '';
    } catch {
        // 某些隐私模式下 localStorage 不可用，只依赖 GM 存储。
        return '';
    }
};

const removeLocalStorage = (key) => {
    try {
        globalThis.localStorage?.removeItem(key);
    } catch {
        // 清理失败不影响 GM 存储的清理。
    }
};

const closeTabHandle = (tab) => {
    try {
        tab?.close?.();
    } catch (error) {
        Utils.log(`[PageLoader] 关闭后台工作页失败: ${String(error?.message || error)}`);
    }
};

const createPrewarmToken = () => [
    Date.now().toString(36),
    Math.random().toString(36).slice(2, 10),
].join('-');

export const PageLoader = {
    /**
     * 后台打开一个后台工作页。调用方负责在领取结束后关闭。
     * @param {string} url
     * @returns {{
     *  url: string,
     *  roomId: string|null,
     *  openedAt: number,
     *  readyKey: string,
     *  dataKey: string,
     *  aliveKey: string,
     *  readAliveAt: () => number,
     *  waitUntilReady: (options?: object) => Promise<{ready: boolean, readyAt: number, data?: object, timedOut?: boolean, cancelled?: boolean}>,
     *  close: () => void
     * }}
     */
    openPrewarmTab(url) {
        if (!url || typeof url !== 'string') {
            throw new Error('后台工作页 URL 无效');
        }

        const token = createPrewarmToken();
        const readyKey = `${PREWARM_READY_KEY_PREFIX}${token}`;
        const dataKey = `${PREWARM_DATA_KEY_PREFIX}${token}`;
        const aliveKey = `${PREWARM_ALIVE_KEY_PREFIX}${token}`;
        GM_deleteValue(readyKey);
        GM_deleteValue(dataKey);
        GM_deleteValue(aliveKey);
        removeLocalStorage(readyKey);
        removeLocalStorage(dataKey);
        removeLocalStorage(aliveKey);

        const targetUrl = new URL(url, 'https://www.douyu.com');
        targetUrl.searchParams.set('qmxPrewarm', token);
        const tab = GM_openInTab(targetUrl.href, { active: false, setParent: true });
        const openedAt = Date.now();
        const roomId = url.match(/\/(\d+)/)?.[1] || null;
        let closed = false;

        const readReadyAt = () => {
            const fromGm = Number(GM_getValue(readyKey, 0)) || 0;
            if (fromGm) return fromGm;
            return Number(readLocalStorage(readyKey)) || 0;
        };

        const readReadyData = () => {
            let data = GM_getValue(dataKey, null);
            if (!data) {
                try {
                    const raw = readLocalStorage(dataKey);
                    data = raw ? JSON.parse(raw) : null;
                } catch {
                    data = null;
                }
            }
            return data && Array.isArray(data.redBagList) ? data : null;
        };

        Utils.log(`[PageLoader] 已后台打开后台工作页: ${url}`);
        return {
            url: targetUrl.href,
            roomId,
            openedAt,
            readyKey,
            dataKey,
            aliveKey,

            /** 返回工作页最近一次心跳时间；0 表示尚未收到。 */
            readAliveAt() {
                const fromGm = Number(GM_getValue(aliveKey, 0)) || 0;
                if (fromGm) return fromGm;
                return Number(readLocalStorage(aliveKey)) || 0;
            },

            /**
             * 等待工作页真正加载完星推荐组件。
             * @param {object} [options]
             * @param {number} [options.minDuration] 最短停留时间，保证旧配置仍按原节奏工作。
             * @param {number} [options.maxDuration] 最长等待时间，避免无红包房间永久占用标签页。
             * @param {number} [options.pollInterval]
             * @param {() => boolean} [options.isCancelled]
             */
            waitUntilReady(options = {}) {
                const minDuration = Math.max(0, Number(options.minDuration) || 0);
                const maxDuration = Math.max(
                    minDuration,
                    Number(options.maxDuration) || DEFAULT_MAX_WAIT_MS,
                );
                const pollInterval = Math.max(50, Number(options.pollInterval) || READY_POLL_INTERVAL_MS);
                const isCancelled = typeof options.isCancelled === 'function'
                    ? options.isCancelled
                    : () => false;
                const startedAt = Date.now();

                return new Promise((resolve) => {
                    const check = () => {
                        if (closed) {
                            resolve({ ready: false, readyAt: 0, cancelled: true });
                            return;
                        }
                        if (isCancelled()) {
                            resolve({ ready: false, readyAt: 0, cancelled: true });
                            return;
                        }

                        const elapsed = Date.now() - startedAt;
                        const readyAt = readReadyAt();
                        if (readyAt && elapsed >= minDuration) {
                            resolve({ ready: true, readyAt, data: readReadyData() });
                            return;
                        }
                        if (elapsed >= maxDuration) {
                            resolve({
                                ready: false,
                                readyAt,
                                data: readReadyData(),
                                timedOut: true,
                            });
                            return;
                        }

                        setTimeout(check, Math.min(pollInterval, maxDuration - elapsed));
                    };

                    check();
                });
            },

            close() {
                if (closed) return;
                closed = true;
                GM_deleteValue(readyKey);
                GM_deleteValue(dataKey);
                GM_deleteValue(aliveKey);
                removeLocalStorage(readyKey);
                removeLocalStorage(dataKey);
                removeLocalStorage(aliveKey);
                closeTabHandle(tab);
                Utils.log(`[PageLoader] 已关闭后台工作页: ${url}`);
            },
        };
    },
};
