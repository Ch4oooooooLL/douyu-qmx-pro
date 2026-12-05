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

const opened = [];
const storage = new Map();

globalThis.GM_getValue = (key, fallback) => storage.has(key) ? storage.get(key) : fallback;
globalThis.GM_setValue = (key, value) => storage.set(key, value);
globalThis.GM_deleteValue = (key) => storage.delete(key);
globalThis.GM_log = () => {};
globalThis.GM_openInTab = (url, options) => {
    const record = { url, options, closeCount: 0 };
    opened.push(record);
    return { close: () => { record.closeCount += 1; } };
};

const { PageLoader } = await import('./PageLoader.js');

test('opens one background prewarm tab and closes it idempotently', () => {
    opened.length = 0;
    const session = PageLoader.openPrewarmTab('https://www.douyu.com/100');

    assert.equal(opened.length, 1);
    assert.equal(opened[0].options.active, false);
    assert.equal(opened[0].options.setParent, true);
    assert.match(opened[0].url, /\/100\?qmxPrewarm=[a-z0-9-]+$/);
    assert.equal(session.roomId, '100');
    assert.match(session.readyKey, /^douyu_qmx_prewarm_ready_/);
    assert.match(session.dataKey, /^douyu_qmx_prewarm_data_/);
    assert.match(session.aliveKey, /^douyu_qmx_prewarm_alive_/);

    session.close();
    session.close();
    assert.equal(opened[0].closeCount, 1);
});

test('waits for the work page readiness signal before the timeout', async () => {
    opened.length = 0;
    storage.clear();
    const session = PageLoader.openPrewarmTab('https://www.douyu.com/100');

    const data = {
        receivedAt: Date.now(),
        rid: 100,
        redBagList: [{ id: 1, code: 'bag-code', status: 0, waitSec: 90 }],
    };
    setTimeout(() => {
        globalThis.GM_setValue(session.readyKey, Date.now());
        globalThis.GM_setValue(session.dataKey, data);
        globalThis.GM_setValue(session.aliveKey, Date.now());
    }, 40);
    const result = await session.waitUntilReady({
        minDuration: 0,
        maxDuration: 1000,
        pollInterval: 10,
    });

    assert.equal(result.ready, true);
    assert.ok(result.readyAt > 0);
    assert.deepEqual(result.data, data);
    assert.ok(session.readAliveAt() > 0);

    session.close();
    assert.equal(globalThis.GM_getValue(session.readyKey, 0), 0);
    assert.equal(globalThis.GM_getValue(session.dataKey, null), null);
    assert.equal(globalThis.GM_getValue(session.aliveKey, 0), 0);
    assert.equal(session.readAliveAt(), 0);
});

test('times out when the work page never signals readiness', async () => {
    opened.length = 0;
    storage.clear();
    const session = PageLoader.openPrewarmTab('https://www.douyu.com/100');

    const result = await session.waitUntilReady({
        minDuration: 0,
        maxDuration: 60,
        pollInterval: 10,
    });

    assert.equal(result.ready, false);
    assert.equal(result.timedOut, true);
    session.close();
});

test('rejects an empty prewarm URL', () => {
    assert.throws(() => PageLoader.openPrewarmTab(''), /URL 无效/);
});
