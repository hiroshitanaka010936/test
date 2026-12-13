import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { webcrypto } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { buildMasterFixture, DEFAULT_MASTER_SHEETS } from './helpers-master-fixture.mjs';
import { openVault, decryptJson, encryptJson } from '../crypto.js';

// Production app.js is imported and driven through its actual DOM listeners.
// IndexedDB is simulated and WebCrypto is Node's real implementation. Canvas
// methods are no-ops: these tests do NOT validate pixels, Safari, camera capture,
// real authorization, a native Files picker, or durable device storage.
const HTML = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const PASSCODE = 'SyntheticVault123!';
const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const workbook = await buildMasterFixture();
const newerSheets = structuredClone(DEFAULT_MASTER_SHEETS);
newerSheets['工事名マスター'][1][0] = '更新した試験工事';
const newerWorkbook = await buildMasterFixture({ sheets: newerSheets });
let moduleNumber = 0;

async function eventually(predicate, message, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await pause(10);
  }
  assert.fail(message);
}

async function harness(t, { factory = new IDBFactory(), legacyShell = false } = {}) {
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
    indexedDB: factory, IDBKeyRange, IDBObjectStore, crypto: webcrypto,
    requestAnimationFrame: fn => setTimeout(() => fn(performance.now()), 0),
    cancelAnimationFrame: timer => clearTimeout(timer),
    fetch: async (...args) => { requests.push(args); throw new Error('Network is not available in this state test'); },
  })) replace(name, value);
  Object.defineProperty(win, 'crypto', { configurable: true, value: webcrypto });
  Object.defineProperty(win, 'indexedDB', { configurable: true, value: factory });
  win.HTMLElement.prototype.scrollIntoView = () => {};
  Object.defineProperty(win.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 320 });
  Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 240 });
  win.HTMLCanvasElement.prototype.getContext = () => new Proxy({
    measureText: value => ({ width: String(value).length * 8 }),
  }, { get: (target, name) => name in target ? target[name] : () => {} });
  if (legacyShell) {
    win.document.getElementById('screen-master').remove();
    win.document.getElementById('tpl-master').remove();
  }
  let closed = false, photoObserver, photoRefreshes = 0;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const timer of timers) nativeClearTimeout(timer);
    for (const timer of intervals) nativeClearInterval(timer);
    photoObserver?.disconnect();
    dom.window.close();
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    assert.deepEqual(requests, [], 'The app/import flow made no network request');
    assert.deepEqual(errors, [], 'No uncaught DOM/listener errors');
  };
  t.after(close);
  const app = await import(`../app.js?state-integration=${++moduleNumber}`);
  await app.startApp('synthetic-user', () => true);
  const el = id => win.document.getElementById(id);
  // He() shows the camera before its asynchronous photo-list refresh finishes.
  // Observe that completion as well, so teardown cannot remove document while
  // the production refresh still has a pending IndexedDB read.
  photoObserver = new win.MutationObserver(() => { photoRefreshes++; });
  photoObserver.observe(el('photo-count'), { childList: true, characterData: true, subtree: true });
  el('account-gate').hidden = true;
  el('workspace').hidden = false;
  const event = (id, name) => el(id).dispatchEvent(new win.Event(name, { bubbles: true, cancelable: true }));
  const input = (id, value, name = 'input') => { el(id).value = value; event(id, name); };
  const click = id => el(id).click();
  const visible = id => !el(id).hidden;
  let stateKey;
  async function database() {
    return new Promise((resolve, reject) => {
      const request = factory.open('kokuban-cam');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  async function readRecord(store, key) {
    const db = await database();
    try {
      return await new Promise((resolve, reject) => {
        const request = db.transaction(store).objectStore(store).get(key);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }
  }
  async function key() {
    if (!stateKey) {
      const opened = await openVault(await readRecord('meta', 'vault'), PASSCODE);
      stateKey = opened.key;
      opened.dekRaw.fill(0);
    }
    return stateKey;
  }
  async function state() {
    const box = await readRecord('kv', 'state');
    assert.deepEqual(Object.keys(box).sort(), ['ct', 'iv'], 'The persisted state is an encrypted envelope');
    return decryptJson(await key(), box, 'kv:state');
  }
  async function writeState(value) {
    const box = await encryptJson(await key(), value, 'kv:state');
    const db = await database();
    try {
      await new Promise((resolve, reject) => {
        const transaction = db.transaction('kv', 'readwrite');
        transaction.objectStore('kv').put(box, 'state');
        transaction.oncomplete = resolve;
        transaction.onabort = transaction.onerror = () => reject(transaction.error);
      });
    } finally { db.close(); }
  }
  async function setup() {
    assert.equal(visible('screen-setup'), true);
    const previousRefreshes = photoRefreshes;
    input('setup-pass', PASSCODE);
    input('setup-pass2', PASSCODE);
    click('setup-go');
    await eventually(() => visible('screen-camera') && photoRefreshes > previousRefreshes, 'Production vault setup did not finish');
    await state();
  }
  async function lock() {
    click('btn-lock');
    await eventually(() => visible('screen-lock') && !el('lock-go').disabled, 'Production lock did not finish');
  }
  async function unlock() {
    const previousRefreshes = photoRefreshes;
    input('lock-pass', PASSCODE);
    click('lock-go');
    await eventually(() => visible('screen-camera') && photoRefreshes > previousRefreshes, 'Production vault unlock did not finish');
  }
  function openMaster() {
    if (visible('screen-camera')) click('btn-templates');
    click('tpl-master');
    assert.equal(visible('screen-master'), true);
  }
  function choose(bytes = workbook, overrides = {}) {
    const file = new File([bytes], 'project_master.xlsx', { type: MIME });
    for (const [name, value] of Object.entries(overrides)) Object.defineProperty(file, name, { configurable: true, value });
    Object.defineProperty(el('master-file'), 'files', { configurable: true, value: [file] });
    event('master-file', 'change');
  }
  async function preview(bytes = workbook) {
    choose(bytes);
    await eventually(() => visible('master-candidate') && !el('master-controls').disabled,
      'Excel read did not produce a preview: ' + el('master-error').textContent);
  }
  async function importMaster(bytes = workbook) {
    await preview(bytes);
    click('master-commit');
    await eventually(() => !visible('master-candidate') && visible('master-form') && !el('master-controls').disabled,
      'Master save did not finish: ' + el('master-error').textContent);
  }
  function compose(name = '機械室 施工前', { location = '002', room = '', status = 'A' } = {}) {
    input('master-project', 'TEST001', 'change');
    input('master-status', status, 'change');
    input('master-location', location, 'change');
    if (location === '000') input('master-room', room);
    input('master-name', name);
  }
  async function saveTemplate() {
    event('master-form', 'submit');
    await eventually(() => visible('screen-templates') && visible('tpl-library'), 'Template save did not finish');
  }
  return { el, input, click, event, visible, state, writeState, setup, lock, unlock, openMaster, choose,
    preview, importMaster, compose, saveTemplate, factory, close };
}

function replaceNextPut(t, callback) {
  const original = IDBObjectStore.prototype.put;
  let armed = true;
  const replacement = function (value, key) {
    if (armed && this.name === 'kv' && key === 'state') {
      armed = false;
      IDBObjectStore.prototype.put = original;
      return callback(() => original.apply(this, arguments));
    }
    return original.apply(this, arguments);
  };
  IDBObjectStore.prototype.put = replacement;
  t.after(() => { if (IDBObjectStore.prototype.put === replacement) IDBObjectStore.prototype.put = original; });
}
function delayNextEncryption(t) {
  const original = webcrypto.subtle.encrypt;
  let armed = true, waiting = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  webcrypto.subtle.encrypt = async function (algorithm, key, bytes) {
    if (armed && algorithm.additionalData && new TextDecoder().decode(algorithm.additionalData) === 'kv:state') {
      armed = false;
      waiting = true;
      await gate;
    }
    return original.call(this, algorithm, key, bytes);
  };
  t.after(() => { release(); webcrypto.subtle.encrypt = original; });
  return { release, waiting: () => waiting };
}

test('production app: encrypted master import, preset snapshots, camera selection and reload', async t => {
  const app = await harness(t);
  await app.setup();
  app.input('quick-value', '既存の撮影中コード');
  app.click('btn-templates');
  app.click('tpl-new');
  app.input('tpl-name', '既存テンプレート');
  app.click('tpl-save');
  await eventually(() => app.visible('tpl-library') && !app.visible('busy'), 'Existing template save did not finish');
  const before = await app.state();
  app.openMaster();
  await app.preview();
  assert.match(app.el('master-candidate-summary').textContent, /工事名 1件.*施工状況 3件.*場所 3件/);
  assert.equal((await app.state()).master, null, 'Preview alone cannot save a master');
  app.click('master-commit');
  await eventually(() => !app.visible('master-candidate') && !app.el('master-controls').disabled, 'Master commit did not finish');
  app.compose();
  app.input('master-company', '試験施工会社');
  app.input('master-notes', '合成データによる確認');
  assert.equal(app.el('master-code').textContent, 'A-002');
  await app.saveTemplate();
  const saved = await app.state();
  assert.equal(saved.presets.length, 2);
  assert.deepEqual(saved.presets[0], before.presets[0]);
  assert.deepEqual(saved.board, before.board, 'Saving a template preserves the active camera board');
  assert.equal(saved.activePreset, before.activePreset);
  assert.equal(saved.master.projects[0].name, '試験工事');
  assert.equal(saved.presets[1].masterSource.id, saved.master.id);
  const values = Object.fromEntries(saved.presets[1].fields.map(field => [field.id, field.value]));
  assert.deepEqual(values, { kouji: '試験工事', basho: '機械室', youso: 'A-002', bikou: '合成データによる確認', company: '試験施工会社', date: '' });
  app.openMaster();
  app.compose('A棟101号室 施工後', { location: '000', room: 'A-101', status: 'C' });
  assert.equal(app.el('master-code').textContent, 'C-000-A-101');
  await app.saveTemplate();
  app.click('tpl-back');
  const chip = [...app.el('preset-bar').children].find(button => button.textContent === 'A棟101号室 施工後');
  assert.ok(chip, 'The generated template is selectable through the existing camera chips');
  chip.click();
  assert.equal(app.el('quick-value').value, 'C-000-A-101');
  await app.lock();
  const locked = await app.state();
  assert.equal(locked.board.fields.find(field => field.id === 'youso').value, 'C-000-A-101');
  app.close();
  const reopened = await harness(t, { factory: app.factory });
  assert.equal(reopened.visible('screen-lock'), true);
  await reopened.unlock();
  reopened.openMaster();
  assert.match(reopened.el('master-current').textContent, /project_master\.xlsx/);
  assert.equal((await reopened.state()).presets.length, 3);
});

test('production app: quota failures preserve prior master and templates; duplicate names reject', async t => {
  const app = await harness(t);
  await app.setup();
  app.openMaster();
  await app.importMaster();
  app.compose();
  await app.saveTemplate();
  const before = await app.state();
  app.openMaster();
  app.compose();
  app.event('master-form', 'submit');
  await eventually(() => app.visible('master-error') && !app.el('master-controls').disabled, 'Duplicate name was not rejected');
  assert.match(app.el('master-error').textContent, /別の名前/);
  assert.deepEqual((await app.state()).presets, before.presets);
  await app.preview(newerWorkbook);
  replaceNextPut(t, () => { throw new DOMException('Synthetic quota', 'QuotaExceededError'); });
  app.click('master-commit');
  await eventually(() => app.visible('master-error') && !app.el('master-controls').disabled, 'Quota failure was not reported');
  assert.match(app.el('master-error').textContent, /空き容量/);
  assert.deepEqual(await app.state(), before);
  await app.lock();
  await app.unlock();
  app.openMaster();
  assert.match(app.el('master-project').textContent, /試験工事/);
  assert.doesNotMatch(app.el('master-project').textContent, /更新した/);
  app.compose('保存失敗用テンプレート');
  replaceNextPut(t, () => { throw new DOMException('Synthetic quota', 'QuotaExceededError'); });
  app.event('master-form', 'submit');
  await eventually(() => app.visible('master-error') && !app.el('master-controls').disabled, 'Template quota failure was not reported');
  assert.match(app.el('master-error').textContent, /空き容量/);
  assert.deepEqual((await app.state()).presets, before.presets);
});

test('production app: locking discards a pending file read and pre-transaction encrypted draft', async t => {
  const app = await harness(t);
  await app.setup();
  app.openMaster();
  let releaseRead;
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  app.choose(workbook, { arrayBuffer: async () => { await readGate; return new Uint8Array(workbook).buffer; } });
  assert.equal(app.el('master-controls').disabled, true);
  await app.lock();
  releaseRead();
  await pause(100);
  assert.equal(app.visible('master-candidate'), false);
  assert.equal(app.el('master-current').textContent, '');
  assert.equal((await app.state()).master, null);
  await app.unlock();
  app.openMaster();
  await app.importMaster();
  const before = await app.state();
  await app.preview(newerWorkbook);
  const gate = delayNextEncryption(t);
  app.click('master-commit');
  await eventually(gate.waiting, 'The real encryption path did not start');
  app.click('btn-lock');
  assert.equal(app.visible('screen-lock'), true);
  assert.equal(app.el('lock-go').disabled, true, 'Lock must await the in-flight operation');
  assert.equal(app.el('master-candidate-data').textContent, '');
  gate.release();
  await eventually(() => !app.el('lock-go').disabled, 'Lock did not finish after cancellation');
  assert.deepEqual(await app.state(), before, 'The unaccepted draft must not survive final lock persistence');
  await app.unlock();
  app.openMaster();
  assert.doesNotMatch(app.el('master-project').textContent, /更新した/);
});

for (const fail of [false, true]) {
  test(`production app: lock during state put ${fail ? 'failure preserves old master' : 'success retains accepted master'}`, async t => {
    const app = await harness(t);
    await app.setup();
    app.openMaster();
    await app.importMaster();
    const before = await app.state();
    await app.preview(newerWorkbook);
    let observed = false;
    replaceNextPut(t, put => {
      observed = true;
      if (fail) {
        app.click('btn-lock');
        throw new DOMException('Synthetic quota during lock', 'QuotaExceededError');
      }
      const request = put();
      app.click('btn-lock');
      return request;
    });
    app.click('master-commit');
    await eventually(() => observed && app.visible('screen-lock') && !app.el('lock-go').disabled, 'Transaction/lock race did not settle');
    const after = await app.state();
    assert.deepEqual(after.board, before.board);
    assert.deepEqual(after.presets, before.presets);
    if (fail) assert.deepEqual(after.master, before.master);
    else assert.equal(after.master.projects[0].name, '更新した試験工事');
    assert.equal(app.el('master-candidate-data').textContent, '');
    await app.unlock();
    app.openMaster();
    assert.equal(app.el('master-project').textContent.includes('更新した'), !fail);
  });
}

test('production app: malformed saved master is isolated from old templates and vault unlock', async t => {
  const app = await harness(t);
  await app.setup();
  app.click('btn-templates');
  app.click('tpl-new');
  app.input('tpl-name', '保持する既存テンプレート');
  app.click('tpl-save');
  await eventually(() => app.visible('tpl-library') && !app.visible('busy'), 'Existing template save did not finish');
  await app.lock();
  const before = await app.state();
  await app.writeState({ ...before, master: { v: 1, id: 'broken', projects: null } });
  await app.unlock();
  assert.equal(app.el('preset-bar').textContent, '保持する既存テンプレート');
  app.openMaster();
  assert.match(app.el('master-current').textContent, /もう一度取り込んで/);
  assert.equal(app.visible('master-form'), false);
  await app.lock();
  assert.deepEqual((await app.state()).presets, before.presets);
});

test('production app: a legacy HTML shell can still initialize and unlock its vault', async t => {
  const app = await harness(t, { legacyShell: true });
  await app.setup();
  assert.equal(app.el('tpl-master'), null);
  app.click('btn-templates');
  assert.equal(app.visible('tpl-library'), true);
  app.click('tpl-back');
  await app.lock();
  await app.unlock();
  assert.equal(app.visible('screen-camera'), true);
});

test('free note formatting and blank lines survive template save, selection and vault reload', async t => {
  const app = await harness(t);
  await app.setup();
  app.click('btn-templates');
  app.click('tpl-new');
  const fields = app.el('tpl-fields');
  const text = fields.querySelector('textarea');
  const size = fields.querySelector('[aria-label="文字の大きさ"]');
  const align = fields.querySelector('[aria-label="文字位置"]');
  assert.equal(size.value, 'normal');
  assert.equal(align.value, 'center');
  function change(element, value, eventName) {
    element.value = value;
    element.dispatchEvent(new element.ownerDocument.defaultView.Event(eventName, {bubbles:true}));
  }
  const content = '配管工事\n\n施工完了';
  change(text, content, 'input');
  change(size, 'xl', 'change');
  change(align, 'right', 'change');
  app.input('tpl-name', '表示確認');
  app.click('tpl-save');
  await eventually(() => app.visible('tpl-library') && !app.visible('busy'), 'Template saved');
  app.click('tpl-back');
  app.el('preset-bar').querySelector('button').click();
  await app.lock();
  await app.unlock();
  app.click('btn-edit');
  const editor = app.el('ed-fields');
  assert.equal(editor.querySelector('textarea').value, content);
  assert.equal(editor.querySelector('[aria-label="文字の大きさ"]').value, 'xl');
  assert.equal(editor.querySelector('[aria-label="文字位置"]').value, 'right');
});
