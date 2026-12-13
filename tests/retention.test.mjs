import test from 'node:test';
import assert from 'node:assert/strict';
import { sealWithPassword, sha256Hex } from '../crypto.js';
import { ZipWriter } from '../zip.js';
import { DAY, eventually, harness } from './helpers-app-harness.mjs';

// Drives the production app.js (see helpers-app-harness.mjs for what is simulated).
test('unlock deletes photos older than 14 days and keeps newer photos', async t => {
  const app = await harness(t);
  await app.setup();
  await app.lock();
  const now = Date.now();
  await app.setRetention({ v: 1, days: 14, since: now - 60 * DAY });
  await app.putPhoto('p-old', now - 15 * DAY);
  await app.putPhoto('p-edge', now - 14 * DAY - 60e3);
  await app.putPhoto('p-new', now - 12.5 * DAY);
  await app.putPhoto('p-soon', now - 13.5 * DAY);
  await app.unlock();

  assert.deepEqual(await app.stored('p-old'), [false, false, false], 'Expired photo, thumbnail and image are deleted');
  assert.deepEqual(await app.stored('p-edge'), [false, false, false], 'A photo just past 14 days is deleted');
  assert.deepEqual(await app.stored('p-new'), [true, true, true], 'A photo younger than 14 days is kept');
  assert.deepEqual(await app.stored('p-soon'), [true, true, true], 'A photo younger than 14 days is kept');
  assert.equal(app.el('photo-count').textContent, '2');
  assert.match(app.el('toast').textContent, /撮影から14日を過ぎた写真2枚を自動削除しました/);
  assert.ok(await app.read('meta', 'vault'), 'The vault itself is not deleted');
  assert.ok(await app.read('kv', 'state'), 'Templates and settings are not deleted');

  await app.openGallery();
  assert.equal(app.el('gal-count').textContent, '2枚');
  assert.match(app.el('gal-retention').textContent, /撮影から14日たった写真は、この端末から自動で削除されます/);
  assert.match(app.el('gal-retention').textContent, /3日以内に削除される写真 2枚/);
  const badges = [...app.el('gal-grid').querySelectorAll('.tile .expiry-badge')].map(badge => badge.textContent);
  assert.deepEqual(badges, ['あと2日', 'あと12時間'], 'Newest first: 1.5 days and 12 hours left');
  app.el('gal-grid').querySelector('.tile').click();
  await eventually(() => app.visible('screen-viewer') && /自動削除予定/.test(app.el('vw-info').textContent),
    'Viewer did not show the scheduled deletion time');
});

test('photos stored before the update get 14 days from the first run, then are deleted while the app is open', async t => {
  const app = await harness(t);
  await app.setup();
  await app.lock();
  await app.setRetention(undefined); // as before this version: no retention record yet
  const start = Date.now();
  await app.putPhoto('p-legacy', start - 40 * DAY);
  await app.unlock();

  assert.deepEqual(await app.stored('p-legacy'), [true, true, true], 'An update does not delete older photos at once');
  const record = await app.read('meta', 'retention');
  assert.equal(record.v, 1);
  assert.equal(record.days, 14);
  assert.ok(record.since >= start && record.since <= Date.now(), 'The rule starts at the first run of this version');
  assert.doesNotMatch(app.el('toast').textContent, /自動削除/);

  await app.openGallery();
  assert.equal(app.el('gal-count').textContent, '1枚');
  assert.equal(app.el('gal-grid').querySelector('.expiry-badge'), null, 'Not due within 3 days yet');

  app.advance(14 * DAY + 60e3);
  app.setHidden(true);
  app.setHidden(false);
  await eventually(async () => (await app.keys('photos')).length === 0, 'The periodic check did not delete the photo');
  await eventually(() => app.el('gal-count').textContent === '0枚' && app.visible('gal-empty'),
    'The open gallery was not refreshed after deletion');
  assert.equal(app.el('photo-count').textContent, '0');
  assert.equal(app.visible('screen-gallery'), true, 'The vault stays unlocked');
});

test('restoring a backup skips photos whose 14 days have passed', async t => {
  const app = await harness(t);
  await app.setup();
  const now = Date.now();
  const zip = new ZipWriter();
  zip.add('app.json', JSON.stringify({ v: 1, app: 'KokubanCam', presets: [], board: null }));
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  const meta = { ...app.photoMeta('p-backup-old', now - 20 * DAY, jpeg), hash: await sha256Hex(jpeg) };
  zip.add('photos/p-backup-old.jpg', jpeg);
  zip.add('photos/p-backup-old.json', JSON.stringify(meta));
  const sealed = await sealWithPassword(new Uint8Array(await zip.toBlob().arrayBuffer()), 'BackupPassword1');
  const file = new File([await sealed.arrayBuffer()], 'old.kbk', { type: 'application/octet-stream' });
  Object.defineProperty(app.el('st-restore'), 'files', { configurable: true, value: [file] });
  app.event('st-restore', 'change');
  await eventually(() => app.visible('modal') && app.el('modal-body').querySelector('input'), 'Password prompt did not open');
  app.el('modal-body').querySelector('input').value = 'BackupPassword1';
  app.el('modal-buttons').querySelector('button').click();
  await eventually(() => app.visible('modal') && app.el('modal-title').textContent === '復元しました',
    'Restore did not finish: ' + app.el('modal-body').textContent, 20000);
  assert.match(app.el('modal-body').textContent, /追加 0枚/);
  assert.match(app.el('modal-body').textContent, /撮影から14日を過ぎたため除外 1枚/);
  assert.deepEqual(await app.stored('p-backup-old'), [false, false, false]);
});
