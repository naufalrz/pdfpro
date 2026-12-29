// Uji layar Edit PDF: menimpa file lama atau menyimpan file baru, hasilnya langsung terbuka, dan tombol untuk keluar.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start } = require('./app');
const { makePdf, textsOf, notesOf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-simpan-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const T = 'S.tools.editor.tool';
const PAGES = ['Halaman satu', 'Halaman dua', 'Halaman tiga', 'Halaman empat'];
const CHOICES = ['Batal', 'Timpa File Lama', 'Simpan sebagai File Baru'];
const LEAVING = ['Lanjut Mengedit', 'Buang Perubahan', 'Simpan'];

async function run() {
  const app = await start();
  const { page, until, menu, press, type, step, sleep, finish, win, answers, asked, pickers, killReader } = app;
  const drafts = () => {
    const store = path.join(electron.app.getPath('userData'), 'recovery', 'alat');
    return fs.existsSync(store) ? fs.readdirSync(store) : [];
  };
  const document_ = (name, pages = PAGES, ...rest) => makePdf(at(name), pages, ...rest);
  /** Baca sebuah dokumen, lalu masuk ke Edit PDF dari sana seperti pengguna. */
  async function edit(file, pageIndex = 0) {
    await page(`await S.reader.open(${q(file)}, { page: ${pageIndex} })`);
    await reading(file, pageIndex);
    await page(`document.querySelector('.nav-item[data-view="editor"]').click()`);
    await editing(file, pageIndex);
  }
  const editing = (file, pageIndex) => until(`document.querySelector('#view-editor.active') && ${T}.state === 'ready' && ${T}.doc.filePath === ${q(file)} && ${T}.viewer.current === ${pageIndex} && ${T}.read.has(${pageIndex}) && ${T}.viewer.mounted.get(${pageIndex})?.baseKey`, `${path.basename(file)} di Edit PDF, halaman ${pageIndex + 1}`);
  const reading = (file, pageIndex) => until(`document.querySelector('#view-reader.active') && S.reader.current()?.filePath === ${q(file)} && S.reader.current().state === 'open' && S.reader.current().view.current === ${pageIndex} && document.querySelector('#view-reader .dv-page.ready')`, `${path.basename(file)} di pembaca, halaman ${pageIndex + 1}`);
  const add = (text, pageIndex) => page(`${T}.boxes.add([{ kind: 'text', pageIndex: ${pageIndex}, xNorm: 0.2, yNorm: 0.5, wNorm: 0.6, hNorm: 0.05, rotation: 0, opacity: 1, align: 'left', lineHeight: 1.2, fill: null, runs: [{ text: ${q(text)}, fontFamily: 'Arial', fontSize: 18, bold: false, italic: false, underline: false, color: '#000000' }] }])`);
  /** Tombol di dialog yang sedang tampil. */
  const choices = async (expected) => {
    await until(`document.querySelector('.modal.dlg')`, `dialog ${expected}`);
    assert.deepEqual(await page(`return [...document.querySelectorAll('.modal.dlg .dlg-actions .btn')].map((b) => b.textContent)`), expected);
  };
  const choose = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const click = (label) => page(`[...document.querySelectorAll('#view-editor .tl-foot .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const noDialog = () => page(`return !document.querySelector('.modal.dlg')`);
  const changes = () => page(`return [document.querySelector('#view-editor').classList.contains('active'), ${T}.state, ${T}.dirty, ${T}.boxes.boxes.length]`);
  /** Sesudah keluar tidak ada yang tertinggal di alatnya: pekerjaan, draf, atau tanda belum disimpan. */
  const idle = async () => {
    await until(`${T}.state === 'empty' && !${T}.busy && !${T}.locked && !${T}.saving`, 'alat kosong');
    assert.deepEqual(await page(`return [S.tools.editor.isDirty(), ${T}.doc, ${T}.boxes.boxes.length]`), [false, null, 0]);
    for (let left = 40; drafts().length && left; left--) await sleep(50);
    assert.deepEqual(drafts(), []);
  };
  const clean = async () => {
    await idle();
    assert.equal(await noDialog(), true);
  };
  const names = () => page(`return S.reader.tabs.map((t) => t.fileName)`);
  const read = (pageIndex) => page(`return (await S.reader.text(S.reader.current(), ${pageIndex})).map((l) => l.words.map((w) => w.t).join(' ')).join(' ')`);
  const toast = (text) => until(`document.getElementById('toast-container').innerText.includes(${q(text)})`, text);
  /** Komentar yang ditambahkan di pembaca dan belum disimpan. */
  const comment = (text, pageIndex = 0) => page(`await S.reader.change(S.reader.current(), 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: ${pageIndex}, xNorm: 0.8, yNorm: 0.3, wNorm: 0.04, hNorm: 0.03, author: 'Uji', contents: ${q(text)} } }], label: 'Tambah catatan' })`);
  const question = () => page(`return document.querySelector('.modal.dlg .dlg-text').innerText`);
  const viaRail = (view) => page(`document.querySelector('.nav-item[data-view="${view}"]').click()`);
  /** Tahan pekerjaan mesinnya sampai window.release() dipanggil. */
  const hold = () => page(`const { tool } = S.tools.editor; tool.job = function (...args) { delete tool.job; return new Promise((go) => (window.release = go)).then(() => tool.job(...args)); }`);
  const release = () => page(`window.release(); delete window.release`);
  const quietToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');

  await step('tombolnya terlihat: Simpan dan Keluar Edit, tanpa Simpan Sebagai yang terpisah', async () => {
    await edit(await document_('tombol.pdf'));
    const buttons = () => page(`return [...document.querySelectorAll('#view-editor .tl-foot .btn')].filter((b) => b.checkVisibility()).map((b) => [b.textContent, b.disabled])`);
    assert.deepEqual(await buttons(), [['Keluar Edit', false], ['Simpan', true]]);
    await add('Baru', 0);
    assert.deepEqual(await buttons(), [['Keluar Edit', false], ['Simpan', false]]);
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Buang Perubahan');
    await clean();
  });

  await step('Simpan sebagai File Baru: file lama utuh, file baru langsung terbuka di halaman yang tadi diedit', async () => {
    const file = await document_('surat.pdf');
    const before = fs.readFileSync(file);
    await edit(file, 2);
    await add('Tambahan', 2);
    pickers.length = 0;
    answers.save.push(at('surat_edit.pdf'));
    await click('Simpan');
    await choices(CHOICES);
    assert.equal(await page(`return document.activeElement.textContent`), 'Simpan sebagai File Baru', 'Enter tidak boleh menimpa file lama');
    await choose('Simpan sebagai File Baru');
    await reading(at('surat_edit.pdf'), 2);
    assert.equal(path.basename(pickers[0].defaultPath), 'surat_edit.pdf');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(await textsOf(at('surat_edit.pdf')), ['Halaman satu', 'Halaman dua', 'Halaman tiga Tambahan', 'Halaman empat']);
    assert.equal(await read(2), 'Halaman tiga Tambahan');
    assert.deepEqual((await names()).filter((name) => name.startsWith('surat')), ['surat.pdf', 'surat_edit.pdf']);
    await toast('"surat_edit.pdf" tersimpan. 1 perubahan di 1 halaman.');
    await clean();
    await sleep(400); // riwayat ditulis menyusul
    assert.deepEqual(await page(`return (await window.pdfApi.getSettings()).history.map((h) => [h.fileName, h.label, h.sourcePath])`), [['surat_edit.pdf', 'Edit PDF', file]]);
  });

  await step('Timpa File Lama: tab yang sama langsung menampilkan isinya yang baru', async () => {
    const file = await document_('timpa.pdf');
    await edit(file, 1);
    await add('Diganti', 1);
    const tabs = await names();
    menu('save-pdf'); // Ctrl+S
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 1);
    await clean();
    assert.deepEqual(await textsOf(file), ['Halaman satu', 'Halaman dua Diganti', 'Halaman tiga', 'Halaman empat']);
    assert.deepEqual([await names(), await read(1), await page(`return S.reader.current().info.dirty`)], [tabs, 'Halaman dua Diganti', false]);
    assert.equal(await page(`return document.querySelector('.rd-notices')?.innerText || ''`), '');
    // Langsung diedit lagi: yang dipakai isi yang baru.
    await page(`document.querySelector('.nav-item[data-view="editor"]').click()`);
    await editing(file, 1);
    assert.deepEqual(await page(`return ${T}.read.get(1).list.filter((b) => b.kind === 'text').map((b) => b.runs.map((r) => r.text).join('').trim())`), ['Halaman dua', 'Diganti']);
    await click('Keluar Edit');
    await reading(file, 1);
    await clean();
  });

  await step('Simpan Sebagai dari menu langsung ke file baru, tanpa ditanya dulu', async () => {
    await edit(await document_('menu.pdf'));
    await add('Lewat menu', 0);
    answers.save.push(at('menu lain.pdf'));
    menu('save-pdf-as');
    await reading(at('menu lain.pdf'), 0);
    await clean();
    assert.deepEqual([(await textsOf(at('menu lain.pdf')))[0], (await textsOf(at('menu.pdf')))[0]], ['Halaman satu Lewat menu', 'Halaman satu']);
  });

  await step('batal di pertanyaan, dengan Esc, atau di dialog Windows: tetap mengedit dan tidak ada yang ditulis', async () => {
    const file = await document_('urung.pdf');
    const before = fs.readFileSync(file);
    await edit(file);
    await add('Belum jadi', 0);
    for (const cancel of [() => choose('Batal'), () => press('Escape'), () => choose('Simpan sebagai File Baru')]) {
      await click('Simpan');
      await choices(CHOICES);
      await cancel();
      await until(`!document.querySelector('.modal.dlg') && !${T}.busy && !${T}.locked`, 'kembali mengedit');
      await sleep(150);
      assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    }
    assert.deepEqual(fs.readFileSync(file), before);
    assert.deepEqual(fs.readdirSync(tmp).filter((name) => name.startsWith('urung')), ['urung.pdf']);
    await page(`${T}.boxes.undo()`);
    assert.deepEqual(await changes(), [true, 'ready', false, 0]);
    await click('Keluar Edit');
    await reading(file, 0);
    await clean();
  });

  await step('Keluar Edit tanpa perubahan: langsung kembali ke dokumennya, di halaman yang sedang dilihat', async () => {
    const file = await document_('lihat.pdf');
    await edit(file);
    await page(`${T}.viewer.goTo(3)`);
    await click('Keluar Edit');
    await reading(file, 3);
    await clean();
    // Dokumen yang dibuka langsung di Edit PDF juga kembali ke pembaca, lewat tombol silang di sebelah nama filenya.
    const other = await document_('langsung.pdf');
    await page(`S.switchView('editor'); await ${T}.open(${q(other)}, { pageIndex: 2 })`);
    await editing(other, 2);
    await page(`document.querySelector('#view-editor .tl-file [aria-label="Keluar dari Edit PDF"]').click()`);
    await reading(other, 2);
    await clean();
  });

  await step('Keluar Edit dengan perubahan bertanya dulu: lanjut, buang, atau simpan', async () => {
    const file = await document_('keluar.pdf');
    const before = fs.readFileSync(file);
    await edit(file, 1);
    await add('Setengah jadi', 1);
    for (const stay of [() => choose('Lanjut Mengedit'), () => press('Escape')]) {
      await click('Keluar Edit');
      await choices(LEAVING);
      await stay();
      await until(`!document.querySelector('.modal.dlg')`, 'pertanyaan tertutup');
      assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    }
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Buang Perubahan');
    await reading(file, 1);
    await clean();
    assert.deepEqual(fs.readFileSync(file), before);

    await edit(file, 1);
    assert.deepEqual(await changes(), [true, 'ready', false, 0], 'yang dibuang ikut kembali');
    await add('Jadi', 1);
    // Batal menyimpan bukan berarti membuang.
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Simpan');
    await choices(CHOICES);
    await choose('Batal');
    await until(`!document.querySelector('.modal.dlg')`, 'pertanyaan tertutup');
    assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 1);
    await clean();
    assert.equal((await textsOf(file))[1], 'Halaman dua Jadi');
  });

  await step('ketikan yang masih terbuka dihitung sebagai perubahan, kotak teks yang kosong tidak', async () => {
    const file = await document_('ketik.pdf');
    const open = async () => {
      await page(`document.querySelector('#view-editor .ed-tools [data-key="text"]').click()`);
      const spot = await page(`const r = document.querySelector('#view-editor .dv-page').getBoundingClientRect(); return { x: Math.round(r.left + r.width * 0.2), y: Math.round(r.top + r.height * 0.35) }`);
      win.webContents.sendInputEvent({ type: 'mouseMove', ...spot });
      for (const kind of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type: kind, ...spot, button: 'left', clickCount: 1 });
      await until(`${T}.live`, 'kotak ketik');
    };
    await edit(file);
    await open();
    await click('Keluar Edit');
    await reading(file, 0);
    await clean();
    await edit(file);
    await open();
    await type('Diketik');
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 0);
    await clean();
    assert.equal((await textsOf(file))[0], 'Halaman satu Diketik');
  });

  await step('file yang berubah selagi pertanyaannya terbuka tidak ditimpa', async () => {
    const file = await document_('berubah.pdf');
    await edit(file);
    await add('Punyaku', 0);
    await click('Simpan');
    await choices(CHOICES);
    await document_('berubah.pdf', ['Punya orang lain', 'Dua']);
    answers.save.push(at('berubah_edit.pdf'));
    await choose('Timpa File Lama');
    await reading(at('berubah_edit.pdf'), 0);
    await clean();
    assert.deepEqual([(await textsOf(file))[0], (await textsOf(at('berubah_edit.pdf')))[0]], ['Punya orang lain', 'Halaman satu Punyaku']);
  });

  await step('gagal menulis: alasannya tampil, dan pekerjaannya tetap ada', async () => {
    const file = await document_('terkunci.pdf');
    await edit(file);
    await add('Jangan hilang', 0);
    fs.chmodSync(file, 0o444);
    try {
      await click('Simpan');
      await choices(CHOICES);
      await choose('Timpa File Lama');
      await until(`!document.querySelector('#view-editor .tl-result').hidden && !${T}.busy && !${T}.locked`, 'pesan gagal');
      assert.match(await page(`return document.querySelector('#view-editor .tl-result.bad').innerText`), /"terkunci\.pdf" tidak bisa ditulis karena filenya ditandai hanya-baca/);
      assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    } finally {
      fs.chmodSync(file, 0o666);
    }
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 0);
    await clean();
    assert.equal((await textsOf(file))[0], 'Halaman satu Jangan hilang');
  });

  await step('dokumen berpassword: hasilnya terbuka tanpa menanyakan passwordnya lagi', async () => {
    const file = await document_('rahasia.pdf', PAGES, null, 'encrypt=aes-256,user-password=Kebun-2026,owner-password=Pemilik-2026');
    await page(`S.switchView('editor'); await ${T}.open(${q(file)}, { password: 'Kebun-2026', pageIndex: 1 })`);
    await editing(file, 1);
    await add('Terkunci', 1);
    answers.save.push(at('rahasia_edit.pdf'));
    await click('Simpan');
    await choices(CHOICES);
    await choose('Simpan sebagai File Baru');
    await reading(at('rahasia_edit.pdf'), 1);
    await clean();
    assert.equal(await read(1), 'Halaman dua Terkunci');
  });

  await step('menyimpan di atas dokumen lain yang sedang terbuka: tabnya menampilkan isi yang baru', async () => {
    const file = await document_('sumber.pdf');
    const target = await document_('tujuan.pdf', ['Lama']);
    await page(`await S.reader.open(${q(target)})`);
    await reading(target, 0);
    await edit(file, 2);
    await add('Pindah', 2);
    answers.save.push(target);
    await click('Simpan');
    await choices(CHOICES);
    await choose('Simpan sebagai File Baru');
    await reading(target, 2);
    await clean();
    assert.equal(await read(2), 'Halaman tiga Pindah');
    assert.equal((await names()).filter((name) => name === 'tujuan.pdf').length, 1);
  });

  await step('pengguna yang sudah pindah ke tempat lain selagi hasilnya ditulis tidak ditarik kembali', async () => {
    const file = await document_('ditinggal.pdf');
    await edit(file);
    await add('Selesai sendiri', 0);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await click('Keluar Edit'); // masih menulis: tidak keluar di tengah jalan
    await sleep(100);
    assert.deepEqual(await page(`return [document.querySelector('#view-editor').classList.contains('active'), ${T}.busy]`), [true, true]);
    await page(`S.switchView('home')`);
    await release();
    await clean();
    assert.equal(await page(`return Boolean(document.querySelector('#view-home.active'))`), true);
    assert.equal((await textsOf(file))[0], 'Halaman satu Selesai sendiri');
    await toast('"ditinggal.pdf" tersimpan.');
    await quietToasts();
  });

  await step('dokumen yang sama punya komentar yang belum disimpan di pembaca: disebut dulu, dan yang tampil sesudahnya hasil editnya', async () => {
    const file = await document_('komentar.pdf');
    await edit(file, 1);
    await add('Hasil edit', 1);
    await viaRail('reader');
    await reading(file, 1);
    await comment('Komentar pembaca', 1);
    await viaRail('editor');
    // Sebagai file baru: komentarnya tetap menunggu di tab lamanya.
    answers.save.push(at('komentar_edit.pdf'));
    await click('Simpan');
    await choices(CHOICES);
    assert.match(await question(), /Di Pembaca, "komentar\.pdf" juga punya perubahan yang belum disimpan\. Kalau file lamanya ditimpa, perubahan di Pembaca itu hilang/);
    await choose('Simpan sebagai File Baru');
    await reading(at('komentar_edit.pdf'), 1);
    await clean();
    assert.deepEqual(await page(`const tab = S.reader.findTab(${q(file)}); return [tab.info.dirty, tab.diskNotice]`), [true, false]);
    assert.deepEqual([(await textsOf(file))[1], (await notesOf(file))[1]], ['Halaman dua', []]);

    // Menimpa: persis yang ditulis yang tampil, dan Ctrl+S di pembaca tidak bisa mengembalikan isi lamanya.
    await page(`await S.reader.open(${q(file)})`);
    await viaRail('editor');
    await choices(['Batal', 'Lanjut Tanpa Menyimpan', 'Simpan']);
    await choose('Lanjut Tanpa Menyimpan');
    await editing(file, 1);
    await add('Ditimpa', 1);
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 1);
    await clean();
    assert.deepEqual([await read(1), await page(`const { info, diskNotice } = S.reader.current(); return [info.dirty, diskNotice]`)], ['Halaman dua Ditimpa', [false, false]]);
    assert.equal((await textsOf(file))[1], 'Halaman dua Ditimpa');
  });

  await step('komentar yang ditambahkan selagi hasilnya ditulis tidak ikut dibuang', async () => {
    const file = await document_('menyusul.pdf');
    await edit(file);
    await add('Hasil edit', 0);
    await viaRail('reader');
    await comment('Yang pertama');
    await viaRail('editor');
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await viaRail('reader');
    await comment('Yang menyusul');
    await release();
    await clean();
    assert.deepEqual(await page(`const { info, diskNotice } = S.reader.current(); return [info.dirty, diskNotice]`), [true, true]);
    assert.match(await page(`return document.querySelector('.rd-notices').innerText`), /Simpan dengan nama lain supaya perubahan Anda tidak hilang/);
    await page(`await S.reader.undo(); await S.reader.undo()`);
  });

  await step('komentar yang sempat disimpan selagi hasil editnya disiapkan tidak tertimpa', async () => {
    const file = await document_('berebut.pdf');
    await edit(file);
    await add('Hasil edit', 0);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await viaRail('reader');
    await comment('Sudah disimpan');
    assert.equal(await page(`return S.reader.save()`), true);
    await viaRail('editor');
    await release();
    await until(`!${T}.busy && !${T}.locked && !${T}.saving && !document.querySelector('#view-editor .tl-result').hidden`, 'alasannya');
    assert.match(await page(`return document.querySelector('#view-editor .tl-result.bad').innerText`), /"berebut\.pdf" berubah selagi hasilnya disiapkan, jadi tidak ditimpa/);
    assert.deepEqual([await changes(), (await notesOf(file))[0]], [[true, 'ready', true, 1], ['Sudah disimpan']]);
    answers.save.push(at('berebut_edit.pdf'));
    await click('Simpan');
    await reading(at('berebut_edit.pdf'), 0);
    await clean();
    assert.equal((await textsOf(at('berebut_edit.pdf')))[0], 'Halaman satu Hasil edit');
  });

  await step('perubahan di pembaca yang sudah disetujui hilang tidak ditawarkan lagi, juga bila proses pembacanya sempat mati', async () => {
    const file = await document_('dilupakan.pdf');
    const records = () => page(`return (await window.pdfApi.sessionRecoveryList()).items.filter((i) => i.filePath === ${q(file)}).length`);
    await edit(file);
    await add('Hasil edit', 0);
    await viaRail('reader');
    await comment('Dibuang');
    for (let left = 60; !(await records()) && left; left--) await sleep(50);
    assert.equal(await records(), 1);
    await viaRail('editor');
    await killReader();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 0);
    await clean();
    assert.deepEqual([await records(), await read(0)], [0, 'Halaman satu Hasil edit']);
  });

  await step('file baru tidak bisa ditulis di atas dokumen lain yang perubahannya belum disimpan', async () => {
    const target = await document_('dipakai.pdf', ['Isi lain']);
    const file = await document_('penulis.pdf');
    await page(`await S.reader.open(${q(target)})`);
    await reading(target, 0);
    await comment('Belum disimpan');
    const before = fs.readFileSync(target);
    await edit(file);
    await add('Salah tempat', 0);
    await quietToasts();
    answers.save.push(target);
    await click('Simpan');
    await choices(CHOICES);
    await choose('Simpan sebagai File Baru');
    await toast('"dipakai.pdf" sedang terbuka di Pembaca dan perubahannya di sana belum disimpan.');
    await until(`!${T}.busy && !${T}.saving`, 'kembali mengedit');
    assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    assert.deepEqual(fs.readFileSync(target), before);
    await click('Keluar Edit');
    await choices(LEAVING);
    await choose('Buang Perubahan');
    await reading(file, 0);
    await clean();
  });

  await step('nama yang sama dipilih di dialog Windows, padahal filenya baru saja diubah orang lain: tidak ditimpa', async () => {
    const file = await document_('bersama.pdf');
    await edit(file);
    await add('Punyaku', 0);
    await quietToasts();
    await click('Simpan');
    await choices(CHOICES);
    await document_('bersama.pdf', ['Punya rekan kerja', 'Dua']);
    answers.save.push(file, at('bersama_edit.pdf'));
    await choose('Simpan sebagai File Baru');
    await toast('"bersama.pdf" baru saja diubah program lain, jadi tidak ditimpa.');
    await reading(at('bersama_edit.pdf'), 0);
    await clean();
    assert.deepEqual([(await textsOf(file))[0], (await textsOf(at('bersama_edit.pdf')))[0]], ['Punya rekan kerja', 'Halaman satu Punyaku']);
  });

  await step('file yang sudah berubah sebelum Simpan ditekan tidak ditawarkan untuk ditimpa', async () => {
    const file = await document_('duluan.pdf');
    await edit(file);
    await add('Punyaku', 0);
    await document_('duluan.pdf', ['Isi baru']);
    answers.save.push(at('duluan_edit.pdf'));
    await click('Simpan');
    await reading(at('duluan_edit.pdf'), 0);
    await clean();
    assert.deepEqual([(await textsOf(file))[0], (await textsOf(at('duluan_edit.pdf')))[0]], ['Isi baru', 'Halaman satu Punyaku']);
  });

  await step('semua peringatan mesin tampil sampai ditutup', async () => {
    const file = await document_('peringatan.pdf');
    await edit(file);
    await add('Bertumpuk', 0);
    await page(`const { tool } = S.tools.editor; tool.job = async function (...args) { delete tool.job; return { ...(await tool.job(...args)), warnings: [1, 2, 3, 4, 5, 6, 6].map((n) => 'Halaman ' + n + ': teksnya menimpa yang lain.') }; }`);
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`document.querySelector('.modal.dlg .dlg-list')`, 'daftar peringatan');
    assert.deepEqual(await page(`const d = document.querySelector('.modal.dlg'); return [d.querySelector('.dlg-text').innerText, d.querySelectorAll('.dlg-list li').length, Boolean(document.querySelector('#view-reader.active'))]`), ['"peringatan.pdf" tersimpan. 1 perubahan di 1 halaman.', 6, true]);
    await choose('Tampilkan di Folder');
    await sleep(100);
    assert.equal(await noDialog(), false);
    await choose('Tutup');
    await reading(file, 0);
    await clean();
  });

  await step('potongan gambar yang masih terbuka ikut tersimpan, juga lewat Simpan Sebagai', async () => {
    const file = await document_('foto.pdf', ['Foto'], (mupdf, doc) => {
      const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 40], false);
      px.clear(120);
      const sheet = doc.findPage(0);
      sheet.put('Resources', { XObject: { Foto: doc.addImage(new mupdf.Image(px.asPNG())) } });
      sheet.put('Contents', doc.addStream('q 240 0 0 160 72 400 cm /Foto Do Q', {}));
    });
    await edit(file);
    await page(`const t = ${T}; const b = t.read.get(0).list.find((x) => x.kind === 'image'); t.boxes.select([b.id])`);
    await page(`[...document.querySelectorAll('#view-editor button')].find((b) => b.offsetParent && b.textContent.trim() === 'Potong').click()`);
    await until(`${T}.crop`, 'pemotong');
    await page(`${T}.crop.view.left = 0.5`);
    answers.save.push(at('foto_potong.pdf'));
    menu('save-pdf-as');
    await reading(at('foto_potong.pdf'), 0);
    await clean();
    assert.ok(fs.existsSync(at('foto_potong.pdf')));
  });

  await step('dokumen berpassword yang tabnya masih terkunci di pembaca: tidak ditanya lagi, dan halamannya benar', async () => {
    const file = await document_('brankas.pdf', PAGES, null, 'encrypt=aes-256,user-password=Kebun-2026,owner-password=Pemilik-2026');
    for (const state of ['locked', 'asleep']) {
      await page(`await S.reader.open(${q(file)})`);
      if (state === 'locked') await until(`S.reader.findTab(${q(file)}).state === 'locked'`, 'terkunci');
      else await page(`const tab = S.reader.findTab(${q(file)}); Object.assign(tab, { state: 'asleep', password: '' })`);
      await page(`S.switchView('editor'); await ${T}.open(${q(file)}, { password: 'Kebun-2026', pageIndex: 2 })`);
      await editing(file, 2);
      await click('Keluar Edit');
      await reading(file, 2);
      await clean();
    }
  });

  await step('yang terlihat sesudahnya tempat yang sama persis, bukan awal halamannya', async () => {
    const file = await document_('tempat.pdf');
    await edit(file);
    await page(`const { root } = ${T}.viewer; root.scrollTop = ${T}.viewer.by[2] - root.clientHeight * 0.5`);
    await until(`${T}.viewer.current === 1`, 'batas halaman dua dan tiga');
    await sleep(100);
    const before = await page(`return ${T}.viewer.position()`);
    assert.ok(before.y > 0.2, JSON.stringify(before));
    await add('Judul', 2);
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await reading(file, 1);
    await clean();
    await sleep(200);
    const after = await page(`return S.reader.current().view.position()`);
    assert.ok(after.page === before.page && Math.abs(after.y - before.y) < 0.02, JSON.stringify([before, after]));
  });

  await step('sudah menunggu di pembaca selagi menyimpan: tempat membacanya tidak bergeser, dan pembaca yang masih kosong langsung menampilkan hasilnya', async () => {
    const file = await document_('menunggu.pdf');
    await edit(file);
    await add('Ditunggu', 0);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await viaRail('reader');
    await page(`S.reader.current().view.goTo(3)`);
    await release();
    await clean();
    await sleep(200);
    assert.deepEqual([await page(`return S.reader.current().view.current`), await read(0)], [3, 'Halaman satu Ditunggu']);

    const other = await document_('sendirian.pdf');
    await page(`S.switchView('editor'); await ${T}.open(${q(other)}, { pageIndex: 1 })`);
    await editing(other, 1);
    await page(`for (const tab of [...S.reader.tabs]) { if (tab.info) tab.info.dirty = false; await S.reader.close(tab); }`);
    await until(`!S.reader.tabs.length`, 'semua tab tertutup');
    await page(`S.switchView('editor')`);
    await add('Muncul sendiri', 1);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await viaRail('reader');
    await release();
    await reading(other, 1);
    await clean();
  });

  await step('halaman yang diminta dituruti juga di tab yang tadinya gagal dibaca', async () => {
    const file = await document_('gagal.pdf');
    const good = fs.readFileSync(file);
    await page(`await S.reader.open(${q(file)}, { page: 2 })`);
    await reading(file, 2);
    for (const wanted of [1, 0]) {
      fs.writeFileSync(file, 'bukan pdf');
      await page(`await S.refreshReaderIfOpen(${q(file)})`);
      assert.equal(await page(`return S.reader.findTab(${q(file)}).state`), 'failed');
      fs.writeFileSync(file, good);
      await page(`await S.reader.open(${q(file)}, { page: ${wanted} })`);
      await reading(file, wanted);
      await sleep(200);
      const place = await page(`return S.reader.current().view.position()`);
      assert.ok(place.page === wanted && Math.abs(place.y) < 0.05, JSON.stringify(place));
      await page(`S.reader.current().view.goTo(3)`);
    }
  });

  await step('membuka file lain selagi menyimpan ditolak dengan penjelasan, sebelum dialog Windows tampil', async () => {
    const file = await document_('sibuk.pdf');
    await edit(file);
    await add('Sibuk', 0);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await quietToasts();
    pickers.length = 0;
    menu('open-pdf');
    await toast('Edit PDF masih bekerja.');
    assert.equal(pickers.length, 0);
    await release();
    await reading(file, 0);
    await clean();
  });

  await step('teks tambahan yang dikosongkan lagi lewat Cari dan ganti bukan perubahan yang menunggu disimpan', async () => {
    const file = await document_('kosong.pdf');
    await edit(file);
    await add('Sementara', 0);
    await page(`const t = ${T}; t.boxes.update([t.boxes.boxes[0].id], (b) => ({ runs: [{ ...b.runs[0], text: '' }], gone: b.origin }))`);
    assert.deepEqual(await page(`return [${T}.dirty, [...document.querySelectorAll('#view-editor .tl-foot .btn')].find((b) => b.textContent === 'Simpan').disabled, document.querySelector('#view-editor .tl-note').innerText]`), [false, true, 'Belum ada yang diubah.']);
    await click('Keluar Edit');
    await reading(file, 0);
    await clean();
  });

  await step('Ctrl+S berkali-kali dan menutup aplikasi selagi pertanyaannya tampil: pertanyaannya tetap satu', async () => {
    const file = await document_('sekali.pdf');
    await edit(file);
    await add('Sekali', 0);
    menu('save-pdf');
    menu('save-pdf');
    await choices(CHOICES);
    menu('save-pdf');
    await sleep(200);
    assert.equal(await page(`return document.querySelectorAll('.modal.dlg').length`), 1);
    await choose('Batal');
    await until(`!document.querySelector('.modal.dlg') && !${T}.saving`, 'pertanyaan tertutup');
    assert.deepEqual(await changes(), [true, 'ready', true, 1]);
    // Dijawab lewat pertanyaan lain sementara "Keluar dari Edit PDF?" masih terbuka: jawabannya tidak lagi berlaku untuk apa pun.
    await click('Keluar Edit');
    await choices(LEAVING);
    await page(`window.other = ${T}.execute({ closing: true }); return null`);
    await until(`document.querySelectorAll('.modal.dlg').length === 2`, 'dua pertanyaan');
    await choose('Timpa File Lama');
    await page(`await window.other`);
    await idle();
    await choose('Buang Perubahan');
    await sleep(200);
    assert.deepEqual([await noDialog(), (await textsOf(file))[0], await page(`return S.reader.tabs.some((t) => t.filePath === ${q(file)})`)], [true, 'Halaman satu Sekali', true]);
  });

  await step('Simpan di pertanyaan sebelum menutup aplikasi juga menanyakan tujuannya; Batal membatalkan penutupan', async () => {
    const file = await document_('tutup.pdf');
    let closed = 0;
    let stopped = 0;
    for (const [channel, count] of [['app:close-now', () => closed++], ['app:close-cancelled', () => stopped++]]) {
      electron.ipcMain.removeHandler(channel);
      electron.ipcMain.handle(channel, count);
    }
    await edit(file);
    await add('Sebelum tutup', 0);
    const close = async () => {
      asked.length = 0;
      answers.message.push(0);
      win.close();
      await choices(CHOICES);
      assert.match(asked[0].detail, /• tutup\.pdf \(Edit PDF\)$/);
    };
    await close();
    await choose('Batal');
    for (let i = 0; i < 100 && !stopped; i++) await sleep(50);
    assert.deepEqual([closed, stopped, ...(await changes())], [0, 1, true, 'ready', true, 1]);
    await close();
    await choose('Timpa File Lama');
    for (let i = 0; i < 100 && !closed; i++) await sleep(50);
    assert.deepEqual([closed, stopped], [1, 1]);
    assert.equal((await textsOf(file))[0], 'Halaman satu Sebelum tutup');
    await clean();

    // Ditutup selagi hasilnya masih ditulis: ditunggu sampai selesai, lalu benar-benar tertutup.
    await edit(file);
    await add('Hampir selesai', 0);
    await hold();
    await click('Simpan');
    await choices(CHOICES);
    await choose('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    asked.length = 0;
    answers.message.push(0);
    win.close();
    await sleep(400);
    assert.deepEqual([closed, stopped, asked.length], [1, 1, 1]);
    await release();
    for (let i = 0; i < 100 && closed < 2; i++) await sleep(50);
    assert.deepEqual([closed, stopped], [2, 1]);
    assert.equal((await textsOf(file))[0], 'Halaman satu Sebelum tutup Hampir selesai');
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
