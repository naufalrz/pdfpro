// Uji "Proses Banyak File": urutan langkah, password antarlangkah, kegagalan sebagian, penamaan, ZIP, dan pengaturan beberapa file sekaligus.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-batch-engine');
const service = require('../src/main/batch-service');
const { protectPdf } = require('../src/main/pdf-security-engine');
const { letterItems, scanSheet, writeSheets } = require('./dirty-scan');
const { writeScan } = require('./scan-page');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-massal-'));
const at = (...parts) => path.join(dir, ...parts);
const digest = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const { ACTIONS, FORMATS } = engine;
/** Mesinnya dijalankan di proses ini; lewat proses mesin yang sebenarnya diuji di engine-client.test.js. */
const runBatch = (payload, onProgress, context) => service.runBatch(payload, onProgress, { callJob: (api, request, { onProgress: tell } = {}) => engine[api](request, tell), ...context });

const GB = 1024 ** 3;
/** Mesin tiruan: setiap file menunggu dijawab dari tes, jadi urutan selesainya bisa ditentukan. */
function fakeEngine() {
  const calls = [];
  const waiting = new Map(); // jobId → selesaikan
  const callJob = (api, request, { jobId } = {}) => {
    if (api === 'zipBatch') return engine.zipBatch(request);
    const name = path.basename(request.filePath);
    return new Promise((resolve) => {
      const answer = (res) => {
        waiting.delete(jobId);
        resolve(res);
      };
      waiting.set(jobId, answer);
      calls.push({
        name,
        answer,
        open: () => waiting.has(jobId),
        done() {
          const madePath = path.join(request.workDir, 'hasil', `${request.name}.pdf`);
          fs.mkdirSync(path.dirname(madePath), { recursive: true });
          fs.writeFileSync(madePath, `hasil ${name}`);
          answer({ ok: true, madePath, size: 10, password: '', warnings: [], notes: [] });
        },
      });
    });
  };
  const cancelJob = (jobId) => waiting.get(jobId)?.({ ok: false, cancelled: true });
  const open = () => calls.filter((c) => c.open());
  /** Tunggu sampai file yang sedang dikerjakan persis yang ini. */
  async function during(...names) {
    for (const until = Date.now() + 5000; open().map((c) => c.name).join() !== names.join(); ) {
      if (Date.now() > until) assert.deepEqual(open().map((c) => c.name), names);
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    return open();
  }
  return { calls, during, context: { callJob, cancelJob, cores: 16, freeMemory: () => 16 * GB } };
}
function plainFiles(folder, names) {
  fs.mkdirSync(at(folder), { recursive: true });
  return names.map((name, i) => {
    fs.writeFileSync(at(folder, name), 'x');
    return { id: i + 1, filePath: at(folder, name) };
  });
}
const FLATTEN = [{ action: 'flatten' }];

async function writePdf(target, texts, size = [300, 200]) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  for (const text of texts) doc.insertPage(-1, doc.addPage([0, 0, ...size], 0, { Font: { F1: font } }, `BT /F1 14 Tf 20 100 Td (${text}) Tj ET`));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, doc.saveToBuffer('compress').asUint8Array());
  doc.destroy();
  return target;
}

async function readBack(filePath, password = '') {
  const mupdf = await core.getMuPDF();
  const doc = mupdf.Document.openDocument(fs.readFileSync(filePath), 'application/pdf');
  const locked = doc.needsPassword();
  if (locked) assert.ok(doc.authenticatePassword(password), 'password hasil harus cocok');
  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const page = doc.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    pages.push({ text: page.toStructuredText().asText().trim(), width: Math.round(x1 - x0), height: Math.round(y1 - y0) });
  }
  doc.destroy();
  return { locked, pages };
}

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

test('langkah dijalankan berurutan di setiap file dan file asli tidak berubah', async () => {
  const a = await writePdf(at('a', 'surat.pdf'), ['Surat satu', 'Surat dua']);
  const b = await writePdf(at('a', 'nota.pdf'), ['Nota']);
  const before = [digest(a), digest(b)];
  const seen = [];
  const res = await runBatch(
    {
      items: [{ id: 1, filePath: a }, { id: 2, filePath: b }],
      steps: [
        { action: 'header', options: { footer: { center: '{nama_file} {n}/{total}' } } },
        { action: 'resize', options: { size: 'A4' } },
      ],
      outputMode: 'folder',
      outputDir: at('a', 'hasil'),
      suffix: '_jadi',
    },
    (p) => seen.push(p),
    { cores: 1 } // satu per satu, jadi setiap file sempat disebut di kemajuannya
  );
  assert.ok(res.ok, res.error);
  assert.equal(res.succeeded, 2);
  assert.deepEqual(res.results.map((r) => [r.id, r.outputFileName]), [[1, 'surat_jadi.pdf'], [2, 'nota_jadi.pdf']]);
  const out = await readBack(res.results[0].outputPath);
  assert.equal(out.pages.length, 2);
  assert.match(out.pages[1].text, /Surat dua/);
  assert.match(out.pages[1].text, /surat(\.pdf)? 2\/2/, 'kode nama file harus memakai nama file aslinya');
  assert.ok(out.pages.every((p) => p.width === 595 || p.width === 842), JSON.stringify(out.pages));
  assert.deepEqual([digest(a), digest(b)], before);
  assert.ok(seen.every((p, i) => p.total === 4 && p.current < 4 && (!i || p.current >= seen[i - 1].current)), 'kemajuan tidak boleh mundur');
  assert.ok(seen.some((p) => p.message.startsWith('nota.pdf: ')));
});

test('kode QR dipasang di halaman yang dipilih, dengan isi menurut nama filenya', async () => {
  const session = require('../src/main/pdf-session-engine');
  const { decodeCodes } = require('../src/main/qr-codes');
  const { readPageCodes } = require('../src/main/qr-service');
  const items = [{ filePath: await writePdf(at('qr', 'surat-07.pdf'), ['Satu', 'Dua', 'Tiga']) }, { filePath: await writePdf(at('qr', 'nota 8.pdf'), ['Nota']) }];
  /** Isi kode di setiap halaman. */
  async function codesIn(filePath) {
    const { sessionId, pageCount } = await session.sessionOpen({ filePath });
    const context = { callView: (api, request) => session[api](request), callJob: (_api, request) => decodeCodes(request) };
    const pages = [];
    for (let pageIndex = 0; pageIndex < pageCount; pageIndex++) pages.push((await readPageCodes({ sessionId, pageIndex }, null, context)).codes.map((c) => c.text));
    await session.sessionClose({ sessionId });
    return pages;
  }
  const options = { text: 'https://contoh.go.id/cek?no={nama_file}', caption: 'Pindai untuk memeriksa', position: 'bottom-right', pages: 'akhir' };
  const res = await runBatch({ items, steps: [{ action: 'qr', options }, { action: 'grayscale' }, { action: 'compress', options: { level: 'maximum' } }], suffix: '_qr' });
  assert.ok(res.ok, res.error);
  assert.deepEqual(res.results.flatMap((r) => r.warnings).filter((w) => /QR/.test(w)), []);
  assert.deepEqual(await codesIn(res.results[0].outputPath), [[], [], ['https://contoh.go.id/cek?no=surat-07']]);
  assert.deepEqual(await codesIn(res.results[1].outputPath), [['https://contoh.go.id/cek?no=nota%208']], 'spasi memutus alamatnya');
  const empty = await runBatch({ items, steps: [{ action: 'qr', options: { ...options, text: ' ' } }] });
  assert.match(empty.results[0].error, /^Kode QR: Isi kode QR masih kosong/);
});

test('password diteruskan antarlangkah: buka kunci, beri watermark, lalu kunci lagi', async () => {
  const plain = await writePdf(at('b', 'polos.pdf'), ['Isi rahasia']);
  const locked = at('b', 'terkunci.pdf');
  assert.ok((await protectPdf({ filePath: plain, userPassword: 'lama', outputPath: locked })).ok);
  const res = await runBatch({
    items: [{ filePath: locked, password: 'lama' }],
    steps: [{ action: 'unlock' }, { action: 'watermark', options: { text: 'SALINAN' } }, { action: 'protect', options: { userPassword: 'baru' } }, { action: 'compress', options: { level: 'lossless' } }],
    suffix: '_hasil',
  });
  assert.ok(res.ok, res.error);
  const [r] = res.results;
  assert.equal(r.password, 'baru');
  assert.equal(path.dirname(r.outputPath), at('b'));
  const out = await readBack(r.outputPath, 'baru');
  assert.ok(out.locked, 'hasil akhirnya harus tetap terkunci walau dikompres sesudahnya');
  assert.match(out.pages[0].text.replace(/\s+/g, ' '), /Isi rahasia/);
  assert.match(out.pages[0].text.replace(/\s+/g, ''), /SALINAN/);
});

test('file yang gagal dilaporkan bersama langkahnya dan tidak menghentikan yang lain', async () => {
  const good = await writePdf(at('c', 'baik.pdf'), ['Baik']);
  const bad = at('c', 'rusak.pdf');
  fs.writeFileSync(bad, 'ini bukan pdf');
  const res = await runBatch({ items: [{ id: 7, filePath: bad }, { id: 8, filePath: good }], steps: [{ action: 'flatten' }], suffix: '_x' });
  assert.ok(res.ok);
  assert.deepEqual([res.succeeded, res.failed], [1, 1]);
  assert.match(res.results[0].error, /^Ratakan formulir dan komentar: /);
  assert.equal(res.results[1].outputFileName, 'baik_x.pdf');
  assert.deepEqual(fs.readdirSync(at('c')).sort(), ['baik.pdf', 'baik_x.pdf', 'rusak.pdf'], 'tidak boleh ada sisa file');
  const none = await runBatch({ items: [{ filePath: bad }], steps: [{ action: 'flatten' }] });
  assert.equal(none.ok, false);
  assert.match(none.error, /Ratakan/);
});

test('file yang unduhannya terputus: halaman yang hilang diperingatkan, juga bila semua langkahnya dilewati atau hasilnya bukan PDF', async () => {
  const whole = await writePdf(at('c2', 'utuh.pdf'), ['Satu', 'Dua', 'Tiga']);
  const doc = core.openAuthenticatedPdf(await core.getMuPDF(), whole, '');
  doc.deleteObject(doc.findPage(2).asIndirect());
  const cut = at('c2', 'terputus.pdf');
  fs.writeFileSync(cut, doc.saveToBuffer('').asUint8Array());
  doc.destroy();
  const none = at('c2', 'nol.pdf');
  fs.writeFileSync(none, new (await core.getMuPDF()).PDFDocument().saveToBuffer('').asUint8Array());
  const items = [cut, none, whole].map((filePath, id) => ({ id, filePath }));
  for (const work of [{ steps: [{ action: 'grayscale' }] }, { steps: [{ action: 'tidy' }] }, { steps: [], format: 'txt' }]) {
    const res = await runBatch({ items, ...work, suffix: '_x' });
    assert.ok(res.ok, res.error);
    assert.deepEqual(res.results.map((r) => (r.warnings || []).filter((w) => /tidak ada di dalam filenya/.test(w)).length), [1, 0, 0], JSON.stringify(res.results));
    assert.match(res.results[1].error, /^Dokumen ini tidak punya halaman yang bisa dibaca/);
  }
});

test('langkah yang tidak dibutuhkan dilewati dengan catatan', async () => {
  const file = await writePdf(at('d', 'teks.pdf'), ['Sudah berteks, jadi tidak perlu dikenali lagi.']);
  const res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'unlock' }, { action: 'ocr' }], suffix: '_x' });
  assert.ok(res.ok, res.error);
  assert.equal(res.results[0].notes.length, 2, JSON.stringify(res.results[0]));
  assert.equal(digest(res.results[0].outputPath), digest(file));
});

test('arsip hasil scan dari folder campuran: yang bernomor tetap dikenali, sisanya dilewati dengan alasan yang benar', async () => {
  const mupdf = await core.getMuPDF();
  const folder = (name) => at('campuran', name);
  fs.mkdirSync(at('campuran'), { recursive: true });
  const words = [{ text: 'Nomor : INV-2026-17', x: 60, y: 110, size: 13 }];
  const scan = writeScan(mupdf, folder('pindai.pdf'), words, { layer: 'tanpa' });
  const numbered = folder('bernomor.pdf');
  const { applyHeaderFooter } = require('../src/main/pdf-stamp-engine');
  assert.ok((await applyHeaderFooter({ filePath: scan, footer: { center: 'Halaman {n} dari {total}' }, outputPath: numbered })).ok);
  const locked = folder('terkunci.pdf');
  assert.ok((await protectPdf({ filePath: scan, userPassword: 'rahasia', outputPath: locked })).ok);
  const known = writeScan(mupdf, folder('sudah-dikenali.pdf'), words, { layer: 'kata' });
  const typed = await writePdf(folder('ketikan.pdf'), ['Ketikan biasa']);
  const empty = await writePdf(folder('kosong.pdf'), ['']);
  const half = await writePdf(folder('setengah.pdf'), ['Ketikan', '']);
  const files = [scan, numbered, locked, known, typed, empty, half];
  const res = await runBatch({
    items: files.map((filePath, id) => ({ id, filePath, password: filePath === locked ? 'rahasia' : '' })),
    steps: [{ action: 'tidy' }, { action: 'ocr' }, { action: 'pdfa' }],
    suffix: '_arsip',
  });
  assert.ok(res.ok, res.error);
  assert.deepEqual(res.results.map((r) => r.error).filter(Boolean), []);
  const read = [];
  for (const r of res.results) read.push(await readBack(r.outputPath));
  for (const i of [0, 1, 2]) assert.match(read[i].pages[0].text, /INV-2026-17/, path.basename(files[i]));
  assert.ok(!read[2].locked, 'arsip PDF/A tidak boleh terkunci');
  assert.match(res.results[2].warnings.join(), /Password dan pembatasan dokumen dilepas/);
  const reason = (i) => /Kenali teks dilewati, (.+)$/m.exec(res.results[i].notes.join('\n'))?.[1];
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map(reason), [undefined, undefined, undefined, 'semua halamannya sudah punya teks', 'semua halamannya sudah punya teks', 'halamannya kosong', 'semua halamannya sudah punya teks atau kosong']);
});

test('hasil scan dirapikan; halaman kosong hanya dihapus bila diminta, dan nomornya disebut', async () => {
  const mupdf = await core.getMuPDF();
  const yellow = { paper: [240, 230, 205], dpi: 100 };
  const scan = at('scan', 'pindai.pdf');
  fs.mkdirSync(path.dirname(scan), { recursive: true });
  writeSheets(mupdf, scan, [{ sheet: scanSheet(mupdf, letterItems(), yellow) }, { sheet: scanSheet(mupdf, [], { ...yellow, specks: 6 }) }, { sheet: scanSheet(mupdf, [{ text: 'Halaman 3', x: 280, y: 800, size: 11 }], yellow) }]);
  const typed = await writePdf(at('scan', 'ketikan.pdf'), ['Ketikan biasa, bukan hasil scan.']);
  const run = (options) => runBatch({ items: [{ filePath: scan }, { filePath: typed }], steps: [{ action: 'tidy', options }], outputMode: 'folder', outputDir: at('scan', 'hasil') });

  const kept = await run({});
  assert.ok(kept.ok, kept.error);
  assert.equal((await readBack(kept.results[0].outputPath)).pages.length, 3, 'tanpa diminta, tidak ada halaman yang hilang');
  assert.match(kept.results[0].notes.join(), /3 halaman dibersihkan, .+ menjadi .+/);
  assert.match(kept.results[1].notes.join(), /tidak ada halaman yang perlu dirapikan/);
  assert.equal(digest(kept.results[1].outputPath), digest(typed));

  const dropped = await run({ whiten: 'none', straighten: false, edges: false, dropBlank: true });
  assert.ok(dropped.ok, dropped.error);
  assert.equal((await readBack(dropped.results[0].outputPath)).pages.length, 2);
  assert.match(dropped.results[0].notes.join(), /halaman kosong dihapus: 2/);
});

test('nama yang sama dari folder berbeda tidak saling menimpa, di folder maupun ZIP', async () => {
  const files = [await writePdf(at('e1', 'sama.pdf'), ['Satu']), await writePdf(at('e2', 'sama.pdf'), ['Dua'])];
  const steps = [{ action: 'rotate', options: { angle: 90 } }];
  const toFolder = await runBatch({ items: files.map((filePath) => ({ filePath })), steps, outputMode: 'folder', outputDir: at('e3') });
  assert.deepEqual(toFolder.results.map((r) => r.outputFileName), ['sama.pdf', 'sama (2).pdf']);
  assert.deepEqual((await readBack(toFolder.results[1].outputPath)).pages.map((p) => [p.text, p.width, p.height]), [['Dua', 200, 300]]);
  const zipPath = at('e3', 'semua.zip');
  const toZip = await runBatch({ items: files.map((filePath) => ({ filePath })), steps, outputMode: 'zip', zipPath });
  assert.ok(toZip.ok, toZip.error);
  const zip = await require('jszip').loadAsync(fs.readFileSync(zipPath));
  assert.deepEqual(Object.keys(zip.files).sort(), ['sama (2).pdf', 'sama.pdf']);
  assert.ok(toZip.results.every((r) => r.outputPath === null));
});

test('hasil berupa gambar: satu folder per dokumen; teks: satu file per dokumen', async () => {
  const file = await writePdf(at('f', 'gambar.pdf'), ['Satu', 'Dua']);
  const pictures = await runBatch({ items: [{ filePath: file }], format: 'jpg', formatOptions: { dpi: 72 }, outputMode: 'folder', outputDir: at('f', 'hasil') });
  assert.ok(pictures.ok, pictures.error);
  assert.equal(fs.readdirSync(pictures.results[0].outputPath).length, 2);
  const zipPath = at('f', 'gambar.zip');
  assert.ok((await runBatch({ items: [{ filePath: file }], format: 'png', formatOptions: { dpi: 72 }, outputMode: 'zip', zipPath })).ok);
  const names = Object.keys((await require('jszip').loadAsync(fs.readFileSync(zipPath))).files).filter((n) => n.endsWith('.png'));
  assert.equal(names.length, 2);
  assert.ok(names.every((n) => n.startsWith('gambar/')), names.join());
  const text = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'rotate' }], format: 'txt', outputMode: 'folder', outputDir: at('f', 'hasil') });
  assert.equal(text.results[0].outputFileName, 'gambar.txt');
  assert.match(fs.readFileSync(text.results[0].outputPath, 'utf8'), /Satu[\s\S]*Dua/);
});

test('setiap jenis hasil berisi semua halamannya, dengan dan tanpa langkah sebelumnya', async () => {
  const file = await writePdf(at('h', 'dua.pdf'), ['Halaman pertama', 'Halaman kedua']);
  const inside = async (target, part) => {
    const zip = await require('jszip').loadAsync(fs.readFileSync(target));
    return (await Promise.all(Object.keys(zip.files).filter((n) => part.test(n)).map((n) => zip.file(n).async('string')))).join(' ');
  };
  const pictures = async (target, ext) => {
    const mupdf = await core.getMuPDF();
    const sizes = fs.readdirSync(target).filter((n) => n.endsWith(ext)).map((n) => {
      const image = new mupdf.Image(fs.readFileSync(path.join(target, n)));
      const size = [image.getWidth(), image.getHeight()];
      image.destroy();
      return size;
    });
    assert.ok(sizes.length === 2 && sizes.every((s) => Math.min(...s) >= 190), JSON.stringify(sizes));
  };
  const read = {
    pdf: async (target) => (await readBack(target)).pages.map((p) => p.text).join(' '),
    docx: (target) => inside(target, /^word\/document\.xml$/),
    xlsx: (target) => inside(target, /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/),
    pptx: (target) => inside(target, /^ppt\/slides\/slide\d+\.xml$/),
    txt: (target) => fs.readFileSync(target, 'utf8'),
    jpg: (target) => pictures(target, '.jpg'),
    png: (target) => pictures(target, '.png'),
  };
  assert.deepEqual(Object.keys(read).sort(), Object.keys(FORMATS).sort(), 'jenis hasil yang baru harus ikut diuji di sini');
  for (const format of Object.keys(FORMATS)) {
    for (const steps of format === 'pdf' ? [[{ action: 'rotate' }]] : [[], [{ action: 'rotate' }]]) {
      const res = await runBatch({ items: [{ filePath: file }], steps, format, formatOptions: { dpi: 72 }, outputMode: 'folder', outputDir: at('h', `${format}-${steps.length}`) });
      assert.ok(res.ok, `${format}: ${res.error}`);
      const text = await read[format](res.results[0].outputPath);
      if (text !== undefined) assert.match(text, /Halaman pertama[\s\S]*Halaman kedua/, format);
    }
  }
});

test('hasil Excel memakai penulisan angka yang dipilih', async () => {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, { Font: { F1: font } }, 'BT /F1 12 Tf 20 120 Td (Stok) Tj 150 0 Td (1.500) Tj ET'));
  const file = at('angka', 'stok.pdf');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, doc.saveToBuffer('compress').asUint8Array());
  doc.destroy();
  const values = {};
  for (const numbers of ['id', 'en', 'text']) {
    const res = await runBatch({ items: [{ filePath: file }], format: 'xlsx', formatOptions: { numbers }, outputMode: 'folder', outputDir: at('angka', numbers) });
    assert.ok(res.ok, res.error);
    const zip = await require('jszip').loadAsync(fs.readFileSync(res.results[0].outputPath));
    values[numbers] = (await Promise.all(Object.keys(zip.files).filter((n) => /^xl\/(sharedStrings|worksheets\/sheet\d+)\.xml$/.test(n)).map((n) => zip.file(n).async('string')))).join('');
  }
  assert.match(values.id, /<v>1500<\/v>/);
  assert.match(values.en, /<v>1\.5<\/v>/);
  assert.match(values.text, /1\.500/);
  assert.doesNotMatch(values.text, /<v>1\.?500?<\/v>/);
});

test('arsip PDF/A: yang terpaksa dibuang disampaikan per file, dan dokumen biasa tidak diberi peringatan', async () => {
  const mupdf = await core.getMuPDF();
  const alter = (file, save, fn) => {
    const doc = mupdf.Document.openDocument(fs.readFileSync(file), 'application/pdf').asPDF();
    fn(doc, core.getCatalog(doc), doc.findPage(0));
    fs.writeFileSync(file, doc.saveToBuffer(save).asUint8Array());
    doc.destroy();
    return file;
  };
  const rich = alter(await writePdf(at('i', 'faktur.pdf'), ['Faktur']), 'encrypt=aes-256,user-password=buka,owner-password=pemilik', (doc, root, page) => {
    const look = { Helv: page.get('Resources', 'Font', 'F1') };
    const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString('nama'), V: doc.newString('Budi'), F: 4, Rect: [20, 20, 180, 40], DA: doc.newString('/Helv 12 Tf 0 g') });
    const comment = doc.addObject({ Type: 'Annot', Subtype: 'Text', F: 2, Rect: [200, 150, 220, 170], Contents: doc.newString('catatan dalam') });
    page.put('Annots', [field, comment]);
    root.put('AcroForm', { Fields: [field], DA: doc.newString('/Helv 0 Tf 0 g'), DR: { Font: look } });
    root.put('OpenAction', { S: 'JavaScript', JS: doc.newString('app.alert(1)') });
    root.put('Names', { EmbeddedFiles: { Names: [doc.newString('rincian.xml'), core.createFileSpec(doc, { name: 'rincian.xml', bytes: Buffer.from('<total>1500000</total>') })] } });
  });
  // Hampir semua PDF dari Office membawa nomor riwayat di metadatanya; kehilangannya tidak berarti apa-apa bagi pengguna.
  const plain = alter(await writePdf(at('i', 'biasa.pdf'), ['Laporan biasa']), 'compress', (doc, root) => {
    const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description rdf:about="" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"><xmpMM:DocumentID>uuid:1</xmpMM:DocumentID></rdf:Description></rdf:RDF></x:xmpmeta>';
    root.put('Metadata', doc.addStream(xmp, { Type: 'Metadata', Subtype: 'XML' }));
  });
  const run = (conformance) => runBatch({ items: [{ filePath: rich, password: 'buka' }, { filePath: plain }], steps: [{ action: 'pdfa', options: { conformance } }], outputMode: 'folder', outputDir: at('i', conformance) });
  const archive = await run('2b');
  assert.equal(archive.succeeded, 2, JSON.stringify(archive.results));
  const [told, quiet] = archive.results.map((r) => r.warnings);
  for (const part of [/^Password dan pembatasan/, /^1 kolom formulir diratakan/, /JavaScript .* dihapus/, /^Lampiran dihapus: rincian\.xml/, /^1 komentar tersembunyi dihapus/]) assert.ok(told.some((w) => part.test(w)), `${part}: ${JSON.stringify(told)}`);
  assert.deepEqual(quiet, []);
  assert.ok(!(await run('3b')).results[0].warnings.some((w) => /Lampiran/.test(w)), 'PDF/A-3b mempertahankan lampiran');
});

test('tiga file dikerjakan sekaligus, dan setiap hasil dilaporkan begitu selesai', async () => {
  const { during, context } = fakeEngine();
  const items = plainFiles('j', ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf']);
  const seen = [];
  const job = runBatch({ items, steps: FLATTEN, suffix: '_x' }, (p) => seen.push(p), context);
  (await during('a.pdf', 'b.pdf', 'c.pdf'))[1].done();
  const next = await during('a.pdf', 'c.pdf', 'd.pdf');
  const [told] = seen.filter((p) => p.result);
  assert.deepEqual([told.result.id, told.result.ok, told.result.outputFileName, told.running], [2, true, 'b_x.pdf', [1, 3]]);
  assert.match(told.message, /^a\.pdf: .*, bersama 1 file lain$/);
  assert.equal(fs.readFileSync(at('j', 'b_x.pdf'), 'utf8'), 'hasil b.pdf', 'hasilnya sudah tersimpan selagi file lain dikerjakan');
  next.reverse().forEach((c) => c.done());
  const res = await job;
  assert.deepEqual(res.results.map((r) => r.id), [1, 2, 3, 4], 'urutan hasil mengikuti daftarnya');
  assert.equal(seen.filter((p) => p.result).length, 4);
  assert.ok(seen.every((p, i) => p.current < 4 && (!i || p.current >= seen[i - 1].current)));
});

test('jumlah file sekaligus mengikuti memori, ukuran file, dan prosesor', async () => {
  const tight = fakeEngine();
  const job = runBatch({ items: plainFiles('k', ['a.pdf', 'b.pdf']), steps: FLATTEN }, null, { ...tight.context, freeMemory: () => 1.5 * GB });
  (await tight.during('a.pdf'))[0].done();
  (await tight.during('b.pdf'))[0].done();
  assert.ok((await job).ok);
  assert.deepEqual([1, 2, 4, 6, 32].map((cores) => service.lanesFor(cores)), [1, 1, 2, 3, 3]);
  assert.equal(service.lanesFor(32, [{ action: 'sign', options: { windowsCertificate: 'abc' } }]), 1, 'pertanyaan PIN tidak boleh bertumpuk');
  assert.ok(service.memoryFor(500 * 1024 * 1024) > 2 * GB && service.memoryFor(1, true) > service.memoryFor(1), 'file besar dan pengenalan teks butuh lebih banyak');
});

test('file yang membuat mesin berhenti dicoba sekali lagi sendirian, lalu ditandai gagal tanpa mengganggu yang lain', async () => {
  const { during, calls, context } = fakeEngine();
  const crash = { ok: false, code: 'ENGINE_STOPPED', error: 'Mesin PDF berhenti mendadak.' };
  const job = runBatch({ items: plainFiles('l', ['berat.pdf', 'sekali.pdf', 'biasa.pdf']), steps: FLATTEN, suffix: '_x' }, null, context);
  const [berat, sekali, biasa] = await during('berat.pdf', 'sekali.pdf', 'biasa.pdf');
  berat.answer(crash);
  sekali.answer({ ok: false, code: 'OUT_OF_MEMORY', error: 'Memori habis.' });
  await during('biasa.pdf');
  biasa.done();
  (await during('berat.pdf'))[0].answer(crash);
  (await during('sekali.pdf'))[0].done();
  const res = await job;
  assert.deepEqual(res.results.map((r) => r.ok), [false, true, true]);
  assert.match(res.results[0].error, /dua kali berhenti/);
  assert.equal(calls.length, 5);

  // File yang sedang disimpan program lain juga: sesudah file lainnya selesai, biasanya program itu sudah selesai.
  const other = fakeEngine();
  const changed = { ok: false, code: 'READ_FAILED', error: 'File ini berubah selagi dibaca.' };
  const again = runBatch({ items: plainFiles('l2', ['disimpan.pdf', 'terputus.pdf']), steps: FLATTEN, suffix: '_x' }, null, other.context);
  for (const call of await other.during('disimpan.pdf', 'terputus.pdf')) call.answer(changed);
  (await other.during('disimpan.pdf'))[0].done();
  (await other.during('terputus.pdf'))[0].answer(changed);
  assert.deepEqual((await again).results.map((r) => [r.ok, r.code]), [[true, undefined], [false, 'READ_FAILED']]);
  assert.equal(other.calls.length, 4);
});

test('membatalkan menyimpan dan menyebutkan yang sudah selesai; sisanya tidak meninggalkan apa pun', async () => {
  for (const [outputMode, old] of [['same'], ['zip'], ['zip', 'arsip bulan lalu, lengkap']]) {
    const { during, calls, context } = fakeEngine();
    const folder = `m-${outputMode}${old ? '-lama' : ''}`;
    const items = plainFiles(folder, ['a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf']);
    if (old) fs.writeFileSync(at(folder, 'semua.zip'), old);
    const abort = new AbortController();
    const workDir = at(`kerja-${outputMode}`);
    const job = runBatch({ items, steps: FLATTEN, suffix: '_x', outputMode, zipPath: at(folder, 'semua.zip') }, null, { ...context, signal: abort.signal, makeTempDir: () => (fs.mkdirSync(workDir), workDir) });
    (await during('a.pdf', 'b.pdf', 'c.pdf'))[0].done();
    await during('b.pdf', 'c.pdf', 'd.pdf');
    abort.abort();
    const res = await job;
    assert.deepEqual([res.ok, res.stopped, res.succeeded, res.failed, res.unfinished], [true, true, 1, 0, 4]);
    assert.deepEqual(res.results.map((r) => r.id), [1]);
    assert.ok(!calls.some((c) => c.name === 'e.pdf'), 'yang belum mulai tidak dimulai');
    const made = old ? 'semua (2).zip' : outputMode === 'zip' ? 'semua.zip' : 'a_x.pdf';
    assert.deepEqual(fs.readdirSync(at(folder)).filter((n) => !items.some((i) => i.filePath.endsWith(n))), old ? [made, 'semua.zip'] : [made]);
    if (outputMode === 'zip') assert.deepEqual(Object.keys((await require('jszip').loadAsync(fs.readFileSync(at(folder, made)))).files), ['a_x.pdf']);
    if (old) {
      assert.equal(fs.readFileSync(at(folder, 'semua.zip'), 'utf8'), old, 'arsip yang lengkap tidak ditukar dengan yang baru separuh jalan');
      assert.match(res.warnings.join(), /^"semua\.zip" yang lama tidak diganti karena prosesnya dihentikan/);
    } else if (outputMode === 'zip') assert.deepEqual(res.warnings, []);
    assert.equal(fs.existsSync(workDir), false);
  }
  const { during, context } = fakeEngine();
  const abort = new AbortController();
  const job = runBatch({ items: plainFiles('m2', ['a.pdf']), steps: FLATTEN }, null, { ...context, signal: abort.signal });
  await during('a.pdf');
  abort.abort();
  assert.equal((await job).cancelled, true);
});

test('file yang muncul di tengah pekerjaan tidak ditimpa, dan dua file bernama sama tidak berebut', async () => {
  const { during, context } = fakeEngine();
  const items = [...plainFiles('n1', ['sama.pdf']), ...plainFiles('n2', ['sama.pdf'])].map((item, i) => ({ ...item, id: i + 1 }));
  const job = runBatch({ items, steps: FLATTEN, outputMode: 'folder', outputDir: at('n3') }, null, context);
  const [first, second] = await during('sama.pdf', 'sama.pdf');
  fs.mkdirSync(at('n3'));
  fs.writeFileSync(at('n3', 'sama.pdf'), 'milik program lain');
  second.done();
  first.done();
  const res = await job;
  assert.deepEqual(res.results.map((r) => r.outputFileName), ['sama (3).pdf', 'sama (2).pdf']);
  assert.equal(fs.readFileSync(at('n3', 'sama.pdf'), 'utf8'), 'milik program lain');
  assert.equal(fs.readdirSync(at('n3')).length, 3, 'tidak ada sisa file kerja');
});

test('tambahan nama dengan karakter terlarang tetap menjadi satu nama file di folder yang benar', async () => {
  const file = await writePdf(at('s', 'surat.pdf'), ['Surat']);
  for (const suffix of [' 12/12', ' 10:30', '..\\luar', ' final?']) {
    const res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'rotate' }], suffix });
    assert.ok(res.ok, `${suffix}: ${res.error}`);
  }
  assert.deepEqual(fs.readdirSync(at('s')).sort(), ['surat 10_30.pdf', 'surat 12_12.pdf', 'surat final_.pdf', 'surat.._luar.pdf', 'surat.pdf']);
});

test('arsip ZIP yang gagal ditulis tidak menyebut filenya selesai', async () => {
  const file = await writePdf(at('o', 'x.pdf'), ['X']);
  const res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'rotate' }], outputMode: 'zip', zipPath: at('o', 'tidak-ada', 'semua.zip') });
  assert.equal(res.ok, false);
  assert.match(res.error, /ZIP/);
  assert.deepEqual([res.results.length, res.succeeded], [0, 0]);
  assert.deepEqual(fs.readdirSync(at('o')), ['x.pdf']);
});

test('arsip ZIP lama yang sedang dibuka aplikasi lain: hasilnya disimpan dengan nama lain, tidak dibuang', async () => {
  const file = await writePdf(at('q', 'x.pdf'), ['X']);
  const zipPath = at('q', 'semua.zip');
  fs.writeFileSync(zipPath, 'arsip lama');
  const EXCLUSIVE = 0x10000000; // UV_FS_O_EXLOCK: dibuka tanpa berbagi, seperti aplikasi lain yang memakai filenya
  const lock = fs.openSync(zipPath, fs.constants.O_RDWR | EXCLUSIVE);
  let res;
  try {
    res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'rotate' }], outputMode: 'zip', zipPath });
  } finally {
    fs.closeSync(lock);
  }
  assert.ok(res.ok, res.error);
  assert.deepEqual([res.outputFileName, res.succeeded], ['semua (2).zip', 1]);
  assert.match(res.warnings.join(), /"semua\.zip" yang lama tidak bisa diganti.*"semua \(2\)\.zip"/);
  assert.deepEqual(Object.keys((await require('jszip').loadAsync(fs.readFileSync(res.outputPath))).files), ['x.pdf']);
  assert.equal(fs.readFileSync(zipPath, 'utf8'), 'arsip lama');
  assert.deepEqual(fs.readdirSync(at('q')).sort(), ['semua (2).zip', 'semua.zip', 'x.pdf'], 'tidak ada sisa file kerja');
  const free = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'rotate' }], outputMode: 'zip', zipPath });
  assert.deepEqual([free.outputPath, free.warnings], [zipPath, []], 'arsip lama yang tidak dipakai diganti seperti biasa');
});

test('file asli yang bertanda hanya-baca tetap bisa disimpan walau semua langkahnya dilewati', async () => {
  const file = await writePdf(at('r', 'arsip.pdf'), ['Dari CD']);
  fs.chmodSync(file, 0o444);
  try {
    const res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'unlock' }], suffix: '_x' });
    assert.ok(res.ok, res.error);
    assert.equal(digest(res.results[0].outputPath), digest(file));
    fs.appendFileSync(res.results[0].outputPath, ' '); // hasilnya milik pengguna, jadi tidak ikut hanya-baca
  } finally {
    fs.chmodSync(file, 0o666);
  }
});

test('kompres sampai ukuran tertentu: catatan, peringatan bila tidak tercapai, dan bila langkah sesudahnya menambah isi', async () => {
  const targetBytes = 10 * 1024;
  const small = await writePdf(at('p', 'kecil.pdf'), ['Sudah kecil']);
  const noise = Array.from({ length: 900 }, (_, i) => require('node:crypto').createHash('sha256').update(String(i)).digest('hex'));
  const stubborn = await writePdf(at('p', 'bandel.pdf'), noise);
  const compress = { action: 'compress', options: { level: 'target', targetBytes } };
  const res = await runBatch({ items: [{ filePath: small }, { filePath: stubborn }], steps: [compress], suffix: '_x' });
  assert.ok(res.ok, res.error);
  assert.match(res.results[0].notes.join(), /sudah di bawah ukuran yang diminta/);
  assert.deepEqual(res.results[0].warnings, []);
  assert.match(res.results[1].warnings.join(), /^Ukuran 10 KB tidak tercapai/);
  assert.equal(res.results[1].ok, true, 'hasil terkecilnya tetap disimpan');
  const again = await runBatch({ items: [{ filePath: res.results[1].outputPath }], steps: [compress], suffix: '_lagi' });
  assert.equal(again.results[0].warnings.length, 1, 'tidak boleh menyalahkan langkah sesudahnya, karena tidak ada');
  assert.match(again.results[0].warnings[0], /sudah optimal.*ukuran 10 KB tidak bisa dicapai/);
  const archived = await runBatch({ items: [{ filePath: small }], steps: [compress, { action: 'pdfa' }], suffix: '_arsip' });
  assert.ok(archived.results[0].outputSize > targetBytes, String(archived.results[0].outputSize));
  assert.match(archived.results[0].warnings.join(), /Langkah sesudah Kompres menambah isi filenya, .* lebih dari 10 KB/);
});

test('permintaan yang tidak lengkap ditolak sebelum ada yang ditulis', async () => {
  const file = await writePdf(at('g', 'x.pdf'), ['X']);
  const items = [{ filePath: file }];
  for (const [payload, message] of [
    [{ items: [], steps: [{ action: 'flatten' }] }, /Tambahkan file/],
    [{ items }, /minimal satu langkah/],
    [{ items, steps: [{ action: 'sulap' }] }, /tidak dikenal/],
    [{ items, steps: [{ action: 'flatten' }], outputMode: 'folder' }, /folder tujuan/],
    [{ items, steps: [{ action: 'flatten' }], outputMode: 'zip' }, /ZIP/],
    [{ items, format: 'exe' }, /tidak dikenal/],
  ]) {
    const res = await runBatch(payload);
    assert.equal(res.ok, false);
    assert.match(res.error, message);
  }
  assert.deepEqual(fs.readdirSync(at('g')), ['x.pdf']);
});

test('setiap langkah punya nama untuk ditampilkan', () => {
  for (const [key, action] of Object.entries(ACTIONS)) assert.ok(action.label && typeof action.run === 'function', key);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`  ok   ${name}`);
    } catch (err) {
      failed++;
      console.log(`  GAGAL ${name}\n       ${err.stack}`);
    }
  }
  await require('../src/main/pdf-ocr-engine').releaseOcrWorkers?.();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} dari ${cases.length} uji gagal` : `Semua ${cases.length} uji proses banyak file lolos`);
  process.exit(failed ? 1 : 0);
})();
