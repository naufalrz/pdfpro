// Uji "Proses Banyak File": urutan langkah, password antarlangkah, kegagalan sebagian, penamaan, dan ZIP.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { runBatch, ACTIONS, FORMATS } = require('../src/main/pdf-batch-engine');
const { protectPdf } = require('../src/main/pdf-security-engine');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-massal-'));
const at = (...parts) => path.join(dir, ...parts);
const digest = (f) => require('node:crypto').createHash('sha256').update(fs.readFileSync(f)).digest('hex');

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
    (p) => seen.push(p)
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

test('langkah yang tidak dibutuhkan dilewati dengan catatan', async () => {
  const file = await writePdf(at('d', 'teks.pdf'), ['Sudah berteks, jadi tidak perlu dikenali lagi.']);
  const res = await runBatch({ items: [{ filePath: file }], steps: [{ action: 'unlock' }, { action: 'ocr' }], suffix: '_x' });
  assert.ok(res.ok, res.error);
  assert.equal(res.results[0].notes.length, 2, JSON.stringify(res.results[0]));
  assert.equal(digest(res.results[0].outputPath), digest(file));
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
