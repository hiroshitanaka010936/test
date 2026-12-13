import { parseProjectMaster, makeElementCode } from './master-xlsx.js';

// The master is a local, encrypted snapshot. This screen never watches files or
// contacts a server. All names read from Excel are rendered with textContent.
export function initMasterUI(host) {
  const byId = (id) => document.getElementById(id);
  const screen = byId('screen-master');
  const form = byId('master-form');
  const controls = byId('master-controls');
  const fileInput = byId('master-file');
  let session = null;
  let epoch = 0;
  let candidate = null;
  let busy = false;
  let dirty = false;
  let manualName = false;
  let draft = null;

  function text(id, value) { byId(id).textContent = value; }
  function valid(key = session, version = epoch) {
    return !!key && key === session && key === host.session() && version === epoch;
  }
  function error(message = '') {
    text('master-error', message);
    byId('master-error').hidden = !message;
    if (message && !screen.hidden) byId('master-error').scrollIntoView({ block: 'nearest' });
  }
  function working(value, message = '') {
    busy = value;
    controls.disabled = value;
    byId('master-back').disabled = value;
    screen.setAttribute('aria-busy', String(value));
    if (message) text('master-message', message);
  }
  function dateText(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString('ja-JP') : '';
  }
  function fillSelect(id, values, key, label) {
    const select = byId(id);
    select.replaceChildren(new Option('選んでください', ''));
    for (const item of values) select.add(new Option(label(item), item[key]));
  }
  function describeMaster(master) {
    return `工事名 ${master.projects.length}件 ／ 施工状況 ${master.statuses.length}件 ／ 場所 ${master.locations.length}件（部屋番号を含む）`;
  }
  function currentMaster() {
    const master = host.getMaster();
    const current = byId('master-current');
    current.replaceChildren();
    if (!master) {
      const p = document.createElement('p');
      p.textContent = host.masterLoadIssue()
        ? '保存済みマスターを読み込めませんでした。元のExcelをもう一度取り込んでください。写真とテンプレートは引き続き使えます。'
        : 'まだ工事マスターを取り込んでいません。';
      current.append(p);
      form.hidden = true;
      return;
    }
    for (const line of [master.fileName, describeMaster(master), `取り込み日時：${dateText(master.importedAt)}`]) {
      const p = document.createElement('p');
      p.textContent = line;
      current.append(p);
    }
    form.hidden = false;
    fillSelect('master-project', master.projects, 'id', (p) => `${p.name}（${p.id}）`);
    fillSelect('master-status', master.statuses, 'code', (p) => `${p.name}（${p.code}）`);
    fillSelect('master-location', master.locations, 'code', (p) => p.code === '000' ? '部屋番号を入力（000）' : `${p.name}（${p.code}）`);
    const missing = !master.projects.length || !master.statuses.length || !master.locations.length;
    if (missing) error('使用できる工事名・施工状況・工事場所がそろっていません。Excelの「使用可否」を確認してください。');
    update();
  }
  function makeDraft(requireAll = false) {
    const master = host.getMaster();
    if (!master) return null;
    const project = master.projects.find((p) => p.id === byId('master-project').value);
    const status = master.statuses.find((p) => p.code === byId('master-status').value);
    const location = master.locations.find((p) => p.code === byId('master-location').value);
    const room = byId('master-room').value.trim();
    if (requireAll && (!project || !status || !location)) throw new Error('工事名・施工状況・工事場所を選んでください。');
    let code = '';
    if (status && location && (location.code !== '000' || room)) code = makeElementCode(status.code, location.code, room);
    if (requireAll && !code) throw new Error('部屋番号を入力してください。');
    const place = location?.code === '000' ? (room ? `${room}号室` : '') : location?.name || '';
    const board = host.defaultBoard();
    const values = {
      kouji: project?.name || '',
      basho: place,
      youso: code,
      bikou: byId('master-notes').value,
      company: byId('master-company').value.trim(),
    };
    for (const field of board.fields) if (Object.hasOwn(values, field.id)) field.value = values[field.id];
    const name = byId('master-name').value.trim();
    if (requireAll && !name) throw new Error('テンプレート名を入力してください。');
    return {
      name, board, complete: !!(project && status && location && code),
      suggestedName: project && status && place ? `${project.name} ${place} ${status.name}` : '',
      masterSource: { id: master.id, fileName: master.fileName, importedAt: master.importedAt, projectId: project?.id || '', elementCode: code },
    };
  }
  function update() {
    const isRoom = byId('master-location').value === '000';
    byId('master-room-field').hidden = !isRoom;
    byId('master-room').required = isRoom;
    byId('master-room').disabled = !isRoom;
    try {
      draft = makeDraft();
      if (!draft) return;
      if (!manualName) {
        byId('master-name').value = draft.suggestedName;
        draft.name = draft.suggestedName;
      }
      text('master-code', draft.masterSource.elementCode || '選択すると表示されます');
      text('master-room-error', '');
      byId('master-save').disabled = !draft.complete || !draft.name.trim();
      host.preview(byId('master-board-preview'), draft.board);
    } catch (e) {
      draft = null;
      text('master-code', '部屋番号を確認してください');
      text('master-room-error', e.message);
      byId('master-save').disabled = true;
      byId('master-board-preview').width = 0;
    }
  }
  function addPreviewList(container, title, items, label) {
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = `${title}（${items.length}件）`;
    const list = document.createElement('ul');
    list.className = 'master-data-list';
    for (const item of items) {
      const li = document.createElement('li');
      li.textContent = label(item);
      list.append(li);
    }
    details.append(summary, list);
    container.append(details);
  }
  function previewCandidate(master) {
    // Do not compose from the previous master while reviewing a replacement.
    form.hidden = true;
    text('master-candidate-name', master.fileName);
    text('master-candidate-summary', describeMaster(master));
    const contents = byId('master-candidate-data');
    contents.replaceChildren();
    addPreviewList(contents, '工事名', master.projects, (p) => `${p.id}：${p.name}${p.alias ? ` ／ 別名：${p.alias}` : ''}`);
    addPreviewList(contents, '施工状況', master.statuses, (p) => `${p.code}：${p.name}`);
    addPreviewList(contents, '工事場所', master.locations, (p) => `${p.code}：${p.name}`);
    const warnings = byId('master-candidate-warnings');
    warnings.replaceChildren();
    if (master.counts?.disabled) {
      const p = document.createElement('p');
      p.textContent = `「使用可否」が0の${master.counts.disabled}行は、選択候補に追加しません。`;
      warnings.append(p);
    }
    for (const warning of master.warnings || []) {
      const p = document.createElement('p');
      p.textContent = warning;
      warnings.append(p);
    }
    byId('master-candidate').hidden = false;
    byId('master-commit').textContent = host.getMaster() ? 'このマスターに切り替える' : 'このマスターを保存';
    text('master-message', 'まだ保存していません。読み取った内容を確認してください。');
  }
  function clearCandidate() {
    candidate = null;
    form.hidden = !host.getMaster();
    byId('master-candidate').hidden = true;
    text('master-candidate-name', '');
    text('master-candidate-summary', '');
    byId('master-candidate-data').replaceChildren();
    byId('master-candidate-warnings').replaceChildren();
  }
  function reset() {
    epoch++;
    session = null;
    clearCandidate();
    draft = null;
    dirty = manualName = false;
    form.reset();
    form.hidden = true;
    fileInput.value = '';
    for (const id of ['master-project', 'master-status', 'master-location']) byId(id).replaceChildren();
    byId('master-current').replaceChildren();
    byId('master-board-preview').width = 0;
    text('master-code', '選択すると表示されます');
    text('master-message', '');
    text('master-room-error', '');
    error();
    working(false);
  }
  function open() {
    const key = host.session();
    if (!key) return;
    reset();
    session = key;
    host.openScreen();
    currentMaster();
    screen.scrollTop = 0;
    requestAnimationFrame(() => { if (valid()) update(); });
  }
  byId('tpl-master').addEventListener('click', open);
  byId('master-back').addEventListener('click', async () => {
    if (busy || !valid()) return;
    const key = session, version = epoch;
    if (dirty && !await host.confirmDiscard()) return;
    if (!valid(key, version)) return;
    reset();
    host.showLibrary();
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file || busy || !valid()) return;
    const key = session, version = ++epoch;
    clearCandidate();
    error();
    working(true, 'Excelを読み取っています…');
    try {
      const master = await parseProjectMaster(file);
      if (!valid(key, version)) return;
      candidate = master;
      dirty = true;
      previewCandidate(master);
    } catch (e) {
      if (!valid(key, version)) return;
      text('master-message', 'マスターは変更していません。');
      error(e.message || 'Excelを読み取れませんでした。');
    } finally {
      if (valid(key, version)) working(false);
    }
  });
  byId('master-cancel').addEventListener('click', () => {
    if (busy || !valid()) return;
    clearCandidate();
    text('master-message', '取り込みを取り消しました。');
    dirty = !!draft?.name;
  });
  byId('master-commit').addEventListener('click', async () => {
    if (busy || !candidate || !valid()) return;
    const key = session, version = epoch, selected = candidate;
    error();
    working(true, 'マスターをこの端末に保存しています…');
    try {
      await host.saveMaster(selected, key);
      if (!valid(key, version)) return;
      clearCandidate();
      form.reset();
      dirty = manualName = false;
      currentMaster();
      text('master-message', '保存しました。下の候補を選んで黒板を作成できます。');
    } catch (e) {
      if (!valid(key, version)) return;
      text('master-message', 'マスターは切り替えていません。');
      error(e.name === 'QuotaExceededError' ? '端末の空き容量が足りません。容量を確保して、もう一度保存してください。' : e.message || '端末への保存に失敗しました。もう一度お試しください。');
    } finally {
      if (valid(key, version)) working(false);
    }
  });
  for (const id of ['master-project', 'master-status', 'master-location', 'master-room', 'master-company', 'master-notes', 'master-name']) {
    byId(id).addEventListener(['master-project', 'master-status', 'master-location'].includes(id) ? 'change' : 'input', () => {
      if (!valid() || busy) return;
      if (id === 'master-name') manualName = true;
      dirty = true;
      error();
      update();
    });
  }
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy || !valid()) return;
    const key = session, version = epoch;
    error();
    try {
      const value = makeDraft(true);
      if (!value) return;
      working(true, 'テンプレートを保存しています…');
      await host.savePreset(value, key);
      if (!valid(key, version)) return;
      reset();
      host.showLibrary();
      host.toast('テンプレートを保存しました。カメラ画面で名前を選んで使えます。');
    } catch (e) {
      if (!valid(key, version)) return;
      text('master-message', 'テンプレートは追加していません。');
      error(e.name === 'QuotaExceededError' ? '端末の空き容量が足りません。容量を確保して、もう一度保存してください。' : e.message || 'テンプレートを保存できませんでした。');
    } finally {
      if (valid(key, version)) working(false);
    }
  });
  window.addEventListener('resize', () => { if (valid() && !screen.hidden) update(); });
  return { open, reset };
}
