// Uji layar: pekerjaan pengguna tidak hilang diam-diam dan tidak diterapkan ke halaman atau dokumen yang salah.
//   npm run test:ui
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start, ROOT } = require('./app');
const { makePdf, textsOf } = require('./files');
const forms = require(path.join(ROOT, 'src', 'main', 'pdf-forms-engine.js'));
const organizer = require(path.join(ROOT, 'src', 'main', 'pdf-pages-engine.js'));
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

  await step('berpindah ke tampilan lain lalu kembali: alat dan pembaca tetap di tempat yang tadi dilihat', async () => {
    const place = (view) => page(`const { page, y } = ${view}.position(); return [page, Math.round(y * 50) / 50]`);
    const viewers = { redact: 'S.tools.redact.tool.viewer', reader: 'S.reader.current().view' };
    await tool('redact', shelf);
    for (const [view, viewer] of Object.entries(viewers)) {
      await page(`S.switchView('${view}')`);
      await page(`const v = ${viewer}; v.goTo(9); v.root.scrollTop += v.bh[9] * 0.3`);
      await sleep(200);
      const before = await place(viewer);
      assert.equal(before[0], 9);
      await page(`S.switchView('home')`);
      await sleep(200);
      assert.deepEqual(await place(viewer), before, `${view} selagi tersembunyi`);
      win.setSize(1200, 800); // ukurannya berubah selagi tampilannya tersembunyi
      await sleep(200);
      await page(`S.switchView('${view}')`);
      await until(`${viewer}.mounted.get(9)?.baseKey`, 'halaman yang tadi dilihat');
      win.setSize(1320, 880);
      await sleep(300);
      const [index, y] = await place(viewer);
      assert.ok(index === 9 && Math.abs(y - before[1]) < 0.1, `${view}: ${[index, y]}, tadinya ${before}`);
    }
    await page(`await S.tools.redact.tool.clear(); S.switchView('reader'); ${viewers.reader}.goTo(20)`);
  });

  // Komputer kantor dan sambungan jarak jauh sering mematikan animasi Windows. Ukuran yang baru diubah harus tetap langsung terbaca.
  for (const motion of ['no-preference', 'reduce'])
    await step(`memperbesar sesudah berpindah tab: tengah halaman yang dilihat tetap di tengah${motion === 'reduce' ? ', juga dengan animasi Windows dimatikan' : ''}`, async () => {
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: motion }] });
      assert.equal(await page(`return matchMedia('(prefers-reduced-motion: reduce)').matches`), motion === 'reduce');
      assert.equal(await page(`const box = document.body.appendChild(document.createElement('div')); box.style.cssText = 'position:fixed;width:10px'; box.offsetWidth; box.style.width = '200px'; const now = box.offsetWidth; box.remove(); return now`), 200, 'ukuran baru masih terbaca ukuran lama');
      const view = 'S.reader.current().view';
      const middle = () => page(`const v = ${view}; const { page, x, y } = v.anchorAt(v.root.clientWidth / 2, v.root.clientHeight * 0.3); return [page, x, y]`);
      await page(`S.reader.setZoomMode('page'); ${view}.goTo(9)`);
      await sleep(200);
      for (const file of [shelf, book]) await reader(file);
      const [index, x, y] = await middle();
      for (let i = 0; i < 6; i++) menu('zoom-in');
      await sleep(300);
      const now = await middle();
      assert.ok(now[0] === index && Math.abs(now[1] - x) < 0.03 && Math.abs(now[2] - y) < 0.05, `${now}, tadinya ${[index, x, y]}`);
      await page(`S.reader.setZoomMode('width'); ${view}.goTo(20)`);
      await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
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
    await until(`document.activeElement?.matches('#view-reader .dv-widgets input.wg-text')`, 'fokusnya kembali ke kolom yang sedang diisi', 3000);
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

  /** Tekan Tab sampai fokusnya di elemen itu, seperti pengguna tanpa tetikus. */
  const reach = async (selector, modifiers = []) => {
    for (let i = 0; i < 90; i++) {
      if (await page(`return document.activeElement.matches(${q(selector)})`)) return;
      await press('Tab', modifiers);
    }
    throw new Error(`tidak tercapai dengan Tab: ${selector}`);
  };
  /** Elemen yang memegang fokus, atau bagian di dalamnya, digaris tepi dengan jelas. */
  const outlined = (inner = '') => page(`const n = ${inner ? `document.activeElement.querySelector(${q(inner)})` : 'document.activeElement'}; const s = getComputedStyle(n); return s.outlineStyle === 'solid' && parseFloat(s.outlineWidth) >= 2 && !/rgba\\(.*, 0\\)/.test(s.outlineColor)`);

  await step('bilah tab dengan papan ketik: fokusnya terlihat, panah berpindah, X dan Delete menutup tanpa menggulir halaman', async () => {
    const files = [];
    for (const name of ['kesatu', 'kedua', 'ketiga']) files.push(await makePdf(at(`${name}.pdf`), pages(name, 6)));
    for (const file of files) await reader(file);
    const [first, second, third] = files;
    const spot = (file) => page(`const { view } = S.reader.tabs.find((t) => t.filePath === ${q(file)}); return [view.root.scrollTop, view.current]`);
    const focused = () => page(`const n = document.activeElement.closest('.rd-tab'); return n ? [n.title, document.activeElement !== n] : null`);
    const isOpen = (file) => page(`return S.reader.tabs.some((t) => t.filePath === ${q(file)})`);
    await page(`S.reader.current().view.goTo(3)`);
    await sleep(300);
    const before = await spot(third);
    assert.ok(before[0] > 0 && before[1] === 3);

    await reach('.rd-tab', ['shift']);
    await press('Home');
    await press('End');
    assert.deepEqual(await focused(), [third, false]);
    assert.ok(await outlined(), 'garis fokus tab tidak terlihat');
    assert.equal(await page(`return document.querySelectorAll('.rd-tab[tabindex="0"]').length`), 1, 'hanya satu tab di urutan Tab');
    await press('Left');
    assert.deepEqual([await focused(), await page(`return S.reader.active.filePath`)], [[second, false], third], 'panah hanya memindahkan fokus');
    await press('Tab');
    assert.deepEqual(await focused(), [second, true]);
    assert.ok(await outlined(), 'garis fokus tombol X tidak terlihat');
    await press('Space');
    await until(`!S.reader.tabs.some((t) => t.filePath === ${q(second)})`, 'tab ditutup lewat tombol X', 4000);
    await sleep(400);
    assert.deepEqual([await spot(third), await focused(), await page(`return S.reader.active.filePath`)], [before, [third, false], third]);

    await press('Left');
    await press('Space');
    await until(`S.reader.active.filePath === ${q(first)} && document.activeElement === S.reader.active.view.root`, 'tab dibuka dengan Spasi', 4000);
    await sleep(400);
    assert.deepEqual(await spot(first), [0, 0], 'Spasi di tab ikut menggulir halaman');
    await reach('.rd-tab', ['shift']);
    assert.deepEqual(await focused(), [first, false]);
    await press('Delete');
    await until(`!S.reader.tabs.some((t) => t.filePath === ${q(first)})`, 'tab ditutup dengan Delete', 4000);
    await sleep(200);
    assert.deepEqual([(await focused())?.[1], await isOpen(third)], [false, true], 'fokus tetap di bilah tab');
    const count = await page(`return S.reader.tabs.length`);
    for (let i = 0; i < 3; i++) win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Delete', modifiers: ['isAutoRepeat'] });
    await sleep(400);
    assert.equal(await page(`return S.reader.tabs.length`), count, 'Delete yang ditahan ikut menutup tab berikutnya');
    while ((await focused())[0] !== third) await press('Right');
    await press('Tab');
    // Tombol bereaksi pada huruf yang dihasilkan Enter, jadi ketiga peristiwanya dikirim seperti dari papan ketik sungguhan.
    for (const [type, keyCode] of [['keyDown', 'Return'], ['char', '\r'], ['keyUp', 'Return']]) win.webContents.sendInputEvent({ type, keyCode });
    await until(`!S.reader.tabs.some((t) => t.filePath === ${q(third)})`, 'tab ditutup dengan Enter di tombol X', 4000);
  });

  await step('kursor papan ketik terlihat di Ambil Halaman, daftar komentar, daftar isi, dan panel Halaman', async () => {
    const file = await makePdf(at('kursor.pdf'), pages('Kursor', 8));
    await page(`S.switchView('split'); await S.tools.split.tool.open(${q(file)}, { force: true })`);
    const T = 'S.tools.split.tool';
    await until(`${T}.state === 'ready' && ${T}.grid.cells.size === 8`, 'kisi halaman');
    await page(`document.querySelector('#view-split [data-key="extract"], #view-split input[value="extract"]').click()`);
    await until(`${T}.form.method.value === 'extract'`);
    await reach('#view-split .th-list');
    const cursor = () => page(`return [...document.querySelectorAll('#view-split .th.cursor')].map((n) => Number(n.dataset.i))`);
    assert.deepEqual(await cursor(), [0]);
    assert.ok(await outlined('.th.cursor'), 'kursor tidak terlihat');
    await press('Right');
    await press('Right');
    assert.deepEqual([await cursor(), await page(`return [...${T}.grid.selection]`)], [[2], []], 'panah hanya memindahkan kursor');
    assert.ok(await outlined('.th.cursor'));
    await press('Space');
    await press('Right');
    await press('Space');
    assert.deepEqual([await cursor(), await page(`return ${T}.form.pick.value`)], [[3], '3-4']);
    await page(`${T}.setDirty(false)`);

    await reader(file);
    await page(`const tab = S.reader.current(); await S.reader.annot.create(tab, { type: 'note', pageIndex: 0, xNorm: 0.7, yNorm: 0.1, wNorm: 0.03, hNorm: 0.02, contents: 'Periksa' }); await S.reader.change(tab, 'sessionOutline', { tree: [{ title: 'Bab satu', pageIndex: 0, children: [] }, { title: 'Bab dua', pageIndex: 2, children: [] }] }); S.reader.openPanel('comments')`);
    await until(`document.querySelector('#view-reader .cm')`, 'daftar komentar');
    await reach('.cm');
    assert.ok(await outlined(), 'baris komentar tidak digaris');
    await page(`S.reader.openPanel('outline')`);
    await until(`document.querySelectorAll('#view-reader .ol-row').length === 2`, 'daftar isi');
    await reach('.ol');
    assert.ok(await outlined(), 'daftar isi tidak digaris');
    await press('Down');
    assert.ok(await outlined('.ol-row.picked'), 'judul terpilih tidak digaris');
    await page(`S.reader.openPanel('pages')`);
    await until(`document.querySelector('#view-reader .th')`, 'panel Halaman');
    await reach('#view-reader .th-list');
    await press('Down');
    assert.ok(await outlined('.th.cursor'), 'halaman di panel tidak digaris');
    await page(`await S.reader.save()`);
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
    await until(`!${T}.busy && ${T}.state === 'empty' && document.querySelector('#view-reader.active') && S.reader.current()?.fileName === 'surat_edit.pdf' && S.reader.current().state === 'open'`, 'hasil dibuka');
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

  await step('memori habis: dokumen sehat tidak disebut rusak, dan perubahan yang gagal disimpan tetap ada', async () => {
    /** Selama `work` berjalan, panggilan mesin ini selalu gagal karena memori habis. */
    const whileFull = async (channel, work) => {
      const original = electron.ipcMain._invokeHandlers.get(channel);
      const answerWith = (fn) => {
        electron.ipcMain.removeHandler(channel);
        electron.ipcMain.handle(channel, fn);
      };
      answerWith(async () => ({ ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain yang terbuka, lalu coba lagi.' }));
      try {
        await work();
      } finally {
        answerWith(original);
      }
    };
    const file = await makePdf(at('besar.pdf'), pages('Besar', 2));
    const other = await makePdf(at('besar-2.pdf'), pages('Besar', 3));
    await reader(file);
    must(await page(`return S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [0], delta: 90 })`));
    await whileFull('session:save', async () => {
      menu('save-pdf');
      await until(`/"besar\.pdf" belum tersimpan karena memori tidak cukup\. Perubahan Anda masih ada di tab ini\. Tutup tab lain/.test(document.getElementById('toast-container').textContent)`, 'pesan gagal simpan');
      assert.ok(await page(`return S.reader.current().info.dirty`));
    });
    menu('save-pdf');
    await until(`!S.reader.current().info.dirty`, 'tersimpan pada percobaan berikutnya');

    await whileFull('session:open', async () => {
      await page(`await S.reader.open(${q(other)})`);
      const card = await page(`return document.querySelector('#view-reader .rd-card').textContent`);
      assert.match(card, /belum bisa dibuka.*Tutup tab lain yang tidak dipakai/);
      assert.doesNotMatch(card, /rusak/);
      await sleep(600);
      assert.ok((await settings()).openTabs.some((t) => t.path === other), 'tabnya tidak ikut diingat');
    });
    await page(`document.querySelector('#view-reader .rd-card .btn-primary').click()`);
    await until(`S.reader.current()?.info?.pageCount === 3`, 'terbuka lewat Coba Lagi');

    // Mesin PDF berhenti, lalu dokumennya belum bisa dibuka ulang: perubahannya ikut kembali lewat Coba Lagi.
    must(await page(`return S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [1], delta: 90 })`));
    await until(`(await window.pdfApi.sessionRecoveryList()).items.some((i) => i.id === S.reader.current().info.recoveryId)`, 'catatan pemulihan');
    await whileFull('session:open', async () => {
      await page(`const tab = S.reader.current(); await window.pdfApi.sessionClose({ sessionId: tab.sessionId, keepRecovery: true }); await S.reader.call(tab, 'sessionInfo')`);
      assert.match(await page(`return document.querySelector('#view-reader .rd-card').textContent`), /belum bisa dibuka/);
    });
    await page(`document.querySelector('#view-reader .rd-card .btn-primary').click()`);
    await until(`S.reader.current()?.state === 'open'`, 'terbuka lagi');
    assert.deepEqual(await page(`const { info } = S.reader.current(); return [info.dirty, info.pages.map((p) => p.rotation)]`), [true, [0, 90, 0]], 'perubahan yang belum disimpan hilang');
    await page(`await S.reader.save()`);

    const files = 'S.tools.merge.tool.files';
    await whileFull('pdf:probe', async () => {
      await page(`S.switchView('merge'); await S.tools.merge.tool.take([${q(file)}])`);
      await until(`${files}.items[0]?.state === 'error'`, 'pemeriksaan gagal');
      assert.match(await page(`return ${files}.problem()`), /belum bisa diperiksa karena memori tidak cukup/);
    });
    await page(`[...document.querySelectorAll('#view-merge .fl-row button')].find((b) => b.textContent === 'Periksa Lagi').click()`);
    await until(`${files}.items[0].state === 'ok' && ${files}.items[0].pageCount === 2`, 'diperiksa lagi');
    await page(`${files}.clear()`);

    await whileFull('pdf:verify', async () => {
      await page(`S.switchView('verify'); await S.tools.verify.tool.open(${q(file)}, { force: true })`);
      const sheet = await page(`return document.querySelector('#view-verify .vf-sheet').textContent`);
      assert.match(sheet, /belum bisa diperiksa.*Memori tidak cukup/);
      assert.doesNotMatch(sheet, /rusak/);
    });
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
    await until(`document.querySelector('.modal.dlg')`, 'pilihan tujuan');
    await inDialog('Timpa File Lama');
    await until(`${T}.busy && window.release`, 'sedang menyimpan');
    await pickText();
    await click(0.2, 0.45);
    await type('KEDUA');
    await page(`S.tools.editor.undo()`);
    assert.equal(await page(`return ${T}.boxes.boxes.length`), 1, 'halaman masih bisa diubah selagi disimpan');
    await release();
    await until(`!${T}.busy && !${T}.locked && ${T}.state === 'empty'`, 'selesai menyimpan');
    assert.deepEqual(await textsOf(file), ['Isi surat PERTAMA']);
    // Sesudahnya bisa dikerjakan lagi, dan ketikan yang belum selesai ditanyakan saat jendela ditutup.
    await tool('editor', file);
    await until(`${T}.read.has(0)`, 'halaman hasil');
    await page(`document.getElementById('toast-container').replaceChildren()`); // pemberitahuan langkah-langkah sebelumnya menutupi halaman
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

  await step('penerbit diimpor setelah isinya diperlihatkan, lalu diingat, dipakai semua pemeriksaan, dan bisa dihapus', async () => {
    const { issueCertificate, buildPkcs12, generateKeyPair, DAY_MS } = signer._internal;
    const term = { notBefore: new Date(Date.now() - DAY_MS), notAfter: new Date(Date.now() + 365 * DAY_MS) };
    const [office, staff] = [await generateKeyPair('ec', { namedCurve: 'P-256' }), await generateKeyPair('ec', { namedCurve: 'P-256' })];
    const ca = issueCertificate({ subject: { commonName: 'CA Kantor', organization: 'PT Kantor' }, publicKey: office.publicKey, signerKey: office.privateKey, ca: true, ...term });
    const cert = issueCertificate({ subject: { commonName: 'Tono Pegawai' }, publicKey: staff.publicKey, signerKey: office.privateKey, issuer: ca, ...term });
    fs.writeFileSync(at('tono.p12'), buildPkcs12({ privateKey: staff.privateKey, certs: [cert], password: 'uji12345', friendlyName: 'tono' }));
    fs.writeFileSync(at('kantor.crt'), ca.der);
    const signed = must(await signer.signPdfWithCertificate({ filePath: await makePdf(at('memo.pdf'), ['Memo']), certPath: at('tono.p12'), certPassword: 'uji12345', outputPath: at('memo_ttd.pdf') })).outputPath;

    await tool('digisign', signed);
    await page(`S.tools.digisign.tool.setMode('check')`);
    const tone = (name) => until(`document.querySelector('#view-digisign .sgc.${name}')`, `kartu ${name}`);
    const listed = () => page(`return [...document.querySelectorAll('#view-digisign .dg-now strong')].filter((n) => n.offsetParent).map((n) => n.textContent)`);
    const askImport = async () => {
      answers.open.push(at('kantor.crt'));
      await page(`[...document.querySelectorAll('#view-digisign .btn')].find((b) => b.textContent === 'Impor Sertifikat Penerbit').click()`);
      await until(`document.querySelector('.modal.dlg')`, 'persetujuan');
    };
    await tone('warn');
    assert.deepEqual(await listed(), []);
    await askImport();
    const print = crypto.createHash('sha256').update(ca.der).digest('hex').toUpperCase().match(/../g).join(':');
    const text = await page(`return document.querySelector('.modal.dlg').textContent`);
    for (const part of ['CA Kantor', 'PT Kantor', print, 'terima langsung dari lembaganya']) assert.ok(text.includes(part), part);
    await inDialog('Batal');
    await sleep(300);
    assert.deepEqual([await listed(), (await page(`return window.pdfApi.listIssuers()`)).items], [[], []]);

    await askImport();
    await inDialog('Percayai');
    await tone('good');
    fs.rmSync(at('kantor.crt'));
    assert.deepEqual(await listed(), ['CA Kantor']);
    assert.equal(await page(`return Boolean(document.querySelector('#view-digisign .sgc-by'))`), false, 'penerbit kantor bukan penerbit di bawah PSrE Induk');
    await page(`S.switchView('verify'); await S.tools.verify.tool.open(${q(signed)}, { force: true })`);
    await until(`[...document.querySelectorAll('#view-verify .vf.good')].some((n) => /Tanda tangan digital sah/.test(n.textContent))`, 'Periksa Dokumen ikut memercayainya');

    // Salinan yang sedang tidak bisa dibaca disebut di hasil pemeriksaan, dan penerbit lain tetap dipercaya.
    const blocked = path.join(process.env.PDFPRO_ISSUERS_DIR, `${'0'.repeat(64)}.cer`);
    fs.mkdirSync(blocked);
    await page(`await S.tools.verify.tool.open(${q(signed)}, { force: true })`);
    await until(`[...document.querySelectorAll('#view-verify .vf.good')].some((n) => /1 penerbit yang pernah Anda impor sedang tidak bisa dibaca/.test(n.textContent))`, 'penerbit yang tidak terbaca disebut');
    fs.rmdirSync(blocked);

    await page(`S.switchView('digisign'); document.querySelector('#view-digisign .dg-now .tb[aria-label^="Hapus CA Kantor"]').click()`);
    await until(`document.querySelector('.modal.dlg')`, 'persetujuan hapus');
    await inDialog('Hapus');
    await tone('warn');
    await until(`!document.querySelector('#view-digisign .dg-now .tb[aria-label^="Hapus CA Kantor"]')`, 'daftar kosong lagi');
  });

  await step('kartu tanda tangan menyebut penerbit yang terdaftar di PSrE Induk Indonesia dan batas artinya', async () => {
    // Mesin di aplikasi hanya mengenal penerbit yang sebenarnya, dan tanda tangannya tidak bisa dibuat di sini; jawabannya dilengkapi.
    const original = electron.ipcMain._invokeHandlers.get('digisign:verify');
    electron.ipcMain.removeHandler('digisign:verify');
    electron.ipcMain.handle('digisign:verify', async (...args) => {
      const res = await original(...args);
      res.signatures[0].trust.psre = 'BSrE (BSSN)';
      return res;
    });
    try {
      await page(`S.tools.digisign.tool.setMode('prepare'); S.tools.digisign.tool.setMode('check')`);
      await until(`document.querySelector('#view-digisign .sgc-by')`, 'nama penerbit');
      const [title, meaning] = await page(`return [...document.querySelector('#view-digisign .sgc-by').children].map((n) => n.textContent)`);
      assert.equal(title, 'Terdaftar di PSrE Induk Indonesia: BSrE (BSSN)');
      assert.match(meaning, /bukan jaminan bahwa isi dokumennya benar/);
    } finally {
      electron.ipcMain.removeHandler('digisign:verify');
      electron.ipcMain.handle('digisign:verify', original);
    }
  });

  await step('lampiran yang ternyata program ditanyakan sebelum disimpan, dari panel maupun dari ikon di halaman', async () => {
    fs.writeFileSync(at('tagihan.pdf.exe'), 'bukan program sungguhan');
    fs.writeFileSync(at('catatan.txt'), 'isi catatan');
    const plain = await makePdf(at('kiriman-polos.pdf'), ['Kiriman']);
    const file = must(await organizer.addAttachments({ filePath: plain, files: [at('tagihan.pdf.exe'), at('catatan.txt')], outputPath: at('kiriman.pdf') })).outputPath;
    const MARK = '[ZoneTransfer]\r\nZoneId=3\r\nHostUrl=https://contoh.test/kiriman.pdf\r\n';
    fs.writeFileSync(`${file}:Zone.Identifier`, MARK);
    await reader(file);
    await page(`await S.reader.annot.create(S.reader.current(), { type: 'attachment', pageIndex: 0, xNorm: 0.5, yNorm: 0.3, wNorm: 0.03, hNorm: 0.03, filePath: ${q(at('tagihan.pdf.exe'))} }); S.reader.openPanel('attachments')`);
    const row = (name) => `[...document.querySelectorAll('.at-list .at')].find((n) => n.querySelector('strong').textContent === ${q(name)})`;
    await until(row('catatan.txt'), 'daftar lampiran');
    const save = (name, to) => {
      answers.save.push(at(to));
      return page(`${row(name)}.querySelector('button').click()`);
    };
    const question = () => until(`document.querySelector('.modal.dlg .dlg-text')`, 'pertanyaan sebelum menyimpan');

    await save('catatan.txt', 'simpanan.txt');
    await until(`/simpanan\\.txt/.test(document.body.innerText)`, 'pemberitahuan tersimpan');
    assert.equal(await page(`return document.querySelectorAll('.modal.dlg').length`), 0, 'file biasa tidak ditanyakan');
    assert.deepEqual([fs.readFileSync(at('simpanan.txt'), 'utf8'), fs.readFileSync(`${at('simpanan.txt')}:Zone.Identifier`, 'utf8')], ['isi catatan', MARK]);

    await save('tagihan.pdf.exe', 'dari-panel.exe');
    await question();
    assert.match(await page(`return document.querySelector('.modal.dlg .dlg-text').textContent`), /"tagihan\.pdf\.exe" bukan dokumen biasa.*mirip dokumen/);
    await inDialog('Jangan Simpan');
    await until(`!document.querySelector('.modal.dlg')`);
    await sleep(300);
    assert.ok(!fs.existsSync(at('dari-panel.exe')), 'tidak ditulis karena tidak disetujui');

    answers.save.push(at('dari-halaman.exe'));
    await page(`const { overlay } = S.reader.current().view.mounted.get(0); const r = overlay.getBoundingClientRect(); const ann = S.reader.objectsNow(S.reader.current(), 0).annotations.find((a) => a.type === 'attachment');
      const spot = { clientX: r.left + r.width * (ann.xNorm + ann.wNorm / 2), clientY: r.top + r.height * (ann.yNorm + ann.hNorm / 2), bubbles: true, button: 2 };
      document.elementFromPoint(spot.clientX, spot.clientY).dispatchEvent(new MouseEvent('contextmenu', spot));
      [...document.querySelectorAll('.pop-menu [role^="menuitem"]')].find((n) => n.textContent.includes('Simpan Lampiran')).click()`);
    await question();
    assert.ok(!fs.existsSync(at('dari-halaman.exe')), 'belum ditulis selagi ditanyakan');
    await inDialog('Tetap Simpan');
    await until(`/dari-halaman\\.exe/.test(document.body.innerText)`, 'pemberitahuan tersimpan');
    assert.equal(fs.readFileSync(`${at('dari-halaman.exe')}:Zone.Identifier`, 'utf8'), MARK);
    await page(`await S.reader.save()`);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
