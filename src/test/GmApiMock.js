/**
 * Tiny stand-in for the `$` virtual module used by vite-plugin-monkey.
 * Tests install the actual GM_* implementations on globalThis before importing
 * modules that depend on them.
 */

export const GM_getValue = (...args) => globalThis.GM_getValue?.(...args);
export const GM_setValue = (...args) => globalThis.GM_setValue?.(...args);
export const GM_deleteValue = (...args) => globalThis.GM_deleteValue?.(...args);
export const GM_log = (...args) => globalThis.GM_log?.(...args);
export const GM_xmlhttpRequest = (...args) => globalThis.GM_xmlhttpRequest?.(...args);
export const GM_openInTab = (...args) => globalThis.GM_openInTab?.(...args);
export const unsafeWindow = globalThis.unsafeWindow ?? globalThis.window;
