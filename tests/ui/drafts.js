// Uji layar: pekerjaan di alat yang belum disimpan kembali sesudah aplikasinya benar-benar dimatikan atau tampilannya rusak, dan
// hasil simpannya sama dengan yang tidak pernah terganggu.
//   npm run test:ui
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-draf-'));
const folder = (name) => {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  return dir;
};
const hard = folder('dimatikan');
process.env.UJI_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-layar-')); // nama yang dibersihkan app.js pada uji berikutnya
// Ditunggu sebelum Chromium di proses ini siap: kunci penyandian dan data pengguna hanya dibaca sekali, saat aplikasi dibuka.
const first = spawnSync(process.execPath, [path.join(__dirname, 'bagian', 'dimatikan.js')], { env: { ...process.env, UJI_KERJA: hard }, encoding: 'utf8', timeout: 120000, windowsHide: true });
assert.match(first.stdout || '', /SIAP/, `${first.stdout}\n${first.stderr}`);

const electron = require('electron');
const { start } = require('./app');
const { makePdf, textsOf } = require('./files');
const { jobsFor, contentOf } = require('./bagian/pekerjaan');
const q = JSON.stringify;
const store = path.join(process.env.UJI_DATA, 'recovery', 'alat');
const drafts = () => (fs.existsSync(store) ? fs.readdirSync(store) : []);

async function run() {
  assert.equal(drafts().length, 9);
  const app = await start();
  const { page, until, step, finish, crash, sleep, type, win, answers, asked } = app;
  const T = (view) => `S.tools[${q(view)}].tool`;
  const state = (view, condition, what = condition) => until(`(() => { const t = ${T(view)}; return ${condition}; })()`, `${view}: ${what}`);
  const dialog = async () => {
    await until(`document.querySelector('.modal.dlg')`, 'dialog');
    return page(`return document.querySelector('.modal.dlg').innerText`);
  };
  const press = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  /** Baris di dialog pemulihan: [tulisan, dicentang, bisa dipilih]. */
  const offers = async () => {
    await dialog();
    return page(`return [...document.querySelectorAll('.modal.dlg .stack input')].map((i) => [i.closest('label').innerText.replace(/, \\d.*\\d/, '').replace(/\\s+/g, ' '), i.checked, !i.disabled])`);
  };
  const toast = (text) => until(`document.getElementById('toast-container').innerText.includes(${q(text)})`, text);
  const covered = (view) => state(view, 'S.drafts.covers(t) && !t.draft.since && !t.draft.writing', 'draf tertulis');

  /** Simpan di Edit PDF, di atas file lamanya. */
  async function overwrite() {
    await page(`window.saving = ${T('editor')}.execute(); return null`);
    await dialog();
    await press('Timpa File Lama');
    assert.equal(await page(`return (await window.saving)?.ok`), true);
  }
  /** Simpan pekerjaan di sebuah alat dan ambil isi hasilnya. */
  async function save(view, file) {
    if (view === 'editor') {
      await overwrite();
      return contentOf(file);
    }
    const target = file.replace(/\.pdf$/, '-hasil.pdf');
    answers.save.splice(0, Infinity, target);
    await page(`${T(view)}.hideResult(); await ${T(view)}.execute()`);
    await state(view, '!t.busy && !t.dom.result.hidden', 'hasil');
    const { bad, text } = await page(`const { result } = ${T(view)}.dom; return { bad: result.classList.contains('bad'), text: result.innerText }`);
    assert.equal(bad, false, text);
    return contentOf(answers.save.length ? file : target);
  }
  const dirs = { polos: folder('polos'), rusak: folder('rusak') };
  const jobs = Object.fromEntries(Object.entries(dirs).map(([name, dir]) => [name, jobsFor(app, dir)]));
  const views = Object.keys(jobs.polos);
  const fresh = async (name, view) => {
    const file = path.join(dirs[name], `${view}.pdf`);
    await jobs[name][view].source(file);
    await jobs[name][view].work(file);
    return file;
  };
  const results = {};

  await step('aplikasi dimatikan paksa: semua alat dan pembaca ditawarkan bersama, dan semuanya kembali', async () => {
    const rows = await offers();
    assert.equal(rows.length, 10);
    assert.ok(rows.every(([, ticked, usable]) => ticked && usable), q(rows));
    const names = rows.map(([text]) => text).sort();
    for (const name of ['dibaca.pdf', 'editor.pdf (Edit PDF)', 'sign.pdf (Tanda Tangan Gambar)', 'redact.pdf (Sensor Permanen)']) assert.ok(names.some((text) => text.startsWith(name)), `${name}: ${names}`);
    await press('Pulihkan');
    for (const view of views) await state(view, `!t.restoring && t.state === 'ready' && ${jobs.polos[view].back}`, 'pekerjaan kembali');
    assert.deepEqual(await page(`return S.reader.current().info.pages.map((p) => p.rotation)`), [0, 90]);
    assert.ok(await page(`return ${q(views)}.every((view) => S.tools[view].isDirty())`), 'ada yang dianggap sudah disimpan');
    await until(`!document.querySelector('.modal.dlg')`, 'tidak ada yang hilang');
    await page(`await S.reader.save()`); // selagi tab ini yang tampil: hasil Edit PDF nanti dibuka di tab lain
    for (const view of views) results[view] = await save(view, path.join(hard, `${view}.pdf`));
    await until(`${q(views)}.every((view) => !S.tools[view].isDirty())`, 'semua tersimpan');
    await sleep(300);
    assert.deepEqual(drafts(), [], 'draf tertinggal sesudah disimpan');
  });

  await step('hasilnya sama dengan pekerjaan yang tidak pernah terganggu, juga sesudah tampilannya rusak', async () => {
    const plain = {};
    for (const view of views) plain[view] = await save(view, await fresh('polos', view));
    for (const view of views) assert.deepEqual(results[view], plain[view], `${view}: sesudah aplikasi dimatikan`);

    const files = {};
    for (const view of views) files[view] = await fresh('rusak', view);
    for (const view of views) await covered(view);
    assert.equal(await crash(), 'Perubahan yang belum disimpan bisa dipulihkan setelah aplikasi terbuka lagi. Yang dikerjakan sesaat sebelum ini mungkin tidak ikut.');
    assert.equal((await offers()).length, views.length);
    await press('Pulihkan');
    for (const view of views) await state(view, `!t.restoring && t.state === 'ready' && ${jobs.rusak[view].back}`, 'pekerjaan kembali');
    for (const view of views) assert.deepEqual(await save(view, files[view]), plain[view], `${view}: sesudah tampilan rusak`);
    await sleep(300);
    assert.deepEqual(drafts(), []);
  });

  // ---------------------------------------------------------------------------
  // Keadaan khusus, semuanya di Edit PDF kecuali disebut lain
  // ---------------------------------------------------------------------------
  const special = folder('khusus');
  const letter = (name, ...lines) => makePdf(path.join(special, name), [lines, ['Lampiran']]);
  const openEditor = async (file) => {
    await page(`S.switchView('editor'); await ${T('editor')}.open(${q(file)}, { force: true })`);
    await state('editor', `t.read.has(0) && t.viewer.mounted.get(0)?.baseKey`, 'halaman siap');
  };
  const change = (words, text) => page(`const t = ${T('editor')}; const b = t.boxes.boxes.concat(t.read.get(0).list).find((x) => x.runs?.some((r) => r.text.includes(${q(words)}))); t.boxes.update([b.id], ${text === null ? '{ gone: true }' : `{ runs: [{ ...b.runs[0], text: ${q(text)} }] }`})`);
  const restored = () => state('editor', `!t.restoring && t.state === 'ready' && t.boxes.boxes.length`, 'pekerjaan kembali');
  const quit = () => page(`${T('editor')}.setDirty(false); await ${T('editor')}.clear()`);

  await step('ketikan yang belum selesai ikut kembali', async () => {
    const file = await letter('ketik.pdf', 'Isi surat');
    await openEditor(file);
    await page(`document.querySelector('#view-editor .ed-tools [data-key="text"]').click()`);
    const at = await page(`const r = document.querySelector('#view-editor .dv-page').getBoundingClientRect(); return { x: Math.round(r.left + r.width * 0.2), y: Math.round(r.top + r.height * 0.4) }`);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...at });
    for (const kind of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type: kind, ...at, button: 'left', clickCount: 1 });
    await sleep(150);
    await type('Belum selesai');
    await covered('editor');
    assert.equal(await page(`return ${T('editor')}.live?.view.text`), 'Belum selesai', 'pencatatan mengganggu ketikan');
    await crash();
    await dialog();
    await press('Pulihkan');
    await restored();
    await overwrite();
    assert.deepEqual(await textsOf(file), ['Isi surat Belum selesai', 'Lampiran']);
  });

  await step('file yang sudah berubah: yang tidak pasti objeknya disebut dan tidak dipasang, catatannya bisa disimpan atau dibuang', async () => {
    const file = await letter('berubah.pdf', 'Surat Tugas', 'Gaji 5 juta', 'Tetap sama');
    const before = fs.readFileSync(file);
    await openEditor(file);
    await change('Gaji', 'Gaji 6 juta');
    await change('Tetap', null);
    await covered('editor');
    await letter('berubah.pdf', 'Surat Tugas', 'Gaji 9 juta', 'Tetap sama'); // disimpan program lain
    await crash();
    assert.match(await dialog(), /berubah\.pdf \(Edit PDF\).*\s+Filenya sudah berubah sejak dikerjakan/);
    await press('Pulihkan');
    await until(`/tidak bisa dipulihkan/.test(document.querySelector('.modal.dlg')?.innerText)`, 'daftar yang hilang');
    const text = await dialog();
    assert.match(text, /Halaman 1: perubahan pada teks "Gaji 6 juta"/);
    assert.doesNotMatch(text, /Tetap sama/);
    await toast('File sudah berubah sejak terakhir dibuka');
    await press('Simpan Catatan');
    await overwrite();
    assert.deepEqual(await textsOf(file), ['Surat Tugas Gaji 9 juta', 'Lampiran']);

    // File yang lama dikembalikan: catatannya masih ada dan sekarang pulih seluruhnya.
    await sleep(3300);
    fs.writeFileSync(file, before);
    await crash();
    await dialog();
    await press('Pulihkan');
    await restored();
    await overwrite();
    assert.deepEqual(await textsOf(file), ['Surat Tugas Gaji 6 juta', 'Lampiran']);
    await sleep(300);
    assert.deepEqual(drafts(), []);
  });

  await step('gambar lain di tempat dan ukuran yang sama bukan gambar yang dulu diubah', async () => {
    const file = path.join(special, 'bergambar.pdf');
    const photo = (gray) => makePdf(file, [['Laporan']], (mupdf, doc) => {
      const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 40], false);
      px.clear(gray);
      doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ XObject: { Foto: doc.addImage(new mupdf.Image(px.asPNG())) } }), 'q 240 0 0 160 72 400 cm /Foto Do Q'));
    });
    await photo(120);
    await openEditor(file);
    await page(`${T('editor')}.viewer.goTo(1)`);
    await state('editor', `t.read.get(1)?.list.length === 1`, 'gambar terbaca');
    await page(`const t = ${T('editor')}; t.boxes.remove([t.read.get(1).list[0].id])`);
    await covered('editor');
    await photo(200);
    await crash();
    await dialog();
    await press('Pulihkan');
    await until(`/tidak bisa dipulihkan/.test(document.querySelector('.modal.dlg')?.innerText)`, 'daftar yang hilang');
    assert.match(await dialog(), /Halaman 2: penghapusan gambar/);
    assert.deepEqual(await page(`return ${T('editor')}.boxes.boxes`), []);
    await press('Buang Catatan');
    await sleep(300);
    assert.deepEqual(drafts(), []);
  });

  await step('Rapikan Hasil Scan: di file yang sudah berubah tidak ada halaman yang ikut ditandai untuk dihapus', async () => {
    const file = path.join(special, 'pindaian.pdf');
    await jobs.polos['tidy-scan'].source(file);
    await jobs.polos['tidy-scan'].work(file);
    await covered('tidy-scan');
    await makePdf(file, [['Halaman satu'], ['Halaman dua, sekarang berisi']]);
    await crash();
    await dialog();
    await press('Pulihkan');
    await until(`/tidak bisa dipulihkan/.test(document.querySelector('.modal.dlg')?.innerText)`, 'daftar yang hilang');
    assert.match(await dialog(), /Halaman 1: sudut kertasnya\s+Halaman 2: ditandai untuk dihapus/);
    assert.deepEqual(await page(`const t = ${T('tidy-scan')}; return [t.corners.size, t.blanks, t.dirty]`), [0, null, false]);
    await press('Buang Catatan');

    // Batal mengatur sudut, atau centang yang dilepas lagi, bukan pekerjaan yang perlu ditanyakan.
    await jobs.polos['tidy-scan'].source(file);
    await jobs.polos['tidy-scan'].work(file);
    await page(`const t = ${T('tidy-scan')}; t.blanks[0].box.input.click(); t.viewer.goTo(0)`);
    assert.equal(await page(`return ${T('tidy-scan')}.dirty`), true);
    await page(`[...document.querySelectorAll('#view-tidy-scan button')].find((b) => b.offsetParent && b.textContent.trim() === 'Kembalikan Bentuk Aslinya').click()`);
    assert.equal(await page(`return ${T('tidy-scan')}.dirty`), false);
    await sleep(300);
    assert.deepEqual(drafts(), []);
  });

  await step('dua dokumen bernama sama dibedakan foldernya, dan pekerjaan yang sudah dimulai tidak ditimpa tanpa ditanyakan', async () => {
    const files = [];
    for (const month of ['Januari', 'Februari']) {
      fs.mkdirSync(path.join(special, month));
      files.push(await letter(path.join(month, 'laporan.pdf'), 'Isi surat'));
      await openEditor(files.at(-1));
      await change('Isi', `Dari ${month}`);
      await covered('editor');
      await crash();
      await dialog();
      if (month === 'Januari') await press('Nanti');
    }
    const rows = await offers();
    assert.deepEqual(rows.map(([, ...rest]) => rest), [[true, true], [false, true]]);
    assert.match(rows[0][0], /^laporan\.pdf \(Edit PDF\).*\\khusus\\Februari/);
    assert.match(rows[1][0], /^laporan\.pdf \(Edit PDF\).*\\khusus\\Januari.*satu dokumen/);
    // Pengguna sudah mengerjakan dokumen lain di alat itu sementara daftarnya disiapkan.
    await openEditor(await letter('baru.pdf', 'Isi surat'));
    await change('Isi', 'Pekerjaan baru');
    await press('Pulihkan');
    await until(`/Buang pekerjaan ini/.test(document.querySelector('.modal.dlg')?.innerText)`, 'pertanyaan');
    await press('Batal');
    await toast('tetap disimpan');
    assert.deepEqual(await page(`const t = ${T('editor')}; return [t.doc.fileName, t.boxes.boxes.map((b) => b.runs[0].text)]`), ['baru.pdf', ['Pekerjaan baru']]);
    await covered('editor');
    assert.equal(drafts().length, 3);
    await crash();
    await dialog();
    await press('Buang Semua');
    await until(`!document.querySelector('.modal.dlg')`);
  });

  await step('file yang tidak ada lagi disebut dan tidak bisa dipilih; draf yang menghentikan aplikasi tidak dicentang lagi', async () => {
    const file = await letter('hilang.pdf', 'Isi surat');
    await openEditor(file);
    await change('Isi', 'Isi baru');
    await covered('editor');
    fs.renameSync(file, `${file}.pindah`);
    await crash();
    assert.match(await dialog(), /Filenya tidak ditemukan di tempat semula/);
    assert.deepEqual((await offers()).map(([, ...rest]) => rest), [[false, false]]);
    await press('Nanti');
    fs.renameSync(`${file}.pindah`, file);
    await crash();
    await dialog();
    await press('Pulihkan');
    await restored();
    await crash(); // selagi drafnya baru saja dipasang
    assert.match(await dialog(), /Aplikasi pernah berhenti saat memulihkan yang ini/);
    assert.deepEqual((await offers()).map(([, ...rest]) => rest), [[false, true]]);
    await page(`document.querySelector('.modal.dlg .stack input').click()`);
    await press('Pulihkan');
    await restored();
    await sleep(3300);
    await crash();
    assert.deepEqual((await offers()).map(([, ...rest]) => rest), [[true, true]], 'pemulihan yang berhasil masih dianggap gagal');
    await press('Buang Semua');
    await until(`!document.querySelector('.modal.dlg')`);
    await sleep(300);
    assert.deepEqual(drafts(), [], 'draf yang dibuang masih ada');
  });

  await step('dokumen berpassword: password-nya ditanyakan lagi, lalu pekerjaannya kembali', async () => {
    const file = await makePdf(path.join(special, 'rahasia.pdf'), [['Isi rahasia']], null, 'encrypt=aes-256,user-password=Kebun-2026,owner-password=pemilik');
    await page(`S.switchView('editor'); await ${T('editor')}.open(${q(file)}, { force: true, password: 'Kebun-2026' })`);
    await state('editor', `t.read.has(0)`, 'halaman siap');
    await change('rahasia', 'Isi baru');
    await covered('editor');
    await crash();
    await dialog();
    await press('Pulihkan');
    await until(`document.querySelector('#view-editor input[type=password], .modal input[type=password]')`, 'pertanyaan password');
    await toast('Masukkan password rahasia.pdf');
    await page(`const input = document.querySelector('#view-editor input[type=password], .modal input[type=password]'); input.value = 'Kebun-2026'; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus()`);
    await app.press('Enter');
    await restored();
    assert.equal(await page(`return ${T('editor')}.boxes.boxes[0].runs[0].text`), 'Isi baru');
    await quit();
  });

  await step('pekerjaan yang dihapus lagi oleh pengguna tidak meninggalkan draf, dan alat tanpa catatan tidak dijanjikan pulih', async () => {
    const file = await letter('kosong.pdf', 'Isi surat');
    await openEditor(file);
    await change('Isi', 'Isi baru');
    await covered('editor');
    assert.equal(drafts().length, 1);
    await page(`S.tools.editor.undo()`);
    await sleep(300);
    assert.deepEqual(drafts(), []);
    await change('Isi', 'Isi lagi');
    await covered('editor');
    await page(`S.switchView('merge'); await ${T('merge')}.take(${q([await letter('satu.pdf', 'Satu'), await letter('dua.pdf', 'Dua')])})`);
    await until(`S.tools.merge.isDirty()`, 'daftar gabungan');
    const detail = await crash();
    assert.match(detail, /^Perubahan yang belum disimpan bisa dipulihkan/);
    assert.match(detail, /Yang berikut tidak bisa dipulihkan, dan perlu dikerjakan lagi:\n• 2 file belum digabungkan \(Gabungkan File\)$/);
    await dialog();
    await press('Buang Semua');
  });

  await step('folder draf yang tidak bisa dipakai: aplikasi tetap terbuka seperti biasa, dan gambar besar tidak dikirim terus-menerus', async () => {
    const read = await letter('dibaca juga.pdf', 'Dibaca');
    await page(`S.switchView('reader'); await S.reader.open(${q(read)}); await S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [1], delta: 90 })`);
    await until(`(await window.pdfApi.sessionRecoveryList()).items.length === 1`, 'catatan pembaca');
    fs.rmSync(store, { recursive: true, force: true });
    fs.writeFileSync(store, 'bukan folder');
    await openEditor(await letter('penuh.pdf', 'Isi surat'));
    const tries = await page(`const t = ${T('editor')}; const { draft } = t.config; let n = 0;
      t.config.draft = (...args) => { n++; return draft(...args); };
      const c = document.createElement('canvas'); c.width = c.height = 200;
      t.boxes.add({ kind: 'image', ...${q({ pageIndex: 0, xNorm: 0.2, yNorm: 0.5, wNorm: 0.2, hNorm: 0.1 })}, rotation: 0, opacity: 1, art: { dataUrl: c.toDataURL() }, pixels: [200, 200], crop: null, flipH: false, flipV: false });
      for (let i = 0; i < 3; i++) { await new Promise((resolve) => setTimeout(resolve, 1500)); t.boxes.update([t.boxes.boxes[0].id], { opacity: 0.9 - i / 10 }); }
      t.config.draft = draft;
      return n`);
    assert.equal(tries, 1, 'gambarnya dikirim lagi pada setiap perubahan');
    assert.match(await crash(), /Yang berikut tidak bisa dipulihkan, dan perlu dikerjakan lagi:\n• penuh\.pdf \(Edit PDF\)$/);
    assert.match(await dialog(), /dibaca juga\.pdf/);
    await press('Buang Semua');
    await until(`!document.querySelector('.modal.dlg')`);
    fs.rmSync(store);
  });

  await step('menutup dengan Jangan Simpan membuang drafnya, tetapi tidak draf lain yang masih menunggu password', async () => {
    const secret = await makePdf(path.join(special, 'rahasia.pdf'), [['Isi rahasia']], null, 'encrypt=aes-256,user-password=Kebun-2026,owner-password=pemilik');
    await page(`S.switchView('editor'); await ${T('editor')}.open(${q(secret)}, { force: true, password: 'Kebun-2026' })`);
    await state('editor', `t.read.has(0)`, 'halaman siap');
    await change('rahasia', 'Isi baru');
    await covered('editor');
    const [waiting] = drafts();
    await crash();
    await dialog();
    await press('Pulihkan');
    await until(`document.querySelector('#view-editor input[type=password]')`, 'pertanyaan password');

    await jobs.polos.sign.work(await letter('tutup.pdf', 'Isi surat', 'Penutup'));
    await covered('sign');
    assert.equal(drafts().length, 2);
    electron.app.on('will-quit', (event) => event.preventDefault());
    answers.message.push(1);
    asked.length = 0;
    win.close();
    for (let i = 0; i < 100 && !win.isDestroyed(); i++) await sleep(50);
    assert.equal(asked[0].detail, '• tutup.pdf (Tanda Tangan Gambar)');
    assert.ok(win.isDestroyed(), 'jendelanya tidak tertutup');
    assert.deepEqual(drafts(), [waiting]);
    assert.ok(!fs.existsSync(path.join(store, waiting, 'dicoba')), 'dianggap menghentikan aplikasi, padahal password-nya saja yang belum diisi');
  });

  finish();
}

run().catch((err) => {
  console.error(err);
  electron.app.exit(1);
});
