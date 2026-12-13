import test from 'node:test';
import assert from 'node:assert/strict';
import { openWithPassword } from '../crypto.js';
import { readZip } from '../zip.js';
import { eventually, harness } from './helpers-app-harness.mjs';

// Drives the production app.js (see helpers-app-harness.mjs for what is simulated).
// The iOS share sheet and Box pages are not opened: navigator.share and
// window.open are recorded. Real Box uploads and iOS "Save to Files" are NOT tested.
const EXPECTED = {
  技術部: ['髙崎宰', '小路千万貴'],
  技術1課: ['田中正臣', '鈴木秀幸', '西塔賢太', '内村洋輔', '橋本敏一', '早坂絵里奈', '西野拓徒',
    '石川彩恵香', '斎藤巧真', '大谷祐樹', '靏見健太郎', '事務員さん', 'その他'],
  技術2課: ['平塚将一郎', '高瀬英一郎', '実方映夫', '昆野隼也', '山内陸大', '小池実希', '斎藤拓真',
    '上田晴月', '槙葵', '事務員さん', 'その他'],
};
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
};

async function prepared(t) {
  const app = await harness(t);
  await app.setup();
  await app.lock();
  const now = Date.now();
  await app.putPhoto('p-a', now - 120e3);
  await app.putPhoto('p-b', now - 60e3);
  await app.unlock();
  const buttons = () => [...app.el('modal-buttons').querySelectorAll('button')].map(button => button.textContent);
  const press = label => {
    const button = [...app.el('modal-buttons').querySelectorAll('button')].find(item => item.textContent === label);
    assert.ok(button, `button ${label} in ${JSON.stringify(buttons())}`);
    button.click();
  };
  const modalReady = async title => {
    await eventually(() => app.visible('modal') && app.el('modal-title').textContent === title,
      `modal "${title}" did not open (now: ${app.el('modal-title').textContent})`);
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  async function exportAll() {
    await app.openGallery();
    app.el('gal-day').value = 'all';
    app.event('gal-day', 'change');
    app.el('gal-select').click();
    app.el('gal-all').click();
    assert.equal(app.el('gal-selcount').textContent, '2枚選択');
    app.el('gal-export').click();
    await modalReady('2枚を書き出し');
  }
  async function saver(value) {
    await modalReady('保存者名');
    const field = app.el('modal-body').querySelector('input');
    const prefilled = field.value;
    field.value = value;
    press('次へ');
    return prefilled;
  }
  return { ...app, buttons, press, modalReady, exportAll, saver };
}

test('destination table has the 26 Box file request links grouped by department', async t => {
  const app = await harness(t);
  const table = app.module.companyExportDestinations;
  assert.deepEqual(table.map(item => item.group), Object.keys(EXPECTED));
  for (const item of table) assert.deepEqual(item.people.map(person => person.name), EXPECTED[item.group]);
  const urls = table.flatMap(item => item.people.map(person => person.url));
  assert.equal(urls.length, 26);
  assert.equal(new Set(urls).size, 26, 'Every person has a different link');
  for (const url of urls) assert.match(url, /^https:\/\/nihonsetsubi\.ent\.box\.com\/f\/[0-9a-f]{32}$/);
});

test('export offers only the three company destinations; contractor submission opens the chosen Box page', async t => {
  const app = await prepared(t);
  await app.exportAll();
  assert.deepEqual(app.buttons(), ['元請会社へ提出', '会社BOXに保存', '会社OneDriveに保存', 'キャンセル']);
  app.press('元請会社へ提出');
  await app.modalReady('元請会社へ提出：部署');
  assert.deepEqual(app.buttons(), ['技術部', '技術1課', '技術2課', 'キャンセル']);
  app.press('技術2課');
  await app.modalReady('元請会社へ提出：技術2課');
  app.press('‹ 部署を選び直す');
  await app.modalReady('元請会社へ提出：部署');
  app.press('技術1課');
  await app.modalReady('元請会社へ提出：技術1課');
  assert.deepEqual(app.buttons(), [...EXPECTED.技術1課, '‹ 部署を選び直す', 'キャンセル']);
  app.press('田中正臣');
  assert.equal(await app.saver(' 山田 太郎/ '), '', 'No saver name before the first export');

  await app.modalReady('元請会社へ提出');
  const name = `山田太郎_${today()}.zip`;
  assert.match(app.el('modal-body').textContent, new RegExp(name));
  assert.match(app.el('modal-body').textContent, /提出先: 技術1課 田中正臣/);
  assert.deepEqual(app.buttons(), ['① ZIPを保存', '② Boxの提出ページを開く', '閉じる']);
  app.press('② Boxの提出ページを開く');
  assert.deepEqual(app.opened, [['https://nihonsetsubi.ent.box.com/f/f99cb79f29aa438f813b4e68401ecb72', '_blank', 'noopener,noreferrer']]);
  assert.equal(app.visible('modal'), true, 'The dialog stays open for the other step');
  app.press('① ZIPを保存');
  await eventually(() => app.shared.length === 1, 'The ZIP was not passed to the share sheet');
  const file = app.shared[0];
  assert.equal(file.name, name);
  assert.equal(file.type, 'application/zip');
  const entries = readZip(new Uint8Array(await file.arrayBuffer())).map(entry => entry.name).sort();
  assert.deepEqual(entries, ['p-a.jpg', 'p-b.jpg', '写真台帳.csv']);
  app.press('閉じる');
  await eventually(() => !app.visible('modal'), 'The dialog did not close');
});

test('company Box and OneDrive saves share the same ZIP; the saver name is remembered and can be cancelled', async t => {
  const app = await prepared(t);
  await app.exportAll();
  app.press('会社BOXに保存');
  await app.saver('佐藤');
  await app.modalReady('会社BOXに保存');
  assert.match(app.el('modal-body').textContent, /場所に「Box」を選んで/);
  assert.deepEqual(app.buttons(), ['ZIPを保存', '閉じる'], 'No Box file request page for this destination');
  app.press('ZIPを保存');
  await eventually(() => app.shared.length === 1, 'Box save did not open the share sheet');
  assert.equal(app.shared[0].name, `佐藤_${today()}.zip`);
  app.press('閉じる');

  app.el('gal-export').click();
  await app.modalReady('2枚を書き出し');
  app.press('会社OneDriveに保存');
  assert.equal(await app.saver('鈴木'), '佐藤', 'The previous saver name is offered');
  await app.modalReady('会社OneDriveに保存');
  assert.match(app.el('modal-body').textContent, /場所に「OneDrive」を選んで/);
  app.press('ZIPを保存');
  await eventually(() => app.shared.length === 2, 'OneDrive save did not open the share sheet');
  assert.equal(app.shared[1].name, `鈴木_${today()}.zip`);
  app.press('閉じる');

  app.el('gal-export').click();
  await app.modalReady('2枚を書き出し');
  app.press('会社BOXに保存');
  await app.modalReady('保存者名');
  app.press('キャンセル');
  await eventually(() => !app.visible('modal'), 'Cancel did not close the dialog');
  assert.equal(app.shared.length, 2, 'Cancelling makes no ZIP');
  assert.deepEqual(app.opened, []);
});

test('encrypted backup uses the fixed password without asking, and restore still requires it', async t => {
  const app = await prepared(t);
  app.el('btn-settings').click();
  await eventually(() => app.visible('screen-settings'), 'Settings did not open');
  app.el('st-backup-all').click();
  await app.modalReady('バックアップの準備ができました');
  assert.equal(app.el('modal-body').querySelector('input'), null, 'No password prompt');
  app.el('modal-buttons').querySelector('button').click();
  await eventually(() => app.shared.length === 1, 'Backup was not passed to the share sheet');
  const backup = app.shared[0];
  assert.match(backup.name, /\.kbk$/);
  const bytes = new Uint8Array(await backup.arrayBuffer());
  await assert.rejects(openWithPassword(bytes, 'wrong-password'), 'A different password cannot open it');
  const names = readZip(await openWithPassword(bytes, 'Pass010936')).map(entry => entry.name).sort();
  assert.deepEqual(names, ['app.json', 'photos/p-a.jpg', 'photos/p-a.json', 'photos/p-b.jpg', 'photos/p-b.json']);
  await eventually(() => !app.visible('modal'), 'Backup dialog did not close');

  async function restore(password) {
    Object.defineProperty(app.el('st-restore'), 'files', { configurable: true, value: [backup] });
    app.event('st-restore', 'change');
    await app.modalReady('バックアップから復元');
    const field = app.el('modal-body').querySelector('input');
    assert.equal(field.type, 'password', 'Restore asks for the password');
    field.value = password;
    app.press('復元');
  }
  await restore('wrong-password');
  await app.modalReady('復元できません');
  app.press('OK');
  await restore('Pass010936');
  await app.modalReady('復元しました');
  assert.match(app.el('modal-body').textContent, /既にあるため省略 2枚/);
});
