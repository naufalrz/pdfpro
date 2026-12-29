// Uji layar "Kumpulkan Data ke Excel": isian formulir menjadi kolom, nilai yang ditandai dan dicari lewat labelnya, percobaan
// dengan gambar tempatnya, hasil scan, templat, file yang tidak bisa dibuka, dan pembatalan.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ExcelJS = require('exceljs');
const electron = require('electron');
const { start } = require('./app');
const { makePdf } = require('./files');
const { writeScan } = require('../scan-page');
const core = require('../../src/main/pdf-core');
const { fillAndCreateFormFields } = require('../../src/main/pdf-forms-engine');
const { protectPdf } = require('../../src/main/pdf-security-engine');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-kumpul-layar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;

const invoice = (n, total) => makePdf(at(`faktur-${n}.pdf`), [['PT MAJU JAYA', `Nomor: INV/2026/00${n}`, `Tanggal: ${n} Desember 2026`, total, 'NIK: 3273011207900001']]);

async function makeForm(name, { nama, nik, gaji, menikah }) {
  const spot = (y) => ({ pageIndex: 0, xNorm: 0.3, yNorm: y, wNorm: 0.3, hNorm: 0.03 });
  const newFields = [
    { type: 'text', name: 'nama', value: nama, ...spot(0.2) },
    { type: 'text', name: 'nik', value: nik, ...spot(0.25) },
    { type: 'text', name: 'gaji', value: gaji, format: { type: 'number', decimals: 0, separatorStyle: 2 }, ...spot(0.3) },
    { type: 'checkbox', name: 'menikah', checked: menikah, ...spot(0.35), wNorm: 0.03 },
  ];
  const res = await fillAndCreateFormFields({ filePath: await makePdf(at('kosong.pdf'), [['FORMULIR']]), outputPath: at(name), newFields });
  assert.ok(res.ok, res.error);
  return at(name);
}

const makeScan = (mupdf, name, no) =>
  writeScan(mupdf, at(name), [{ text: 'PT SINAR TERANG', x: 200, y: 50, size: 16, bold: true }, { text: `Nomor : ${no}`, x: 60, y: 110, size: 13 }, { text: 'Total : Rp 1.750.000', x: 60, y: 150, size: 13 }], { layer: 'tanpa' });

/** Isi tabelnya, baris demi baris. */
async function sheetOf(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  const plain = (value) => (value?.hyperlink ? value.text : value instanceof Date ? value.toISOString().slice(0, 10) : value);
  return book.worksheets[0].getSheetValues().slice(1).map((row) => Array.from(row.slice(1), (value) => plain(value) ?? null));
}

async function run() {
  const mupdf = await core.getMuPDF();
  const forms = [await makeForm('budi.pdf', { nama: 'Budi', nik: '3273011207900001', gaji: '5250000', menikah: true }), await makeForm('sari.pdf', { nama: 'Sari', nik: '0012', gaji: '4000000', menikah: false })];
  const locked = at('terkunci.pdf');
  assert.ok((await protectPdf({ filePath: forms[0], userPassword: 'rahasia', outputPath: locked })).ok);
  const invoices = [await invoice(1, 'Total: 1.250.000,00'), await invoice(2, 'Total: 1,250.00'), await invoice(3, 'Lunas')];
  const scan = makeScan(mupdf, 'pindaian.pdf', 'INV-2026-17');
  const { win, page, until, menu, type, press, step, finish, sleep, answers } = await start();
  const view = '#view-collect';
  const T = 'S.tools.collect.tool';

  const click = async ([x, y]) => {
    for (const kind of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type: kind, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    await sleep(200);
  };
  /** Klik tombol, pilihan, atau baris menu yang tulisannya diawali teks ini. */
  const tap = async (text, within = view) => {
    const spot = await page(`const n = [...document.querySelectorAll(${q(within)})].flatMap((w) => [...w.querySelectorAll('button, label')]).find((n) => n.offsetParent && n.textContent.trim().startsWith(${q(text)}));
      if (!n) return null; n.scrollIntoView({ block: 'center' }); const r = n.getBoundingClientRect(); return [r.x + r.width / 2, r.y + Math.min(r.height / 2, 14)]`);
    assert.ok(spot, `tidak ada tombol "${text}" di ${within}`);
    await click(spot);
  };
  /** Seret di halaman contoh; angkanya dalam pt dari kiri atas halaman A4. */
  const drag = async (from, to) => {
    const points = await page(`const r = document.querySelector('${view} .dv-page').getBoundingClientRect(); return ${q([from, to])}.map(([x, y]) => [r.x + (r.width * x) / 595, r.y + (r.height * y) / 842])`);
    const send = (kind, [x, y], extra) => win.webContents.sendInputEvent({ type: kind, x: Math.round(x), y: Math.round(y), ...extra });
    const [a, b] = points;
    send('mouseMove', a);
    send('mouseDown', a, { button: 'left', clickCount: 1 });
    for (let i = 1; i <= 6; i++) send('mouseMove', [a[0] + ((b[0] - a[0]) * i) / 6, a[1] + ((b[1] - a[1]) * i) / 6], { modifiers: ['leftButtonDown'] });
    send('mouseUp', b, { button: 'left', clickCount: 1 });
  };
  const text = (selector) => page(`return document.querySelector(${q(`${view} ${selector}`)})?.innerText.trim() || ''`);
  const cards = () => page(`return [...document.querySelectorAll('${view} .cl-col')].map((n) => [n.querySelector('.input').value, n.querySelector('.cl-value').innerText.split('\\n')[0].trim()])`);
  const grid = () => page(`return [...document.querySelectorAll('${view} .cl-table tr')].map((r) => [...r.children].map((c) => c.innerText.trim()))`);
  const settings = () => JSON.parse(fs.readFileSync(path.join(electron.app.getPath('userData'), 'settings.json'), 'utf8'));
  const take = async (files) => {
    await page(`S.switchView('collect'); ${T}.hideResult(); ${T}.files?.clear(); await ${T}.take(${q(files)})`);
    await until(`${T}.files.items.length === ${files.length} && ${T}.files.items.every((i) => i.state !== 'reading')`, 'daftar file');
  };
  const done = (what, ms = 60000) => until(`!${T}.busy`, what, ms);
  const settled = (what) => until(`!${T}.reading && !${T}.pending && ${T}.columns.every((c) => ${T}.found.has(c.id))`, what, 30000);

  await step('isian formulir: kolomnya dicari, dipilih dan diberi nama, dan file yang terkunci tetap mendapat baris', async () => {
    await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
    await take([...forms, locked]);
    assert.equal(await page(`return ${T}.files.problem()`), '', 'file terkunci tidak menahan yang lain');
    await tap('Cari Kolom Isian');
    await until(`${T}.searched && !${T}.busy`, 'kolom isian');
    assert.match(await text('.cl-fields'), /nama[\s\S]*Ada di 2 dari 3 file[\s\S]*menikah/);
    assert.match(await text('.cl-found'), /1 file tidak bisa dibaca/);
    await tap('menikah');
    await page(`const n = document.querySelector('${view} .cl-field-own .input'); n.focus(); n.select()`);
    await type('Nama Lengkap');
    answers.save.push(at('formulir.xlsx'));
    await tap('Simpan ke Excel');
    await done('tabel formulir');
    const rows = await sheetOf(at('formulir.xlsx'));
    assert.deepEqual(rows.map((r) => r.slice(0, 4)), [['File', 'Nama Lengkap', 'nik', 'gaji'], ['budi.pdf', 'Budi', '3273011207900001', 5250000], ['sari.pdf', 'Sari', '0012', 4000000], ['terkunci.pdf', null, null, null]]);
    assert.match(rows[3].at(-1), /password/i);
    assert.match(await text('.tl-result'), /formulir\.xlsx[\s\S]*1 file tidak bisa dibaca/);
    // Dengan password di barisnya, file yang sama terbaca.
    await tap('File', `${view} .cl-faces`);
    await page(`document.querySelector('${view} .fl-row input[type=password]').focus()`);
    await type('rahasia');
    await press('Enter');
    await until(`${T}.files.items.every((i) => i.state === 'ok')`, 'kunci dibuka');
    await tap('Coba Dulu');
    await done('percobaan');
    assert.deepEqual((await grid())[3].slice(0, 3), ['terkunci.pdf', 'Budi', '3273011207900001']);
    // Kolom yang sudah dipilih tetap ada untuk kumpulan file berikutnya.
    await page(`${T}.files.clear()`);
    await take([forms[1]]);
    assert.equal(await page(`return ${T}.fields.map((f) => f.title).join()`), 'Nama Lengkap,nik,gaji');
  });

  await step('teks di halaman: kotak dan label menjadi kolom, nilainya langsung terlihat, dan bisa diurungkan', async () => {
    await take([...invoices, scan]);
    await tap('Teks di Halaman');
    await until(`document.querySelector('${view} .dv-page') && ${T}.sample.info`, 'dokumen contoh');
    await sleep(400);
    await drag([112, 128], [240, 148]);
    await until(`${T}.columns.length === 1`, 'kolom dari kotak');
    await settled('isi kotak');
    assert.deepEqual(await cards(), [['Nomor', 'INV/2026/001']], 'namanya dari label di sebelah kotaknya');
    await tap('Tambah dengan Label');
    await type('Total:');
    await sleep(500);
    await settled('nilai label');
    assert.deepEqual((await cards())[1], ['Total', '1.250.000,00']);
    await tap('Jadikan Angka');
    await until(`/Masuk sebagai angka 1\\.250\\.000$/m.test(document.querySelector('${view} .cl-col:last-child .cl-value').innerText)`, 'arti angkanya');
    assert.equal(await page(`return document.querySelectorAll('${view} .dv-page .cl-box').length`), 1);
    await page(`document.activeElement.blur()`);
    menu('undo');
    await until(`${T}.columns[1].kind === 'text'`, 'urungkan');
    menu('redo');
    await until(`${T}.columns[1].kind === 'number'`, 'ulangi');
  });

  await step('coba dulu: yang meragukan dipilih beserta gambar tempatnya, dan belum ada yang disimpan', async () => {
    const before = fs.readdirSync(tmp);
    await tap('Coba Dulu');
    await done('percobaan');
    await until(`document.querySelector('${view} .cl-picture img')?.naturalWidth > 100`, 'gambar tempat nilainya');
    assert.match(await text('.cl-head'), /Percobaan pada 4 file\s*1 lengkap, 3 perlu diperiksa\. Belum ada yang disimpan/);
    const rows = await grid();
    assert.deepEqual(rows[0], ['File', 'Nomor', 'Total', 'Perlu diperiksa']);
    assert.deepEqual(rows[1], ['faktur-1.pdf', 'INV/2026/001', '1.250.000,00', '']);
    assert.deepEqual(rows[2].slice(0, 3), ['faktur-2.pdf', 'INV/2026/002', '1,250.00']);
    assert.match(rows[2][3], /cara Amerika/);
    assert.deepEqual(rows[3].slice(1, 3), ['INV/2026/003', 'kosong']);
    assert.match(await text('.cl-look'), /Total\s*faktur-2\.pdf, halaman 1\s*1,250\.00/);
    assert.deepEqual(fs.readdirSync(tmp), before);
    await tap('Perlu diperiksa', `${view} .cl-top`);
    assert.deepEqual((await grid()).slice(1).map((r) => r[0]), ['faktur-2.pdf', 'faktur-3.pdf', 'pindaian.pdf']);
    // Dari sel yang salah langsung ke aturannya, dengan dokumen itu sebagai contohnya.
    await tap('Ubah Aturannya');
    await until(`${T}.face === 'sample' && ${T}.sample.info && ${T}.sample.item.fileName === 'faktur-2.pdf'`, 'contoh diganti');
    assert.equal(await page(`return ${T}.columns.find((c) => c.id === ${T}.selected).name`), 'Total');
  });

  await step('hasil scan: disebut apa adanya, dan hasil OCR ditandai', async () => {
    await page(`const s = document.querySelector('${view} .cl-bar .select'); s.value = String(${T}.files.items[3].id); s.dispatchEvent(new Event('change', { bubbles: true }))`);
    await until(`${T}.sample.scan && document.querySelector('${view} .cl-tip.warn')`, 'pemberitahuan hasil scan');
    assert.match(await text('.cl-tip'), /hasil scan yang belum punya teks/);
    // Jalan keluar yang lain: seluruh teksnya dikenali lebih dulu di Proses Banyak File.
    await tap('Kenali Teks Dulu', `${view} .cl-tip`);
    await until(`document.querySelector('#view-batch.active') && S.tools.batch.tool.files?.items.length === 1`, 'Proses Banyak File');
    assert.deepEqual(await page(`const { tool } = S.tools.batch; return [tool.files.items[0].fileName, tool.steps.map((s) => s.action).join()]`), ['pindaian.pdf', 'ocr']);
    await page(`S.switchView('collect')`);
    assert.equal(await page(`return ${T}.columns.length`), 2, 'aturannya tetap ada sepulang dari sana');
    await tap('Baca dengan OCR', `${view} .cl-tip`);
    await until(`[...${T}.found.values()].some((c) => c.state === 'ocr')`, 'OCR', 60000);
    assert.match(await text('.cl-col:last-child .cl-value'), /^Rp 1\.750\.000[\s\S]*Masuk sebagai angka 1\.750\.000[\s\S]*Dibaca dari gambar/);
  });

  await step('templat: hanya aturannya yang tersimpan, lalu bisa dipakai, diganti namanya, dan dihapus', async () => {
    await tap('Simpan Templat');
    await type('Faktur');
    await tap('Simpan', '.modal');
    await until(`${T}.templates.length === 1`, 'templat tersimpan');
    await sleep(300);
    const saved = settings().collectTemplates;
    assert.deepEqual(saved.map((x) => [x.name, x.source, x.ocr, x.columns.map((c) => [c.name, c.kind, c.from.type])]), [['Faktur', 'text', true, [['Nomor', 'text', 'box'], ['Total', 'number', 'label']]]]);
    assert.doesNotMatch(q(saved), /INV|1[.,]250|1\.750|3273|faktur-|MAJU/, 'nilai dan nama file tidak ikut tersimpan');

    await page(`${T}.columns = []; ${T}.form.ocr.value = false; S.tools.collect.tool.changed()`);
    await take(invoices.slice(0, 1));
    await tap('Faktur', `${view} .cl-saved`);
    await until(`${T}.columns.length === 2`, 'templat dipakai');
    await settled('nilai dari templat');
    assert.deepEqual(await cards(), [['Nomor', 'INV/2026/001'], ['Total', '1.250.000,00']]);
    assert.equal(await page(`return ${T}.form.ocr.value`), true);

    const options = async (label) => {
      await page(`document.querySelector('${view} .cl-saved .bt-saved .icon-btn, ${view} .cl-saved .bt-saved button:last-child').click()`);
      await sleep(150);
      await tap(label, '.pop-menu');
    };
    await options('Ganti Nama');
    await page(`document.querySelector('.modal input').select()`);
    await type('Faktur PT Maju');
    await tap('Ganti', '.modal');
    await until(`${T}.templates[0].name === 'Faktur PT Maju'`, 'nama baru');
    await options('Hapus');
    await tap('Hapus', '.modal');
    await until(`!${T}.templates.length`, 'dihapus');
    await sleep(300);
    assert.deepEqual(settings().collectTemplates, []);
  });

  await step('semua file: tabelnya sama dengan yang di layar, dan yang ragu tetap tulisan', async () => {
    await take(invoices);
    // Tempat pertama tidak bisa ditulisi: ditanya lagi, tanpa membaca ulang file-filenya.
    answers.save.push(path.join(invoices[0], 'faktur.xlsx'), at('faktur.xlsx'));
    await tap('Simpan ke Excel');
    await until(`/belum tersimpan[\\s\\S]*tidak perlu dibaca lagi/.test(document.querySelector('.modal')?.innerText)`, 'tawaran tempat lain');
    assert.equal(answers.save.length, 1);
    for (const file of invoices) fs.renameSync(file, `${file}.pindah`); // yang sudah dibaca dipakai lagi, walau filenya tidak ada
    await tap('Pilih Tempat Lain', '.modal');
    await done('tabel faktur');
    for (const file of invoices) fs.renameSync(`${file}.pindah`, file);
    const rows = await sheetOf(at('faktur.xlsx'));
    assert.deepEqual(rows.slice(1).map((r) => r.slice(0, 3)), [['faktur-1.pdf', 'INV/2026/001', 1250000], ['faktur-2.pdf', 'INV/2026/002', '1,250.00'], ['faktur-3.pdf', 'INV/2026/003', null]]);
    assert.match(await text('.tl-result'), /faktur\.xlsx\s*3 file, 2 perlu diperiksa[\s\S]*1 sel dikosongkan[\s\S]*1 sel terisi, tetapi perlu dibandingkan/);
    await tap('Lihat yang Perlu Diperiksa', `${view} .tl-result`);
    assert.deepEqual((await grid()).slice(1).map((r) => r[0]), ['faktur-2.pdf', 'faktur-3.pdf']);
    // Salinan yang namanya dari tabel ini; yang nilainya diragukan dilewati, bukan diberi nama yang salah.
    const copies = at('salinan');
    fs.mkdirSync(copies);
    await tap('Salin dengan Nama dari Kolom');
    await until(`/3 file akan disalin/.test(document.querySelector('.modal')?.innerText)`, 'nama salinan');
    await page(`document.querySelector('.modal input').select()`);
    await type('{Total} {Nomer}');
    await until(`/Tidak ada kolom bernama "Nomer"/.test(document.querySelector('.modal').innerText)`, 'kolom yang salah ketik');
    await page(`document.querySelector('.modal input').select()`);
    await type('{Nomor} {Total}');
    await until(`/1 file akan disalin\\. 2 dilewati/.test(document.querySelector('.modal').innerText)`, 'yang dilewati');
    answers.open.push(copies);
    await tap('Pilih Folder dan Salin', '.modal');
    await until(`!${T}.busy && /1 file disalin/.test(document.querySelector('${view} .tl-result').innerText)`, 'salinan');
    assert.deepEqual(fs.readdirSync(copies), ['INV_2026_001 1.250.000,00.pdf']);
    await tap('Salin dengan Nama dari Kolom');
    assert.equal(await page(`return document.querySelector('.modal input').value`), '{Nomor} {Total}', 'bentuk nama yang terakhir dipakai');
    await tap('Batal', '.modal');
    // Mengubah aturan sesudahnya disebut, supaya tabel di layar tidak dikira hasil aturan yang baru.
    await page(`const n = document.querySelector('${view} .cl-col:last-child .cl-col-head .select'); n.value = 'text'; n.dispatchEvent(new Event('change', { bubbles: true }))`);
    assert.match(await text('.cl-face:not([hidden])'), /Aturannya sudah diubah/);
  });

  await step('Kenali Teks Dulu: pekerjaan lama di sana tidak ikut, password terbawa, dan salinannya kembali menggantikan aslinya', async () => {
    const B = 'S.tools.batch.tool';
    const batch = '#view-batch';
    const closed = at('pindaian terkunci.pdf');
    assert.ok((await protectPdf({ filePath: scan, userPassword: 'rahasia', outputPath: closed })).ok);
    // Pekerjaan sebelumnya di Proses Banyak File: satu file menjadi teks, dengan watermark.
    await page(`S.switchView('batch'); ${B}.files.clear(); await ${B}.take(${q([invoices[0]])})`);
    await until(`${B}.files.items.length === 1 && ${B}.files.items[0].state === 'ok'`, 'file pertama');
    await page(`${B}.hook('prepare', ['watermark']); ${B}.form.format.value = 'txt'; ${B}.changed()`);
    await tap('Proses Semua', batch);
    await until(`!${B}.busy && ${B}.files.items[0].result?.ok`, 'pekerjaan sebelumnya', 60000);

    await take([invoices[1], closed]);
    await page(`${T}.files.tryPassword('rahasia'); ${T}.form.ocr.value = false; ${T}.changed()`);
    await until(`${T}.files.items.every((i) => i.state === 'ok')`, 'kunci dibuka');
    await tap('Coba Dulu');
    await done('percobaan');
    assert.match(await text('.cl-face:not([hidden])'), /1 file hasil scan yang belum punya teks/);
    await tap('Kenali Teks Dulu', `${view} .cl-face:not([hidden])`);
    await until(`document.querySelector('${batch}.active') && ${B}.files.items.length === 1 && ${B}.files.items[0].state !== 'reading' && ${B}.steps.length === 1`, 'dititipkan');
    assert.deepEqual(await page(`return [${B}.files.items[0].fileName, ${B}.files.items[0].state, ${B}.steps[0].action, ${B}.form.format.value]`), ['pindaian terkunci.pdf', 'ok', 'ocr', 'pdf']);
    // Titipan kedua sebelum yang pertama diproses: yang pertama tetap bisa dibawa kembali.
    await page(`await ${B}.hook('receive', { files: [{ filePath: ${q(scan)}, password: '' }], actions: ['ocr'], back: ${B}.back })`);
    await until(`${B}.files.items.length === 2 && ${B}.files.items.every((i) => i.state === 'ok')`, 'titipan kedua');
    await tap('Proses Semua', batch);
    await until(`!${B}.busy && !${B}.dom.result.hidden`, 'dikenali', 60000);
    await tap('Pakai di Kumpulkan Data', batch);
    await until(`document.querySelector('${view}.active') && ${T}.files.items.every((i) => i.state === 'ok')`, 'salinannya di daftar');
    assert.deepEqual(await page(`return ${T}.files.items.map((i) => i.fileName)`), ['faktur-2.pdf', 'pindaian terkunci_hasil.pdf'], 'di tempat aslinya, tanpa password yang ditanyakan lagi');
    await tap('File', `${view} .cl-faces`);
    await page('document.activeElement.blur()');
    for (const [command, name] of [['undo', 'pindaian terkunci.pdf'], ['redo', 'pindaian terkunci_hasil.pdf']]) {
      menu(command);
      await until(`${T}.files.items[1].fileName === ${q(name)} && ${T}.files.items.every((i) => i.state === 'ok')`, command);
    }
    await tap('Coba Dulu');
    await done('percobaan kedua');
    assert.match((await grid())[2].join(' '), /^pindaian terkunci_hasil\.pdf .*INV-2026-17 .*1\.750\.000/);
    assert.doesNotMatch(await text('.cl-face:not([hidden])'), /belum punya teks/);
    await page(`${T}.form.ocr.value = true; ${T}.changed()`);
  });

  await step('membatalkan menyimpan yang sudah dibaca', async () => {
    const scans = Array.from({ length: 6 }, (_, i) => makeScan(mupdf, `lembar-${i + 1}.pdf`, `S-${i + 1}`));
    await take([invoices[0], ...scans]);
    answers.save.push(at('sebagian.xlsx'));
    await tap('Simpan ke Excel');
    await until(`/^[1-5] dari 7 file/.test(document.querySelector('${view} .tl-progress')?.innerText)`, 'beberapa file selesai', 60000);
    // Aturan yang diubah selagi file-filenya dibaca tidak ikut ke tabel ini, dan itu disebut.
    assert.equal(await page(`return document.querySelector('${view} .cl-col').closest('[inert]')`), null);
    await page(`const n = document.querySelector('${view} .cl-col:last-child .cl-col-head .select'); n.value = n.value === 'text' ? 'number' : 'text'; n.dispatchEvent(new Event('change', { bubbles: true }))`);
    await tap('Batalkan', `${view} .tl-foot`);
    await done('pembatalan');
    assert.match(await text('.cl-face:not([hidden])'), /Aturannya sudah diubah/);
    assert.match(await text('.tl-result'), /^Dihentikan\. \d dari 7 file sudah masuk tabel/);
    const rows = await sheetOf(at('sebagian.xlsx'));
    assert.equal(rows.length, 8, 'yang belum dibaca tetap punya baris');
    assert.equal(rows[1][1], 'INV/2026/001');
    assert.match(rows[7].at(-1), /dihentikan/);
  });

  await step('di jendela yang pendek tabel dan gambarnya tidak menutupi hasilnya', async () => {
    win.setSize(960, 660);
    await sleep(400);
    assert.equal(await page(`return document.querySelector('${view} .cl-look').hidden`), false);
    const covered = await page(`const r = document.querySelector('${view} .tl-result').getBoundingClientRect(); return [0.1, 0.5, 0.9].filter((x) => !document.elementFromPoint(r.left + r.width * x, r.top + 4).closest('.tl-result'))`);
    assert.deepEqual(covered, []);
    win.setSize(1320, 880);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
