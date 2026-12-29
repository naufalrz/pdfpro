// Uji layar: pembaca layar dan papan ketik. Yang diperiksa adalah pohon aksesibilitas Chromium, yaitu yang diterima Narrator dan NVDA.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('./app');
const { makePdf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-pembaca-layar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;

/** Halaman pertama bertag: "Judul Bab" H1, baris berikutnya paragraf, "Bagian Satu" H2. */
function tagFirstPage(doc) {
  const page = doc.findPage(0);
  const text = (id, tag, size, y, words) => `/${tag} <</MCID ${id}>> BDC BT /F1 ${size} Tf 72 ${y} Td (${words}) Tj ET EMC`;
  const content = [text(0, 'H1', 20, 740, 'Judul Bab'), text(1, 'P', 12, 700, 'Kalimat pertama untuk'), text(1, 'P', 12, 685, 'dibaca sampai habis.'), text(2, 'H2', 15, 640, 'Bagian Satu'), text(3, 'P', 12, 600, 'Lihat halaman enam'), text(4, 'P', 12, 560, 'Situs contoh ada di sini')];
  page.put('Contents', doc.addStream(content.join('\n'), {}));
  const root = doc.addObject({ Type: 'StructTreeRoot' });
  const kids = ['H1', 'P', 'H2', 'P', 'P'].map((S, K) => doc.addObject({ Type: 'StructElem', S, P: root, Pg: page, K }));
  root.put('K', doc.addObject(kids));
  root.put('ParentTree', doc.addObject({ Nums: [0, doc.addObject(kids)] }));
  page.put('StructParents', 0);
  doc.getTrailer().get('Root').resolve().put('StructTreeRoot', root);
}

async function run() {
  const PAGES = 12;
  const pages = Array.from({ length: PAGES }, (_, i) => (i === 2 ? [] : [`Isi halaman ${i + 1}`]));
  const book = await makePdf(at('buku.pdf'), pages, (_mupdf, doc) => {
    tagFirstPage(doc);
    const first = doc.loadPage(0);
    first.createLink([70, 226, 250, 246], '#page=6');
    first.createLink([70, 266, 250, 286], 'https://example.com/panduan');
    first.createLink([70, 700, 300, 740], 'mailto:tanya@example.com'); // tempat kosong, seperti logo yang bisa diklik
  });
  const locked = await makePdf(at('rahasia.pdf'), ['Isi'], null, 'encrypt=aes-256,user-password=abc,owner-password=abc');
  const app = await start();
  const { page, until, step, sleep, press, win, asked } = app;
  const V = 'S.reader.current().view';
  const ask = (method, params) => win.webContents.debugger.sendCommand(method, params);

  // ---- Pohon aksesibilitas ----
  /** Semua simpul yang terbaca: { role, name, text, …sifat } menurut urutan bacanya; `text` = isi di bawahnya. `inside` = hanya di dalam elemen itu. */
  async function tree(inside = 'body') {
    const { result } = await ask('Runtime.evaluate', { expression: `document.querySelector(${q(inside)})` });
    assert.ok(result.objectId, `tidak ada ${inside}`);
    const { node } = await ask('DOM.describeNode', { objectId: result.objectId });
    const { nodes } = await ask('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const out = [];
    const walk = (n) => {
      if (!n || n.role?.value === 'InlineTextBox') return '';
      const item = { role: n.role?.value, name: n.name?.value || '', ...Object.fromEntries((n.properties || []).map((p) => [p.name, p.value.value ?? p.value.relatedNodes?.map((r) => r.idref).join(' ')])) };
      if (!n.ignored) out.push(item);
      const below = (n.childIds || []).map((id) => walk(byId.get(id))).join('');
      item.text = n.role?.value === 'StaticText' ? item.name : below;
      if (n.description?.value) item.description = n.description.value;
      return item.text;
    };
    walk(nodes.find((n) => n.backendDOMNodeId === node.backendNodeId));
    return out;
  }
  const of = async (role, inside) => (await tree(inside)).filter((n) => n.role === role);
  /** Yang diucapkan sejak pemanggilan terakhir. */
  const heard = () => page('return window.heard.splice(0)');
  const focus = () => page(`const n = document.activeElement; return { name: n.getAttribute('aria-label'), page: n.closest('.dv-page')?.dataset.page, box: n.closest('.dv-page') && n.getBoundingClientRect().toJSON(), root: n === ${V}.root }`);
  const words = (i) => `document.querySelector('.dv-page[data-page="${i}"] .dv-words')`;
  const home = () => page(`${V}.setZoomMode('width'); ${V}.goTo(0)`).then(() => until(words(0), 'lapisan teks'));

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  await ask('Accessibility.enable');
  await ask('DOM.enable');
  await page(`window.heard = []; new MutationObserver((list) => { for (const { target } of list) if (target.textContent) window.heard.push(target.textContent); }).observe(document.querySelector('.sr[aria-live]'), { childList: true })`);
  await page(`await S.reader.open(${q(book)})`);
  await until(`document.querySelectorAll('.dv-page[data-page="0"] .dv-link').length === 3`, 'tautan halaman pertama');

  await step('halaman terbaca sebagai judul, paragraf, dan tautan dalam urutan baca', async () => {
    const parts = (await tree('.dv-page[data-page="0"]')).filter((n) => ['region', 'heading', 'paragraph', 'link'].includes(n.role));
    assert.deepEqual(parts.map((n) => [n.role, n.level || 0, n.role === 'paragraph' || n.role === 'heading' ? n.text.trim() : n.name]), [
      ['region', 0, 'Halaman 1 dari 12'],
      ['heading', 1, 'Judul Bab'],
      ['paragraph', 0, 'Kalimat pertama untuk dibaca sampai habis.'],
      ['heading', 2, 'Bagian Satu'],
      ['paragraph', 0, 'Lihat halaman enam'],
      ['link', 0, 'Lihat halaman enam, ke halaman 6'],
      ['paragraph', 0, 'Situs contoh ada di sini'],
      ['link', 0, 'Situs contoh ada di sini, ke https://example.com/panduan'],
      ['link', 0, 'Kirim email ke tanya@example.com'],
    ]);
  });

  await step('hanya halaman yang tampil yang punya teks, urutannya tetap walau digulir ke atas, dan halaman kosong menyebut OCR', async () => {
    const drawn = () => page(`return [...document.querySelectorAll('.dv-page')].map((n) => Number(n.dataset.page))`);
    assert.ok((await drawn()).length < PAGES);
    assert.equal(await page(`return S.reader.current().text.has(${PAGES - 1})`), false, 'teks halaman yang jauh ikut dimuat');
    await page(`${V}.goTo(8)`);
    await until(words(8), 'teks halaman 9');
    for (const i of [7, 6, 5, 4, 3, 2]) {
      await page(`${V}.goTo(${i})`);
      await sleep(60);
      const shown = await drawn();
      assert.deepEqual(shown, [...shown].sort((a, b) => a - b), 'urutan halaman teracak');
    }
    await until(words(2), 'teks halaman 3');
    const [note] = await of('paragraph', '.dv-page[data-page="2"]');
    assert.match(note.text, /Tidak ada teks yang terbaca di halaman ini\..*Kenali Teks \(OCR\)/);
    assert.equal((await drawn()).includes(11), false);

    // Teks yang gagal dibaca bukan halaman hasil scan, jadi Kenali Teks bukan sarannya.
    await page(`
      const R = S.reader;
      const { call } = R;
      R.call = (tab, fn, payload) => (fn === 'sessionTextLayer' ? Promise.resolve({ ok: false, error: 'Gagal.' }) : call(tab, fn, payload));
      R.current().text.delete(9);
      ${V}.goTo(9);
      await R.text(R.current(), 9);
      R.call = call;`);
    await until(`${words(9)}?.textContent.includes('gagal dibaca')`, 'kabar teks yang gagal dibaca');
    assert.doesNotMatch(await page(`return ${words(9)}.textContent`), /Kenali Teks/);
    await page(`S.reader.current().text.delete(9)`);
  });

  await step('lapisan teksnya tidak bisa diklik, tidak ikut terpilih, dan tidak menambah panjang guliran', async () => {
    await home();
    const seen = await page(`
      const view = ${V};
      const layers = [...document.querySelectorAll('.dv-words')];
      const height = view.root.scrollHeight;
      const width = view.root.scrollWidth;
      const link = document.querySelector('.dv-link').getBoundingClientRect();
      const hit = document.elementFromPoint(link.left + link.width / 2, link.top + link.height / 2);
      document.execCommand('selectAll');
      const chosen = getSelection().toString();
      getSelection().removeAllRanges();
      layers.forEach((n) => (n.style.display = 'none'));
      const bare = [view.root.scrollHeight, view.root.scrollWidth];
      layers.forEach((n) => (n.style.display = ''));
      return { hit: hit.className, chosen, sizes: [height, width], bare, ink: getComputedStyle(layers[0]).color };`);
    assert.equal(seen.hit, 'dv-base');
    assert.doesNotMatch(seen.chosen, /Kalimat|Judul Bab/);
    assert.deepEqual(seen.sizes, seen.bare);
    assert.equal(seen.ink, 'rgba(0, 0, 0, 0)');
    // Kontras tinggi mengganti semua warna tulisan, dan yang tersembunyi tidak boleh ikut muncul di atas halamannya.
    await ask('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }, { name: 'prefers-color-scheme', value: 'dark' }] });
    const inks = await page(`return [...document.querySelectorAll('.dv-words, .dv-words *')].map((n) => getComputedStyle(n).color)`);
    await page(`${V}.root.focus()`);
    await press('Tab');
    const line = await page(`return getComputedStyle(document.activeElement).outlineColor`);
    await ask('Emulation.setEmulatedMedia', { features: [] });
    assert.deepEqual([...new Set(inks)], ['rgba(0, 0, 0, 0)']);
    assert.equal(line, 'rgb(37, 99, 235)', 'garis fokusnya tidak terlihat di kertas putih');
  });

  await step('Tab sampai ke tautan dengan garis fokus dan tujuannya terlihat; tautan yang jauh digulirkan ke layar', async () => {
    await home();
    await page(`${V}.root.focus()`);
    await press('Tab');
    assert.equal((await focus()).name, 'Lihat halaman enam, ke halaman 6');
    assert.deepEqual(await page(`const s = getComputedStyle(document.activeElement); return [s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, S.reader.dom.hint.hidden, S.reader.dom.hint.textContent]`), [true, false, 'Ke halaman 6']);
    await press('Tab');
    await press('Tab');
    const { name, box } = await focus();
    assert.equal(name, 'Kirim email ke tanya@example.com');
    const host = await page(`return ${V}.root.getBoundingClientRect().toJSON()`);
    assert.ok(box.top >= host.top && box.bottom <= host.bottom, 'tautannya di luar layar');
    await press('Tab', ['shift']);
    await press('Tab', ['shift']);
    await press('Tab', ['shift']);
    assert.equal((await focus()).root, true);
    assert.equal(await page(`return S.reader.dom.hint.hidden`), true);
  });

  await step('Enter pada tautan: alamat web ditanyakan dulu, halaman tujuan dibuka dan memegang fokus', async () => {
    await home();
    await heard();
    const before = asked.length;
    await page(`document.querySelectorAll('.dv-link')[1].focus()`);
    await press('Enter');
    for (let i = 0; i < 40 && asked.length === before; i++) await sleep(50);
    assert.equal(asked.length, before + 1, 'alamat web dibuka tanpa bertanya');
    assert.match(JSON.stringify(asked.at(-1)), /example\.com\/panduan/);

    await page(`document.querySelectorAll('.dv-link')[0].focus()`);
    await press('Enter');
    await until(`${V}.current === 5`, 'halaman 6');
    await until(`document.activeElement.dataset.page === '5'`, 'fokus di halaman tujuan');
    assert.equal((await focus()).name, 'Halaman 6 dari 12');
    await sleep(1200);
    assert.deepEqual((await heard()).filter((t) => t.includes('Halaman 6')), [], 'halaman yang sudah memegang fokus diucapkan lagi');
    // Digulir jauh sampai halamannya dilepas: papan ketik tetap di dokumen, dan klik di halaman tidak memindahkan fokus ke halaman itu.
    await page(`${V}.goTo(11)`);
    await until(`!${V}.mounted.has(5)`, 'halaman 6 dilepas');
    assert.equal((await focus()).root, true);
    assert.equal(await page(`return document.querySelectorAll('.dv-page[tabindex]').length`), 0);
  });

  await step('klik tautan dengan mouse tetap sama', async () => {
    await home();
    await sleep(200);
    const [x, y] = await page(`const r = document.querySelector('.dv-link').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]`);
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
    await until(`${V}.current === 5`, 'halaman 6');
  });

  await step('nomor halaman diucapkan sekali sesudah gulirannya berhenti', async () => {
    await home();
    await sleep(1000);
    await heard();
    for (const i of [1, 3, 5, 7]) {
      await page(`${V}.goTo(${i})`);
      await sleep(90);
    }
    await sleep(1200);
    assert.deepEqual(await heard(), ['Halaman 8 dari 12']);
    await page(`${V}.root.scrollTop += 4`);
    await sleep(1000);
    assert.deepEqual(await heard(), [], 'halaman yang sama diucapkan lagi');
  });

  await step('menghapus halaman memberi nomor baru pada halaman dan tautannya', async () => {
    await home();
    await page(`await S.reader.change(S.reader.current(), 'sessionPages', { op: 'delete', pages: [1] })`);
    await until(`document.querySelector('.dv-page[data-page="0"]').getAttribute('aria-label') === 'Halaman 1 dari 11' && document.querySelector('.dv-link')?.getAttribute('aria-label') === 'Lihat halaman enam, ke halaman 5'`, 'nomor baru');
    await until(`${words(1)}?.textContent.includes('Kenali Teks')`, 'isi halaman 2 yang baru');
    await page(`await S.reader.undo()`);
    await until(`document.querySelector('.dv-link')?.getAttribute('aria-label') === 'Lihat halaman enam, ke halaman 6' && ${words(1)}?.textContent.includes('Isi halaman 2')`, 'nomor semula');
  });

  // ---- Panel dan tombol ----
  await step('daftar halaman dan daftar isi menyebutkan mana yang ditunjuk dan mana yang sedang dibaca', async () => {
    await home();
    await page(`S.reader.openPanel('pages')`);
    await page(`document.querySelector('.rd-side .th-list').focus()`);
    await press('Right');
    await press('Right');
    const active = (selector) => page(`const root = document.querySelector(${q(selector)}); const n = document.getElementById(root.getAttribute('aria-activedescendant')); return n && [n.getAttribute('aria-label'), n.getAttribute('aria-posinset'), n.getAttribute('aria-setsize'), root === document.activeElement]`);
    assert.deepEqual(await active('.rd-side .th-list'), ['Halaman 3', '3', '12', true]);
    assert.equal((await of('listbox', '.rd-side'))[0].activedescendant, await page(`return document.querySelector('.rd-side .th.cursor').id`));
    assert.equal(await page(`return document.querySelectorAll('.rd-side .th[aria-current="page"]').length`), 1);

    // Sesudah membaca jauh di bawah, Shift+panah memilih dari halaman yang sedang dibaca, bukan dari pilihan lama di awal dokumen.
    await page(`${V}.root.focus(); ${V}.goTo(11)`);
    await until(`document.querySelector('.rd-side .th[data-i="11"]') && !document.querySelector('.rd-side .th[data-i="2"]')`, 'panel mengikuti bacaan');
    await page(`document.querySelector('.rd-side .th-list').focus()`);
    await press('Up', ['shift']);
    assert.deepEqual(await page(`return [...document.querySelectorAll('.rd-side .th[aria-selected="true"]')].map((n) => n.dataset.i)`), ['10', '11']);
    await press('Escape');

    await page(`await S.reader.change(S.reader.current(), 'sessionOutline', { tree: ${q([{ title: 'Pembuka', pageIndex: 0, children: [] }, { title: 'Pembahasan', pageIndex: 3, children: [] }, { title: 'Penutup', pageIndex: 9, children: [] }])} }); ${V}.goTo(4); S.reader.openPanel('outline')`);
    await until(`document.querySelector('.ol-row[aria-current]')?.textContent.includes('Pembahasan')`, 'judul yang sedang dibaca');
    await page(`document.querySelector('.ol').focus()`);
    await press('Down');
    assert.deepEqual((await active('.ol'))?.[0], 'Pembahasan, halaman 4');
    await press('Down');
    assert.deepEqual((await active('.ol'))?.[0], 'Penutup, halaman 10');
    await page(`S.reader.openPanel('pages')`);
  });

  await step('semua tombol pembaca bernama, dan alat yang aktif disebut ditekan', async () => {
    await page(`S.reader.toggleCommentBar(true); S.reader.setTool('hand')`);
    const all = await tree('#view-reader');
    const nameless = all.filter((n) => ['button', 'textbox', 'combobox', 'checkbox', 'tab', 'link', 'option'].includes(n.role) && !n.name.trim());
    assert.deepEqual(nameless, []);
    const pressed = Object.fromEntries(all.filter((n) => n.role === 'button' && n.pressed !== undefined).map((n) => [n.name, n.pressed]));
    assert.deepEqual([pressed['Tangan: geser halaman'], pressed['Pilih teks dan objek'], pressed['Alat komentar'], pressed.Halaman], ['true', 'false', 'true', 'true']);
    await page(`S.reader.setTool('highlight')`);
    assert.equal((await of('button', '.rd-bar2')).filter((n) => n.pressed === 'true').length, 1);
    await page(`S.reader.setTool('select'); S.reader.toggleCommentBar(false)`);
    // Menunya memakai nama tombolnya, dan tombolnya tahu menunya terbuka.
    await page(`document.querySelector('.rd-zoom').click()`);
    assert.match((await of('menu', '.pop-menu'))[0].name, /^Perbesaran halaman \d+%$/);
    assert.equal(await page(`return document.querySelector('.rd-zoom').getAttribute('aria-expanded')`), 'true');
    await press('Escape');
    assert.equal(await page(`return document.querySelector('.rd-zoom').hasAttribute('aria-expanded')`), false);
  });

  await step('Bacakan Teks: kedua pilihannya berlabel, dan nomor halaman tidak menyela suaranya', async () => {
    // Suaranya dipalsukan, jadi uji ini tidak berbunyi.
    await page(`
      window.synth = { speaking: true };
      const own = { getVoices: () => [{ name: 'Microsoft Andika - Indonesian', lang: 'id-ID', localService: true }], speak() {}, cancel() {} };
      for (const [key, value] of Object.entries(own)) Object.defineProperty(speechSynthesis, key, { value, configurable: true });
      Object.defineProperty(speechSynthesis, 'speaking', { get: () => window.synth.speaking, configurable: true });
      window.SpeechSynthesisUtterance = class {};
      await S.reader.readAloud();`);
    await until(`document.querySelector('.speech-bar')`, 'bilah Bacakan Teks');
    assert.deepEqual((await of('combobox', '.speech-bar')).map((n) => n.name), ['Kecepatan membaca', 'Suara']);
    assert.ok((await of('button', '.speech-bar')).every((n) => n.name));
    await heard();
    await page(`${V}.goTo(8)`);
    await sleep(1000);
    assert.deepEqual(await heard(), []);
    await page(`await S.reader.readAloud(); window.synth.speaking = false`);
  });

  // ---- Di perjalanan menuju bacaan ----
  await step('tab, kartu password, dan pemberitahuan terbaca dengan kata biasa', async () => {
    await page(`await S.reader.open(${q(locked)})`);
    await until(`S.reader.active.state === 'locked' && document.querySelector('.rd-card input[type="password"]')`, 'kartu password');
    assert.deepEqual((await of('tab', '.rd-tabs')).map((n) => [n.name, n.selected]), [['buku.pdf, belum disimpan', false], ['rahasia.pdf, butuh password', true]]);
    assert.equal((await of('textbox', '.rd-card'))[0].name, 'Password untuk membuka rahasia.pdf');
    await page(`await S.reader.close(S.reader.active)`);

    await until(`S.reader.current()?.fileName === 'buku.pdf'`, 'kembali ke buku');
    await page(`S.reader.noticeItems.push(() => [{ id: 'uji', text: 'Kabar untuk diucapkan.' }])`);
    await sleep(300);
    await heard();
    await page(`S.reader.renderNotices(); S.reader.renderNotices()`);
    await sleep(300);
    await page(`S.reader.renderNotices()`);
    await sleep(300);
    assert.equal((await heard()).join(' ').split('Kabar untuk diucapkan.').length - 1, 1, 'pemberitahuan tidak diucapkan tepat sekali');
    await page(`S.reader.noticeItems.pop(); S.reader.renderNotices()`);
  });

  await step('dialog membacakan judul dan pesannya, isiannya berlabel', async () => {
    await page(`void S.ui.confirm('Hapus halaman?', 'Halaman 3 akan dihapus.', { ok: 'Hapus' })`);
    const [box] = await of('dialog', '.dlg');
    assert.deepEqual([box.name, box.description], ['Hapus halaman?', 'Halaman 3 akan dihapus.']);
    await sleep(500);
    await press('Escape');
    await page(`void S.ui.prompt('Nama bab', { label: 'Judul baru', value: 'Satu' })`);
    assert.equal((await of('textbox', '.dlg'))[0].name, 'Judul baru');
    await sleep(500);
    await press('Escape');
    assert.equal(await page(`return S.ui.isDialogOpen()`), false);
  });

  await step('pekerjaan yang berjalan diumumkan sekali, angkanya ada di bilah kemajuan', async () => {
    await heard();
    const job = (event) => win.webContents.send('engine:job', { jobId: 'uji-1', label: 'Mengenali teks', ...event });
    job({ type: 'start' });
    await sleep(800);
    for (const current of [1, 2, 3]) {
      job({ type: 'progress', current, total: 4 });
      await sleep(150);
    }
    const [bar] = await of('progressbar', '.jobs');
    assert.deepEqual([bar.name, bar.valuemin, bar.valuemax], ['Mengenali teks', 0, 100]);
    assert.equal(await page(`return document.querySelector('.jobs [role="progressbar"]').getAttribute('aria-valuenow')`), '75');
    assert.deepEqual((await of('button', '.jobs')).map((n) => n.name), ['Batalkan Mengenali teks']);
    assert.deepEqual(await heard(), ['Mengenali teks, sedang berjalan.']);
    job({ type: 'end', ok: true });
    await until(`!document.querySelector('.jobs .job')`, 'pekerjaan selesai');
  });

  await step('alat yang sedang bekerja memakai baris yang sama, jadi fokus di Batalkan tidak hilang', async () => {
    const T = 'S.tools.compress.tool';
    await page(`S.switchView('compress'); await ${T}.open(${q(book)}, { force: true }); ${T}.jobId = 'uji-2'; ${T}.showProgress({ message: 'Menyiapkan' }); document.querySelector('#view-compress .tl-note .btn').focus()`);
    assert.deepEqual((await of('progressbar', '#view-compress .tl-note')).length, 0, 'bilahnya tampil sebelum jumlahnya diketahui');
    await page(`${T}.showProgress({ current: 1, total: 2 })`);
    assert.deepEqual(await page(`const n = document.querySelector('#view-compress .tl-note'); return [n.getAttribute('aria-live'), n.contains(document.activeElement), n.querySelector('[role="progressbar"]').getAttribute('aria-valuenow'), n.querySelector('.tl-progress span').textContent]`), ['off', true, '50', '1 dari 2']);
    await page(`${T}.jobId = null; ${T}.sync()`);
    assert.equal(await page(`return document.querySelector('#view-compress .tl-note').getAttribute('aria-live')`), 'polite');
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
