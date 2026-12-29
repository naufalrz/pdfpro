// Uji layar: setiap alat yang bekerja dengan file dijalankan dari memilih file sampai hasilnya tersimpan, lalu isi hasilnya diperiksa.
// Gabungkan, Buat PDF, Edit PDF, Sensor, dan Periksa Dokumen sudah punya uji sendiri di berkas lain.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, ROOT } = require('./app');
const { makePdf, textsOf, notesOf } = require('./files');
const { writeScan } = require('../scan-page');
const { letterItems, photograph, scanSheet, writeSheets } = require('../dirty-scan');
const main = (name) => require(path.join(ROOT, 'src', 'main', name));
const core = main('pdf-core.js');
const signer = main('pdf-digital-sign-engine.js');
const forms = main('pdf-forms-engine.js');
const JSZip = require('jszip');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-alat-'));
const at = (...name) => path.join(tmp, ...name);
const q = JSON.stringify;
const must = (res) => {
  assert.ok(res.ok, res.error);
  return res;
};
const pages = (title, count) => Array.from({ length: count }, (_, i) => [`${title} ${i + 1}`]);

/** Buka hasilnya dengan MuPDF dan ambil sesuatu darinya. */
async function look(file, take, password = '') {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument(fs.readFileSync(file));
  try {
    if (password) assert.ok(doc.authenticatePassword(password), 'password hasilnya tidak cocok');
    return take(doc, mupdf);
  } finally {
    doc.destroy();
  }
}
const sizesOf = (file) => look(file, (doc) => Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).getBounds()).map(([x0, y0, x1, y1]) => [x1 - x0, y1 - y0].map(Math.round)));
/** Bagian yang tidak putih di sebuah kotak halaman, dalam pecahan 0 sampai 1. */
const inkIn = (file, { pageIndex = 0, xNorm, yNorm, wNorm, hNorm }) =>
  look(file, (doc, mupdf) => {
    const px = doc.loadPage(pageIndex).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, false, true);
    const [w, h] = [px.getWidth(), px.getHeight()];
    const bytes = px.getPixels();
    let dark = 0;
    let all = 0;
    for (let y = Math.ceil(yNorm * h); y < Math.floor((yNorm + hNorm) * h); y++) for (let x = Math.ceil(xNorm * w); x < Math.floor((xNorm + wNorm) * w); x++, all++) if (bytes[y * px.getStride() + x] < 200) dark++;
    return dark / all;
  });
/** Warna halaman di sebuah titik (dari kiri atas, dalam poin). */
const colorAt = (file, x, y, pageIndex = 0) =>
  look(file, (doc, mupdf) => {
    const px = doc.loadPage(pageIndex).toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
    return [...px.getPixels().slice(y * px.getStride() + x * 3, y * px.getStride() + x * 3 + 3)];
  });
/** Isi sebuah berkas di dalam ZIP, termasuk dokumen Office; tanpa nama berkas: daftar isinya. */
async function unzip(file, name = null) {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  return name ? zip.file(name).async('string') : Object.keys(zip.files);
}
const words = (xml) => xml.replace(/<[^>]+>/g, '');

/** Halaman berisi foto 1400 piksel selebar halaman, jadi kira-kira 220 dpi. */
function addPhoto(mupdf, doc) {
  const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1400, 900], false);
  const bytes = px.getPixels();
  for (let i = 0; i < bytes.length; i++) bytes[i] = 90 + ((i * 7919) % 61) + (((i / 4200) | 0) % 90);
  const photo = doc.addImage(new mupdf.Image(px.asJPEG(95)));
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Foto: photo } }), 'q 451 0 0 290 72 400 cm /Foto Do Q'));
}

async function run() {
  const report = await makePdf(at('laporan.pdf'), pages('Laporan', 4));
  const letter = await makePdf(at('surat.pdf'), pages('Surat', 2));
  const photo = await makePdf(at('foto.pdf'), pages('Album', 1), addPhoto);
  const certificate = { certPath: at('penanda.p12'), password: 'sertifikat-uji' };
  must(await signer.generateSelfSignedP12({ commonName: 'Penanda Uji', keyType: 'p256', password: certificate.password, outputPath: certificate.certPath }));

  const { win, page, until, menu, step, finish, answers } = await start();
  const tool = (view) => `S.tools[${q(view)}].tool`;
  const settled = (view, condition, what = condition) => until(`(() => { const t = ${tool(view)}; return ${condition}; })()`, `${view}: ${what}`);
  /** Tekan tombol yang terlihat menurut tulisannya. */
  const press = async (text, within = 'body') => {
    const find = `[...document.querySelectorAll(${q(`${within} button`)})].find((b) => b.offsetParent && !b.disabled && [b.textContent.trim(), b.title].includes(${q(text)}))`;
    await until(find, `tombol ${text}`);
    await page(`${find}.click()`);
  };

  /** Buka file di sebuah alat dan atur pilihannya. `fill` memakai `t` (alatnya) dan `isi(kendali, nilai)`. */
  async function open(view, files, { mode = null, fill = '' } = {}) {
    answers.save.length = answers.open.length = 0; // sisa langkah yang gagal tidak menjawab dialog milik langkah ini
    await page(`S.switchView(${q(view)}); const t = ${tool(view)}; if (t.kind === 'multi') t.files.clear(); await t.take(${q([files].flat())}); ${mode ? `t.setMode(${q(mode)});` : ''}`);
    await settled(view, `t.state === 'ready' && (t.kind !== 'multi' || t.files.items.every((i) => i.state !== 'reading')) && (!t.viewer || t.viewer.mounted.get(0)?.baseKey)`, 'file terbuka');
    if (fill) await page(`const t = ${tool(view)}; const isi = (control, value) => { control.value = value; for (const kind of ['input', 'change']) control.dispatchEvent(new Event(kind, { bubbles: true })); }; ${fill}`);
  }
  /** Tekan tombol utamanya, simpan ke `save`, dan tunggu sampai alat itu menyebut hasilnya. */
  async function save(view, target, button = null) {
    await settled(view, `!t.busy && ${button ? 'true' : '!t.problem && !t.dom.run.disabled'}`, 'siap dijalankan');
    if (target) answers.save.push(target);
    await page(`${tool(view)}.hideResult()`); // hasil yang ditunggu di bawah ini, bukan hasil sebelumnya
    if (button) await press(button, `#view-${view}`);
    else await page(`${tool(view)}.dom.run.click()`);
    await settled(view, '!t.busy && !t.dom.result.hidden', 'hasil');
    const { bad, text } = await page(`const { result } = ${tool(view)}.dom; return { bad: result.classList.contains('bad'), text: result.innerText }`);
    assert.equal(bad, false, text);
    assert.deepEqual(answers.save, [], 'tempat menyimpan belum ditanyakan');
    if (target) {
      assert.ok(fs.existsSync(target), 'hasilnya tidak ada di disk');
      assert.ok(text.includes(path.basename(target)), `nama hasilnya tidak disebut: ${text}`);
    }
    return text;
  }
  const use = async (view, files, target, options) => {
    await open(view, files, options);
    return save(view, target);
  };
  /** Pilih "Folder lain" di pilihan tujuan sebuah alat. */
  const toFolder = async (view, form, name) => {
    fs.mkdirSync(at(name));
    answers.open.push(at(name));
    await page(`${tool(view)}.${form}.output.querySelector('[data-key=folder]').click()`);
    await until(`${tool(view)}.${form}.output.innerText.includes(${q(name)})`, 'folder tujuan');
  };

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('Kompres mengecilkan foto dan membiarkan teksnya', async () => {
    const text = await use('compress', photo, at('kecil.pdf'));
    assert.match(text, /hemat \d+/);
    assert.ok(fs.statSync(at('kecil.pdf')).size < fs.statSync(photo).size * 0.8);
    assert.deepEqual(await textsOf(at('kecil.pdf')), ['Album 1', '']);
  });

  await step('Pisah: satu file per halaman, dan beberapa halaman ke satu file', async () => {
    await open('split', report);
    await toFolder('split', 'form', 'terpisah');
    await save('split', null);
    const parts = fs.readdirSync(at('terpisah')).sort();
    assert.equal(parts.length, 4);
    assert.deepEqual((await Promise.all(parts.map((name) => textsOf(at('terpisah', name))))).flat(), ['Laporan 1', 'Laporan 2', 'Laporan 3', 'Laporan 4']);
    await use('split', report, at('petikan.pdf'), { fill: `isi(t.form.method, 'extract'); t.form.pick.input.value = '2, 4'; t.form.pick.input.dispatchEvent(new Event('input', { bubbles: true }));` });
    assert.deepEqual(await textsOf(at('petikan.pdf')), ['Laporan 2', 'Laporan 4']);
  });

  await step('Atur Halaman menghapus halaman, lalu Simpan Sebagai menulis file baru', async () => {
    await page(`S.switchView('organize'); await ${tool('organize')}.take([${q(report)}])`);
    await until(`S.reader.current()?.filePath === ${q(report)} && S.reader.current().state === 'open'`, 'dokumen di pembaca');
    await press('Pilih beberapa halaman sekaligus', '#view-reader');
    await press('Pilih Halaman Ganjil', '.pop-menu');
    await press('Hapus halaman', '#view-reader');
    await until(`S.reader.current().info.pages.length === 2`, 'halaman terhapus');
    answers.save.push(at('diatur.pdf'));
    menu('save-pdf-as');
    await until(`!S.reader.current().info.dirty && S.reader.current().filePath.endsWith('diatur.pdf')`, 'tersimpan');
    assert.deepEqual(await textsOf(at('diatur.pdf')), ['Laporan 2', 'Laporan 4']);
    assert.equal((await textsOf(report)).length, 4, 'file asalnya tetap utuh');
  });

  await step('Komentar diekspor ke XFDF', async () => {
    await page(`S.switchView('review'); await ${tool('review')}.take([${q(letter)}])`);
    await until(`S.reader.current()?.filePath === ${q(letter)} && S.reader.current().state === 'open'`, 'dokumen di pembaca');
    await page(`await S.reader.change(S.reader.current(), 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: 0, xNorm: 0.5, yNorm: 0.3, wNorm: 0.04, hNorm: 0.03, author: 'Uji', contents: 'Mohon diperiksa' } }], label: 'Tambah catatan' })`);
    await until(`/Mohon diperiksa/.test(document.querySelector('#view-reader .rd-panel')?.innerText)`, 'komentar di daftar');
    await press('Tindakan komentar', '#view-reader');
    answers.save.push(at('komentar.xfdf'));
    await press('Ekspor Komentar', '.pop-menu');
    await until(`/komentar\\.xfdf/.test(document.getElementById('toast-container').textContent)`, 'pesan tersimpan');
    assert.match(fs.readFileSync(at('komentar.xfdf'), 'utf8'), /Mohon diperiksa/);
  });

  await step('Proteksi memasang password, dan Buka Kunci melepasnya lagi', async () => {
    await use('protect', letter, at('terkunci.pdf'), { fill: `isi(t.form.pass, 'Kebun-2026'); isi(t.form.again, 'Kebun-2026');` });
    assert.equal(await look(at('terkunci.pdf'), (doc) => doc.needsPassword()), true);
    assert.equal(await look(at('terkunci.pdf'), (doc) => doc.countPages(), 'Kebun-2026'), 2);
    await open('unlock', at('terkunci.pdf'), { fill: `isi(t.form.shared, 'Kebun-2026');` });
    await press('Coba Password Ini', '#view-unlock');
    await save('unlock', null);
    assert.deepEqual(await textsOf(at('terkunci_unlocked.pdf')), ['Surat 1', 'Surat 2']);
  });

  await step('Metadata: judul ditulis, lalu data tersembunyinya dihapus', async () => {
    await open('metadata', report);
    await settled('metadata', 't.props', 'properti terbaca');
    await page(`${tool('metadata')}.info.title.value = 'Laporan Kebun'`);
    await save('metadata', at('berjudul.pdf'));
    assert.equal(await look(at('berjudul.pdf'), (doc) => doc.getMetaData('info:Title')), 'Laporan Kebun');
    await use('metadata', at('berjudul.pdf'), at('bersih.pdf'), { mode: 'hidden' });
    assert.ok(!(await look(at('bersih.pdf'), (doc) => doc.getMetaData('info:Title'))));
    assert.equal((await textsOf(at('bersih.pdf'))).length, 4);
  });

  await step('Watermark, nomor halaman, dan pencabutannya', async () => {
    await use('watermark', letter, at('cap.pdf'), { mode: 'watermark', fill: `isi(t.mark.text, 'SALINAN');` });
    assert.match((await textsOf(at('cap.pdf'))).join(), /Surat 1.*SALINAN.*Surat 2.*SALINAN/);
    await use('watermark', at('cap.pdf'), at('bernomor.pdf'), { mode: 'header' });
    assert.match((await textsOf(at('bernomor.pdf')))[1], /Halaman 2 dari 2/);
    await use('watermark', at('bernomor.pdf'), at('dicabut.pdf'), { mode: 'remove' });
    assert.deepEqual(await textsOf(at('dicabut.pdf')), ['Surat 1', 'Surat 2']);
  });

  await step('Tanda tangan gambar diketik, ditempel, dan menjadi bagian halaman', async () => {
    await open('sign', letter);
    await press('Buat Tanda Tangan', '#view-sign');
    await press('Ketik', '.modal');
    await page(`const name = document.querySelector('.modal .sg-pane input[type=text]'); name.value = 'Penanda Uji'; name.dispatchEvent(new Event('input', { bubbles: true }))`);
    await press('Pakai', '.modal');
    await settled('sign', 't.boxes.boxes.length === 1', 'tempelan di halaman');
    const spot = await page(`const { pageIndex, xNorm, yNorm, wNorm, hNorm } = ${tool('sign')}.boxes.boxes[0]; return { pageIndex, xNorm, yNorm, wNorm, hNorm }`);
    assert.equal(await inkIn(letter, spot), 0);
    await save('sign', at('ditempel.pdf'));
    assert.ok((await inkIn(at('ditempel.pdf'), spot)) > 0.01, 'tanda tangannya tidak terlihat di hasil');
  });

  await step('Tanda tangan digital dengan sertifikat, dan kolom untuk penanda tangan lain', async () => {
    await open('digisign', letter, { mode: 'sign' });
    await press('Pilih Sertifikat', '#view-digisign');
    answers.open.push(certificate.certPath);
    await press('Buka File .p12 atau .pfx', '.pop-menu');
    await until(`document.querySelector('.modal input[type=password]')`, 'pertanyaan password');
    await page(`document.querySelector('.modal input[type=password]').value = ${q(certificate.password)}`);
    await press('Buka', '.modal');
    await save('digisign', at('digital.pdf'));
    const { signatures } = must(await signer.verifyDigitalSignatures({ filePath: at('digital.pdf') }));
    assert.deepEqual(signatures.map((s) => [s.certSubjectCN, s.signatureValid]), [['Penanda Uji', true]]);
    await open('digisign', letter, { mode: 'prepare' });
    await press('Tambah Kolom', '#view-digisign');
    await save('digisign', at('kolom.pdf'));
    assert.deepEqual(must(await signer.listSignatureFields({ filePath: at('kolom.pdf') })).fields.map((f) => f.signed), [false]);
  });

  await step('Ekspor ke Word, Excel, PowerPoint, halaman web, dan teks', async () => {
    const text = {
      docx: async (file) => words(await unzip(file, 'word/document.xml')),
      xlsx: async (file) => words(await unzip(file, 'xl/sharedStrings.xml')),
      pptx: async (file) => words(await unzip(file, 'ppt/slides/slide1.xml')),
      html: (file) => words(fs.readFileSync(file, 'utf8')),
      txt: (file) => fs.readFileSync(file, 'utf8'),
    };
    for (const [mode, ext] of [['word', 'docx'], ['excel', 'xlsx'], ['powerpoint', 'pptx'], ['html', 'html'], ['text', 'txt']]) {
      await use('convert', letter, at(`surat.${ext}`), { mode });
      assert.match(await text[ext](at(`surat.${ext}`)), /Surat\s1/, ext);
    }
  });

  await step('Ekspor ke gambar, dan foto di dalam PDF diambil apa adanya', async () => {
    await use('convert', photo, at('gambar.zip'), { mode: 'image', fill: `t.image.output.querySelector('[data-key=zip]').click();` });
    const names = await unzip(at('gambar.zip'));
    assert.equal(names.length, 2);
    assert.ok(names.every((name) => name.endsWith('.png')));
    await open('convert', photo, { mode: 'pictures' });
    await toFolder('convert', 'pictures', 'isi');
    await save('convert', null);
    assert.equal(fs.readdirSync(at('isi')).length, 1);
  });

  await step('OCR membuat hasil pindai bisa dicari', async () => {
    const mupdf = await core.getMuPDF();
    writeScan(mupdf, at('pindai.pdf'), [{ text: 'Surat Perjanjian Sewa Kebun', x: 60, y: 90, size: 20 }, { text: 'Nomor 2026 tentang lahan di Medan', x: 60, y: 150, size: 14 }], { layer: 'tanpa' });
    assert.doesNotMatch((await textsOf(at('pindai.pdf')))[0], /Perjanjian/);
    const text = await use('ocr', at('pindai.pdf'), at('terbaca.pdf'));
    assert.match(text, /1 halaman dikenali/);
    assert.match((await textsOf(at('terbaca.pdf')))[0], /Perjanjian Sewa Kebun/);
  });

  await step('Hasil pindai yang sudah diberi nomor halaman tetap ditawari OCR saat diekspor ke Word', async () => {
    await use('watermark', at('pindai.pdf'), at('pindai bernomor.pdf'), { mode: 'header' });
    await open('convert', at('pindai bernomor.pdf'), { mode: 'word' });
    await settled('convert', 't.scans && !t.docx.scan.hidden && t.docx.ocr.value', 'pilihan OCR');
    const text = await save('convert', at('pindai bernomor.docx'));
    assert.match(text, /berasal dari pengenalan gambar/);
    const written = words(await unzip(at('pindai bernomor.docx'), 'word/document.xml'));
    assert.match(written, /Perjanjian Sewa Kebun/);
    assert.equal(written.split('Halaman 1 dari 1').length, 2, written);
  });

  await step('Rapikan Hasil Scan: pratinjaunya sudah bersih, dan halaman kosong hanya dihapus bila dicentang', async () => {
    const mupdf = await core.getMuPDF();
    const yellow = { paper: [238, 226, 196], dpi: 110 };
    const typed = (doc) => doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, { Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) } }, 'BT /F1 18 Tf 60 700 Td (Halaman ketikan) Tj ET'));
    writeSheets(mupdf, at('kotor.pdf'), [{ sheet: scanSheet(mupdf, letterItems(), { ...yellow, tilt: 2 }) }, { sheet: scanSheet(mupdf, [], { ...yellow, specks: 6 }) }, { sheet: scanSheet(mupdf, [{ text: 'Halaman 3', x: 270, y: 800, size: 11 }], yellow) }], { after: typed });
    assert.ok((await colorAt(at('kotor.pdf'), 20, 20))[2] < 210, 'kertas contohnya memang kuning');

    await open('tidy-scan', at('kotor.pdf'));
    const shown = () => page(`const { base } = ${tool('tidy-scan')}.viewer.mounted.get(0); return [...base.getContext('2d').getImageData(20, 20, 1, 1).data].slice(0, 3)`);
    assert.ok((await shown()).every((v) => v > 250), 'yang tampil hasilnya');
    await press('Asli', '#view-tidy-scan');
    await until(`${tool('tidy-scan')}.viewer.mounted.get(0).base.getContext('2d').getImageData(20, 20, 1, 1).data[2] < 210`, 'halaman aslinya');
    await press('Hasil', '#view-tidy-scan');
    for (const [key, warned] of [['strong', ''], ['normal', '!']]) {
      await page(`document.querySelector('#view-tidy-scan [data-key=${key}]').click()`);
      await until(`${warned}/sangat pudar bisa ikut hilang/.test(document.getElementById('view-tidy-scan').innerText)`, `peringatan tinta pudar saat ${key}`);
    }

    await press('Cari Halaman Kosong', '#view-tidy-scan');
    await settled('tidy-scan', '!t.busy && t.blanks', 'halaman kosong dicari');
    assert.deepEqual(await page(`return ${tool('tidy-scan')}.blanks.map((b) => [b.pageIndex, b.box.value])`), [[1, false]], 'tidak ada yang tercentang dari awal');
    await page(`document.querySelector('#view-tidy-scan .ts-blank input').click()`);
    await settled('tidy-scan', `t.viewer.current === 1 && /halaman 2 dihapus/.test(t.dom.note.innerText)`, 'halamannya ditampilkan dan disebut');

    const text = await save('tidy-scan', at('rapi.pdf'));
    assert.match(text, /2 halaman dibersihkan, 1 diluruskan, halaman kosong 2 dihapus, 1 halaman teks dibiarkan\. Dari .+ menjadi /);
    assert.equal((await sizesOf(at('rapi.pdf'))).length, 3);
    assert.ok((await colorAt(at('rapi.pdf'), 20, 20)).every((v) => v > 250));
    assert.match((await textsOf(at('rapi.pdf')))[2], /Halaman ketikan/);

    // Pilihan diubah, lalu file lain langsung dibuka: pratinjau yang tertunda diminta saat dokumennya sudah dilepas.
    assert.equal(await page(`const t = ${tool('tidy-scan')}; const { doc } = t; t.doc = null; try { return (await t.renderPage({ pageIndex: 0, scale: 1 })).cancelled } finally { t.doc = doc }`), true);

    await open('tidy-scan', letter);
    await settled('tidy-scan', '/berisi teks asli/.test(t.problem) && t.dom.run.disabled', 'dokumen tanpa hasil scan dijelaskan');
  });

  await step('Rapikan Hasil Scan: sudut kertas diusulkan, digeser dengan tetikus dan papan ketik, lalu halamannya menjadi A4', async () => {
    const mupdf = await core.getMuPDF();
    const { photo } = photograph(scanSheet(mupdf, letterItems(), { paper: [236, 228, 206], dpi: 110 }), { yaw: 22, pitch: 12, width: 900, height: 1200 });
    writeSheets(mupdf, at('miring.pdf'), [{ sheet: photo, size: [450, 600] }]);
    await open('tidy-scan', at('miring.pdf'));
    await press('Atur Sudut Halaman Ini', '#view-tidy-scan');
    const corner = (k) => page(`const r = document.querySelectorAll('#view-tidy-scan .ts-corner')[${k}].getBoundingClientRect(); const n = window.pdfApi.getUiScale(); return [(r.left + r.width / 2) * n, (r.top + r.height / 2) * n].map(Math.round)`);
    await until(`document.querySelectorAll('#view-tidy-scan .ts-corner').length === 4`, 'keempat titik');
    await settled('tidy-scan', `t.dom.run.disabled && /Tekan Selesai/.test(t.problem)`, 'belum bisa disimpan selagi diatur');
    const [suggested] = await page(`return ${tool('tidy-scan')}.editing.points`);

    const [x, y] = await corner(0);
    for (const [type, dx] of [['mouseDown', 0], ['mouseMove', 15], ['mouseMove', 30], ['mouseUp', 30]]) win.webContents.sendInputEvent({ type, x: x + dx, y: y + dx, button: 'left', clickCount: 1, modifiers: type === 'mouseMove' ? ['leftButtonDown'] : [] });
    await settled('tidy-scan', `t.editing.points[0][0] > ${suggested[0]} + 0.02 && t.editing.points[0][1] > ${suggested[1]} + 0.02`, 'titiknya ikut tetikus');
    const moved = await page(`return ${tool('tidy-scan')}.editing.points[0]`);
    await page(`const node = document.querySelector('#view-tidy-scan .ts-corner'); node.focus(); for (const key of ['ArrowLeft', 'ArrowUp']) node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))`);
    const nudged = await page(`return ${tool('tidy-scan')}.editing.points[0]`);
    assert.ok(nudged[0] < moved[0] && nudged[1] < moved[1], 'tombol panah menggesernya sedikit');
    await page(`${tool('tidy-scan')}.editing.points[0] = ${q(suggested)}`);

    await press('Selesai', '#view-tidy-scan');
    await settled('tidy-scan', '!t.waiting && Math.round(t.viewer.pages[0].width) === 595 && !document.querySelector(".ts-corner")', 'pratinjaunya berukuran A4');
    assert.match(await save('tidy-scan', at('tegak.pdf')), /1 halaman ditegakkan dari sudutnya, 1 halaman dibersihkan/);
    assert.deepEqual(await sizesOf(at('tegak.pdf')), [[595, 842]]);
    assert.ok((await colorAt(at('tegak.pdf'), 60, 650)).every((v) => v > 250));

    await press('Kembalikan Bentuk Aslinya', '#view-tidy-scan');
    await settled('tidy-scan', '!t.waiting && t.viewer.pages[0].width === 450 && !t.corners.size', 'kembali ke bentuk semula');
    await page(`${tool('tidy-scan')}.setDirty(false)`);
  });

  await step('Buat PDF merapikan foto dokumen bila diminta', async () => {
    const mupdf = await core.getMuPDF();
    const { data, width, height } = scanSheet(mupdf, letterItems(), { paper: [238, 226, 196], dpi: 110 });
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], false);
    px.getPixels().set(data);
    fs.writeFileSync(at('kertas.jpg'), px.asJPEG(88));
    const layout = `isi(t.form.size, 'auto');`;
    assert.doesNotMatch(await use('create', at('kertas.jpg'), at('apa adanya.pdf'), { fill: layout }), /dirapikan/);
    assert.ok((await colorAt(at('apa adanya.pdf'), 20, 20))[2] < 210);
    assert.match(await use('create', at('kertas.jpg'), at('putih.pdf'), { fill: `${layout} isi(t.form.tidy, true);` }), /1 halaman dirapikan/);
    assert.ok((await colorAt(at('putih.pdf'), 20, 20)).every((v) => v > 250));
  });

  await step('Proses banyak file menjalankan susunan siap pakai untuk setiap file', async () => {
    await open('batch', [report, letter]);
    await press('Finalkan dokumen', '#view-batch');
    await toFolder('batch', 'form', 'massal');
    await save('batch', null);
    assert.deepEqual(fs.readdirSync(at('massal')).sort(), ['laporan_final.pdf', 'surat_final.pdf']);
    assert.match((await textsOf(at('massal', 'laporan_final.pdf')))[3], /Laporan 4.*Halaman 4 dari 4/);
    assert.match((await textsOf(at('massal', 'surat_final.pdf')))[0], /Surat 1.*Halaman 1 dari 2/);
  });

  await step('Nomor Bates bersambung dari satu file ke file berikutnya', async () => {
    await open('bates', [letter, report]);
    await toFolder('bates', 'form', 'bates');
    await save('bates', null);
    const files = fs.readdirSync(at('bates')).filter((name) => name.endsWith('.pdf')).sort();
    assert.equal(files.length, 2);
    assert.match((await textsOf(at('bates', files[0])))[0], /DOC-000003/);
    assert.match((await textsOf(at('bates', files[1])))[1], /DOC-000002/);
    assert.match(fs.readFileSync(at('bates', 'bates_index.csv'), 'utf8'), /DOC-000006/);
  });

  await step('Bandingkan menyimpan laporan dan PDF bertanda', async () => {
    const revised = await makePdf(at('surat-baru.pdf'), [['Surat 1'], ['Surat kedua yang diubah']]);
    await page(`S.switchView('compare'); const t = ${tool('compare')}; t.a.close(); t.b.close(); await t.take(${q([letter, revised])})`);
    await settled('compare', '!t.problem && !t.dom.run.disabled', 'kedua dokumen terbuka');
    await page(`${tool('compare')}.dom.run.click()`);
    await settled('compare', '!t.busy && t.changes.length', 'perbedaan');
    await save('compare', at('beda.html'), 'Simpan Laporan');
    assert.match(fs.readFileSync(at('beda.html'), 'utf8'), /diubah/);
    await save('compare', at('beda.pdf'), 'Simpan PDF Bertanda');
    assert.ok((await notesOf(at('beda.pdf')))[1].length);
  });

  await step('Formulir: kolom dirancang, isiannya diekspor dan diimpor, lalu satu PDF untuk setiap baris tabel', async () => {
    await open('forms', letter, { mode: 'design', fill: `t.design.palette.querySelector('[data-key=text]').click();` });
    await save('forms', at('formulir.pdf'));
    const [field] = must(await forms.inspectFormFields({ filePath: at('formulir.pdf') })).fields;
    assert.equal(field.type, 'text');
    await use('forms', at('formulir.pdf'), at('data.json'), { mode: 'data', fill: `isi(t.data.task, 'export'); isi(t.data.format, 'json');` });
    assert.ok(fs.readFileSync(at('data.json'), 'utf8').includes(field.name));
    fs.writeFileSync(at('isian.csv'), `${field.name}\r\nBudi\r\nSiti\r\n`);
    await use('forms', at('formulir.pdf'), at('terisi.pdf'), { mode: 'data', fill: `isi(t.data.task, 'import'); isi(t.data.file, ${q(at('isian.csv'))});` });
    assert.equal(must(await forms.inspectFormFields({ filePath: at('terisi.pdf') })).fields[0].value, 'Budi');
    await open('forms', at('formulir.pdf'), { mode: 'table', fill: `isi(t.table.file, ${q(at('isian.csv'))});` });
    await settled('forms', 't.table.info', 'tabel terbaca');
    await toFolder('forms', 'table', 'per-baris');
    await save('forms', null);
    const made = fs.readdirSync(at('per-baris')).sort();
    const values = await Promise.all(made.map(async (name) => must(await forms.inspectFormFields({ filePath: at('per-baris', name) })).fields[0].value));
    assert.deepEqual(values.sort(), ['Budi', 'Siti']);
  });

  await step('Kesiapan cetak: laporan, arsip PDF/A, abu-abu, dan tanda cetak', async () => {
    const colored = await makePdf(at('warna.pdf'), pages('Warna', 1), (_mupdf, doc) => doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({}), '1 0 0 rg 0 0 595 842 re f')));
    await use('production', letter, at('preflight.html'), { mode: 'preflight' });
    assert.match(fs.readFileSync(at('preflight.html'), 'utf8'), /surat\.pdf/);
    await use('production', letter, at('arsip.pdf'), { mode: 'pdfa' });
    assert.match(await look(at('arsip.pdf'), (doc) => doc.getTrailer().get('Root', 'Metadata').readStream().asString()), /pdfaid:part(>|=")2/);
    await use('production', colored, at('abu.pdf'), { mode: 'colors' });
    const [r, g, b] = await look(at('abu.pdf'), (doc, mupdf) => [...doc.loadPage(1).toPixmap(mupdf.Matrix.scale(0.1, 0.1), mupdf.ColorSpace.DeviceRGB, false).getPixels().slice(0, 3)]);
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 2, `masih berwarna: ${r}, ${g}, ${b}`);
    await use('production', letter, at('tanda.pdf'), { mode: 'marks' });
    assert.ok((await sizesOf(at('tanda.pdf')))[0][0] > 595);
  });

  await step('Halaman dipotong, diubah ukurannya, disusun dua per lembar, dan diratakan', async () => {
    await use('page-tools', letter, at('dipotong.pdf'), { mode: 'crop', fill: `isi(t.crop.sides.top, 30);` });
    assert.deepEqual(await sizesOf(at('dipotong.pdf')), [[595, 757], [595, 757]]);
    await use('page-tools', letter, at('a5.pdf'), { mode: 'resize', fill: `const paper = t.dom.side.querySelector('.tl-pane:not([hidden]) select'); paper.value = 'A5'; paper.dispatchEvent(new Event('change', { bubbles: true }));` });
    assert.deepEqual(await sizesOf(at('a5.pdf')), [[420, 595], [420, 595]]);
    await use('page-tools', report, at('dua-per-lembar.pdf'), { mode: 'sheet' });
    assert.deepEqual((await textsOf(at('dua-per-lembar.pdf'))).map((text) => text.match(/Laporan \d/g)), [['Laporan 1', 'Laporan 2'], ['Laporan 3', 'Laporan 4']]);
    await use('page-tools', at('terisi.pdf'), at('rata.pdf'), { mode: 'flatten' });
    assert.match((await textsOf(at('rata.pdf')))[0], /Budi/);
    assert.equal(must(await forms.inspectFormFields({ filePath: at('rata.pdf') })).fields.length, 0);
  });

  await step('Aksesibilitas menandai dokumen dan mengisi bahasanya', async () => {
    await use('access', report, at('aksesibel.pdf'), { fill: `isi(t.form.title, 'Laporan Kebun');` });
    const root = await look(at('aksesibel.pdf'), (doc) => {
      const catalog = doc.getTrailer().get('Root');
      return [catalog.get('MarkInfo', 'Marked').asBoolean(), catalog.get('Lang').asString()];
    });
    assert.deepEqual(root, [true, 'id-ID']);
  });

  await step('Hasil pencarian di banyak file disimpan ke Excel', async () => {
    await page(`S.switchView('search'); const t = ${tool('search')}; await t.take([${q(report)}, ${q(letter)}])`);
    await settled('search', 't.places.length === 2', 'tempat pencarian');
    await page(`const t = ${tool('search')}; t.form.words.value = 'Surat 2'; t.sync(); await t.execute()`);
    await save('search', at('temuan.xlsx'), 'Simpan ke Excel');
    assert.match(words(await unzip(at('temuan.xlsx'), 'xl/sharedStrings.xml')), /surat\.pdf/);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
