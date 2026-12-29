// Uji layar untuk bagian yang bersentuhan dengan Windows: papan klip, dialog file, printer, file yang diseret dari Explorer,
// dan tanda tangan tersimpan. Bagian Windows-nya ditiru; Electron dan jendela aplikasinya yang sebenarnya.
//   npm run test:ui
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

// Jawaban Windows tentang printer. Dipasang sebelum aplikasi dimuat, jadi registry dan WMI komputer ini tidak dibaca.
const printers = { main: 'Kantor Lt. 2', offline: ['Anjungan'] };
const { execFile } = childProcess;
childProcess.execFile = (file, args, options, done) => {
  if (args.includes('Device')) return done(printers.main ? null : new Error('tidak ada'), `    Device    REG_SZ    ${printers.main},winspool,Ne00:\r\n`);
  if (/Win32_Printer/.test(args.at(-1))) {
    if (!printers.offline) throw new Error('spawn UNKNOWN'); // begini jadinya bila admin kantor melarang PowerShell
    return done(null, printers.offline.join('\r\n'));
  }
  return execFile(file, args, options, done);
};

const { start } = require('./app');
const { makePdf, textsOf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-windows-'));
const at = (...name) => path.join(tmp, ...name);
const q = JSON.stringify;

async function run() {
  for (const name of ['Masuk', 'Keluar', 'Sertifikat']) fs.mkdirSync(at(name));
  const letter = await makePdf(at('Masuk', 'surat.pdf'), ['Halaman satu', 'Halaman dua', 'Halaman tiga']);
  const red = await makePdf(at('merah.pdf'), [], (_mupdf, doc) => doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({}), '1 0 0 rg 0 0 595 842 re f')));
  const picture = electron.nativeImage.createFromBitmap(Buffer.alloc(60 * 40 * 4, 150), { width: 60, height: 40 });

  /** Perintah cetak dicatat, tidak dikirim ke printer. Lembarnya dijadikan PDF supaya jumlah halamannya bisa diperiksa. */
  const printed = [];
  const refusals = []; // alasan Windows menolak perintah cetak berikutnya
  electron.app.on('web-contents-created', (_event, contents) => {
    contents.print = async (options, done) => {
      if (refusals.length) return done(false, refusals.shift());
      printed.push({ options, pdf: await contents.printToPDF({ printBackground: true, preferCSSPageSize: true }) });
      done(true, '');
    };
  });

  const { win, page, until, menu, killReader, step, sleep, finish, answers, pickers, opened, clipboard } = await start();
  const toast = (words, ms) => until(`${words}.test(document.getElementById('toast-container').textContent)`, `pesan ${words}`, ms);
  const press = (view, text) => page(`[...document.querySelectorAll('#view-${view} button')].find((b) => b.offsetParent && [b.textContent.trim(), b.title].includes(${q(text)})).click()`);
  const read = async (file) => {
    await page(`await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.filePath === ${q(file)} && S.reader.current().state === 'open' && document.querySelector('#view-reader.active .dv-page.ready')`, 'dokumen di pembaca');
  };

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('jendela utama terkurung di sandbox, dan panggilan mesin tetap sampai', async () => {
    assert.equal(win.webContents.getLastWebPreferences().sandbox, true);
    assert.equal(await page(`return typeof window.require + typeof window.process`), 'undefinedundefined');
    assert.equal((await page(`return window.pdfApi.probePdf({ filePath: ${q(letter)} })`)).ok, true);
  });

  await step('Buat PDF menerima gambar dari papan klip: tombol, JPEG, dan Ctrl+V', async () => {
    const files = `S.tools.create.tool.files.items`;
    const listed = async (names) => {
      await until(`${files}.length === ${names.length} && ${files}.every((i) => i.state === 'ok')`, `${names.length} gambar di daftar`);
      assert.deepEqual(await page(`return ${files}.map((i) => i.fileName)`), names);
    };
    await page(`S.switchView('create')`);
    await clipboard.writeText('hanya teks');
    await press('create', 'Papan Klip');
    await toast('/Tidak ada gambar di papan klip/');
    const put = (type, bytes) => clipboard.write([new electron.ClipboardItem({ 'text/html': '<img>', [type]: new Blob([bytes]) })]);
    await put('image/png', Buffer.from('rusak'));
    await press('create', 'Papan Klip');
    await toast('/tidak bisa dibaca/');
    await put('image/png', picture.toPNG());
    await press('create', 'Papan Klip');
    await listed(['Papan klip.png']);
    await put('electron application/osclipboard;format="JFIF"', picture.toJPEG(90));
    await press('create', 'Tempel gambar dari papan klip');
    await listed(['Papan klip.png', 'Papan klip.jpg']);
    await put('image/png', picture.toPNG());
    await page(`const data = new DataTransfer(); data.items.add(new File([new Uint8Array(4)], 'image.png', { type: 'image/png' })); document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data }))`);
    await listed(['Papan klip.png', 'Papan klip.jpg', 'Papan klip.png']);
    answers.save.push(at('Keluar', 'gambar.pdf'));
    await page(`await S.tools.create.tool.execute()`);
    assert.ok(fs.statSync(at('Keluar', 'gambar.pdf')).size > 500);
  });

  await step('area halaman disalin sebagai gambar dengan warna yang benar', async () => {
    await read(red);
    await clipboard.writeText('sebelumnya');
    await page(`S.reader.setTool('snapshot')`);
    await page(`const r = S.reader.current().view.mounted.get(0).overlay.getBoundingClientRect(); const target = document.elementFromPoint(r.left + r.width / 2, r.top + 250);
      for (const [kind, x, y] of [['pointerdown', 0.3, 200], ['pointermove', 0.4, 260], ['pointermove', 0.6, 320], ['pointerup', 0.6, 320]]) target.dispatchEvent(new PointerEvent(kind, { clientX: r.left + r.width * x, clientY: r.top + y, bubbles: true, button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))`);
    await toast('/Area disalin sebagai gambar/');
    const [item] = await clipboard.read();
    assert.deepEqual(item.types, ['image/png']);
    const copied = electron.nativeImage.createFromBuffer(Buffer.from(await (await item.getType('image/png')).arrayBuffer()));
    const { width, height } = copied.getSize();
    assert.ok(width > 50 && height > 50, `${width} × ${height}`);
    assert.deepEqual([...copied.toBitmap().subarray(0, 4)], [0, 0, 255, 255], 'merah, dalam urutan BGRA');
    await page(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); S.reader.setTool('select')`);
  });

  await step('dialog file dimulai di folder terakhir, terpisah untuk membuka, menyimpan, dan gambar', async () => {
    const started = async (code) => {
      pickers.length = 0;
      await page(`await window.pdfApi.${code}`);
      return pickers[0].defaultPath;
    };
    answers.open.push(letter);
    menu('open-pdf');
    await until(`S.reader.current()?.filePath === ${q(letter)}`, 'dokumen terbuka');
    assert.equal(await started('pickPdfFiles()'), at('Masuk'));
    assert.equal(await started(`pickFiles({ title: 'Pilih', filters: [{ name: 'Sertifikat', extensions: ['p12'] }] })`), electron.app.getPath('documents'));
    answers.open.push(at('Sertifikat', 'andi.p12'));
    await page(`await window.pdfApi.pickFiles({ title: 'Pilih', filters: [{ name: 'Sertifikat', extensions: ['p12'] }] })`);
    assert.equal(await started(`pickFiles({ title: 'Pilih', filters: [{ name: 'Gambar', extensions: ['png'] }] })`), at('Sertifikat'));
    assert.equal(await started(`pickSave({ defaultName: 'hasil.zip' })`), at('Keluar', 'hasil.zip'), 'folder hasil terakhir');
    assert.equal(await started(`pickOutputFolder()`), at('Keluar'));
    assert.equal(await started(`pickSave({ defaultName: ${q(at('Masuk', 'surat_baru.pdf'))} })`), at('Masuk', 'surat_baru.pdf'), 'folder dokumen asalnya didahulukan');
    assert.equal(await started('pickPdfFiles()'), at('Masuk'), 'ikut berubah oleh dialog lain');
    fs.renameSync(at('Keluar'), at('Dipindah'));
    assert.equal(await started(`pickSave({ defaultName: 'hasil.zip' })`), path.join(electron.app.getPath('documents'), 'hasil.zip'));
  });

  await step('dialog cetak memilih printer bawaan Windows, dan tetap mencetak bila Windows tidak menjawab', async () => {
    win.webContents.getPrintersAsync = async () => ['Anjungan', 'Kantor Lt. 2'].map((name) => ({ name, displayName: name, description: '', options: {} }));
    const choices = () => page(`const s = document.querySelector('.pd-form select'); return [s.value, [...s.options].map((o) => o.textContent)]`);
    const print = async () => {
      await page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === 'Cetak').click()`);
      await until(`!document.querySelector('.pd-form')`, 'dialog tertutup');
      return printed.at(-1);
    };
    await read(letter);
    menu('print-pdf');
    await until(`/offline/.test(document.querySelector('.pd-form select')?.textContent)`, 'keadaan printer');
    assert.deepEqual(await choices(), ['Kantor Lt. 2', ['Kantor Lt. 2 (default)', 'Anjungan — offline']]);
    const first = await print();
    assert.deepEqual([first.options.silent, first.options.deviceName], [true, 'Kantor Lt. 2']);
    assert.deepEqual(Object.values(first.options.pageSize).map((microns) => Math.round(microns / 1000)), [210, 297]);
    fs.writeFileSync(at('cetakan.pdf'), first.pdf);
    assert.equal((await textsOf(at('cetakan.pdf'))).length, 3, 'ada lembar kosong atau yang hilang');
    await toast('/3 lembar dikirim ke Kantor Lt\\. 2/');

    await page(`S.reader.setPref({ print: {} })`);
    printers.main = printers.offline = null;
    menu('print-pdf');
    await until(`document.querySelector('.pd-form select')`, 'dialog cetak');
    const [chosen, [name]] = await choices();
    assert.deepEqual([chosen, name], ['', 'Printer bawaan Windows']);
    const second = await print();
    assert.deepEqual([second.options.silent, 'deviceName' in second.options], [true, false]);
    await toast('/dikirim ke Printer bawaan Windows/');
  });

  await step('cetak sebagai teks asli: mati sejak awal, diingat, dan dikirim setelah penampil PDF memuat semua lembarnya', async () => {
    const quality = `[...document.querySelectorAll('.pd-form .field')].find((f) => /^Mutu teks/.test(f.textContent)).querySelector('select')`;
    const openDialog = async () => {
      menu('print-pdf');
      await until(`document.querySelector('.pd-form')`, 'dialog cetak');
      return page(`return ${quality}.value`);
    };
    const print = async () => {
      const before = printed.length;
      await page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === 'Cetak').click()`);
      await until(`!document.querySelector('.pd-form')`, 'dialog tertutup');
      assert.equal(printed.length, before + 1);
      fs.writeFileSync(at('cetakan.pdf'), printed.at(-1).pdf);
      return printed.at(-1);
    };
    assert.equal(await openDialog(), 'picture');
    await page(`const s = ${quality}; s.value = 'text'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
    const text = await print();
    // Isi jendelanya diambil lewat jalan cetak yang sama dengan printer, hanya berhenti sebelum Windows.
    assert.deepEqual((await textsOf(at('cetakan.pdf'))).map((t) => t.trim()), ['Halaman satu', 'Halaman dua', 'Halaman tiga']);
    assert.deepEqual(text.options, { ...printed.at(-2).options });
    await toast('/3 lembar dikirim ke Printer bawaan Windows sebagai teks asli/');

    assert.equal(await openDialog(), 'text', 'pilihannya diingat');
    await page(`const s = ${quality}; s.value = 'picture'; s.dispatchEvent(new Event('change', { bubbles: true }))`);
    await print();
    assert.equal((await textsOf(at('cetakan.pdf'))).join('').trim(), '', 'kembali ke lembar gambar');
  });

  await step('mesin pembaca mati: yang dicetak tetap dokumen dengan perubahannya, bukan file lama di disk', async () => {
    const press = (text) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(text)}).click()`);
    const openDialog = async () => {
      menu('print-pdf');
      await until(`document.querySelector('.pd-form') && /Lembar 1/.test(document.querySelector('.pd-caption').textContent)`, 'dialog cetak');
    };
    const file = await makePdf(at('Masuk', 'berubah.pdf'), ['Lama satu', 'Lama dua', 'Lama tiga']);
    await read(file);
    await page(`S.reader.setPref({ print: { quality: 'text' } }); await S.reader.change(S.reader.current(), 'sessionPages', { op: 'delete', pages: [0] })`);
    const recovery = path.join(electron.app.getPath('userData'), 'recovery');
    for (let i = 0; i < 60 && !(fs.existsSync(recovery) && fs.readdirSync(recovery).some((name) => name.endsWith('.json'))); i++) await sleep(100);
    await openDialog();
    const before = printed.length;
    await killReader();
    await press('Cetak');
    await until(`/perlu dibuka ulang.*cetak lagi/.test(document.querySelector('.pd-preview .field-error').textContent)`, 'penjelasan di dialog');
    assert.equal(printed.length, before);
    await press('Batal');
    await openDialog();
    await toast('/1 perubahan di "berubah\\.pdf" dipulihkan/');
    await press('Cetak');
    await until(`!document.querySelector('.pd-form')`, 'dialog tertutup');
    fs.writeFileSync(at('cetakan.pdf'), printed.at(-1).pdf);
    assert.deepEqual((await textsOf(at('cetakan.pdf'))).map((t) => t.trim()), ['Lama dua', 'Lama tiga']);
    await page(`await S.reader.change(S.reader.current(), 'sessionUndo'); S.reader.setPref({ print: {} })`);
  });

  await step('dialog cetak: Batal menghentikan cetakan yang disiapkan, menutupnya tidak, dan satu cetakan tidak menjadi dua', async () => {
    const press = (text) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => [b.textContent, b.title].includes(${q(text)})).click()`);
    const long = await makePdf(at('Masuk', 'panjang.pdf'), Array.from({ length: 40 }, (_, i) => `Halaman ${i + 1}`));
    await read(long);
    const start = async () => {
      for (let i = 0; i < 3; i++) menu('print-pdf'); // Ctrl+P yang tertahan
      await until(`document.querySelector('.pd-form')`, 'dialog cetak');
      await sleep(300);
      assert.equal(await page(`return document.querySelectorAll('.pd-form').length`), 1, 'dialog bertumpuk');
      await press('Cetak');
    };
    const before = printed.length;
    await start();
    await press('Dialog Windows');
    await toast('/Cetakan tadi masih berjalan/');
    await press('Batal');
    await sleep(2500);
    assert.equal(printed.length, before);

    await start();
    await page(`document.querySelector('.modal.dlg .modal-header button').click()`);
    await toast('/40 lembar dikirim ke/', 120000); // satu lembar 300 DPI butuh sekitar 0,6 detik, lebih lama di komputer yang sibuk
    assert.equal(printed.length, before + 1);
  });

  await step('dialog cetak: sesudah printernya menolak, tombol Cetak bisa ditekan lagi', async () => {
    const press = (text) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(text)}).click()`);
    const problem = `document.querySelector('.pd-preview .field-error').textContent`;
    await read(letter);
    const before = printed.length;
    refusals.push('Invalid printer settings');
    menu('print-pdf');
    await until(`document.querySelector('.pd-form')`, 'dialog cetak');
    await press('Cetak');
    await until(`/menolak pengaturan cetak/.test(${problem})`, 'pesan di dialog');
    await press('Cetak');
    await until(`!document.querySelector('.pd-form')`, 'dialog tertutup');
    assert.equal(printed.length, before + 1);
  });

  await step('file yang diseret dari Explorer terbuka dari tempat aslinya', async () => {
    const dropped = await makePdf(at('Masuk', 'diseret 100%.pdf'), ['Diseret']);
    await page(`S.switchView('home')`);
    const data = { items: [], files: [dropped], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await win.webContents.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 700, y: 400, data });
    await until(`S.reader.current()?.filePath === ${q(dropped)} && S.reader.current().state === 'open'`, 'file yang dijatuhkan');
  });

  await step('hasil dibuka lewat Windows, tetapi program dan skrip ditolak', async () => {
    fs.writeFileSync(at('catatan.txt'), 'x');
    fs.writeFileSync(at('jalankan.bat'), 'rem');
    const open = (target) => page(`return window.pdfApi.openPath(${q(target)})`);
    assert.deepEqual([(await open(at('catatan.txt'))).ok, (await open(tmp)).ok], [true, true]);
    assert.match((await open(at('jalankan.bat'))).error, /demi keamanan/);
    assert.match((await open(at('tidak ada.txt'))).error, /tidak ditemukan/);
    assert.deepEqual(opened, [at('catatan.txt'), tmp]);
  });

  await step('tanda tangan yang filenya sedang dipakai program lain dibaca lagi, tidak dianggap kosong', async () => {
    const file = path.join(electron.app.getPath('userData'), 'tanda-tangan.dat');
    const art = { id: 'lama', dataUrl: picture.toDataURL(), width: 60, height: 40 };
    assert.equal((await page(`return window.pdfApi.setSignatures([${q(art)}])`)).ok, true);
    const { readFileSync } = fs;
    fs.readFileSync = (target, ...rest) => {
      if (target === file) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return readFileSync(target, ...rest);
    };
    try {
      assert.deepEqual(await page(`return S.signatures.list()`), []);
      await toast('/Tanda tangan yang tersimpan tidak bisa dibuka/');
    } finally {
      fs.readFileSync = readFileSync;
    }
    assert.deepEqual(await page(`return (await S.signatures.list()).map((s) => s.id)`), ['lama']);
    await page(`await S.signatures.remove('bukan ini')`);
    assert.deepEqual((await page(`return window.pdfApi.getSignatures()`)).items, [art]);
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await until(`window.pdfStudio?.TOOLS && !document.getElementById('toast-container').textContent`, 'jendela dimuat ulang');
  });

  await step('tanda tangan tersimpan yang tidak bisa dibuka diberitahukan dan disalin, bukan ditimpa', async () => {
    const data = electron.app.getPath('userData');
    fs.writeFileSync(path.join(data, 'tanda-tangan.dat'), 'dari akun Windows lain');
    assert.deepEqual(await page(`return S.signatures.list()`), []);
    await toast('/Tanda tangan yang tersimpan tidak bisa dibuka/');
    await page(`await S.signatures.remove('tidak ada')`);
    await toast('/File tanda tangan lama/');
    const kept = fs.readdirSync(data).filter((n) => /^tanda-tangan \(tidak terbaca/.test(n));
    assert.equal(kept.length, 1);
    assert.equal(fs.readFileSync(path.join(data, kept[0]), 'utf8'), 'dari akun Windows lain');
    assert.deepEqual(await page(`return window.pdfApi.getSignatures()`), { ok: true, items: [] });
  });

  await sleep(100);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}


run().catch((err) => {
  console.error(err);
  process.exit(1);
});
