// Uji layar: pekerjaan pengguna tidak hilang diam-diam dan tidak diterapkan ke halaman atau dokumen yang salah.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start, ROOT } = require('./app');
const { makePdf, textsOf } = require('./files');
const forms = require(path.join(ROOT, 'src', 'main', 'pdf-forms-engine.js'));
const signer = require(path.join(ROOT, 'src', 'main', 'pdf-digital-sign-engine.js'));
const security = require(path.join(ROOT, 'src', 'main', 'pdf-security-engine.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-aman-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const must = (res) => {
  assert.ok(res.ok, res.error);
  return res;
};
const pages = (title, count) => Array.from({ length: count }, (_, i) => `${title} ${i + 1}`);

/** Formulir: satu kolom nama, satu kotak centang, tiga tombol radio. */
async function makeForm(name) {
  const plain = await makePdf(at('polos.pdf'), ['Formulir', 'Lampiran']);
  const spot = (x, y, w = 0.03, h = 0.021) => ({ pageIndex: 0, xNorm: x, yNorm: y, wNorm: w, hNorm: h });
  const items = ['Satu', 'Dua', 'Tiga'].map((exportValue, i) => ({ exportValue, ...spot(0.2 + i * 0.1, 0.3) }));
  return must(await forms.fillAndCreateFormFields({ filePath: plain, outputPath: at(name), newFields: [{ kind: 'text', name: 'nama', ...spot(0.1, 0.2, 0.4) }, { kind: 'checkbox', name: 'setuju', ...spot(0.1, 0.3) }, { kind: 'radio', name: 'kelas', items }] })).outputPath;
}

async function run() {
  const book = await makePdf(at('buku.pdf'), pages('Halaman', 30));
  const shelf = await makePdf(at('rak.pdf'), pages('Rak', 20));
  const app = await start({ settings: { openTabs: [{ path: book, page: 11 }, { path: shelf, page: 7 }], activeTab: book } });
  const { page, until, menu, type, press, step, sleep, answers, asked, win } = app;

  const reader = async (file) => {
    await page(`await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.filePath === ${q(file)} && S.reader.current().state === 'open' && document.querySelector('#view-reader.active .dv-page.ready')`, 'dokumen di pembaca');
  };
  const tool = async (view, file) => {
    await page(`S.switchView(${q(view)}); await S.tools.${view}.tool.open(${q(file)}, { force: true })`);
    await until(`S.tools.${view}.tool.state === 'ready' && S.tools.${view}.tool.viewer.mounted.get(0)?.baseKey`, 'dokumen di alat');
  };
  /** Tutup jendela, lalu jawab Batal. Mengembalikan daftar yang disebut belum disimpan. */
  const closing = async () => {
    asked.length = 0;
    answers.message.push(2);
    win.close();
    for (let i = 0; i < 60 && !asked.length; i++) await sleep(50);
    assert.deepEqual(asked[0]?.buttons, ['Simpan', 'Jangan Simpan', 'Batal']);
    return asked[0].detail;
  };
  const inDialog = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const objects = (file) => page(`const tab = S.reader.tabs.find((t) => t.filePath === ${q(file)}); return window.pdfApi.sessionPageObjects({ sessionId: tab.sessionId, pageIndex: 0 })`);
  const settings = () => page(`return window.pdfApi.getSettings()`);
  const textBox = (text, pageIndex) => `{ kind: 'text', pageIndex: ${pageIndex}, xNorm: 0.12, yNorm: 0.5, wNorm: 0.6, hNorm: 0.05, rotation: 0, opacity: 1, align: 'left', lineHeight: 1.2, fill: null, runs: [{ text: ${q(text)}, fontFamily: 'Arial', fontSize: 18, bold: false, italic: false, underline: false, color: '#000000' }] }`;
  /** Pekerjaan mesin berikutnya di alat ini baru dikirim setelah dilepas, jadi "sedang bekerja" bisa diuji tanpa file raksasa. */
  const hold = (view) => page(`const { tool } = S.tools.${view}; tool.job = function (...args) { delete tool.job; return new Promise((go) => (window.release = go)).then(() => tool.job(...args)); }`);
  const release = () => page(`window.release()`);

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('halaman yang dibaca diingat, juga untuk tab yang belum dibuka lagi', async () => {
    await page(`S.switchView('reader')`);
    await until(`S.reader.current()?.state === 'open' && S.reader.current().view.current === 11`, 'kembali ke halaman 12');
    await page(`S.reader.current().view.goTo(20)`);
    await sleep(1800);
    assert.deepEqual((await settings()).openTabs, [{ path: book, page: 20 }, { path: shelf, page: 7 }]);
  });

  await step('ketikan yang belum selesai di formulir ditanyakan sebelum tab atau jendela ditutup', async () => {
    const file = await makeForm('isian.pdf');
    await reader(file);
    await until(`document.querySelector('#view-reader .dv-widgets input.wg-text')`, 'kolom isian');
    await page(`document.querySelector('#view-reader .dv-widgets input.wg-text').focus()`);
    await type('Budi');
    menu('close-tab');
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan sebelum tab ditutup');
    await inDialog('Batal');
    await until(`!document.querySelector('.modal.dlg')`);
    await page(`document.querySelector('#view-reader .dv-widgets input.wg-text').focus()`);
    await press('End');
    await type(' Santoso');
    assert.equal(await closing(), '• isian.pdf');
    menu('save-pdf');
    await until(`!S.reader.current().info.dirty`, 'tersimpan');
    const value = must(await forms.inspectFormFields({ filePath: file })).fields.find((f) => f.name === 'nama').value;
    assert.equal(value, 'Budi Santoso');
  });

  await step('kotak teks, goresan pena, dan balasan yang belum selesai tersimpan saat layar berpindah', async () => {
    const file = await makePdf(at('catatan.pdf'), pages('Catatan', 2));
    await reader(file);
    const pointer = (moves) => page(`const r = S.reader.current().view.mounted.get(0).overlay.getBoundingClientRect(); const target = document.elementFromPoint(r.left + r.width / 2, r.top + 250);
      for (const [kind, x, y] of ${q(moves)}) target.dispatchEvent(new PointerEvent(kind, { clientX: r.left + r.width * x, clientY: r.top + y, bubbles: true, button: kind === 'pointermove' ? -1 : 0, buttons: kind === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, pointerType: 'mouse' }))`);
    await page(`S.reader.setTool('freetext')`);
    await pointer([['pointerdown', 0.3, 250], ['pointerup', 0.3, 250]]);
    await until(`document.activeElement?.matches('.ann-text')`, 'kotak teks');
    await type('Perlu dicek');
    await page(`S.switchView('home')`);
    await reader(file);
    await page(`S.reader.setTool('ink')`);
    await pointer([['pointerdown', 0.4, 350], ['pointermove', 0.45, 360], ['pointermove', 0.5, 350], ['pointerup', 0.5, 350]]);
    await page(`S.switchView('home')`);
    await reader(file);
    await page(`const tab = S.reader.current(); await S.reader.annot.create(tab, { type: 'note', pageIndex: 0, xNorm: 0.7, yNorm: 0.1, wNorm: 0.03, hNorm: 0.02, contents: 'Sudah benar?' }); S.reader.annot.edit(tab, S.reader.objectsNow(tab, 0).annotations.find((a) => a.type === 'note'))`);
    await until(`document.querySelector('.ann-card .reply')`, 'kartu komentar');
    await page(`document.querySelector('.ann-card .reply').focus()`);
    await type('Sudah');
    await page(`S.switchView('home')`);
    assert.equal(await page(`return document.querySelectorAll('.ann-card').length`), 0, 'kartu komentar melayang di layar lain');
    await page(`await S.reader.settle(S.reader.active)`);
    const { annotations } = must(await objects(file));
    const box = annotations.find((a) => a.type === 'freetext');
    assert.equal(box?.contents, 'Perlu dicek');
    assert.ok(box.wNorm > 0.1 && box.hNorm > 0.015, `ukuran kotak teks ${box.wNorm} × ${box.hNorm}`);
    assert.equal(annotations.filter((a) => a.type === 'ink').length, 1);
    assert.deepEqual(annotations.find((a) => a.type === 'note').replies.map((r) => r.contents), ['Sudah']);
  });

  await step('formulir bisa diisi dengan papan ketik: Spasi mencentang, panah memilih', async () => {
    const file = await makeForm('papan-ketik.pdf');
    await reader(file);
    await until(`document.querySelectorAll('#view-reader .dv-widgets .wg-check').length === 4`, 'kotak isian');
    const state = (role) => page(`return [...document.querySelectorAll('#view-reader .dv-widgets [role=${role}]')].map((n) => (n.getAttribute('aria-checked') === 'true' ? 1 : 0)).join('')`);
    const waitFor = (role, value) => until(`[...document.querySelectorAll('#view-reader .dv-widgets [role=${role}]')].map((n) => (n.getAttribute('aria-checked') === 'true' ? 1 : 0)).join('') === ${q(value)}`, `${role} ${value}`, 4000);
    await page(`document.querySelector('#view-reader .dv-widgets [role=checkbox]').focus()`);
    await press('Space');
    await waitFor('checkbox', '1');
    await page(`document.querySelector('#view-reader .dv-widgets [role=radio]').focus()`);
    await press('Right');
    await waitFor('radio', '010');
    await press('Left');
    await waitFor('radio', '100');
    assert.equal(await state('checkbox'), '1');
    assert.equal(await page(`return S.reader.current().view.current`), 0, 'halaman ikut berpindah');
  });

  await step('tombol Tab mengikuti urutan dokumen dan berlanjut ke kolom di halaman lain', async () => {
    const plain = await makePdf(at('polos-6.pdf'), pages('Halaman', 6));
    const spot = (pageIndex, name, x, y) => ({ kind: 'text', name, pageIndex, xNorm: x, yNorm: y, wNorm: 0.3, hNorm: 0.03 });
    const newFields = [spot(0, 'bawah', 0.1, 0.5), spot(0, 'kanan', 0.5, 0.2), spot(0, 'kiri', 0.1, 0.2), spot(4, 'akhir', 0.1, 0.7), { ...spot(2, 'terkunci', 0.1, 0.3), readOnly: true }];
    const file = must(await forms.fillAndCreateFormFields({ filePath: plain, outputPath: at('urutan.pdf'), newFields, tabOrder: 'row' })).outputPath;
    await reader(file);
    await until(`document.querySelectorAll('#view-reader .dv-widgets input').length === 3`, 'kolom halaman pertama');
    await page(`document.querySelector('#view-reader .dv-widgets input').focus()`);
    const visited = [];
    for (const modifiers of [[], [], [], ['shift'], ['shift']]) {
      visited.push(await page(`return document.activeElement.title`));
      await press('Tab', modifiers);
      await sleep(400);
    }
    visited.push(await page(`return document.activeElement.title`));
    assert.deepEqual(visited, ['kiri', 'kanan', 'bawah', 'akhir', 'bawah', 'kanan']);
  });

  await step('sensor di "Halaman ini" tetap menghapus di halaman tempat kata itu dicari', async () => {
    const file = await makePdf(at('gaji.pdf'), [['Halaman satu', 'NIK 3174012345678901 milik Budi'], ['Halaman dua', 'Alamat rumah Budi']]);
    await tool('redact', file);
    const T = 'S.tools.redact.tool';
    await page(`const f = ${T}.form; f.words.value = '3174012345678901'; f.pages.mode.querySelector('[data-key="now"]').click(); [...document.querySelectorAll('#view-redact .tl-side button')].find((b) => b.textContent.trim() === 'Cari').click()`);
    await until(`${T}.hits.length === 1 && !${T}.busy`, 'temuan');
    await page(`${T}.viewer.goTo(1); ${T}.boxes.add({ pageIndex: 1, xNorm: 0.05, yNorm: 0.14, wNorm: 0.6, hNorm: 0.06 })`);
    answers.save.push(at('gaji_disensor.pdf'));
    await page(`await ${T}.execute()`);
    assert.deepEqual(await textsOf(at('gaji_disensor.pdf')), ['Halaman satu NIK milik Budi', 'Halaman dua']);
  });

  await step('pekerjaan di Edit PDF selamat saat file yang sama diubah dari pembaca, dan disimpan ke file baru', async () => {
    const file = await makePdf(at('surat.pdf'), ['SAMPUL', 'SURAT KUASA', 'LAMPIRAN']);
    const T = 'S.tools.editor.tool';
    await tool('editor', file);
    await page(`${T}.boxes.add([${textBox('DISETUJUI', 1)}])`);
    await until(`${T}.dirty && ${T}.viewer.inFlight === 0`, 'rancangan');
    await reader(file);
    must(await page(`return S.reader.change(S.reader.current(), 'sessionPages', { op: 'delete', pages: [0] })`));
    menu('save-pdf');
    await until(`!S.reader.current().info.dirty`, 'tersimpan dari pembaca');
    await page(`S.switchView('editor')`);
    await until(`${T}.doc.outdated && !document.querySelector('#view-editor .tl-notice').hidden`, 'pemberitahuan');
    assert.deepEqual(await page(`return [${T}.boxes.boxes.length, ${T}.viewer.pages.length, ${T}.dirty]`), [1, 3, true]);
    answers.save.push(at('surat_edit.pdf'));
    menu('save-pdf');
    await until(`!${T}.busy && ${T}.doc?.fileName === 'surat_edit.pdf'`, 'hasil dibuka');
    assert.deepEqual(await textsOf(at('surat_edit.pdf')), ['SAMPUL', 'SURAT KUASA DISETUJUI', 'LAMPIRAN']);
    assert.deepEqual(await textsOf(file), ['SURAT KUASA', 'LAMPIRAN'], 'file dari pembaca ikut tertimpa');
  });

  await step('alat tanpa pekerjaan memuat ulang file yang berubah dan tidak memakai halaman lama', async () => {
    const file = await makePdf(at('berubah.pdf'), pages('Lama', 3));
    const T = 'S.tools.redact.tool';
    await tool('redact', file);
    await makePdf(file, pages('Baru', 5));
    await page(`window.dispatchEvent(new Event('focus'))`);
    await until(`${T}.viewer.pages.length === 5 && ${T}.doc.pageCount === 5`, 'halaman baru');
    // Berubah lagi tepat sebelum dijalankan: alat memuat ulang dan tidak langsung mengerjakannya.
    await page(`${T}.boxes.add({ pageIndex: 4, xNorm: 0.1, yNorm: 0.1, wNorm: 0.5, hNorm: 0.05 }); ${T}.setDirty(false)`);
    await makePdf(file, pages('Terbaru', 2));
    assert.equal(await page(`return ${T}.execute()`), null);
    assert.deepEqual(await page(`return [${T}.viewer.pages.length, ${T}.boxes.boxes.length]`), [2, 0]);
  });

  await step('komentar yang ditambah tepat saat file dimuat ulang tidak hilang', async () => {
    const file = await makePdf(at('diganti.pdf'), pages('Lama', 2));
    await reader(file);
    await makePdf(file, pages('Baru', 2));
    // Isi baru sudah mulai dibaca ketika komentarnya dikirim.
    await page(`const tab = S.reader.current(); const loading = S.refreshReaderIfOpen(tab.filePath); await new Promise((go) => setTimeout(go)); await Promise.all([loading, S.reader.change(tab, 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: 0, xNorm: 0.5, yNorm: 0.5, wNorm: 0.04, hNorm: 0.03, contents: 'Cek lagi' } }], label: 'Tambah catatan' })])`);
    assert.deepEqual((await objects(file)).annotations.map((a) => a.contents), ['Cek lagi']);
    assert.ok(await page(`return S.reader.current().info.dirty`));
    await until(`/berubah di disk/.test(document.querySelector('#view-reader').textContent)`, 'pemberitahuan file berubah');
    await page(`await S.reader.undo()`);
  });

  await step('file terbuka yang diberi password oleh program lain meminta password, bukan dianggap rusak', async () => {
    const file = await makePdf(at('dikunci.pdf'), ['Rahasia']);
    await reader(file);
    const locked = must(await security.protectPdf({ filePath: file, userPassword: 'rahasia-1', outputPath: at('dikunci-baru.pdf') }));
    fs.copyFileSync(locked.outputPath, file);
    await page(`window.dispatchEvent(new Event('focus'))`);
    await until(`S.reader.active.state === 'locked' && document.querySelector('#view-reader input[type=password]')`, 'permintaan password');
    await page(`const box = document.querySelector('#view-reader input[type=password]'); box.value = 'rahasia-1'; box.dispatchEvent(new Event('input', { bubbles: true })); box.closest('form, .rd-card').querySelector('.btn-primary').click()`);
    await until(`S.reader.active.state === 'open' && document.querySelector('#view-reader.active .dv-page.ready')`, 'dokumen terbuka dengan password');
  });

  await step('halaman terkunci selagi hasilnya ditulis, ketikan sebelumnya ikut tersimpan', async () => {
    const file = await makePdf(at('kunci.pdf'), ['Isi surat']);
    const T = 'S.tools.editor.tool';
    await tool('editor', file);
    await until(`${T}.read.has(0)`, 'teks halaman');
    const click = async (x, y) => {
      const spot = await page(`const r = document.querySelector('#view-editor .dv-page').getBoundingClientRect(); return { x: Math.round(r.left + r.width * ${x}), y: Math.round(r.top + r.height * ${y}) }`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...spot });
      for (const kind of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type: kind, ...spot, button: 'left', clickCount: 1 });
      await sleep(150);
    };
    const pickText = () => page(`document.querySelector('#view-editor .ed-tools [data-key="text"]').click()`);
    await pickText();
    await click(0.2, 0.3);
    await type('PERTAMA');
    await hold('editor');
    menu('save-pdf');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await pickText();
    await click(0.2, 0.45);
    await type('KEDUA');
    await page(`S.tools.editor.undo()`);
    assert.equal(await page(`return ${T}.boxes.boxes.length`), 1, 'halaman masih bisa diubah selagi disimpan');
    await release();
    await until(`!${T}.busy && !${T}.locked`, 'selesai menyimpan');
    assert.deepEqual(await textsOf(file), ['Isi surat PERTAMA']);
    // Sesudahnya halaman bisa dikerjakan lagi, dan ketikan yang belum selesai ditanyakan saat jendela ditutup.
    await until(`${T}.read.has(0) && ${T}.viewer.mounted.get(0)?.baseKey`, 'halaman hasil');
    await pickText();
    await click(0.2, 0.45);
    await type('KETIGA');
    assert.match(await closing(), /• kunci\.pdf \(Edit PDF\)$/);
    await page(`${T}.setDirty(false)`);
  });

  await step('dokumen di alat tidak bisa diganti selagi alat itu bekerja', async () => {
    const form = await makePdf(at('isian-panjang.pdf'), [['Data diri', 'Nama: ______________________', 'Alamat: ______________________']]);
    const letter = await makePdf(at('surat-biasa.pdf'), ['Tanpa isian']);
    const T = 'S.tools.forms.tool';
    await tool('forms', form);
    await hold('forms');
    await page(`[...document.querySelectorAll('#view-forms .tl-side button')].find((b) => /Deteksi/.test(b.textContent)).click()`);
    await until(`${T}.busy && window.release`, 'sedang mendeteksi');
    await page(`${T}.take([${q(letter)}])`);
    await sleep(500);
    await release();
    await until(`!${T}.busy`, 'deteksi selesai');
    assert.deepEqual(await page(`return [${T}.doc.fileName, ${T}.boxes.boxes.length]`), ['isian-panjang.pdf', 2]);
    await page(`${T}.setDirty(false)`);
  });

  await step('Periksa Dokumen menilai tanda tangan sama seperti panel Tanda Tangan', async () => {
    const form = await makeForm('kontrak.pdf');
    const id = { certPath: at('andi.p12'), certPassword: 'uji12345' };
    must(await signer.generateSelfSignedP12({ commonName: 'Andi Wijaya', password: id.certPassword, outputPath: id.certPath }));
    const signed = must(await signer.signPdfWithCertificate({ filePath: form, ...id, outputPath: at('kontrak_ttd.pdf'), certify: { level: 2 } })).outputPath;
    await reader(signed);
    await until(`document.querySelector('#view-reader .dv-widgets input.wg-text')`, 'kolom isian');
    await page(`const n = document.querySelector('#view-reader .dv-widgets input.wg-text'); n.focus(); n.value = 'Budi'; n.blur(); await S.reader.save()`);
    const { status, statusText } = must(await signer.verifyDigitalSignatures({ filePath: signed }));
    assert.equal(status, 'valid-changed', statusText);
    await page(`S.switchView('verify'); await S.tools.verify.tool.open(${q(signed)}, { force: true })`);
    const card = `[...document.querySelectorAll('#view-verify .vf')].find((n) => /anda tangan digital/.test(n.textContent) && !n.classList.contains('wait'))`;
    await until(card, 'kartu tanda tangan');
    assert.deepEqual(await page(`const n = ${card}; return [n.classList.contains('warn'), n.querySelector('p').textContent]`), [true, statusText]);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
