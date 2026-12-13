import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, access } from 'node:fs/promises';
import { chromium } from 'playwright';
import { buildMasterFixture, DEFAULT_MASTER_SHEETS } from './helpers-master-fixture.mjs';

const ROOT = new URL('../', import.meta.url);
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const sheets = () => structuredClone(DEFAULT_MASTER_SHEETS);
const fixture = options => buildMasterFixture(options);
const editXml = async (zip, name, edit) => zip.file(name, edit(await zip.file(name).async('string')));

// Mutate ZIP metadata without inflating anything; exercises the import boundary
// with false sizes/CRC, including the case where all declarations agree.
function zipRecords(bytes) {
  const records = [];
  let p = bytes.readUInt32LE(bytes.length - 6);
  const end = bytes.length - 22;
  while (p < end) {
    assert.equal(bytes.readUInt32LE(p), 0x02014b50);
    const nameLength = bytes.readUInt16LE(p + 28);
    records.push({
      central: p,
      local: bytes.readUInt32LE(p + 42),
      name: bytes.subarray(p + 46, p + 46 + nameLength).toString('utf8')
    });
    p += 46 + nameLength + bytes.readUInt16LE(p + 30) + bytes.readUInt16LE(p + 32);
  }
  return records;
}

async function startBrowser() {
  const server = createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/') { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>Master parser test</title>'); return; }
      if (!['/master-xlsx.js', '/vendor/jszip.min.js'].includes(pathname)) { res.writeHead(404).end(); return; }
      res.setHeader('Content-Type', 'text/javascript');
      res.end(await readFile(new URL(pathname.slice(1), ROOT)));
    } catch { res.writeHead(500).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    let executablePath = process.env.KOKUBAN_BROWSER_EXECUTABLE;
    if (!executablePath) {
      try { await access('/usr/bin/chromium'); executablePath = '/usr/bin/chromium'; } catch { /* Use Playwright's installed browser. */ }
    }
    browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    return {
      run: payload => page.evaluate(async input => {
        const api = await import('/master-xlsx.js');
        if (input.operation === 'parse') {
          const file = new File([new Uint8Array(input.bytes)], input.name || 'project_master.xlsx');
          return api.parseProjectMaster(file);
        }
        return api[input.operation](...input.args);
      }, payload),
      close: async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); }
    };
  } catch (error) {
    if (browser) await browser.close();
    await new Promise(resolve => server.close(resolve));
    throw error;
  }
}

// Explicit alternative for locked-down build runners. It validates parsing and
// validation semantics with xmldom, and is not an iPhone/browser acceptance test.
async function startNodeDom() {
  const { DOMParser } = await import(process.env.KOKUBAN_DOM_MODULE || '@xmldom/xmldom');
  globalThis.DOMParser = class extends DOMParser {
    constructor() {
      super({ onError: (level, message) => { if (level !== 'warning') throw new Error(message); } });
    }
  };
  const api = await import('../master-xlsx.js');
  return {
    run: async input => input.operation === 'parse'
      ? api.parseProjectMaster(new File([new Uint8Array(input.bytes)], input.name || 'project_master.xlsx'))
      : api[input.operation](...input.args),
    close: async () => {}
  };
}

const runtime = process.env.KOKUBAN_TEST_DOM === 'node' ? await startNodeDom() : await startBrowser();
const parse = (bytes, name) => runtime.run({ operation: 'parse', bytes: Array.from(bytes), name });
const reject = async (bytes, pattern, name) => assert.rejects(() => parse(bytes, name), pattern);
let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`ok ${passed + failed} - ${name}`); }
  catch (error) { failed++; console.error(`not ok ${passed + failed} - ${name}\n${error.stack}`); }
}

try {
  await test('reads inline strings and preserves literal codes', async () => {
    const master = await parse(await fixture());
    assert.deepEqual(master.projects, [{ id: 'TEST001', name: '試験工事', alias: '試験' }]);
    assert.deepEqual(master.statuses.map(x => x.code), ['A', 'B', 'C']);
    assert.deepEqual(master.locations.map(x => x.code), ['000', '001', '002']);
    assert.deepEqual(master.counts, { projects: 1, statuses: 3, locations: 3, disabled: 0 });
    assert.match(master.id, /^[0-9a-f]{64}$/);
    assert.equal(await runtime.run({ operation: 'validateStoredMaster', args: [master] }), true);
  });

  await test('shared rich text excludes phonetic annotations and preserves escaped text', async () => {
    const master = await parse(await fixture({ sharedStrings: true, mutateZip: async zip => {
      await editXml(zip, 'xl/sharedStrings.xml', xml => xml
        .replace('<t xml:space="preserve">試験工事</t>', '<r><t>試験</t></r><r><t>工事</t></r><rPh sb="0" eb="2"><t>シケン</t></rPh>')
        .replace('<t xml:space="preserve">TEST001</t>', '<t>P_x005F_x0041_</t>'));
    } }));
    assert.equal(master.projects[0].name, '試験工事');
    assert.equal(master.projects[0].id, 'P_x0041_');
  });

  await test('numeric locations are padded; numeric flags and renamed files work', async () => {
    const input = sheets();
    input['工事場所コードマスター'][1][0] = 0;
    input['工事場所コードマスター'][2][0] = 1;
    input['工事場所コードマスター'][3][0] = 23;
    const master = await parse(await fixture({ sheets: input }), '現場用マスター.XLSX');
    assert.deepEqual(master.locations.map(x => x.code), ['000', '001', '023']);
  });

  await test('column order may change and optional alias/remarks may be absent', async () => {
    const input = sheets();
    input['工事名マスター'] = [['使用可否', '工事名ID', '工事名'], [1, 'P002', '別工事']];
    input['要素コードマスター'] = [['施工状況', '使用可否', '要素コード'], ['調査', 1, 'E']];
    const master = await parse(await fixture({ sheets: input }));
    assert.deepEqual(master.projects, [{ id: 'P002', name: '別工事', alias: '' }]);
    assert.deepEqual(master.statuses, [{ code: 'E', name: '調査' }]);
  });

  await test('sparse cells and 1000 styled blank rows do not become records', async () => {
    const master = await parse(await fixture({ mutateZip: async zip => {
      await editXml(zip, 'xl/worksheets/sheet1.xml', xml => xml
        .replace(/<c r="C2".*?<\/c>/, '')
        .replace('</sheetData>', Array.from({ length: 999 }, (_, i) => `<row r="${i + 3}"><c r="A${i + 3}" s="99" t="inlineStr"/><c r="B${i + 3}"/></row>`).join('') + '</sheetData>'));
    } }));
    assert.equal(master.projects.length, 1);
    assert.equal(master.projects[0].alias, '');
  });

  await test('disabled candidates are omitted and extra guide sheets are ignored', async () => {
    const input = sheets();
    input['工事名マスター'].push(['終了工事', 'OLD', '', 0, '']);
    input['要素コードマスター'][2][2] = 0;
    input['工事場所コードマスター'][3][3] = 0;
    input['記入ガイド'] = [['説明'], [{ formula: '1+1', value: 2 }]];
    const master = await parse(await fixture({ sheets: input }));
    assert.deepEqual(master.counts, { projects: 1, statuses: 2, locations: 2, disabled: 3 });
  });

  await test('rejects a missing required sheet', async () => {
    const input = sheets(); delete input['要素コードマスター'];
    await reject(await fixture({ sheets: input }), /シート「要素コードマスター」がありません/);
  });

  await test('rejects missing/duplicated headers with a sheet and row', async () => {
    const input = sheets(); input['工事名マスター'][0][1] = '別の列';
    await reject(await fixture({ sheets: input }), /「工事名マスター」1行目：列「工事名ID」がありません/);
    const duplicate = sheets(); duplicate['工事名マスター'][0][2] = '工事名ID';
    await reject(await fixture({ sheets: duplicate }), /1行目：列名「工事名ID」が重複/);
  });

  await test('rejects absent, nonbinary, and boolean enabled flags', async () => {
    for (const value of ['', 2, 'true', false]) {
      const input = sheets(); input['工事名マスター'][1][3] = value;
      await reject(await fixture({ sheets: input }), /「工事名マスター」2行目/);
    }
  });

  await test('validates disabled rows and rejects duplicate project IDs case-insensitively', async () => {
    const input = sheets(); input['工事名マスター'].push(['旧工事', 'test001', '', 0, '']);
    await reject(await fixture({ sheets: input }), /3行目：工事名ID「test001」が重複/);
    input['工事名マスター'][2][1] = 'bad/id';
    await reject(await fixture({ sheets: input }), /3行目：.*ファイル名で使えない文字/);
  });

  await test('rejects invalid/duplicated status codes and long names', async () => {
    for (const [field, value] of [[0, 'a'], [0, 'G'], [0, 'A'], [1, '施工前施工前追加'], [1, '施工/前']]) {
      const input = sheets(); input['要素コードマスター'][2][field] = value;
      await reject(await fixture({ sheets: input }), /「要素コードマスター」3行目/);
    }
  });

  await test('rejects textual unpadded, duplicate and invalid location codes', async () => {
    for (const value of ['1', '0001', '-01', 1000, '001']) {
      const input = sheets(); input['工事場所コードマスター'][3][0] = value;
      await reject(await fixture({ sheets: input }), /「工事場所コードマスター」4行目/);
    }
  });

  await test('reserved ROOM row is mandatory, unchanged and active', async () => {
    const missing = sheets(); missing['工事場所コードマスター'].splice(1, 1);
    await reject(await fixture({ sheets: missing }), /予約行.*がありません/);
    for (const [field, value] of [[1, '部屋'], [2, 'MASTER'], [3, 0]]) {
      const input = sheets(); input['工事場所コードマスター'][1][field] = value;
      await reject(await fixture({ sheets: input }), /2行目：予約行は/);
    }
  });

  await test('other locations require MASTER and names no longer than ten characters', async () => {
    for (const [field, value] of [[2, 'ROOM'], [1, '１２３４５６７８９０１'], [1, '機械:室']]) {
      const input = sheets(); input['工事場所コードマスター'][2][field] = value;
      await reject(await fixture({ sheets: input }), /「工事場所コードマスター」3行目/);
    }
  });

  await test('requires at least one active project and status', async () => {
    const input = sheets(); input['工事名マスター'][1][3] = 0;
    await reject(await fixture({ sheets: input }), /使用可否が1の工事を1件以上/);
    const statuses = sheets(); statuses['要素コードマスター'].slice(1).forEach(row => { row[2] = 0; });
    await reject(await fixture({ sheets: statuses }), /使用可否が1の施工状況を1件以上/);
  });

  await test('rejects formulas even with valid cached values or in unused master columns', async () => {
    const input = sheets(); input['工事場所コードマスター'][2][0] = { formula: '1', value: 1 };
    await reject(await fixture({ sheets: input }), /3行目：数式は使えません/);
    const formula = sheets(); formula['工事名マスター'][1].push({ formula: '1+1', value: 2 });
    await reject(await fixture({ sheets: formula }), /2行目：数式は使えません/);
  });

  await test('rejects control characters, unsafe numeric precision and invalid cell values', async () => {
    for (const value of ['bad\nID', 'BAD_x000A_ID', 9007199254740992, true]) {
      const input = sheets(); input['工事名マスター'][1][1] = value;
      await reject(await fixture({ sheets: input }), /「工事名マスター」2行目/);
    }
  });

  const withFormat = async (formatId, formatCode) => fixture({ mutateZip: async zip => {
    const custom = formatCode ? `<numFmts count="1"><numFmt numFmtId="${formatId}" formatCode="${formatCode}"/></numFmts>` : '';
    zip.file('xl/styles.xml', `<styleSheet xmlns="${NS}">${custom}<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="${formatId}"/></cellXfs></styleSheet>`);
    await editXml(zip, 'xl/_rels/workbook.xml.rels', xml => xml.replace('</Relationships>', `<Relationship Id="styles" Type="${REL}/styles" Target="styles.xml"/></Relationships>`));
    await editXml(zip, 'xl/worksheets/sheet1.xml', xml => xml.replace(/<c r="B2".*?<\/c>/, '<c r="B2" s="1"><v>46000</v></c>'));
  } });
  await test('rejects dates/times without accidentally converting them to IDs', async () => {
    for (const [id, code] of [[14], [46], [164, 'yyyy-mm-dd'], [165, '[h]:mm'], [166, 'ggg']]) {
      await reject(await withFormat(id, code), /2行目：日付・時刻のセルは使えません/);
    }
  });

  await test('ordinary numeric formats and quoted date-like literals are not dates', async () => {
    for (const code of ['000', 'General', '0.00E+00', '0&quot;days&quot;']) {
      const master = await parse(await withFormat(164, code));
      assert.equal(master.projects[0].id, '46000');
    }
  });

  await test('rejects malformed XML, invalid shared string and duplicate cell references', async () => {
    await reject(await fixture({ mutateZip: zip => zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="${NS}"><sheetData></worksheet>`) }), /壊れています/);
    await reject(await fixture({ sharedStrings: true, mutateZip: zip => editXml(zip, 'xl/worksheets/sheet1.xml', xml => xml.replace('<v>0</v>', '<v>999999</v>')) }), /文字列の参照が壊れています/);
    await reject(await fixture({ mutateZip: zip => editXml(zip, 'xl/worksheets/sheet1.xml', xml => xml.replace('<c r="B2"', '<c r="A2"')) }), /セルが重複しています/);
  });

  await test('rejects DTD/entity declarations before XML parsing', async () => {
    await reject(await fixture({ mutateZip: zip => editXml(zip, 'xl/workbook.xml', xml => xml.replace('<workbook ', '<!DOCTYPE workbook [<!ENTITY external SYSTEM "https://example.invalid/data">]><workbook ')) }), /外部定義を含む/);
  });

  await test('rejects external and escaping relationship targets; allows package absolute paths', async () => {
    await reject(await fixture({ mutateZip: zip => editXml(zip, 'xl/_rels/workbook.xml.rels', xml => xml.replace('Target="worksheets/sheet1.xml"', 'TargetMode="External" Target="https://example.invalid/sheet.xml"')) }), /外部ファイル参照/);
    await reject(await fixture({ mutateZip: zip => editXml(zip, 'xl/_rels/workbook.xml.rels', xml => xml.replace('Target="worksheets/sheet1.xml"', 'Target="../../outside.xml"')) }), /範囲外のファイル参照/);
    const master = await parse(await fixture({ mutateZip: zip => editXml(zip, 'xl/_rels/workbook.xml.rels', xml => xml.replaceAll('Target="worksheets/', 'Target="/xl/worksheets/')) }));
    assert.equal(master.projects.length, 1);
  });

  await test('rejects wrong extensions, legacy/encrypted container, empty and truncated input', async () => {
    const bytes = await fixture();
    await reject(bytes, /拡張子が .xlsx/, 'project_master.xlsm');
    await reject(Buffer.alloc(0), /5MB以下/);
    await reject(Buffer.alloc(64, 0xd0), /パスワード付き・旧形式/);
    await reject(bytes.subarray(0, bytes.length - 15), /途中で切れているか/);
    await reject(Buffer.alloc(5 * 1024 * 1024 + 1), /5MB以下/);
  });

  await test('rejects macros even when renamed with an xlsx extension', async () => {
    await reject(await fixture({ mutateZip: zip => zip.file('xl/vbaProject.bin', 'macro') }), /マクロを含む/);
    await reject(await fixture({ mutateZip: zip => editXml(zip, '[Content_Types].xml', xml => xml.replace('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml')) }), /マクロなしの通常の/);
  });

  await test('ZIP paths, duplicate names, encryption flags and excessive entries fail before inflate', async () => {
    await reject(await fixture({ mutateZip: zip => zip.file('../unsafe.xml', 'unsafe') }), /不正な内部ファイル名/);
    const duplicate = await fixture({ mutateZip: zip => { zip.file('a.bin', 'a'); zip.file('b.bin', 'b'); } });
    const b = zipRecords(duplicate).find(r => r.name === 'b.bin');
    duplicate[b.central + 46] = 97; duplicate[b.local + 30] = 97;
    await reject(duplicate, /内部ファイル名が重複/);
    const encrypted = await fixture();
    const record = zipRecords(encrypted).find(r => r.name === '[Content_Types].xml');
    encrypted.writeUInt16LE(encrypted.readUInt16LE(record.central + 8) | 1, record.central + 8);
    encrypted.writeUInt16LE(encrypted.readUInt16LE(record.local + 6) | 1, record.local + 6);
    await reject(encrypted, /暗号化・特殊圧縮/);
    await reject(await fixture({ mutateZip: zip => { for (let i = 0; i < 513; i++) zip.file(`extra${i}.txt`, ''); } }), /内部構造が不正、または大きすぎます/);
  });

  await test('declared expanded-size limits apply before decompression', async () => {
    const bytes = await fixture();
    const record = zipRecords(bytes).find(r => r.name === '[Content_Types].xml');
    bytes.writeUInt32LE(9 * 1024 * 1024, record.central + 24);
    bytes.writeUInt32LE(9 * 1024 * 1024, record.local + 22);
    await reject(bytes, /展開後の内容が大きすぎます/);
  });

  await test('actual expansion is bounded even when ZIP declarations agree on a smaller size', async () => {
    const bytes = await fixture();
    const record = zipRecords(bytes).find(r => r.name === '[Content_Types].xml');
    bytes.writeUInt32LE(1, record.central + 24);
    bytes.writeUInt32LE(1, record.local + 22);
    await reject(bytes, /展開サイズが不正|内部データが壊れています/);
  });

  await test('CRC validation detects changed payload despite matching ZIP headers', async () => {
    const bytes = await fixture({ compression: 'STORE' });
    const record = zipRecords(bytes).find(r => r.name === 'xl/worksheets/sheet1.xml');
    const contentStart = record.local + 30 + bytes.readUInt16LE(record.local + 26) + bytes.readUInt16LE(record.local + 28);
    const contentEnd = contentStart + bytes.readUInt32LE(record.local + 18);
    const index = bytes.indexOf('TEST001', contentStart);
    assert.ok(index >= contentStart && index < contentEnd);
    bytes[index] = 80;
    await reject(bytes, /内部データが破損しています/);
  });

  await test('element codes preserve selected mappings and enforce room syntax', async () => {
    const code = (...args) => runtime.run({ operation: 'makeElementCode', args });
    assert.equal(await code('A', '002'), 'A-002');
    assert.equal(await code('E', '000', 'A131110'), 'E-000-A131110');
    assert.equal(await code('C', '000', 'A-101'), 'C-000-A-101');
    for (const room of ['', 'a101', '１２３', '-101', '101-', '10--1', 'ABCDEFGHIJK', '<script>']) {
      await assert.rejects(() => code('A', '000', room), /部屋番号は/);
    }
    await assert.rejects(() => code('G', '001'), /施工状況/);
    await assert.rejects(() => code('A', 1), /工事場所/);
  });

  await test('stored master validation rejects corrupt hydration and duplicate codes', async () => {
    const valid = await parse(await fixture());
    const check = value => runtime.run({ operation: 'validateStoredMaster', args: [value] });
    for (const edit of [
      value => { value.id = 'not-sha256'; },
      value => { value.id = { toString: null }; },
      value => { value.importedAt = 'not-a-date'; },
      value => { value.projects[0].id = '../unsafe'; },
      value => { value.projects[0].name = 'bad\nname'; },
      value => { value.statuses.push(value.statuses[0]); },
      value => { value.statuses[0].code = { toString: null }; },
      value => { value.locations[0].code = 0; },
      value => { value.locations.shift(); },
      value => { value.locations[1].kind = 'ROOM'; }
    ]) {
      const invalid = structuredClone(valid); edit(invalid); assert.equal(await check(invalid), false);
    }
    assert.equal(await check(null), false);
  });

  // Optional private acceptance input, never copied into or committed with tests.
  if (process.env.KOKUBAN_REAL_MASTER_PATH) {
    await test('provided PhotoSort workbook imports without sharing its data', async () => {
      const master = await parse(await readFile(process.env.KOKUBAN_REAL_MASTER_PATH));
      assert.deepEqual(master.counts, { projects: 1, statuses: 6, locations: 3, disabled: 0 });
      assert.equal(await runtime.run({ operation: 'validateStoredMaster', args: [master] }), true);
      console.log(`PhotoSort acceptance: ${master.counts.projects} project / ${master.counts.statuses} statuses / ${master.counts.locations} locations; SHA-256 ${master.id}`);
    });
  }
} finally {
  await runtime.close();
}
console.log(`${passed} parser tests passed; ${failed} failed (${process.env.KOKUBAN_TEST_DOM === 'node' ? 'Node DOM semantics only' : 'Chromium native DOM'}).`);
if (failed) process.exitCode = 1;
