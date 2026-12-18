// Pengujian pencarian di banyak file: folder, password, file bermasalah, dan daftar Excel-nya.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const core = require('../src/main/pdf-core');
const { searchFiles, exportSearchResults } = require('../src/main/pdf-search-engine');
const session = require('../src/main/pdf-session-engine');
const { fillAndCreateFormFields } = require('../src/main/pdf-forms-engine');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    console.error(`  [FAIL] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}
const ok = (r) => {
  assert.equal(r.ok, true, r.error);
  return r;
};

(async () => {
  const mupdf = await core.getMuPDF();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-cari-'));
  const p = (...parts) => {
    const full = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    return full;
  };
  /** pages: [baris teks, …] per halaman. */
  function makePdf(target, pages, { title = '', outline = [], notes = [], save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const quote = (s) => s.replace(/[()\\]/g, '\\$&').replace(/[\x80-\xff]/g, (c) => `\\${c.charCodeAt(0).toString(8)}`);
    for (const lines of pages) {
      const ops = lines.map((line, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${quote(line)}) Tj ET`).join('\n');
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font } }), ops));
    }
    if (title) doc.setMetaData('info:Title', title);
    const it = doc.outlineIterator();
    for (const [text, page] of outline) it.insert({ title: text, uri: `#page=${page}`, open: true });
    for (const [pageIndex, text] of notes) {
      const annot = doc.loadPage(pageIndex).createAnnotation('Text');
      annot.setRect([100, 100, 120, 120]);
      annot.setContents(text);
      annot.update();
    }
    fs.writeFileSync(target, doc.saveToBuffer(save).asUint8Array());
    doc.destroy();
    return target;
  }

  const arsip = p('arsip', 'x').slice(0, -2);
  makePdf(p('arsip', 'Surat 2.pdf'), [['Surat biasa tanpa nomor.'], ['Nomor kontrak 045/SPK/2026 dan kontrak lama.', 'KONTRAK baru']]);
  makePdf(p('arsip', 'Surat 10.pdf'), [['Tidak ada apa-apa di sini.']], { title: 'Daftar kontrak kebun', outline: [['Lampiran kontrak', 1]], notes: [[0, 'Cek lagi kontrak ini sebelum rapat']] });
  makePdf(p('arsip', 'lama', 'Berita acara.pdf'), [['Para pihak menyetujui per-', 'janjian ini tanpa syarat.'], ['Andr\xe9 menandatangani kontraktor.']]);
  makePdf(p('arsip', 'lama', 'Rahasia.pdf'), [['Kontrak rahasia']], { save: 'compress,encrypt=aes-256,user-password=buka123,owner-password=tuan' });
  fs.writeFileSync(p('arsip', 'rusak.pdf'), 'ini bukan PDF kontrak');
  fs.writeFileSync(p('arsip', 'catatan.txt'), 'kontrak');
  {
    const doc = new mupdf.PDFDocument();
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 40], false);
    px.clear(240);
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Im1: doc.addImage(new mupdf.Image(px.asPNG())) } }), 'q 595 0 0 842 0 0 cm /Im1 Do Q'));
    fs.writeFileSync(p('arsip', 'Hasil scan.pdf'), doc.saveToBuffer('compress').asUint8Array());
    doc.destroy();
  }
  const names = (r) => r.files.map((f) => f.fileName);

  console.log('Menguji pencarian di banyak file...');

  await test('Satu folder: halaman, urutan temuan, dan potongan kalimatnya benar; file bukan PDF diabaikan', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak', everywhere: false }));
    assert.deepEqual(names(r), ['Surat 2.pdf', 'Berita acara.pdf']);
    assert.deepEqual(r.files[0].matches.map((m) => [m.kind, m.pageIndex, m.nth, m.text]), [['text', 1, 0, 'kontrak'], ['text', 1, 1, 'kontrak'], ['text', 1, 2, 'KONTRAK']]);
    assert.deepEqual([r.files[0].matches[0].before, r.files[0].matches[0].after.slice(0, 17)], ['Nomor ', ' 045/SPK/2026 dan']);
    assert.deepEqual([r.fileCount, r.searched, r.matchCount, r.truncated], [6, 4, 4, false]);
  });

  await test('Nama file, judul, daftar isi, dan komentar ikut dicari, dan bisa dimatikan', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak', subfolders: false }));
    assert.deepEqual(r.files.find((f) => f.fileName === 'Surat 10.pdf').matches.map((m) => m.kind), ['title', 'bookmark', 'comment']);
    const byFileName = ok(await searchFiles({ places: [arsip], query: 'berita acara' }));
    assert.deepEqual(byFileName.files.map((f) => [f.fileName, f.matches[0].kind]), [['Berita acara.pdf', 'name']]);
  });

  await test('Subfolder bisa dilewati, dan file yang dipilih dua kali hanya dicari sekali', async () => {
    const top = ok(await searchFiles({ places: [arsip], query: 'kontrak', subfolders: false, everywhere: false }));
    assert.deepEqual(names(top), ['Surat 2.pdf']);
    const file = path.join(arsip, 'Surat 2.pdf');
    const twice = ok(await searchFiles({ places: [file, arsip, file.toUpperCase()], query: '045', subfolders: false, everywhere: false }));
    assert.deepEqual(names(twice), ['Surat 2.pdf']);
    assert.equal(twice.fileCount, 4);
  });

  await test('File terkunci, rusak, dan hasil scan dilaporkan; password yang cocok membukanya', async () => {
    const r = ok(await searchFiles({ places: [arsip], query: 'kontrak' }));
    assert.deepEqual(r.skipped.map((s) => [path.basename(s.filePath), s.code]), [['rusak.pdf', 'INVALID'], ['Rahasia.pdf', 'PASSWORD_REQUIRED']]);
    assert.deepEqual(r.noText.map((s) => path.basename(s.filePath)), ['Hasil scan.pdf']);
    const open = ok(await searchFiles({ places: [arsip], query: 'kontrak', passwords: ['salah', 'buka123'], everywhere: false }));
    const secret = open.files.find((f) => f.fileName === 'Rahasia.pdf');
    assert.deepEqual([secret.password, secret.total], ['buka123', 1]);
    assert.deepEqual(open.skipped.map((s) => s.code), ['INVALID']);
  });

  await test('Isian formulir dan kotak teks ikut dicari, dengan nomor temuan yang sama seperti di pembaca', async () => {
    const at = (yNorm) => ({ pageIndex: 0, xNorm: 0.1, yNorm, wNorm: 0.5, hNorm: 0.04 });
    const plain = makePdf(p('isian', 'kosong.pdf'), [['Nama pemohon: Zulkarnain']]);
    const file = p('isian', 'terisi.pdf');
    ok(await fillAndCreateFormFields({ filePath: plain, outputPath: file, newFields: [{ kind: 'text', name: 'nama', value: 'Zulkarnain Hakim', ...at(0.3) }, { kind: 'comb', name: 'nik', maxLength: 16, value: '3273012345678901', ...at(0.4) }] }));
    const { sessionId } = ok(await session.sessionOpen({ filePath: file }));
    ok(await session.sessionAnnotate({ sessionId, actions: [{ action: 'create', spec: { type: 'freetext', contents: 'Persetujuan direksi untuk Zulkarnain', ...at(0.6) } }] }));
    ok(await session.sessionSave({ sessionId }));
    for (const everywhere of [false, true]) {
      const [found] = ok(await searchFiles({ places: [file], query: 'zulkarnain', everywhere })).files;
      assert.deepEqual(found.matches.map((m) => [m.kind, m.pageIndex, m.nth]), [['text', 0, 0], ['text', 0, 1], ['text', 0, 2]]);
      const reader = ok(await session.sessionSearch({ sessionId, query: 'zulkarnain' })).matches;
      assert.deepEqual(reader.map((m) => m.before.trim()), ['Nama pemohon:', 'Persetujuan direksi untuk', 'Persetujuan direksi untuk Zulkarnain']);
      found.matches.forEach((m) => assert.equal(m.before, reader[m.nth].before, `temuan ke-${m.nth + 1}`));
    }
    await session.sessionClose({ sessionId });
    for (const query of ['direksi', '3273012345678901']) assert.equal(ok(await searchFiles({ places: [file], query })).matchCount, 1, query);
  });

  await test('Kata utuh, huruf besar kecil, aksen, kata terpenggal, dan pola', async () => {
    const hits = async (query, options = {}) => ok(await searchFiles({ places: [arsip], query, everywhere: false, ...options })).files.flatMap((f) => f.matches.map((m) => m.text));
    assert.deepEqual(await hits('kontrak', { wholeWord: true }), ['kontrak', 'kontrak', 'KONTRAK']);
    assert.deepEqual(await hits('KONTRAK', { caseSensitive: true }), ['KONTRAK']);
    assert.deepEqual(await hits('andre'), ['Andr\xe9']);
    assert.deepEqual(await hits('perjanjian'), ['per- janjian']);
    assert.deepEqual(await hits('\\d{3}/SPK/\\d{4}', { regex: true }), ['045/SPK/2026']);
    const wrong = await searchFiles({ places: [arsip], query: '(', regex: true });
    assert.equal(wrong.ok, false);
    assert.match(wrong.error, /Pola regex tidak valid/);
  });

  await test('Permintaan kosong, folder kosong, dan folder yang hilang dijelaskan', async () => {
    const blank = p('kosong', 'x').slice(0, -2);
    assert.equal((await searchFiles({ places: [arsip], query: '  ' })).code, 'EMPTY_QUERY');
    assert.match((await searchFiles({ places: [blank], query: 'a' })).error, /Tidak ada file PDF/);
    assert.match((await searchFiles({ places: [path.join(root, 'tidak-ada')], query: 'a' })).error, /tidak bisa dibaca/);
    const partly = ok(await searchFiles({ places: [path.join(root, 'tidak-ada'), arsip], query: '045' }));
    assert.equal(partly.unreadable.length, 1);
  });

  await test('Hasil datang bertahap dan lengkap, dan hasil yang terlalu banyak dibatasi per file', async () => {
    const many = p('banyak', 'x').slice(0, -2);
    for (let i = 1; i <= 60; i++) makePdf(p('banyak', `${i}.pdf`), Array.from({ length: 8 }, () => Array.from({ length: i === 1 ? 35 : 2 }, (_, k) => `baris ${k} kata sama`)));
    const steps = [];
    const r = ok(await searchFiles({ places: [many], query: 'sama', everywhere: false }, (step) => steps.push(step)));
    assert.deepEqual(names(r).slice(0, 3), ['1.pdf', '2.pdf', '3.pdf']);
    assert.deepEqual([r.files[0].total, r.files[0].matches.length, r.truncated], [280, 200, true]);
    assert.equal(r.matchCount, 280 + 59 * 16);
    assert.ok(steps.length >= 2, `kabar: ${steps.length}`);
    const early = steps.flatMap((s) => s.found);
    assert.ok(early.length > 0 && early.every((f, i) => f === r.files[i]), 'kabar bertahap = awal dari hasil akhirnya, tanpa pengulangan');
    assert.match(steps.at(-1).message, /dari 60: \d+\.pdf/);
  });

  await test('Daftar Excel: satu baris per temuan, nama file bisa diklik, dan teks tidak pernah menjadi rumus', async () => {
    makePdf(p('rumus', '=HYPERLINK.pdf'), [['=1+1 kontrak']]);
    const r = ok(await searchFiles({ places: [arsip, path.join(root, 'rumus')], query: 'kontrak' }));
    const saved = ok(await exportSearchResults({ query: 'kontrak', files: r.files, outputPath: p('hasil.xlsx') }));
    const book = new ExcelJS.Workbook();
    await book.xlsx.readFile(saved.outputPath);
    const sheet = book.worksheets[0];
    assert.equal(sheet.rowCount, 1 + r.files.reduce((n, f) => n + f.matches.length, 0));
    const rows = sheet.getSheetValues().slice(2);
    const letter = rows.find((row) => row[1].text === 'Surat 2.pdf');
    assert.deepEqual([letter[2], letter[3]], [2, 'Isi halaman']);
    assert.equal(decodeURIComponent(letter[1].hyperlink), `file:///${path.join(arsip, 'Surat 2.pdf').replace(/\\/g, '/')}`);
    assert.match(letter[4].richText.map((t) => t.text).join(''), /Nomor kontrak 045/);
    assert.equal(rows.find((row) => row[3] === 'Judul')[2] ?? null, null);
    sheet.eachRow((row) => row.eachCell((cell) => assert.notEqual(cell.type, ExcelJS.ValueType.Formula)));
  });

  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\n${passed} pengujian pencarian banyak file lolos.`);
})();
