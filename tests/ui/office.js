// ============================================================================
// Dokumen Office dan halaman web dari orang lain, diubah oleh aplikasi yang sebenarnya dengan mesin bawaannya:
// tidak ada server yang dihubungi, dan dokumennya dibongkar di proses pekerja. Microsoft Office tidak dijalankan.
// Jalankan: npx electron tests/ui/office.js
// ============================================================================
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const electron = require('electron');
const { start } = require('./app');
const { textsOf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-kantor-'));
const at = (...names) => path.join(tmp, ...names);
const SERVER = 'server.invalid';
const RELATION = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const relations = (...list) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list.map(([type, target], i) => `<Relationship Id="r${i + 1}" Type="${RELATION}/${type}" Target="${target}"/>`).join('')}</Relationships>`;

/** `declared`: ukuran palsu di daftar isi ZIP, { nama bagian: byte }. */
async function makeZip(file, parts, declared = {}) {
  const zip = new JSZip();
  for (const [name, text] of Object.entries(parts)) zip.file(name, text, { createFolders: false });
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  for (let p = bytes.indexOf('PK\x01\x02', 0, 'latin1'); p >= 0; p = bytes.indexOf('PK\x01\x02', p + 46, 'latin1')) {
    const name = bytes.toString('utf8', p + 46, p + 46 + bytes.readUInt16LE(p + 28));
    if (name in declared) bytes.writeUInt32LE(declared[name], p + 24);
  }
  fs.writeFileSync(file, bytes);
  return file;
}

const wordParts = (body) => ({
  '_rels/.rels': relations(['officeDocument', 'word/document.xml']),
  'word/document.xml': `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
});
const paragraph = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const workbookParts = {
  '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  '_rels/.rels': relations(['officeDocument', 'xl/workbook.xml']),
  'xl/workbook.xml': `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${RELATION}"><sheets><sheet name="Rekap" sheetId="1" r:id="r1"/></sheets></workbook>`,
  'xl/_rels/workbook.xml.rels': relations(['worksheet', 'worksheets/sheet1.xml']),
  'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>PANEN SAWIT</t></is></c></row></sheetData></worksheet>',
};
const deckParts = {
  '_rels/.rels': relations(['officeDocument', 'ppt/presentation.xml']),
  'ppt/presentation.xml': `<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="${RELATION}"><p:sldIdLst><p:sldId id="256" r:id="r1"/></p:sldIdLst><p:sldSz cx="9144000" cy="5143500"/></p:presentation>`,
  'ppt/_rels/presentation.xml.rels': relations(['slide', 'slides/slide1.xml']),
  'ppt/slides/slide1.xml':
    '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:spPr><a:xfrm><a:off x="900000" y="900000"/><a:ext cx="4000000" cy="900000"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:t>RAPAT KEBUN</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
};

/** Jalur server yang diperiksa proses utama. Pemeriksaannya digagalkan, jadi tidak ada server yang dihubungi. */
const touched = [];
for (const [owner, name] of [[fs, 'statSync'], [fs, 'lstatSync'], [fs, 'readlinkSync'], [fs, 'existsSync'], [fs, 'readFileSync'], [fs.realpathSync, 'native']]) {
  const real = owner[name];
  owner[name] = Object.assign((target, ...rest) => {
    if (!/^[\\/]{2}/.test(String(target))) return real.call(owner, target, ...rest);
    touched.push(`${name} ${target}`);
    throw Object.assign(new Error('digagalkan oleh uji'), { code: 'ENOENT' });
  }, real);
}

async function run() {
  const { page, step, finish, problems, sleep } = await start();
  const convert = (files, name = 'hasil') => page(`return window.pdfApi.createPdfs({ items: ${JSON.stringify([files].flat().map((filePath) => ({ filePath })))}, outputMode: 'folder', outputDir: ${JSON.stringify(at(name))}, office: { engine: 'builtin' } })`);
  for (const name of ['hasil', 'web', 'web/gambar', 'web/Undangan_files', 'batal']) fs.mkdirSync(at(name));

  await step('halaman web dari orang lain: tidak ada server, program lain, atau unduhan yang dibuka', async () => {
    const session = electron.session.fromPartition('cetak-dokumen');
    const permissions = [];
    const setHandler = session.setPermissionRequestHandler.bind(session);
    session.setPermissionRequestHandler = (handler) =>
      setHandler((contents, permission, answer) =>
        handler(contents, permission, (allowed) => {
          permissions.push([permission, allowed]);
          answer(false);
        })
      );
    const downloads = [];
    session.on('will-download', (event, item) =>
      process.nextTick(() => {
        downloads.push(event.defaultPrevented);
        if (!event.defaultPrevented) item.cancel();
      })
    );
    const far = [`file://${SERVER}/bagi/a.png`, `file:///%5C${SERVER}%5Cbagi%5Cb.png`, `file:///%5C%5C%3F%5CUNC%5C${SERVER}%5Cbagi%5Cc.png`, `//${SERVER}/bagi/d.png`, `\\\\${SERVER}\\bagi\\e.png`, `file:////${SERVER}/bagi/f.png`];
    fs.writeFileSync(at('web', 'gambar', 'asli.png'), electron.nativeImage.createFromBitmap(Buffer.alloc(40 * 20 * 4, 120), { width: 40, height: 20 }).toPNG());
    fs.writeFileSync(at('web', 'Undangan_files', 'berkas.zip'), 'PK');
    fs.writeFileSync(
      at('web', 'Undangan.html'),
      `<!doctype html><title>Undangan</title><meta http-equiv="x-dns-prefetch-control" content="on"><link rel="dns-prefetch" href="http://cari.localhost/"><link rel="preconnect" href="http://sambung.localhost/">
      ${far.map((url) => `<link rel="stylesheet" href="${url}"><img src="${url}"><img srcset="${url} 2x"><iframe src="${url}"></iframe><object data="${url}"></object><video src="${url}" poster="${url}"></video><svg><image href="${url}"/><use href="${url}#a"/></svg>`).join('\n')}
      <style>${far.map((url, i) => `@import "${url}"; @font-face { font-family: h${i}; src: url("${url}") } .h${i} { font-family: h${i}; background: url("${url}"); list-style: url("${url}") }`).join('\n')}</style>
      ${far.map((_, i) => `<p class="h${i}">teks</p>`).join('')}
      <iframe src="uji-tidak-ada:buka"></iframe><iframe src="Undangan_files/berkas.zip"></iframe><img src="https://gambar.localhost/a.png"><img src="gambar/asli.png"><h1>ACARA PANEN</h1>
      <meta http-equiv="refresh" content="0; url=${far[1]}">`
    );
    const log = at('jaringan.json');
    await electron.netLog.startLogging(log, { captureMode: 'everything' });
    await electron.net.fetch('http://127.0.0.1:1/').catch(() => {}); // pembanding: yang ini harus tercatat
    const res = await convert(at('web', 'Undangan.html'));
    await sleep(300);
    await electron.netLog.stopLogging();
    assert.ok(res.ok, res.error);
    assert.match((await textsOf(res.outputPath)).join(' '), /ACARA PANEN/);
    assert.match(res.warnings.join(), /internet atau server lain tidak dimuat/);
    assert.deepEqual(touched, []);
    assert.deepEqual([...new Set(permissions.map(String))], ['openExternal,false']);
    assert.deepEqual([...new Set(downloads)], [true]);
    const { constants, events } = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.ok(events.some((e) => JSON.stringify(e.params || {}).includes('127.0.0.1:1')), 'catatan jaringannya tidak merekam apa-apa');
    const names = Object.fromEntries(Object.entries(constants.logEventTypes).map(([name, id]) => [id, name]));
    const asked = events.filter((e) => /\b(?:cari|sambung|gambar)\.localhost|server\.invalid/.test(JSON.stringify(e.params || {}))).map((e) => names[e.type]);
    assert.deepEqual(asked.filter((name) => /HOST_RESOLVER|DNS|CONNECT/.test(name)), []);
    // Chromium mencatat setiap pemblokiran di konsol jendela cetaknya.
    problems.splice(0, problems.length, ...problems.filter((p) => !/net::ERR_|Not allowed to load local resource/.test(p)));
  });

  await step('docx, xlsx, dan pptx dibongkar di proses pekerja, bukan di proses utama', async () => {
    const files = [await makeZip(at('Surat.docx'), wordParts(paragraph('SURAT JALAN'))), await makeZip(at('Rekap.xlsx'), workbookParts), await makeZip(at('Rapat.pptx'), deckParts)];
    const res = await convert(files);
    assert.ok(res.ok, res.error);
    assert.deepEqual(res.results.map((r) => r.error), [undefined, undefined, undefined]);
    assert.deepEqual(await Promise.all(res.results.map(async (r) => (await textsOf(r.outputPath)).join(' '))), ['SURAT JALAN', 'PANEN SAWIT', 'RAPAT KEBUN']);
    const loaded = Object.keys(require.cache).filter((name) => /node_modules[\\/](?:@xmldom|exceljs|mammoth)[\\/]/.test(name));
    assert.deepEqual(loaded, []);
  });

  await step('file yang mengembang ditolak dengan pesan yang jelas, dan file lain tetap diubah', async () => {
    const bomb = await makeZip(at('Bom.docx'), wordParts(paragraph('x')), { 'word/document.xml': 900 * 1048576 });
    const res = await convert([bomb, at('Surat.docx')]);
    assert.deepEqual(res.results.map((r) => r.ok), [false, true]);
    assert.match(res.results[0].error, /mengembang menjadi 901 MB .*batas 200 MB/);
  });

  await step('membatalkan selagi dokumen besar dibongkar menghentikannya saat itu juga', async () => {
    const big = await makeZip(at('Besar.docx'), wordParts(paragraph('isi laporan kebun').repeat(400000)));
    const started = await page(`
      window.uji = window.pdfApi.createPdfs({ items: [{ filePath: ${JSON.stringify(big)} }], outputMode: 'folder', outputDir: ${JSON.stringify(at('batal'))}, office: { engine: 'builtin' } });
      return window.pdfApi.lastJobId()`);
    await sleep(900);
    const from = Date.now();
    assert.equal(await page(`return window.pdfApi.cancelJob(${JSON.stringify(started)})`), true);
    const res = await page('return window.uji');
    assert.equal(res.cancelled, true, JSON.stringify(res));
    assert.ok(Date.now() - from < 3000, `baru berhenti setelah ${Date.now() - from} ms`);
    assert.deepEqual(fs.readdirSync(at('batal')), []);
  });

  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // masih dipakai Chromium
  }
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
