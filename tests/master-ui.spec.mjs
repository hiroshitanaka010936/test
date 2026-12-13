import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdtemp, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { buildMasterFixture, DEFAULT_MASTER_SHEETS } from './helpers-master-fixture.mjs';

// Chromium with a touch/mobile viewport is a regression environment, not an iOS
// or native Files-picker test. Real auth.js is used; only its HTTP responses are
// mocked. No account, workbook or photo is sent to a remote service.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PASSCODE = 'SyntheticVault123!';
const AUTH_ORIGIN = 'https://wufbvfumsrwkgxsztuea.supabase.co';
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png' };
let browser, server, origin, artifacts, workbook;

before(async () => {
  artifacts = process.env.KOKUBAN_TEST_ARTIFACTS || await mkdtemp(join(tmpdir(), 'kokuban-master-ui-'));
  await mkdir(artifacts, { recursive: true });
  workbook = await buildMasterFixture();
  server = createServer(async (req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const path = resolve(root, '.' + (pathname.endsWith('/') ? pathname + 'index.html' : pathname));
      if (path !== root && !path.startsWith(root + sep)) { res.writeHead(403).end(); return; }
      const body = await readFile(path);
      res.writeHead(200, { 'Content-Type': MIME[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' }).end(body);
    } catch { res.writeHead(404).end('Not found'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  const executablePath = process.env.KOKUBAN_BROWSER_EXECUTABLE || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  console.log(`UI browser: Chromium 375×812 touch viewport; screenshots: ${artifacts}`);
});

after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function harness(t, { serviceWorkers = 'block', legacyShell = false, cameraOptions = false } = {}) {
  const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, deviceScaleFactor: cameraOptions ? 2 : 1, permissions: ['camera'], serviceWorkers });
  if (cameraOptions) {
    await context.addInitScript(() => {
      const original = MediaStreamTrack.prototype.getCapabilities;
      MediaStreamTrack.prototype.getCapabilities = function () {
        return { ...original.call(this), torch: true, zoom: { min: 1, max: 4, step: 0.1 } };
      };
    });
  }
  const unexpected = [], authRequests = [], pageErrors = [];
  let oldShell;
  if (legacyShell) {
    oldShell = (await readFile(join(root, 'index.html'), 'utf8'))
      .replace(/^\s*<button id="tpl-master"[^\n]*<\/button>\n/m, '')
      .replace(/<!-- PhotoSortの工事マスターを手動で取り込み -->[\s\S]*?(?=<!-- 写真一覧 -->)/, '');
    assert.equal(oldShell.includes('id="screen-master"'), false);
    assert.equal(oldShell.includes('id="tpl-master"'), false);
  }
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin === origin) {
      if (legacyShell && (url.pathname === '/' || url.pathname === '/index.html')) return route.fulfill({ status: 200, contentType: 'text/html', body: oldShell });
      return route.continue();
    }
    if (url.origin !== AUTH_ORIGIN) { unexpected.push(request.url()); return route.abort(); }
    const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'apikey,content-type,authorization', 'Access-Control-Allow-Methods': 'POST,OPTIONS' };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    const body = request.postDataJSON();
    authRequests.push(url.pathname);
    let response;
    if (url.pathname === '/auth/v1/token') {
      response = { user: { id: 'test-user' }, access_token: 'synthetic-access-token', refresh_token: 'synthetic-refresh-token', expires_in: 3600, token_type: 'bearer' };
    } else if (url.pathname === '/rest/v1/rpc/kokuban_check_device') {
      const now = Math.floor(Date.now() / 1000);
      response = { user_id: 'test-user', key_fingerprint: createHash('sha256').update(Buffer.from(body.p_device_secret, 'hex')).digest('hex').slice(0, 12), device_status: 'approved', allowed: true, now_s: now, until_s: now + 30 * 24 * 3600 };
    } else { unexpected.push(request.url()); return route.abort(); }
    return route.fulfill({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(response) });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => pageErrors.push(error.message));
  t.after(async () => {
    await context.close();
    assert.deepEqual(unexpected, [], 'Only same-origin app resources and mocked authorization may be requested');
    assert.deepEqual(pageErrors, [], 'No uncaught browser errors');
  });
  await page.goto(origin);
  await page.locator('#account-email').fill('synthetic@example.invalid');
  await page.locator('#account-password').fill('SyntheticAccountPassword');
  await page.locator('#account-submit').click();
  await page.locator('#screen-setup').waitFor({ state: 'visible' });
  await page.locator('#setup-pass').fill(PASSCODE);
  await page.locator('#setup-pass2').fill(PASSCODE);
  await page.locator('#setup-go').click();
  await page.locator('#screen-camera').waitFor({ state: 'visible' });
  assert.deepEqual(authRequests, ['/auth/v1/token', '/rest/v1/rpc/kokuban_check_device']);
  return { page, context, authRequests };
}

async function openMaster(page) {
  if (await page.locator('#screen-camera').isVisible()) await page.locator('#btn-templates').click();
  await page.locator('#tpl-master').click();
  await page.locator('#screen-master').waitFor({ state: 'visible' });
}
async function chooseFile(page, buffer = workbook, name = 'project_master.xlsx') {
  await page.locator('#master-file').setInputFiles({ name, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer });
}
async function importMaster(page, buffer = workbook, name) {
  await chooseFile(page, buffer, name);
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  await page.locator('#master-commit').click();
  await page.locator('#master-candidate').waitFor({ state: 'hidden' });
  await page.locator('#master-form').waitFor({ state: 'visible' });
}
async function compose(page, { location = '002', status = 'A', room = '', name = '機械室 施工前' } = {}) {
  await page.locator('#master-project').selectOption('TEST001');
  await page.locator('#master-status').selectOption(status);
  await page.locator('#master-location').selectOption(location);
  if (location === '000') await page.locator('#master-room').fill(room);
  await page.locator('#master-name').fill(name);
}
async function unlock(page) {
  await page.locator('#screen-lock').waitFor({ state: 'visible' });
  await page.locator('#lock-pass').fill(PASSCODE);
  await page.locator('#lock-go').click();
  await page.locator('#screen-camera').waitFor({ state: 'visible' });
}
async function lock(page) {
  // The lock handler is the real production handler. Programmatic activation
  // lets a test model auto-lock while a different screen/file read is active.
  await page.evaluate(() => document.getElementById('btn-lock').click());
  await page.locator('#screen-lock').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('lock-go').disabled);
}
async function readState(page) {
  return page.evaluate(async passcode => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('kokuban-cam');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const get = (store, key) => new Promise((resolve, reject) => {
      const request = database.transaction(store).objectStore(store).get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const [vault, box] = await Promise.all([get('meta', 'vault'), get('kv', 'state')]);
    database.close();
    const { openVault, decryptJson } = await import('./crypto.js');
    const { key, dekRaw } = await openVault(vault, passcode);
    dekRaw.fill(0);
    return { state: box ? await decryptJson(key, box, 'kv:state') : {}, encryptedKeys: Object.keys(box || {}).sort() };
  }, PASSCODE);
}
async function waitForState(page, predicate, message = 'expected encrypted state') {
  const deadline = Date.now() + 10000;
  let value;
  do {
    value = await readState(page);
    if (predicate(value.state)) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(message + ': ' + JSON.stringify(value.state));
}
async function screenshot(page, selector, name) {
  const path = join(artifacts, name + '.png');
  await page.locator(selector).screenshot({ path });
  console.log(`SCREENSHOT ${name}: ${path}`);
}
async function injectQuotaFailure(page) {
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    window.__quotaFailures = 1;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'kv' && key === 'state' && window.__quotaFailures > 0) {
        window.__quotaFailures--;
        throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      }
      return original.apply(this, arguments);
    };
  });
}
async function delayNextStateEncryption(page) {
  await page.evaluate(() => {
    const original = crypto.subtle.encrypt.bind(crypto.subtle);
    let once = true;
    crypto.subtle.encrypt = async function (algorithm, key, bytes) {
      if (once && algorithm.additionalData && new TextDecoder().decode(algorithm.additionalData) === 'kv:state') {
        once = false;
        window.__stateEncryptionWaiting = true;
        await new Promise(resolve => { window.__releaseStateEncryption = resolve; });
      }
      return original(algorithm, key, bytes);
    };
  });
}
async function lockDuringNextStatePut(page, fail = false) {
  await page.evaluate(fail => {
    const original = IDBObjectStore.prototype.put;
    let once = true;
    IDBObjectStore.prototype.put = function (value, key) {
      if (once && this.name === 'kv' && key === 'state') {
        once = false;
        window.__lockAtStatePut = true;
        if (fail) {
          document.getElementById('btn-lock').click();
          throw new DOMException('Synthetic quota failure during lock', 'QuotaExceededError');
        }
        const request = original.apply(this, arguments);
        document.getElementById('btn-lock').click();
        return request;
      }
      return original.apply(this, arguments);
    };
  }, fail);
}

test('Excel confirmation, A-002/room templates, encrypted reload, camera selection and photo', { timeout: 90000 }, async t => {
  const { page, authRequests } = await harness(t);
  await page.locator('#btn-templates').click();
  await page.locator('#tpl-new').click();
  await page.locator('#tpl-name').fill('既存テンプレート');
  await page.locator('#tpl-save').click();
  await page.locator('#tpl-library').waitFor({ state: 'visible' });
  const before = (await readState(page)).state;
  assert.equal(before.presets.length, 1);
  await openMaster(page);
  await chooseFile(page);
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  assert.match(await page.locator('#master-candidate-summary').innerText(), /工事名 1件.*施工状況 3件.*場所 3件/);
  assert.equal((await readState(page)).state.master == null, true, 'File selection is only a preview until confirmation');
  await screenshot(page, '#master-candidate', 'master-import-preview');
  await page.locator('#master-commit').click();
  await page.locator('#master-candidate').waitFor({ state: 'hidden' });
  await compose(page);
  assert.equal(await page.locator('#master-code').innerText(), 'A-002');
  await page.locator('#master-company').fill('試験施工会社');
  await page.locator('#master-notes').fill('合成データによる動作確認');
  assert.equal(await page.locator('#master-save').isEnabled(), true);
  assert.equal(await page.locator('#master-board-preview').evaluate(canvas => canvas.width > 0 && canvas.height > 0), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, '375px viewport has no page overflow');
  await screenshot(page, '#master-form', 'master-board-composer');
  await screenshot(page, '#master-board-preview', 'master-board-preview');
  await page.locator('#master-save').click();
  await page.locator('#tpl-library').waitFor({ state: 'visible' });
  const saved = await readState(page);
  assert.deepEqual(saved.encryptedKeys, ['ct', 'iv']);
  assert.equal(saved.state.master.projects[0].id, 'TEST001');
  assert.deepEqual(saved.state.board, before.board, 'Registering a template leaves the camera board unchanged');
  assert.deepEqual(saved.state.presets[0], before.presets[0], 'Existing template is preserved');
  const masterPreset = saved.state.presets.find(preset => preset.name === '機械室 施工前');
  assert.equal(masterPreset.v, 2);
  const fields = Object.fromEntries(masterPreset.fields.map(field => [field.id, field]));
  assert.equal(fields.kouji.value, '試験工事');
  assert.equal(fields.basho.value, '機械室');
  assert.equal(fields.youso.value, 'A-002');
  assert.equal(fields.youso.label, '要素');
  assert.equal(fields.youso.type, 'text');
  assert.equal(fields.youso.show, true);
  await screenshot(page, '#screen-templates', 'master-saved-template');

  await openMaster(page);
  await compose(page, { name: '既存テンプレート' });
  await page.locator('#master-save').click();
  await page.locator('#master-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#master-error').innerText(), /同じ名前/);
  assert.deepEqual((await readState(page)).state, saved.state, 'Duplicate template names do not overwrite or add a template');
  await compose(page, { location: '000', status: 'B', room: 'A131110', name: '部屋 施工中' });
  assert.equal(await page.locator('#master-code').innerText(), 'B-000-A131110');
  await page.locator('#master-save').click();
  await page.locator('#tpl-library').waitFor({ state: 'visible' });
  assert.equal((await readState(page)).state.presets.length, 3);
  await page.locator('#tpl-back').click();
  await page.locator('#preset-bar').getByRole('button', { name: '機械室 施工前', exact: true }).click();
  assert.equal(await page.locator('#quick-value').inputValue(), 'A-002');
  await waitForState(page, state => state.activePreset === masterPreset.id);
  await page.waitForFunction(() => { const video = document.getElementById('video'); return video.videoWidth > 0 && video.readyState >= 2; });
  await page.locator('#shutter').click();
  await page.waitForFunction(() => document.getElementById('photo-count').textContent === '1');
  await lock(page);
  assert.equal(await page.locator('#master-current').innerText(), '');
  assert.equal(await page.locator('#master-name').inputValue(), '');
  await unlock(page);
  assert.equal(await page.locator('#quick-value').inputValue(), 'A-002');
  assert.equal(await page.locator('#photo-count').innerText(), '1');
  await page.reload();
  await unlock(page);
  await openMaster(page);
  assert.match(await page.locator('#master-current').innerText(), /project_master\.xlsx/);
  assert.equal(await page.locator('#master-project option').count(), 2);
  const reloaded = (await readState(page)).state;
  assert.equal(reloaded.presets.length, 3);
  assert.equal(reloaded.master.id, saved.state.master.id);
  assert.deepEqual(authRequests, ['/auth/v1/token', '/rest/v1/rpc/kokuban_check_device'], 'Import and template creation add no network calls');
});

test('Invalid import and cancellation retain saved master and existing templates', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await importMaster(page);
  const before = (await readState(page)).state;
  await chooseFile(page, Buffer.from('not a workbook'), 'broken.xlsx');
  await page.locator('#master-error').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#master-candidate').isVisible(), false);
  assert.deepEqual((await readState(page)).state, before);
  const sheets = structuredClone(DEFAULT_MASTER_SHEETS);
  sheets['工事名マスター'][1][0] = '別の試験工事';
  await chooseFile(page, await buildMasterFixture({ sheets }), 'other.xlsx');
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  await page.locator('#master-cancel').click();
  assert.deepEqual((await readState(page)).state, before);
  await lock(page);
  await unlock(page);
  await openMaster(page);
  assert.equal(await page.locator('#master-project option').nth(1).textContent(), '試験工事（TEST001）');
});

test('Quota failures report an error and never install the master or template draft', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await importMaster(page);
  const before = (await readState(page)).state;
  const sheets = structuredClone(DEFAULT_MASTER_SHEETS);
  sheets['工事名マスター'][1][0] = '保存失敗の工事';
  await chooseFile(page, await buildMasterFixture({ sheets }), 'quota.xlsx');
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  await injectQuotaFailure(page);
  await page.locator('#master-commit').click();
  await page.locator('#master-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#master-error').innerText(), /空き容量/);
  assert.match(await page.locator('#master-message').innerText(), /切り替えていません/);
  assert.deepEqual((await readState(page)).state, before);
  assert.equal(await page.locator('#master-project option').nth(1).textContent(), '試験工事（TEST001）');
  await page.locator('#master-cancel').click();
  await compose(page, { name: '保存してはいけない下書き' });
  await injectQuotaFailure(page);
  await page.locator('#master-save').click();
  await page.locator('#master-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#master-message').innerText(), /追加していません/);
  assert.equal(await page.locator('#screen-master').isVisible(), true);
  assert.deepEqual((await readState(page)).state, before);
  await lock(page);
  await unlock(page);
  assert.deepEqual((await readState(page)).state, before);
});

test('Lock while Excel is reading discards the late parse result', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await importMaster(page);
  const before = (await readState(page)).state;
  await page.evaluate(() => {
    const original = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = async function () {
      const value = await original.call(this);
      if (this.name === 'delayed.xlsx') {
        window.__fileReadWaiting = true;
        await new Promise(resolve => { window.__releaseFileRead = resolve; });
      }
      return value;
    };
  });
  await chooseFile(page, workbook, 'delayed.xlsx');
  await page.waitForFunction(() => window.__fileReadWaiting);
  await lock(page);
  await page.evaluate(() => window.__releaseFileRead());
  await page.waitForFunction(() => document.getElementById('screen-master').getAttribute('aria-busy') === 'false');
  assert.equal(await page.locator('#master-candidate').isVisible(), false);
  assert.equal(await page.locator('#master-candidate-summary').innerText(), '');
  assert.equal(await page.locator('#master-error').innerText(), '');
  await unlock(page);
  await openMaster(page);
  assert.deepEqual((await readState(page)).state, before);
  assert.equal(await page.locator('#master-candidate').isVisible(), false);
});

test('Lock during encryption discards the pending master before its storage commit', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await chooseFile(page);
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  await delayNextStateEncryption(page);
  await page.locator('#master-commit').click();
  await page.waitForFunction(() => window.__stateEncryptionWaiting);
  await page.evaluate(() => document.getElementById('btn-lock').click());
  await page.locator('#screen-lock').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#lock-go').isDisabled(), true, 'Unlock is held until the in-flight commit settles');
  assert.equal(await page.locator('#master-candidate-summary').innerText(), '', 'Plaintext preview is erased immediately');
  await page.evaluate(() => window.__releaseStateEncryption());
  await page.waitForFunction(() => !document.getElementById('lock-go').disabled);
  await unlock(page);
  const state = (await readState(page)).state;
  assert.equal(state.master, null);
  assert.equal(state.presets.length, 0);
  await openMaster(page);
  assert.match(await page.locator('#master-current').innerText(), /まだ工事マスターを取り込んでいません/);
  assert.equal(await page.locator('#master-error').innerText(), '');
});

test('Lock after the storage transaction starts retains the successful master commit', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await chooseFile(page);
  await page.locator('#master-candidate').waitFor({ state: 'visible' });
  await lockDuringNextStatePut(page);
  await page.locator('#master-commit').click();
  await page.waitForFunction(() => window.__lockAtStatePut);
  await page.locator('#screen-lock').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('lock-go').disabled);
  assert.equal(await page.locator('#master-candidate-summary').innerText(), '');
  await unlock(page);
  assert.equal((await readState(page)).state.master.projects[0].id, 'TEST001');
  await openMaster(page);
  assert.match(await page.locator('#master-current').innerText(), /project_master\.xlsx/);
});

test('A failed write racing with lock leaves the previous encrypted snapshot intact', { timeout: 45000 }, async t => {
  const { page } = await harness(t);
  await openMaster(page);
  await importMaster(page);
  const before = (await readState(page)).state;
  await compose(page, { name: 'ロック競合の未保存下書き' });
  await lockDuringNextStatePut(page, true);
  await page.locator('#master-save').click();
  await page.waitForFunction(() => window.__lockAtStatePut);
  await page.locator('#screen-lock').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('lock-go').disabled);
  assert.equal(await page.locator('#master-error').innerText(), '');
  await unlock(page);
  assert.deepEqual((await readState(page)).state, before);
  await openMaster(page);
  assert.equal(await page.locator('#master-name').inputValue(), '');
});

test('Service worker caches the Excel modules and supports offline reload and template creation', { timeout: 60000 }, async t => {
  const { page, context, authRequests } = await harness(t, { serviceWorkers: 'allow' });
  await openMaster(page);
  await importMaster(page);
  await compose(page, { name: 'オンライン登録' });
  await page.locator('#master-save').click();
  await page.locator('#tpl-library').waitFor({ state: 'visible' });
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  const cached = await page.evaluate(async () => {
    const files = ['master-ui.js', 'master-xlsx.js', 'vendor/jszip.min.js'];
    return Promise.all(files.map(async file => ({ file, present: !!await caches.match(new URL(file, location.href).href) })));
  });
  assert.deepEqual(cached, [
    { file: 'master-ui.js', present: true },
    { file: 'master-xlsx.js', present: true },
    { file: 'vendor/jszip.min.js', present: true },
  ], 'The new module dependency chain must be available from the application cache');
  await context.setOffline(true);
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await unlock(page);
  await openMaster(page);
  assert.match(await page.locator('#master-current').innerText(), /project_master\.xlsx/);
  await compose(page, { location: '001', status: 'C', name: 'オフライン登録' });
  assert.equal(await page.locator('#master-code').innerText(), 'C-001');
  await page.locator('#master-save').click();
  await page.locator('#tpl-library').waitFor({ state: 'visible' });
  assert.deepEqual(await page.locator('#tpl-items .template-name').allTextContents(), ['オンライン登録', 'オフライン登録']);
  await page.locator('#tpl-back').click();
  await page.locator('#preset-bar').getByRole('button', { name: 'オフライン登録', exact: true }).click();
  assert.equal(await page.locator('#quick-value').inputValue(), 'C-001');
  await lock(page);
  await unlock(page);
  assert.equal(await page.locator('#quick-value').inputValue(), 'C-001');
  assert.deepEqual(authRequests, ['/auth/v1/token', '/rest/v1/rpc/kokuban_check_device'], 'A current approved lease allows offline use without an authorization request');
});

test('An old cached HTML shell can initialize the new app and open the camera', { timeout: 30000 }, async t => {
  // Model a v2.2 shell that dynamically receives new app.js during a SW update.
  // Real authentication and vault setup remain the same as every other test.
  const { page } = await harness(t, { legacyShell: true });
  assert.equal(await page.locator('#screen-master').count(), 0);
  assert.equal(await page.locator('#tpl-master').count(), 0);
  // The wrapper has only fixed-position screens and therefore no layout height.
  // Check the authentication gate's DOM state and the actual camera's visibility.
  assert.equal(await page.locator('#workspace').evaluate(element => element.hidden), false);
  assert.equal(await page.locator('#account-gate').isVisible(), false);
  assert.equal(await page.locator('#screen-camera').isVisible(), true);
});

test('Camera controls fit the safe area and the preview stays aligned after rotation', { timeout: 60000 }, async t => {
  const { page, context } = await harness(t, { cameraOptions: true });
  await page.locator('#zoom').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('video').readyState >= 2);
  const device = await context.newCDPSession(page);
  const layouts = [
    { width: 375, height: 667, top: 20 },
    { width: 667, height: 375 },
    { width: 390, height: 844, top: 47, bottom: 34 },
    { width: 844, height: 390, left: 47, right: 47, bottom: 21 },
    { width: 568, height: 280, bottom: 21 },
    { width: 320, height: 568 },
  ];
  for (const { width, height, top = 0, bottom = 0, left = 0, right = 0 } of layouts) {
    await page.setViewportSize({ width, height });
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom, left, right } });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const rect = selector => page.locator(selector).evaluate(el => el.getBoundingClientRect().toJSON());
    const [stage, frame, shutter, zoom] = await Promise.all(['#stage', '#frame', '#shutter', '#zoom'].map(rect));
    const label = width + '×' + height;
    if ((width === 375 && height === 667) || (width === 667 && height === 375)) {
      await screenshot(page, '#screen-camera', 'camera-layout-' + width + 'x' + height);
      console.log(label + ': shutter center x=' + (shutter.x + shutter.width / 2) + ', zoom clearance=' + (height - bottom - zoom.bottom));
    }
    assert.ok(Math.abs(frame.width * 3 / 4 - frame.height) < 1, label + ': preview aspect ratio');
    assert.ok(Math.abs(frame.x + frame.width / 2 - stage.x - stage.width / 2) < 1, label + ': preview centered horizontally');
    assert.ok(Math.abs(frame.y + frame.height / 2 - stage.y - stage.height / 2) < 1, label + ': preview centered vertically');
    if (width < height) {
      assert.ok(Math.abs(shutter.x + shutter.width / 2 - width / 2) < 1, label + ': shutter centered');
    }
    assert.ok(zoom.bottom <= height - bottom && zoom.right <= width - right, label + ': entire zoom control visible');
    const controls = page.locator('#screen-camera button:visible, #screen-camera input:visible');
    for (const control of await controls.all()) {
      const { id, box, hit } = await control.evaluate(el => {
        const box = el.getBoundingClientRect();
        const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { id: el.id, box: box.toJSON(), hit: el.contains(center) };
      });
      assert.ok(box.left >= left && box.right <= width - right && box.top >= top && box.bottom <= height - bottom, label + ': ' + id + ' inside safe area');
      assert.ok(hit, label + ': ' + id + ' can be tapped');
      assert.ok(box.right <= stage.left || box.left >= stage.right || box.bottom <= stage.top || box.top >= stage.bottom, label + ': ' + id + ' clear of preview');
    }
  }
  await page.locator('#shutter').tap();
  await page.waitForFunction(() => document.getElementById('photo-count').textContent === '1');
});
