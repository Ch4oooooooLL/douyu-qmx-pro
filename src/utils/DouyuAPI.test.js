import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === '$') {
            return {
                url: new URL('../test/GmApiMock.js', import.meta.url).href,
                shortCircuit: true,
            };
        }
        if (specifier.startsWith('.') && !specifier.endsWith('.js')) {
            return nextResolve(`${specifier}.js`, context);
        }
        return nextResolve(specifier, context);
    },
});

const storage = new Map();
globalThis.GM_getValue = (key, fallback) => storage.has(key) ? storage.get(key) : fallback;
globalThis.GM_setValue = (key, value) => storage.set(key, value);
globalThis.GM_log = () => {};
globalThis.GM_xmlhttpRequest = () => {};
globalThis.window = {
    document: { scripts: [], cookie: '' },
    location: { origin: 'https://www.douyu.com' },
    fetch() {},
};

const { DouyuAPI } = await import('./DouyuAPI.js');

test('resolves one editable control room number to its hidden real RID', async () => {
    const originalPageFetchText = DouyuAPI.pageFetchText;
    DouyuAPI.pageFetchText = async () => ({
        url: 'https://www.douyu.com/6979222',
        status: 200,
        text: `
            <link href="https://www.douyu.com/6657" rel="canonical">
            <script>window.room_id = 6979222;</script>
        `,
    });

    try {
        assert.deepEqual(await DouyuAPI.resolveRoomIdentity('6979222'), {
            controlRoomId: '6657',
            realRoomId: '6979222',
        });
    } finally {
        DouyuAPI.pageFetchText = originalPageFetchText;
    }
});

test('resolves a real RID from the next.js RSC payload when window.room_id is absent', async () => {
    const originalPageFetchText = DouyuAPI.pageFetchText;
    DouyuAPI.pageFetchText = async () => ({
        url: 'https://www.douyu.com/12921718',
        status: 200,
        text: `
            <link href="https://www.douyu.com/12921718" rel="canonical">
            <script>self.__next_f.push([1,"{\\"roomInfo\\":{\\"room\\":{\\"room_id\\":12921718}}"])</script>
        `,
    });

    try {
        assert.deepEqual(await DouyuAPI.resolveRoomIdentity('12921718'), {
            controlRoomId: '12921718',
            realRoomId: '12921718',
        });
    } finally {
        DouyuAPI.pageFetchText = originalPageFetchText;
    }
});

test('caches only dynamic csrf field mapping and never persists the token', async () => {
    storage.clear();
    globalThis.window.document = {
        scripts: [{
            textContent: 'self.__next_f.push([1,"var $SYS={\\"tn\\":\\"ctn\\",\\"tvk\\":\\"ccn\\",\\"cookie_pre\\":\\"acf_\\"}"])',
        }],
        cookie: '',
    };

    assert.equal(DouyuAPI.cachePageCsrfConfig(), true);
    assert.deepEqual(storage.get('douyu_qmx_csrf_config'), {
        fieldName: 'ctn',
        cookieName: 'acf_ccn',
    });

    globalThis.window.document = {
        scripts: [{ textContent: 'window.__ROOM_DATA__={rid:12869007}' }],
        cookie: 'acf_ccn=control-token',
    };
    assert.deepEqual(await DouyuAPI.getDynamicCsrf(), {
        fieldName: 'ctn',
        token: 'control-token',
    });
    assert.equal(JSON.stringify([...storage.values()]).includes('control-token'), false);
});

test('falls back to the production csrf field when the page embeds no SYS config', async () => {
    storage.clear();
    globalThis.window.document = {
        scripts: [],
        cookie: 'acf_ccn=fallback-token',
    };

    assert.deepEqual(await DouyuAPI.getDynamicCsrf(), {
        fieldName: 'ctn',
        token: 'fallback-token',
    });
});

test('candidate rooms are ordered by active prize pool and failed probes remain as fallback', async () => {
    const originalGetRoomRedBags = DouyuAPI.getRoomRedBags;
    const roomData = {
        100: {
            redBagList: [{
                id: 10,
                code: 'small',
                status: 0,
                waitSec: 10,
                prizeList: [{ ptype: 9, num: 100 }],
            }],
        },
        200: {
            redBagList: [{
                id: 20,
                code: 'large',
                status: 0,
                waitSec: 300,
                prizeList: [{ ptype: 9, num: 6000 }, { ptype: 2, num: 1000 }],
            }],
        },
        300: {
            redBagList: [{ id: 30, code: 'ended', status: 3, waitSec: 0, prizeList: [] }],
        },
    };

    DouyuAPI.getRoomRedBags = async (rid) => {
        if (rid === '400') throw new Error('probe failed');
        return roomData[rid];
    };

    try {
        const rooms = await DouyuAPI.rankSquareCandidates([
            { rid: '100', rbId: 10, sourceIndex: 0 },
            { rid: '200', rbId: 20, sourceIndex: 1 },
            { rid: '300', rbId: 30, sourceIndex: 2 },
            { rid: '400', rbId: 40, sourceIndex: 3 },
        ]);

        assert.deepEqual(rooms, [
            'https://www.douyu.com/200',
            'https://www.douyu.com/100',
            'https://www.douyu.com/400',
        ]);
    } finally {
        DouyuAPI.getRoomRedBags = originalGetRoomRedBags;
    }
});

test('excludes rooms that already have a running claim task before probing', async () => {
    const originalRank = DouyuAPI.rankSquareCandidates;
    const probed = [];

    globalThis.GM_xmlhttpRequest = (options) => {
        options.onload({
            status: 200,
            response: {
                error: 0,
                data: {
                    redBagList: [
                        { rid: '100', rbId: 1 },
                        { rid: '200', rbId: 2 },
                        { rid: '300', rbId: 3 },
                    ],
                },
            },
        });
    };
    DouyuAPI.rankSquareCandidates = async (candidates) => {
        probed.push(...candidates.map((candidate) => candidate.rid));
        return candidates.map((candidate) => `https://www.douyu.com/${candidate.rid}`);
    };

    try {
        const rooms = await DouyuAPI.getRooms(3, '6657', 0, new Set(['200']));
        assert.deepEqual(probed, ['100', '300']);
        assert.deepEqual(rooms, [
            'https://www.douyu.com/100',
            'https://www.douyu.com/300',
        ]);
    } finally {
        DouyuAPI.rankSquareCandidates = originalRank;
        globalThis.GM_xmlhttpRequest = () => {};
    }
});

test('coin records use the logged-in page session and keep only received red bags', async () => {
    let request;
    globalThis.window.fetch = async (url, options) => {
        request = { url, options };
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
                error: 0,
                data: {
                    list: [
                        { opDirection: 1, remark: '全民星推荐-红包', balanceDiff: 12, createTime: 1788026309 },
                        { opDirection: 2, remark: '全民星推荐-红包', balanceDiff: 10, createTime: 1788026200 },
                        { opDirection: 1, remark: '全民星推荐-用户任务', balanceDiff: 10, createTime: 1788026100 },
                    ],
                },
            }),
        };
    };

    const records = await DouyuAPI.getCoinRecord(1, 100, 0);
    const url = new URL(request.url);
    assert.equal(url.searchParams.get('current'), '1');
    assert.equal(url.searchParams.get('pageSize'), '100');
    assert.equal(url.searchParams.has('rid'), false);
    assert.equal(request.options.credentials, 'include');
    assert.equal(request.options.method, 'GET');
    assert.deepEqual(records.map((item) => item.balanceDiff), [12]);
});

test('coin record authentication failures are reported without retrying', async () => {
    let requestCount = 0;
    globalThis.window.fetch = async () => {
        requestCount += 1;
        return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ error: -9, msg: '请登录', data: null }),
        };
    };

    await assert.rejects(
        DouyuAPI.getCoinRecord(1, 20, 3),
        (error) => error.kind === 'auth' && error.businessError === -9 && error.message === '请登录',
    );
    assert.equal(requestCount, 1);
});
