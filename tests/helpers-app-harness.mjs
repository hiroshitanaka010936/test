import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { webcrypto } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { openVault, encryptBytes, encryptJson } from '../crypto.js';

// Shared harness for retention.test.mjs and company-export.test.mjs.
// Drives the production app.js through its DOM listeners, as in
// master-state.test.mjs. IndexedDB is simulated, WebCrypto is Node's, canvas is a
// no-op and the device clock is shifted in-process. These tests do NOT validate
// Safari, a real iPhone clock, background tabs or durable device storage.
const HTML = await readFile(new URL('../index.html', import.meta.url), 'utf8');
export const PASSCODE = 'SyntheticVault123!';
export const DAY = 864e5;
let moduleNumber = 0;

export async function eventually(predicate, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(10);
  }
  assert.fail(message);
}

export async function harness(t) {
  const factory = new IDBFactory();
  const errors = [], requests = [], timers = new Set(), intervals = new Set();
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', error => errors.push(error.message));
  const dom = new JSDOM(HTML, { url: 'https://synthetic.invalid/', pretendToBeVisual: true, virtualConsole });
  const win = dom.window;
  const original = new Map();
  const replace = (name, value) => {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const nativeTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const nativeInterval = globalThis.setInterval;
  const nativeClearInterval = globalThis.clearInterval;
  const realNow = Date.now;
  let clockOffset = 0;
  Date.now = () => realNow.call(Date) + clockOffset;
  replace('setTimeout', (fn, ms, ...args) => {
    const timer = nativeTimeout(() => { timers.delete(timer); fn(...args); }, ms);
    timers.add(timer);
    return timer;
  });
  replace('clearTimeout', timer => { timers.delete(timer); nativeClearTimeout(timer); });
  replace('setInterval', (fn, ms, ...args) => {
    const timer = nativeInterval(fn, ms, ...args);
    intervals.add(timer);
    return timer;
  });
  replace('clearInterval', timer => { intervals.delete(timer); nativeClearInterval(timer); });
  for (const [name, value] of Object.entries({
    window: win, document: win.document, navigator: win.navigator,
    DOMParser: win.DOMParser, Option: win.Option, Image: win.Image,
    localStorage: win.localStorage, sessionStorage: win.sessionStorage,
    indexedDB: factory, IDBKeyRange, crypto: webcrypto,
    IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: fn => setTimeout(() => fn(performance.now()), 0),
    cancelAnimationFrame: timer => clearTimeout(timer),
    fetch: async (...args) => { requests.push(args); throw new Error('Network is not available in this test'); },
  })) replace(name, value);
  Object.defineProperty(win, 'crypto', { configurable: true, value: webcrypto });
  Object.defineProperty(win, 'indexedDB', { configurable: true, value: factory });
  win.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 320 });
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 240 });
  win.HTMLCanvasElement.prototype.getContext = () => new Proxy({
    measureText: value => ({ width: String(value).length * 8 }),
  }, { get: (target, name) => name in target ? target[name] : () => {} });
  let closed = false, photoObserver, photoRefreshes = 0;
  t.after(() => {
    if (closed) return;
    closed = true;
    for (const timer of timers) nativeClearTimeout(timer);
    for (const timer of intervals) nativeClearInterval(timer);
    photoObserver?.disconnect();
    dom.window.close();
    Date.now = realNow;
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    assert.deepEqual(requests, [], 'The app made no network request');
    assert.deepEqual(errors, [], 'No uncaught DOM/listener errors');
  });
  // The share sheet and new windows are recorded instead of opened.
  const shared = [], opened = [];
  Object.defineProperty(win.navigator, 'canShare', { configurable: true, value: () => true });
  Object.defineProperty(win.navigator, 'share', { configurable: true, value: async data => { shared.push(...data.files); } });
  win.open = (...args) => { opened.push(args); return null; };
  const app = await import(`../app.js?harness=${++moduleNumber}`);
  await app.startApp('synthetic-user', () => true);
  const el = id => win.document.getElementById(id);
  photoObserver = new win.MutationObserver(() => { photoRefreshes++; });
  photoObserver.observe(el('photo-count'), { childList: true, characterData: true, subtree: true });
  el('account-gate').hidden = true;
  el('workspace').hidden = false;
  const event = (id, name) => el(id).dispatchEvent(new win.Event(name, { bubbles: true, cancelable: true }));
  const input = (id, value, name = 'input') => { el(id).value = value; event(id, name); };
  const visible = id => !el(id).hidden;

  async function withStore(names, mode, work) {
    const db = await new Promise((resolve, reject) => {
      const request = factory.open('kokuban-cam');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(names, mode);
        const result = work(transaction);
        transaction.oncomplete = () => resolve(result.result ?? result.value);
        transaction.onabort = transaction.onerror = () => reject(transaction.error);
      });
    } finally { db.close(); }
  }
  const read = (store, key) => withStore(store, 'readonly', tx => tx.objectStore(store).get(key));
  const keys = store => withStore(store, 'readonly', tx => tx.objectStore(store).getAllKeys());
  let vaultKey;
  async function key() {
    if (!vaultKey) {
      const opened = await openVault(await read('meta', 'vault'), PASSCODE);
      vaultKey = opened.key;
      opened.dekRaw.fill(0);
    }
    return vaultKey;
  }
  function photoMeta(id, createdAt, jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])) {
    return { id, createdAt, w: 4, h: 3, rows: [{ label: '要素', value: id }], hash: '', size: jpeg.length, name: `${id}.jpg` };
  }
  async function putPhoto(id, createdAt) {
    const k = await key();
    const meta = photoMeta(id, createdAt);
    const records = {
      photos: { id, createdAt, meta: await encryptJson(k, meta, `${id}:meta`) },
      thumbs: { id, data: await encryptBytes(k, new Uint8Array([1, 2, 3]), `${id}:thumb`) },
      images: { id, data: await encryptBytes(k, new Uint8Array([4, 5, 6]), `${id}:image`) },
    };
    await withStore(Object.keys(records), 'readwrite', tx => {
      for (const [store, value] of Object.entries(records)) tx.objectStore(store).put(value);
      return {};
    });
  }
  const setRetention = value => withStore('meta', 'readwrite', tx => {
    if (value === undefined) tx.objectStore('meta').delete('retention');
    else tx.objectStore('meta').put(value, 'retention');
    return {};
  });
  async function stored(id) {
    const found = await Promise.all(['photos', 'thumbs', 'images'].map(store => read(store, id)));
    return found.map(Boolean);
  }
  async function setup() {
    const previous = photoRefreshes;
    input('setup-pass', PASSCODE);
    input('setup-pass2', PASSCODE);
    el('setup-go').click();
    await eventually(() => visible('screen-camera') && photoRefreshes > previous, 'Vault setup did not finish');
  }
  async function lock() {
    el('btn-lock').click();
    await eventually(() => visible('screen-lock') && !el('lock-go').disabled, 'Lock did not finish');
  }
  async function unlock() {
    const previous = photoRefreshes;
    input('lock-pass', PASSCODE);
    el('lock-go').click();
    await eventually(() => visible('screen-camera') && photoRefreshes > previous, 'Unlock did not finish');
  }
  async function openGallery() {
    el('btn-gallery').click();
    await eventually(() => visible('screen-gallery') && !visible('busy') && visible('gal-retention'), 'Gallery did not open');
  }
  function setHidden(hidden) {
    Object.defineProperty(win.document, 'hidden', { configurable: true, get: () => hidden });
    win.document.dispatchEvent(new win.Event('visibilitychange'));
  }
  return {
    module: app, shared, opened,
    win, el, event, visible, read, keys, key, putPhoto, photoMeta, setRetention, stored,
    setup, lock, unlock, openGallery, setHidden,
    advance: ms => { clockOffset += ms; },
  };
}
