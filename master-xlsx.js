// PhotoSort の工事マスター専用読取。元の Excel は変更・送信しない。
// ZIP は同梱 JSZip、XML はブラウザー標準 API で処理する。
import './vendor/jszip.min.js';

const LIMIT = Object.freeze({
  file: 5 * 1024 * 1024,
  entries: 512,
  part: 8 * 1024 * 1024,
  expanded: 32 * 1024 * 1024,
  rows: 10001,
  cols: 128,
  strings: 100000,
  cell: 4096,
});
const XML_NS = new Set([
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const SHEETS = [
  { name: '工事名マスター', required: ['工事名', '工事名ID', '使用可否'], optional: ['工事名別名', '備考'] },
  { name: '要素コードマスター', required: ['要素コード', '施工状況', '使用可否'], optional: ['備考'] },
  { name: '工事場所コードマスター', required: ['工事場所コード', '工事場所名', '種別', '使用可否'], optional: ['備考'] },
];
const BAD_FILENAME = /[\\/:*?"<>|\u0000-\u001f\u007f]/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const ROOM = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const elements = node => Array.from(node.childNodes || []).filter(el => el.nodeType === 1);
const child = (node, name) => elements(node).filter(el => el.localName === name);
const first = (node, name) => child(node, name)[0];

function fail(message) { throw new Error(message); }
function at(sheet, row, message) { fail(`「${sheet}」${row}行目：${message}`); }
function scalar(value) { return typeof value === 'string' ? value.trim() : ''; }
function length(value) { return Array.from(value).length; }
function saneName(value) {
  return !!value && value.length <= LIMIT.cell && !BAD_FILENAME.test(value) && !/[. ]$/.test(value);
}

// ZIP の宣言サイズだけを信用せず、展開する前に構造と上限を確認する。
function inspectZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22 || view.getUint32(0, true) !== 0x04034b50) {
    fail('Excel の .xlsx ファイルを選んでください。パスワード付き・旧形式の .xls は読み込めません。');
  }
  let end = -1;
  for (let p = bytes.length - 22; p >= Math.max(0, bytes.length - 65557); p--) {
    if (view.getUint32(p, true) === 0x06054b50 && p + 22 + view.getUint16(p + 20, true) === bytes.length) {
      end = p; break;
    }
  }
  if (end < 0) fail('Excel ファイルが途中で切れているか、壊れています。PCで保存し直してください。');
  const count = view.getUint16(end + 10, true);
  const centralSize = view.getUint32(end + 12, true);
  const central = view.getUint32(end + 16, true);
  if (view.getUint16(end + 4, true) || view.getUint16(end + 6, true) || view.getUint16(end + 8, true) !== count || count === 65535 || centralSize === 0xffffffff || central === 0xffffffff) {
    fail('この圧縮形式の Excel は読み込めません。PCのExcelで通常の .xlsx として保存し直してください。');
  }
  if (!count || count > LIMIT.entries || central + centralSize !== end) fail('Excel の内部構造が不正、または大きすぎます。');
  const entries = new Map();
  const ranges = [];
  let pos = central, total = 0;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let index = 0; index < count; index++) {
    if (pos + 46 > end || view.getUint32(pos, true) !== 0x02014b50) fail('Excel の内部ファイル一覧が壊れています。');
    const flags = view.getUint16(pos + 8, true), method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true), compressed = view.getUint32(pos + 20, true), size = view.getUint32(pos + 24, true);
    const nlen = view.getUint16(pos + 28, true), xlen = view.getUint16(pos + 30, true), clen = view.getUint16(pos + 32, true);
    const disk = view.getUint16(pos + 34, true), offset = view.getUint32(pos + 42, true);
    if (pos + 46 + nlen + xlen + clen > end) fail('Excel の内部ファイル一覧が途中で切れています。');
    let name;
    try { name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nlen)); }
    catch { fail('Excel の内部ファイル名を読み取れません。PCで保存し直してください。'); }
    if (!name || name.startsWith('/') || /[\\:\u0000-\u001f\u007f]/.test(name) || name.split('/').some((s, i, parts) => s === '..' || s === '.' || (!s && i < parts.length - 1))) fail('Excel に不正な内部ファイル名があります。');
    if (entries.has(name)) fail('Excel の内部ファイル名が重複しています。');
    if (flags & 1 || flags & 64 || disk || ![0, 8].includes(method)) fail('暗号化・特殊圧縮された Excel は読み込めません。通常の .xlsx として保存してください。');
    if (size > LIMIT.part || (total += size) > LIMIT.expanded || compressed > bytes.length) fail('Excel の展開後の内容が大きすぎます。工事マスターだけのファイルを選んでください。');
    if (offset + 30 > central || view.getUint32(offset, true) !== 0x04034b50) fail('Excel の内部ファイルが壊れています。');
    const localFlags = view.getUint16(offset + 6, true), localMethod = view.getUint16(offset + 8, true);
    const localNlen = view.getUint16(offset + 26, true), localXlen = view.getUint16(offset + 28, true);
    const start = offset + 30 + localNlen + localXlen;
    if (start + compressed > central || flags !== localFlags || method !== localMethod || localNlen !== nlen) fail('Excel の内部ファイル情報が一致しません。');
    for (let i = 0; i < nlen; i++) if (bytes[offset + 30 + i] !== bytes[pos + 46 + i]) fail('Excel の内部ファイル名が一致しません。');
    if (!(flags & 8) && (view.getUint32(offset + 14, true) !== crc || view.getUint32(offset + 18, true) !== compressed || view.getUint32(offset + 22, true) !== size)) fail('Excel の内部ファイルサイズが一致しません。');
    entries.set(name, { size, crc });
    ranges.push([offset, start + compressed]);
    pos += 46 + nlen + xlen + clen;
  }
  if (pos !== end) fail('Excel の内部ファイル一覧が不正です。');
  ranges.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < ranges.length; i++) if (ranges[i][0] < ranges[i - 1][1]) fail('Excel の内部ファイルが重なっています。');
  if (Array.from(entries.keys()).some(name => /(?:^|\/)vbaProject\.bin$/i.test(name))) fail('マクロを含むファイルは読み込めません。マクロなしの .xlsx を選んでください。');
  return entries;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

// JSZip の async() の全量蓄積前に、実際に出てきたバイト数でも打ち切る。
async function readPart(zip, entries, name) {
  const info = entries.get(name), entry = zip.file(name);
  if (!info || !entry) fail(`Excel の必要な内部ファイル「${name}」がありません。`);
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0, crc = 0xffffffff, stopped = false;
    const stream = entry.internalStream('uint8array');
    const stop = error => {
      if (stopped) return;
      stopped = true;
      stream.pause();
      parts.length = 0;
      reject(error);
    };
    stream.on('data', chunk => {
      if (stopped) return;
      size += chunk.length;
      if (size > info.size || size > LIMIT.part) return stop(new Error('Excel の展開サイズが不正、または大きすぎます。'));
      for (const b of chunk) crc = CRC_TABLE[(crc ^ b) & 255] ^ (crc >>> 8);
      parts.push(chunk);
    });
    stream.on('error', () => stop(new Error('Excel の内部データが壊れています。PCで保存し直してください。')));
    stream.on('end', () => {
      if (stopped) return;
      if (size !== info.size || ((crc ^ 0xffffffff) >>> 0) !== info.crc) return stop(new Error('Excel の内部データが破損しています。PCで保存し直してください。'));
      stopped = true;
      const result = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) { result.set(part, offset); offset += part.length; }
      resolve(result);
    });
    stream.resume();
  });
}

function parseXml(bytes, part) {
  let source;
  try {
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    source = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch { fail(`Excel の「${part}」の文字コードが不正です。`); }
  if (/<!DOCTYPE|<!ENTITY/i.test(source)) fail('外部定義を含む Excel は読み込めません。');
  let doc;
  try { doc = new DOMParser().parseFromString(source, 'application/xml'); }
  catch { fail(`Excel の「${part}」が壊れています。`); }
  if (!doc.documentElement || doc.getElementsByTagName('parsererror').length || doc.documentElement.localName === 'parsererror') fail(`Excel の「${part}」が壊れています。`);
  return doc.documentElement;
}

function resolvePart(base, target) {
  if (!target || /[\\:#?\u0000-\u001f]/.test(target) || target.startsWith('//')) fail('Excel に不正なファイル参照があります。');
  let decoded;
  try { decoded = decodeURIComponent(target); } catch { fail('Excel のファイル参照を読み取れません。'); }
  if (/[\\:#?\u0000-\u001f]/.test(decoded) || decoded.startsWith('//')) fail('Excel に不正なファイル参照があります。');
  const parts = decoded.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const part of decoded.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) fail('Excel に範囲外のファイル参照があります。'); parts.pop(); }
    else parts.push(part);
  }
  if (!parts.length) fail('Excel のファイル参照が空です。');
  return parts.join('/');
}

function relationships(xml, base) {
  if (xml.localName !== 'Relationships') fail('Excel の関連ファイル情報が不正です。');
  const result = new Map();
  for (const rel of child(xml, 'Relationship')) {
    const id = rel.getAttribute('Id'), type = rel.getAttribute('Type'), target = rel.getAttribute('Target');
    if (!id || !type || result.has(id)) fail('Excel の関連ファイル情報が重複、または不足しています。');
    if ((rel.getAttribute('TargetMode') || '').toLowerCase() === 'external') fail('外部ファイル参照を含む Excel は読み込めません。値だけの .xlsx として保存してください。');
    result.set(id, { type, target: resolvePart(base, target) });
  }
  return result;
}

function textRuns(node) {
  if (!node) return '';
  // Excel が付加する振り仮名 rPh はセル本文に混ぜない。
  const text = elements(node).map(el => el.localName === 't' ? el.textContent : el.localName === 'r' ? child(el, 't').map(t => t.textContent).join('') : '').join('');
  if (text.length > LIMIT.cell) fail(`Excel に${LIMIT.cell}文字を超えるセルがあります。内容を短くしてください。`);
  return text.replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function dateNumberFormats(styles) {
  if (styles.localName !== 'styleSheet' || !XML_NS.has(styles.namespaceURI)) fail('Excel の書式情報が壊れています。');
  const custom = new Map();
  for (const format of child(first(styles, 'numFmts') || {}, 'numFmt')) {
    const id = format.getAttribute('numFmtId'), code = format.getAttribute('formatCode');
    if (!/^\d+$/.test(id || '') || code == null || custom.has(Number(id))) fail('Excel の数値書式情報が不正です。');
    custom.set(Number(id), code);
  }
  const xfs = child(first(styles, 'cellXfs') || {}, 'xf');
  if (!xfs.length || xfs.length > 10000 || custom.size > 10000) fail('Excel のセル書式情報が不正、または多すぎます。');
  return xfs.map(xf => {
    const raw = xf.getAttribute('numFmtId') || '0';
    if (!/^\d+$/.test(raw)) fail('Excel の数値書式番号が不正です。');
    const id = Number(raw);
    // OOXML built-in date/time formats, including East Asian locale formats.
    if (id >= 14 && id <= 22 || id >= 27 && id <= 36 || id >= 45 && id <= 47 || id >= 50 && id <= 58) return true;
    const code = custom.get(id);
    if (!code) return false;
    // Quoted/escaped literals, colors, conditions, locale codes are not date tokens.
    const tokens = code.replace(/"(?:[^"]|"")*"/g, '').replace(/\\.|_.|\*./g, '').replace(/\[([^\]]*)\]/g, (_, part) => /^[hms]+$/i.test(part) ? part : '');
    return /[ymdhs]/i.test(tokens) || /(?:^|[^a-z])g+e*(?=[^a-z]|$)/i.test(tokens);
  });
}

function getCell(cell, strings, sheet, row, dateStyles) {
  if (first(cell, 'f')) at(sheet, row, '数式は使えません。コピーして「値として貼り付け」てから保存してください。');
  const type = cell.getAttribute('t') || 'n';
  const val = first(cell, 'v')?.textContent ?? '';
  let value;
  if (type === 'inlineStr') value = textRuns(first(cell, 'is'));
  else if (type === 's') {
    if (!/^\d+$/.test(val) || !Number.isSafeInteger(Number(val)) || Number(val) >= strings.length) at(sheet, row, '文字列の参照が壊れています。');
    value = strings[Number(val)];
  } else if (type === 'n') {
    if (!val) value = '';
    else {
      const style = cell.getAttribute('s') || '0';
      if (!/^\d+$/.test(style) || Number(style) >= dateStyles.length) at(sheet, row, 'セルの書式参照が壊れています。');
      if (dateStyles[Number(style)]) at(sheet, row, '日付・時刻のセルは使えません。コードや名称を文字列として入力してください。');
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(val) || !Number.isFinite(Number(val))) at(sheet, row, '数値を読み取れません。');
      if (Number.isInteger(Number(val)) && !Number.isSafeInteger(Number(val))) at(sheet, row, '桁数が大きい番号は、文字列として入力してください。');
      value = String(Number(val));
    }
  } else if (type === 'str') value = val;
  else if (!val && !first(cell, 'is')) value = '';
  else at(sheet, row, '日付・真偽値・エラー値は使えません。文字または数値を入力してください。');
  if (value.length > LIMIT.cell) at(sheet, row, `セルの内容が${LIMIT.cell}文字を超えています。`);
  return { value, numeric: type === 'n' && value !== '' };
}

function readRows(xml, strings, spec, dateStyles) {
  if (xml.localName !== 'worksheet' || !XML_NS.has(xml.namespaceURI)) fail(`「${spec.name}」を通常のワークシートとして読み取れません。`);
  const data = first(xml, 'sheetData');
  if (!data) fail(`「${spec.name}」にデータがありません。`);
  const rows = new Map();
  let sequentialRow = 0, cellsSeen = 0;
  for (const node of child(data, 'row')) {
    const rawRow = node.getAttribute('r');
    const row = rawRow ? Number(rawRow) : sequentialRow + 1;
    if (!Number.isInteger(row) || row < 1 || row > LIMIT.rows || rows.has(row)) fail(`「${spec.name}」の行番号が不正、重複、または${LIMIT.rows}行を超えています。`);
    sequentialRow = row;
    const cells = new Map();
    let previousCol = 0;
    for (const cell of child(node, 'c')) {
      if (++cellsSeen > LIMIT.rows * 16) fail(`「${spec.name}」のセル数が大きすぎます。`);
      let col = previousCol + 1;
      const ref = cell.getAttribute('r');
      if (ref) {
        const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(ref);
        if (!match || Number(match[2]) !== row) at(spec.name, row, 'セルの位置が不正です。');
        col = Array.from(match[1]).reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
      }
      if (col > LIMIT.cols || cells.has(col)) at(spec.name, row, '列が多すぎるか、セルが重複しています。');
      previousCol = col;
      cells.set(col, getCell(cell, strings, spec.name, row, dateStyles));
    }
    rows.set(row, cells);
  }
  const headers = new Map();
  for (const [col, cell] of rows.get(1) || []) {
    const name = scalar(cell.value);
    if (!name) continue;
    if (headers.has(name)) at(spec.name, 1, `列名「${name}」が重複しています。`);
    headers.set(name, col);
  }
  for (const name of spec.required) if (!headers.has(name)) at(spec.name, 1, `列「${name}」がありません。元の列名を使用してください。`);
  const known = [...spec.required, ...spec.optional].filter(name => headers.has(name));
  const result = [];
  for (const [row, cells] of Array.from(rows).sort((a, b) => a[0] - b[0])) {
    if (row === 1) continue;
    const values = Object.fromEntries(known.map(name => [name, cells.get(headers.get(name)) || { value: '', numeric: false }]));
    if (known.every(name => scalar(values[name].value) === '')) continue;
    for (const name of spec.required) if (!scalar(values[name].value)) at(spec.name, row, `「${name}」を入力してください。`);
    for (const name of spec.required) if (CONTROL.test(scalar(values[name].value))) at(spec.name, row, `「${name}」に改行や制御文字は使えません。`);
    const enabled = scalar(values['使用可否'].value);
    if (!['0', '1'].includes(enabled)) at(spec.name, row, '「使用可否」は1（使用）または0（無効）にしてください。');
    result.push({ row, values, enabled: enabled === '1' });
  }
  return result;
}

function validateTables(tables) {
  const projects = [], statuses = [], locations = [];
  const projectIds = new Set(), statusCodes = new Set(), locationCodes = new Set();
  let disabled = 0, reserved = false;
  for (const item of tables[0]) {
    const name = scalar(item.values['工事名'].value), id = scalar(item.values['工事名ID'].value), alias = scalar(item.values['工事名別名']?.value || '');
    if (!saneName(id)) at(SHEETS[0].name, item.row, '「工事名ID」にファイル名で使えない文字、末尾のピリオド・空白は使えません。');
    if (CONTROL.test(name) || CONTROL.test(alias)) at(SHEETS[0].name, item.row, '工事名・別名に改行や制御文字は使えません。');
    // Windows の保存先では大文字小文字だけの違いも同じ ID になる。
    const key = id.toUpperCase();
    if (projectIds.has(key)) at(SHEETS[0].name, item.row, `工事名ID「${id}」が重複しています。`);
    projectIds.add(key);
    if (item.enabled) projects.push({ id, name, alias }); else disabled++;
  }
  for (const item of tables[1]) {
    const code = scalar(item.values['要素コード'].value), name = scalar(item.values['施工状況'].value);
    if (!/^[A-F]$/.test(code)) at(SHEETS[1].name, item.row, '「要素コード」は半角英大文字A～Fにしてください。');
    if (!saneName(name) || length(name) > 6) at(SHEETS[1].name, item.row, '「施工状況」はファイル名に使える1～6文字にしてください。');
    if (statusCodes.has(code)) at(SHEETS[1].name, item.row, `要素コード「${code}」が重複しています。`);
    statusCodes.add(code);
    if (item.enabled) statuses.push({ code, name }); else disabled++;
  }
  for (const item of tables[2]) {
    const cell = item.values['工事場所コード'];
    let code = scalar(cell.value);
    if (cell.numeric && /^\d{1,3}$/.test(code)) code = code.padStart(3, '0');
    const name = scalar(item.values['工事場所名'].value), kind = scalar(item.values['種別'].value);
    if (!/^\d{3}$/.test(code)) at(SHEETS[2].name, item.row, '「工事場所コード」は000～999の3桁にしてください。');
    if (locationCodes.has(code)) at(SHEETS[2].name, item.row, `工事場所コード「${code}」が重複しています。`);
    locationCodes.add(code);
    if (code === '000') {
      if (name !== '部屋番号' || kind !== 'ROOM' || !item.enabled) at(SHEETS[2].name, item.row, '予約行は「000 / 部屋番号 / ROOM / 1」のままにしてください。');
      reserved = true;
    } else if (kind !== 'MASTER') at(SHEETS[2].name, item.row, '000以外の「種別」はMASTERにしてください。');
    if (!saneName(name) || length(name) > 10) at(SHEETS[2].name, item.row, '「工事場所名」はファイル名に使える1～10文字にしてください。');
    if (item.enabled) locations.push({ code, name, kind }); else disabled++;
  }
  if (!reserved) fail('「工事場所コードマスター」に予約行「000 / 部屋番号 / ROOM / 1」がありません。');
  if (!projects.length) fail('「工事名マスター」に使用可否が1の工事を1件以上登録してください。');
  if (!statuses.length) fail('「要素コードマスター」に使用可否が1の施工状況を1件以上登録してください。');
  return { projects, statuses, locations, counts: { projects: projects.length, statuses: statuses.length, locations: locations.length, disabled }, warnings: [] };
}

/** 選択された通常の .xlsx を読み取り、検証済みの有効な候補だけを返す。 */
export async function parseProjectMaster(file) {
  if (!file || typeof file.arrayBuffer !== 'function' || !/\.xlsx$/i.test(file.name || '')) fail('project_master.xlsx など、拡張子が .xlsx の工事マスターを選んでください。');
  if (!Number.isFinite(file.size) || file.size < 22 || file.size > LIMIT.file) fail('Excel は空でない5MB以下の .xlsx ファイルを選んでください。');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size || bytes.length > LIMIT.file) fail('Excel のファイルサイズを確認できません。もう一度ファイルを選んでください。');
  const entries = inspectZip(bytes);
  let zip;
  try { zip = await globalThis.JSZip.loadAsync(bytes, { checkCRC32: false, createFolders: false }); }
  catch { fail('Excel の圧縮データを読み取れません。パスワードを外し、PCで .xlsx として保存し直してください。'); }
  for (const entry of Object.values(zip.files)) {
    if (!entries.has(entry.name) || entry.unsafeOriginalName && entry.unsafeOriginalName !== entry.name) fail('Excel に不正な内部ファイル参照があります。');
  }
  const xml = async name => parseXml(await readPart(zip, entries, name), name);
  const contentTypes = await xml('[Content_Types].xml');
  if (contentTypes.localName !== 'Types') fail('通常の .xlsx ファイルではありません。');
  const rootRels = relationships(await xml('_rels/.rels'), '');
  const documents = Array.from(rootRels.values()).filter(rel => rel.type.endsWith('/officeDocument'));
  if (documents.length !== 1) fail('Excel のブック情報を特定できません。');
  const workbookName = documents[0].target;
  const workbook = await xml(workbookName);
  if (workbook.localName !== 'workbook' || !XML_NS.has(workbook.namespaceURI)) fail('通常の Excel ワークブックではありません。');
  const contentType = child(contentTypes, 'Override').find(el => resolvePart('', el.getAttribute('PartName')) === workbookName)?.getAttribute('ContentType');
  if (contentType !== 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml') fail('マクロなしの通常の .xlsx として保存してください。');
  const split = workbookName.lastIndexOf('/');
  const relName = (split >= 0 ? workbookName.slice(0, split + 1) : '') + '_rels/' + workbookName.slice(split + 1) + '.rels';
  const rels = relationships(await xml(relName), workbookName);
  const styleRels = Array.from(rels.values()).filter(rel => rel.type.endsWith('/styles'));
  if (styleRels.length > 1) fail('Excel のセル書式情報が重複しています。');
  const dateStyles = styleRels.length ? dateNumberFormats(await xml(styleRels[0].target)) : [false];
  const sharedRels = Array.from(rels.values()).filter(rel => rel.type.endsWith('/sharedStrings'));
  if (sharedRels.length > 1) fail('Excel の共通文字列情報が重複しています。');
  let strings = [];
  if (sharedRels.length) {
    const shared = await xml(sharedRels[0].target);
    if (shared.localName !== 'sst' || !XML_NS.has(shared.namespaceURI)) fail('Excel の共通文字列情報が壊れています。');
    const nodes = child(shared, 'si');
    if (nodes.length > LIMIT.strings) fail('Excel の文字列数が多すぎます。');
    strings = nodes.map(textRuns);
  }
  const sheets = new Map();
  for (const node of child(first(workbook, 'sheets') || {}, 'sheet')) {
    const name = node.getAttribute('name');
    if (!name || sheets.has(name)) fail('Excel のシート名が不足、または重複しています。');
    const rid = Array.from(node.attributes).find(attr => attr.localName === 'id')?.value;
    const rel = rels.get(rid);
    sheets.set(name, rel);
  }
  const tables = [];
  const targets = new Set();
  for (const spec of SHEETS) {
    const rel = sheets.get(spec.name);
    if (!rel || !rel.type.endsWith('/worksheet')) fail(`シート「${spec.name}」がありません。PhotoSortの工事マスターを選んでください。`);
    if (targets.has(rel.target)) fail('Excel のマスターシートが同じ内部ファイルを参照しています。');
    targets.add(rel.target);
    tables.push(readRows(await xml(rel.target), strings, spec, dateStyles));
  }
  const parsed = validateTables(tables);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return {
    v: 1,
    id: Array.from(digest, b => b.toString(16).padStart(2, '0')).join(''),
    fileName: file.name.slice(0, 255),
    importedAt: new Date().toISOString(),
    ...parsed,
  };
}

/** テンプレート用の要素コード。登録場所は A-002、部屋番号は A-000-101。 */
export function makeElementCode(statusCode, locationCode, room = '') {
  if (typeof statusCode !== 'string' || !/^[A-F]$/.test(statusCode)) fail('施工状況を選んでください。');
  if (typeof locationCode !== 'string' || !/^\d{3}$/.test(locationCode)) fail('工事場所を選んでください。');
  if (locationCode !== '000') return `${statusCode}-${locationCode}`;
  const value = scalar(room);
  if (!value || value.length > 10 || !ROOM.test(value)) fail('部屋番号は半角英大文字・数字・ハイフンで1～10文字にしてください。先頭・末尾・連続したハイフンは使えません。');
  return `${statusCode}-000-${value}`;
}

/** 古い写真庫には master がない。存在する場合だけ、安全に再利用できる形か確認する。 */
export function validateStoredMaster(value) {
  if (!value || value.v !== 1 || typeof value.id !== 'string' || !/^[0-9a-f]{64}$/.test(value.id) || typeof value.fileName !== 'string' || value.fileName.length > 255 || typeof value.importedAt !== 'string' || value.importedAt.length > 64 || !Number.isFinite(Date.parse(value.importedAt))) return false;
  if (!Array.isArray(value.projects) || !value.projects.length || value.projects.length > LIMIT.rows - 1 || !Array.isArray(value.statuses) || !value.statuses.length || value.statuses.length > 6 || !Array.isArray(value.locations) || !value.locations.length || value.locations.length > 1000) return false;
  const ids = new Set(), codes = new Set(), places = new Set();
  for (const project of value.projects) {
    if (!project || typeof project.id !== 'string' || !saneName(project.id) || typeof project.name !== 'string' || !project.name.trim() || project.name.length > LIMIT.cell || CONTROL.test(project.name) || typeof project.alias !== 'string' || project.alias.length > LIMIT.cell || CONTROL.test(project.alias) || ids.has(project.id.toUpperCase())) return false;
    ids.add(project.id.toUpperCase());
  }
  for (const status of value.statuses) {
    if (!status || typeof status.code !== 'string' || !/^[A-F]$/.test(status.code) || typeof status.name !== 'string' || !saneName(status.name) || length(status.name) > 6 || codes.has(status.code)) return false;
    codes.add(status.code);
  }
  let reserved = false;
  for (const location of value.locations) {
    if (!location || typeof location.code !== 'string' || !/^\d{3}$/.test(location.code) || typeof location.name !== 'string' || !saneName(location.name) || length(location.name) > 10 || places.has(location.code)) return false;
    if (location.code === '000') {
      if (location.kind !== 'ROOM' || location.name !== '部屋番号') return false;
      reserved = true;
    } else if (location.kind !== 'MASTER') return false;
    places.add(location.code);
  }
  return reserved;
}
