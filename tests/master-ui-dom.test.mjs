import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import { initMasterUI } from '../master-ui.js';
import { parseProjectMaster } from '../master-xlsx.js';
import { defaultBoard } from '../board.js';
import { buildMasterFixture, DEFAULT_MASTER_SHEETS } from './helpers-master-fixture.mjs';

// DOM semantics only: real UI module, parser and HTML, with a controlled host.
// This suite does not test browser layout/canvas, native Files, auth or IndexedDB.
// Those integration paths have separate tests in master-ui.spec.mjs.
const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const fixture = await buildMasterFixture();
const file = (buffer = fixture, name = 'project_master.xlsx') => new File([buffer], name, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
async function until(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function harness(t, { preloaded = false } = {}) {
  const dom = new JSDOM(html, { url: 'https://kokuban.example.invalid/', runScripts: 'outside-only' });
  const savedGlobals = new Map();
  for (const [name, value] of Object.entries({ window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, Option: dom.window.Option, requestAnimationFrame: callback => { callback(); return 1; } })) {
    savedGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  dom.window.HTMLElement.prototype.scrollIntoView = function () {};
  const get = id => dom.window.document.getElementById(id);
  const state = { key: { id: 'synthetic-session' }, master: null, presets: [], board: defaultBoard(), masterWrites: 0, presetWrites: 0, libraryCalls: 0, toasts: [], preview: null, previewCalls: 0 };
  const show = id => { for (const screen of dom.window.document.querySelectorAll('#workspace .screen')) screen.hidden = screen.id !== id; };
  const host = {
    session: () => state.key,
    getMaster: () => state.master,
    masterLoadIssue: () => false,
    defaultBoard,
    preview: (canvas, board) => { state.preview = structuredClone(board); state.previewCalls++; canvas.width = 320; canvas.height = 240; },
    openScreen: () => show('screen-master'),
    showLibrary: () => { state.libraryCalls++; show('screen-templates'); },
    confirmDiscard: async () => true,
    toast: message => state.toasts.push(message),
    saveMaster: async master => { state.masterWrites++; state.master = structuredClone(master); },
    savePreset: async draft => { state.presetWrites++; state.presets.push(structuredClone(draft)); },
  };
  t.after(() => {
    dom.window.close();
    for (const [name, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  if (preloaded) state.master = await parseProjectMaster(file());
  get('workspace').hidden = false;
  get('account-gate').hidden = true;
  show('screen-templates');
  const ui = initMasterUI(host);
  get('tpl-master').click();
  const input = (id, value) => {
    get(id).value = value;
    get(id).dispatchEvent(new dom.window.Event(get(id).tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  };
  const selectFile = value => {
    Object.defineProperty(get('master-file'), 'files', { configurable: true, value: [value] });
    get('master-file').dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  };
  const compose = ({ status = 'A', location = '002', room = '', name = '機械室 施工前' } = {}) => {
    input('master-project', 'TEST001'); input('master-status', status); input('master-location', location);
    if (location === '000') input('master-room', room);
    input('master-name', name);
  };
  const submit = () => get('master-form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  const reset = () => { state.key = null; ui.reset(); show('screen-lock'); };
  return { dom, get, state, host, ui, input, selectFile, compose, submit, reset };
}

test('DOM: file preview requires confirmation, then selections produce a normal blackboard draft', { timeout: 10000 }, async t => {
  const h = await harness(t);
  const originalBoard = structuredClone(h.state.board);
  h.selectFile(file());
  await until(() => !h.get('master-candidate').hidden, 'Expected parsed candidate');
  assert.equal(h.state.master, null);
  assert.equal(h.state.masterWrites, 0);
  assert.equal(h.get('master-form').hidden, true, 'Unconfirmed master is not available to the composer');
  assert.match(h.get('master-candidate-summary').textContent, /工事名 1件.*施工状況 3件.*場所 3件/);
  h.get('master-commit').click();
  await until(() => h.get('master-candidate').hidden, 'Expected confirmed candidate to close');
  assert.equal(h.state.master.projects[0].id, 'TEST001');
  assert.equal(h.state.masterWrites, 1);
  assert.equal(h.get('master-form').hidden, false);
  h.compose();
  h.input('master-company', '試験施工会社');
  h.input('master-notes', '合成データの備考');
  assert.equal(h.get('master-code').textContent, 'A-002');
  assert.equal(h.get('master-save').disabled, false);
  const fields = Object.fromEntries(h.state.preview.fields.map(field => [field.id, field]));
  assert.equal(fields.kouji.value, '試験工事');
  assert.equal(fields.basho.value, '機械室');
  assert.deepEqual(fields.youso, { id: 'youso', label: '要素', value: 'A-002', type: 'text', show: true });
  assert.equal(fields.company.value, '試験施工会社');
  assert.equal(fields.bikou.value, '合成データの備考');
  assert.equal(fields.date.type, 'date');
  assert.equal(fields.date.value, '');
  h.submit();
  await until(() => h.state.libraryCalls === 1, 'Expected library after successful save');
  assert.equal(h.state.presets.length, 1);
  const draft = h.state.presets[0];
  assert.equal(draft.name, '機械室 施工前');
  assert.equal(draft.board.v, 2);
  assert.equal(draft.masterSource.projectId, 'TEST001');
  assert.equal(draft.masterSource.elementCode, 'A-002');
  assert.equal(draft.masterSource.id, h.state.master.id);
  assert.deepEqual(h.state.board, originalBoard, 'Composer does not mutate the current camera board');
  assert.equal(h.state.toasts.length, 1);
});

test('DOM: room validation disables invalid drafts and creates the reserved 000 code', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  h.compose({ location: '000', room: '', name: '部屋の確認' });
  assert.equal(h.get('master-room-field').hidden, false);
  assert.equal(h.get('master-room').disabled, false);
  assert.equal(h.get('master-save').disabled, true);
  for (const room of ['a101', '-101', '101-', 'A--101', '101/102', 'ABCDEFGHIJK']) {
    h.input('master-room', room);
    assert.equal(h.get('master-save').disabled, true, room);
    assert.match(h.get('master-room-error').textContent, /部屋番号/);
  }
  h.input('master-room', 'A-101');
  assert.equal(h.get('master-code').textContent, 'A-000-A-101');
  assert.equal(h.get('master-save').disabled, false);
  assert.equal(h.state.preview.fields.find(field => field.id === 'basho').value, 'A-101号室');
  h.input('master-location', '001');
  assert.equal(h.get('master-room-field').hidden, true);
  assert.equal(h.get('master-room').disabled, true);
  assert.equal(h.get('master-code').textContent, 'A-001');
});

test('DOM: malformed import, cancellation and Excel markup leave the saved master intact', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  const original = structuredClone(h.state.master);
  h.selectFile(file(Buffer.from('not an Excel workbook'), 'broken.xlsx'));
  await until(() => !h.get('master-error').hidden, 'Expected invalid workbook error');
  assert.equal(h.get('master-candidate').hidden, true);
  assert.deepEqual(h.state.master, original);
  const sheets = structuredClone(DEFAULT_MASTER_SHEETS);
  const markup = '<img src=x onerror=alert(1)>';
  sheets['工事名マスター'][1][0] = markup;
  h.selectFile(file(await buildMasterFixture({ sheets }), 'different.xlsx'));
  await until(() => !h.get('master-candidate').hidden, 'Expected replacement candidate');
  assert.equal(h.get('master-form').hidden, true, 'The old master composer is hidden while a replacement is being reviewed');
  assert.match(h.get('master-candidate-data').textContent, /<img src=x onerror=alert\(1\)>/);
  assert.equal(h.get('master-candidate-data').querySelector('img'), null, 'Excel text is not inserted as markup');
  h.get('master-cancel').click();
  assert.equal(h.get('master-candidate').hidden, true);
  assert.equal(h.get('master-form').hidden, false, 'Cancel restores the saved master composer');
  assert.deepEqual(h.state.master, original);
  assert.equal(h.state.masterWrites, 0);
  assert.equal(h.get('master-project').options[1].text, '試験工事（TEST001）');
});

test('DOM: failed master storage reports capacity error and retains the old candidate source', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  const original = structuredClone(h.state.master);
  const sheets = structuredClone(DEFAULT_MASTER_SHEETS);
  sheets['工事名マスター'][1][0] = '保存失敗工事';
  h.selectFile(file(await buildMasterFixture({ sheets }), 'quota.xlsx'));
  await until(() => !h.get('master-candidate').hidden, 'Expected replacement preview');
  h.host.saveMaster = async () => { throw new DOMException('Synthetic quota error', 'QuotaExceededError'); };
  h.get('master-commit').click();
  await until(() => !h.get('master-error').hidden, 'Expected capacity error');
  assert.match(h.get('master-error').textContent, /空き容量/);
  assert.match(h.get('master-message').textContent, /切り替えていません/);
  assert.deepEqual(h.state.master, original);
  assert.equal(h.get('master-project').options[1].text, '試験工事（TEST001）');
  assert.equal(h.get('master-candidate').hidden, false, 'Failed candidate remains available for retry or cancellation');
  assert.equal(h.get('master-controls').disabled, false);
  assert.equal(h.state.toasts.length, 0);
});

test('DOM: failed template storage retains the editable draft and does not show success', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  h.compose({ name: '未保存の下書き' });
  h.host.savePreset = async () => { throw new DOMException('Synthetic quota error', 'QuotaExceededError'); };
  h.submit();
  await until(() => !h.get('master-error').hidden, 'Expected template capacity error');
  assert.match(h.get('master-message').textContent, /追加していません/);
  assert.equal(h.get('master-name').value, '未保存の下書き');
  assert.equal(h.get('screen-master').hidden, false);
  assert.equal(h.get('master-controls').disabled, false);
  assert.equal(h.state.presets.length, 0);
  assert.equal(h.state.libraryCalls, 0);
  assert.equal(h.state.toasts.length, 0);
});

test('DOM: a successful parse that finishes after reset cannot expose its candidate', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  const original = structuredClone(h.state.master);
  const gate = deferred(), digestDone = deferred();
  const originalDigest = crypto.subtle.digest;
  // Observe real parser completion without replacing its hashing or XML work.
  crypto.subtle.digest = async function (...args) {
    const result = await originalDigest.apply(this, args);
    digestDone.resolve();
    return result;
  };
  t.after(() => { crypto.subtle.digest = originalDigest; });
  h.selectFile({ name: 'delayed.xlsx', size: fixture.length, arrayBuffer: () => gate.promise });
  assert.equal(h.get('master-controls').disabled, true);
  h.reset();
  gate.resolve(fixture.buffer.slice(fixture.byteOffset, fixture.byteOffset + fixture.byteLength));
  await digestDone.promise;
  await tick();
  assert.equal(h.get('master-candidate').hidden, true);
  assert.equal(h.get('master-candidate-summary').textContent, '');
  assert.equal(h.get('master-current').textContent, '');
  assert.equal(h.get('master-error').textContent, '');
  assert.equal(h.get('master-controls').disabled, false);
  assert.deepEqual(h.state.master, original);
  assert.equal(h.state.masterWrites, 0);
});

test('DOM: a late save success after reset cannot reopen the library or show success', { timeout: 10000 }, async t => {
  const h = await harness(t, { preloaded: true });
  h.compose();
  const gate = deferred();
  h.host.savePreset = async () => { h.state.presetWrites++; await gate.promise; };
  h.submit();
  assert.equal(h.state.presetWrites, 1);
  h.reset();
  gate.resolve();
  await tick();
  assert.equal(h.state.libraryCalls, 0);
  assert.equal(h.state.toasts.length, 0);
  assert.equal(h.get('master-name').value, '');
  assert.equal(h.get('master-message').textContent, '');
  assert.equal(h.get('master-board-preview').width, 0);
});

test('DOM: a late save failure after reset cannot display an old-session error', { timeout: 10000 }, async t => {
  const h = await harness(t);
  h.selectFile(file());
  await until(() => !h.get('master-candidate').hidden, 'Expected import candidate');
  const gate = deferred();
  h.host.saveMaster = async () => { h.state.masterWrites++; await gate.promise; };
  h.get('master-commit').click();
  assert.equal(h.state.masterWrites, 1);
  h.reset();
  gate.reject(new DOMException('Synthetic late quota error', 'QuotaExceededError'));
  await tick();
  assert.equal(h.get('master-error').textContent, '');
  assert.equal(h.get('master-error').hidden, true);
  assert.equal(h.get('master-candidate').hidden, true);
  assert.equal(h.get('master-message').textContent, '');
  assert.equal(h.state.master, null);
  assert.equal(h.state.libraryCalls, 0);
});
