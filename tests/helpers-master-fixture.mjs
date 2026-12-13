// Synthetic, non-customer OOXML fixtures. The bundled offline ZIP reader is also
// used to create test workbooks; the import/parser itself runs in a browser.
await import('../vendor/jszip.min.js');
const JSZip = globalThis.JSZip;

export const DEFAULT_MASTER_SHEETS = {
  '工事名マスター': [
    ['工事名', '工事名ID', '工事名別名', '使用可否', '備考'],
    ['試験工事', 'TEST001', '試験', 1, '合成テストデータ']
  ],
  '要素コードマスター': [
    ['要素コード', '施工状況', '使用可否', '備考'],
    ['A', '施工前', 1, ''], ['B', '施工中', 1, ''], ['C', '施工後', 1, '']
  ],
  '工事場所コードマスター': [
    ['工事場所コード', '工事場所名', '種別', '使用可否', '備考'],
    ['000', '部屋番号', 'ROOM', 1, ''],
    ['001', 'ポンプ室', 'MASTER', 1, ''],
    ['002', '機械室', 'MASTER', 1, '']
  ]
};

const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const escapeXml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
function columnName(index) {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

/**
 * Build a minimal normal .xlsx without writing files.
 * sheets: full sheet-name -> row-array map (defaults to the three masters above).
 * sharedStrings: store string cells in sharedStrings.xml instead of inlineStr.
 * mutateZip: async (zip) => void, applied after all normal parts are present.
 * Cell types are preserved; {formula: '1+1', value: 2} emits a cached formula.
 */
export async function buildMasterFixture({ sheets = DEFAULT_MASTER_SHEETS, sharedStrings = false, mutateZip, compression = 'DEFLATE' } = {}) {
  const zip = new JSZip();
  const sheetEntries = Object.entries(sheets);
  const shared = [], sharedIndex = new Map();
  let stringCount = 0;
  const stringCell = (reference, value) => {
    const text = String(value);
    if (!sharedStrings) return `<c r="${reference}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
    if (!sharedIndex.has(text)) { sharedIndex.set(text, shared.length); shared.push(text); }
    stringCount++;
    return `<c r="${reference}" t="s"><v>${sharedIndex.get(text)}</v></c>`;
  };
  const cellXml = (value, reference) => {
    if (value === null || value === undefined) return `<c r="${reference}"/>`;
    if (typeof value === 'number') return `<c r="${reference}" t="n"><v>${value}</v></c>`;
    if (typeof value === 'boolean') return `<c r="${reference}" t="b"><v>${value ? 1 : 0}</v></c>`;
    if (typeof value === 'object' && 'formula' in value) return `<c r="${reference}"><f>${escapeXml(value.formula)}</f><v>${escapeXml(value.value ?? '')}</v></c>`;
    return stringCell(reference, value);
  };
  for (const [index, [, rows]] of sheetEntries.entries()) {
    const body = rows.map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cellXml(value, `${columnName(c)}${r + 1}`)).join('')}</row>`).join('');
    zip.file(`xl/worksheets/sheet${index + 1}.xml`, `${XML}<worksheet xmlns="${NS}"><sheetData>${body}</sheetData></worksheet>`);
  }
  const sheetTags = sheetEntries.map(([name], index) => `<sheet name="${escapeXml(name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join('');
  zip.file('xl/workbook.xml', `${XML}<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets>${sheetTags}</sheets></workbook>`);
  let relationshipTags = sheetEntries.map((_, index) => `<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join('');
  let overrides = sheetEntries.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  if (sharedStrings) {
    zip.file('xl/sharedStrings.xml', `${XML}<sst xmlns="${NS}" count="${stringCount}" uniqueCount="${shared.length}">${shared.map(text => `<si><t xml:space="preserve">${escapeXml(text)}</t></si>`).join('')}</sst>`);
    relationshipTags += `<Relationship Id="shared" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/>`;
    overrides += '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>';
  }
  zip.file('xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationshipTags}</Relationships>`);
  zip.file('_rels/.rels', `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="root" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  zip.file('[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`);
  if (mutateZip) await mutateZip(zip);
  return zip.generateAsync({ type: 'nodebuffer', compression, compressionOptions: { level: 6 } });
}
