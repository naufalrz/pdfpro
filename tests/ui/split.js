// Uji layar: dua dokumen, atau dua tempat di satu dokumen, berdampingan di pembaca.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start, ROOT } = require('./app');
const { makePdf, textsOf } = require('./files');
const forms = require(path.join(ROOT, 'src', 'main', 'pdf-forms-engine.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-samping-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const pages = (title, count) => Array.from({ length: count }, (_, i) => [`${title} ${i + 1}`, `Isi halaman ${i + 1} dari ${title}`]);

/** Satu tautan ke halaman kelima di halaman pertama. */
const linked = (_mupdf, doc) => doc.loadPage(0).createLink([72, 300, 300, 330], '#page=5');
/** Halaman terakhirnya merah selama layer "Denah" tampil. */
function layered(_mupdf, doc) {
  const layer = doc.addObject({ Type: 'OCG', Name: '(Denah)' });
  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Properties: { L: layer } }), '/OC /L BDC 1 0 0 rg 0 0 595 842 re f EMC'));
  doc.getTrailer().get('Root').put('OCProperties', { OCGs: [layer], D: { Order: [layer], ON: [layer] } });
}

async function run() {
  const contract = await makePdf(at('kontrak.pdf'), pages('Kontrak', 12), linked);
  const draft = await makePdf(at('naskah.pdf'), pages('Naskah', 8));
  const third = await makePdf(at('ketiga.pdf'), pages('Ketiga', 3));
  const settings = { openTabs: [{ path: contract, page: 0 }, { path: draft, page: 1 }, { path: third, page: 0 }], activeTab: contract, sideTab: { path: draft, page: 4 } };
  const app = await start({ settings });
  const { page, until, menu, type, press, killReader, step, sleep, answers, asked, win, clipboard } = app;

  const R = 'S.reader';
  const main = `${R}.current()`;
  const peek = `${R}.side.peek`;
  const names = () => page(`return [${R}.active?.fileName || null, ${R}.side?.shown ? ${R}.side.tab.fileName : null]`);
  const spots = () => page(`return [${main}.view.current, ${R}.side ? ${peek}.view.current : null]`);
  const drawn = (look, i) => until(`${look}.view.mounted.get(${i})?.baseKey === ${look}.view.baseJob(${i}).key`, `halaman ${i + 1} tergambar`);
  const tabOf = (file) => `${R}.tabs.find((t) => t.filePath === ${q(file)})`;
  const shot = async (name) => process.env.UJI_GAMBAR && fs.writeFileSync(path.join(process.env.UJI_GAMBAR, `${name}.png`), (await win.webContents.capturePage()).toPNG());
  const center = (code) => page(`const r = (${code}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }`);
  const mouse = async (spot, { button = 'left', count = 1 } = {}) => {
    for (const kind of ['mouseMove', 'mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type: kind, ...spot, button, clickCount: count });
    await sleep(120);
  };
  const click = async (code, options) => mouse(await center(code), options);
  const drag = async (from, to) => {
    win.webContents.sendInputEvent({ type: 'mouseMove', ...from });
    win.webContents.sendInputEvent({ type: 'mouseDown', ...from, button: 'left', clickCount: 1 });
    for (const part of [0.3, 0.7, 1]) win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(from.x + (to.x - from.x) * part), y: Math.round(from.y + (to.y - from.y) * part), button: 'left', modifiers: ['leftButtonDown'] });
    win.webContents.sendInputEvent({ type: 'mouseUp', ...to, button: 'left', clickCount: 1 });
    await sleep(150);
  };
  /** Titik layar sebuah tempat di halaman. */
  const spotOn = (look, i, x, y) => page(`const p = ${look}.view.toClient(${i}, ${x}, ${y}); return { x: Math.round(p.x), y: Math.round(p.y) }`);
  const choose = async (label) => {
    await until(`[...document.querySelectorAll('.pop-item')].some((b) => b.querySelector('.pop-label').textContent === ${q(label)})`, `butir "${label}"`);
    await page(`[...document.querySelectorAll('.pop-item')].find((b) => b.querySelector('.pop-label').textContent === ${q(label)}).click()`);
    await sleep(80);
  };
  const labels = () => page(`return [...document.querySelectorAll('.pop-item:not(:disabled) .pop-label')].map((n) => n.textContent)`);
  const toast = () => page(`return document.getElementById('toast-container').innerText.replace(/\\s+/g, ' ')`);
  const quietToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  const inDialog = (label) => page(`[...document.querySelectorAll('.modal.dlg .btn')].find((b) => b.textContent === ${q(label)}).click()`);
  const saved = () => page(`return window.pdfApi.getSettings()`);
  /** Yang terpotong di bilah judul kedua sisi, atau nama file yang tidak mendapat tempat. */
  const heads = () => page(`return [...document.querySelectorAll('.rd-stage .rd-head')].flatMap((head) => {
    const box = head.getBoundingClientRect();
    const cut = [...head.querySelectorAll('button, input, .rd-head-role')].filter((n) => { const r = n.getBoundingClientRect(); return r.width && (r.right > box.right + 0.5 || r.left < box.left - 0.5 || r.bottom > box.bottom + 0.5); });
    return [...cut.map((n) => n.getAttribute('aria-label') || n.textContent), ...(head.querySelector('.rd-head-title').offsetWidth < 60 ? ['nama file'] : [])];
  })`);
  /** Halaman satu dokumen seperti yang dilihat mesinnya. */
  const texts = (tab) => page(`const tab = ${tab}; const out = []; for (let i = 0; i < tab.info.pageCount; i++) out.push((await S.reader.text(tab, i))[0]?.words.map((w) => w.t).join(' ') || '-'); return out`);

  await step('dua sisi dari pemakaian terakhir kembali, di halaman yang tadi dibaca', async () => {
    await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
    await page(`S.switchView('reader')`);
    await until(`${main} && ${R}.side?.begun`, 'kedua sisi');
    await drawn(main, 0);
    await drawn(peek, 4);
    assert.deepEqual(await names(), ['kontrak.pdf', 'naskah.pdf']);
    assert.deepEqual(await spots(), [0, 4]);
    assert.equal(await page(`return ${R}.tabs.filter((t) => t.sessionId).length`), 2, 'tab ketiga belum perlu dibuka');
    assert.equal(await page(`return document.querySelector('.rd-beside .rd-head-name').textContent + '|' + document.querySelector('.rd-beside .rd-page').value`), 'naskah.pdf|5');
    assert.equal(await page(`return document.querySelector('.rd-pane .rd-head-role.main').textContent`), 'Dikerjakan');
    assert.equal(await page(`return [...document.querySelectorAll('.rd-tab')].filter((n) => n.querySelector('.rd-tab-beside')).map((n) => n.title).join()`), draft);
    assert.deepEqual(await heads(), []);
    await shot('samping-1');
  });

  await step('sisi samping punya gulir, perbesaran, halaman, dan tata letak sendiri; kebiasaan di sisi utama tidak berubah', async () => {
    const before = await page(`return [${main}.view.shownZoom, ${main}.view.current, { ...${R}.prefs }]`);
    await click(`document.querySelector('.rd-beside .rd-page')`);
    await type('7');
    await press('Enter');
    assert.deepEqual(await spots(), [0, 6]);
    assert.ok(await page(`return document.activeElement === ${peek}.view.root`), 'fokusnya pindah ke halaman di samping');
    menu('zoom-in');
    menu('layout-two');
    menu('rotate-cw');
    await sleep(200);
    const now = await page(`const { view } = ${peek}; return [view.zoomMode, view.columns, view.rotation]`);
    assert.deepEqual(now, ['custom', 2, 90]);
    menu('layout-continuous');
    menu('rotate-ccw');
    menu('fit-width');
    menu('first-page');
    await sleep(200);
    assert.deepEqual(await spots(), [0, 0]);
    await press('PageDown');
    await press('Right');
    await sleep(150);
    assert.ok((await spots())[1] > 0, 'tombol halaman bekerja di sisi yang sedang dilihat');
    assert.deepEqual(await page(`return [${main}.view.shownZoom, ${main}.view.current, { ...${R}.prefs }]`), before);
    // Fokus kembali ke sisi utama: tombol yang sama sekarang menggulir yang utama.
    await press('F6');
    assert.ok(await page(`return document.activeElement === ${main}.view.root`), 'F6 berpindah sisi');
    const side = (await spots())[1];
    await press('End');
    await sleep(150);
    assert.deepEqual(await spots(), [11, side]);
    await press('Home');
  });

  await step('mencari, menyalin, dan mengikuti tautan di samping tanpa menggeser sisi utama', async () => {
    await page(`await ${R}.openSide(${tabOf(contract)})`); // satu dokumen, dua tempat
    await until(`${R}.side.begun`);
    await drawn(peek, 0);
    await press('F6');
    menu('find-text');
    await until(`document.activeElement.closest('.rd-beside .rd-find')`, 'bilah cari di samping');
    await type('halaman 9');
    await until(`${peek}.find?.matches.length === 1 && ${peek}.view.current === 8`, 'temuan di samping');
    assert.deepEqual([await page(`return Boolean(${main}.find)`), (await spots())[0]], [false, 0]);
    await drawn(peek, 8);
    assert.equal(await page(`return document.querySelectorAll('.rd-beside .dv-marks.found i').length + '|' + document.querySelectorAll('.rd-pane:not(.rd-beside) .dv-marks.found i').length`), '1|0');
    // Kata yang sama lalu dicari di sisi utama; temuan di samping tetap ada.
    await page(`${main}.view.root.focus()`);
    menu('find-text');
    await until(`document.activeElement.closest('.rd-pane:not(.rd-beside) .rd-find') && ${main}.find?.matches.length === 1`, 'bilah cari di sisi utama');
    assert.equal(await page(`return ${peek}.find.matches.length`), 1);
    // Halamannya bergeser: temuan di kedua sisi dihitung lagi, tanpa saling membatalkan.
    const place = await page(`return ${peek}.view.position().y`);
    await page(`await ${R}.change(${main}, 'sessionPages', { op: 'delete', pages: [0] })`);
    await until(`[${main}, ${peek}].every((look) => look.find.matches.length === 1 && look.find.matches[0].pageIndex === 7)`, 'temuan mengikuti halamannya');
    const [index, y] = await page(`return [${peek}.view.current, ${peek}.view.position().y]`);
    assert.ok(index === 7 && Math.abs(y - place) < 0.01, `mencari ulang menggeser tempat membaca di samping: ${index} ${y} ${place}`);
    await page(`await ${R}.undo()`);
    await until(`!${main}.info.dirty && [${main}, ${peek}].every((look) => look.find.matches[0]?.pageIndex === 8)`, 'temuan sesudah diurungkan');
    await press('Escape');
    assert.deepEqual(await page(`return [Boolean(${main}.find), Boolean(${peek}.find), document.querySelectorAll('.dv-marks.found').length, document.querySelector('.rd-find').hidden]`), [false, false, 0, true]);

    await page(`${main}.view.goTo(0); ${peek}.view.goTo(0)`);
    await drawn(peek, 0);
    await drag(await spotOn(peek, 0, 0.121, 0.115), await spotOn(peek, 0, 0.4, 0.115));
    assert.equal(await page(`return ${R}.selectionText(${peek})`), 'Kontrak 1');
    assert.deepEqual(await page(`return [${main}.selection || null, document.querySelector('.rd-quick').hidden]`), [null, true], 'bilah stabilo tidak muncul di samping');
    await page(`document.execCommand('copy')`);
    await until(`/9 karakter disalin/.test(document.getElementById('toast-container').innerText)`, 'kabar disalin');
    assert.equal(await (await clipboard.items[0].getType('text/plain')).text(), 'Kontrak 1');

    await until(`${R}.objectsNow(${peek}, 0)?.links.length === 1`, 'tautan');
    await mouse(await spotOn(peek, 0, 0.3, 0.374));
    assert.deepEqual(await spots(), [0, 4], 'tautan di samping dibuka di samping');
    await press('Left', ['alt']);
    await sleep(100);
    assert.deepEqual(await spots(), [0, 0], 'kembali ke tempat sebelumnya');
    assert.equal(await page(`return ${main}.trail.length`), 0);
  });

  await step('tidak ada perubahan yang mendarat di dokumen yang salah saat sisi samping dipegang', async () => {
    await page(`await ${R}.openSide(${tabOf(draft)}); ${main}.view.goTo(0)`);
    await until(`${R}.side.begun`);
    const note = (contents) => `{ type: 'note', pageIndex: 0, xNorm: 0.6, yNorm: 0.2, wNorm: 0.03, hNorm: 0.02, contents: ${q(contents)} }`;
    await page(`await ${R}.annot.create(${main}, ${note('Jangan hilang')})`);
    const notes = (tab) => page(`return (await ${R}.objects(${tab}, 0)).annotations.map((a) => a.contents)`);
    assert.ok(await page(`return Boolean(${R}.annot.selected())`), 'komentar di sisi utama masih terpilih');
    await page(`${R}.copySelection; ${R}.annot.copySelected(${main}, true)`); // seperti Ctrl+C pada komentar
    await sleep(200);
    await page(`${peek}.view.root.focus()`);
    for (const key of ['Delete', 'Backspace', 'Down']) await press(key);
    await quietToasts();
    await page(`document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: Object.assign(new DataTransfer(), {}), bubbles: true }))`);
    await sleep(200);
    assert.match(await toast(), /Sisi ini hanya untuk dibaca.*Kerjakan yang ini/);
    assert.deepEqual([await notes(main), await notes(tabOf(draft))], [['Jangan hilang'], []]);
    assert.deepEqual(await page(`return ${tabOf(draft)}.info.dirty`), false);

    // Alat gambar yang sedang dipilih tidak menggores sisi samping.
    await quietToasts();
    await page(`${peek}.view.goTo(0); ${R}.setTool('ink')`);
    await drawn(peek, 0);
    await drag(await spotOn(peek, 0, 0.3, 0.3), await spotOn(peek, 0, 0.5, 0.4));
    assert.match(await toast(), /Sisi ini hanya untuk dibaca/);
    assert.deepEqual([(await notes(main)).length, (await notes(tabOf(draft))).length], [1, 0]);
    await press('Escape');
    assert.equal(await page(`return ${R}.tool`), 'ink', 'Escape di samping tidak mengganti alat');
    await page(`${R}.setTool('select')`);

    // Urungkan, simpan, cetak, dan alat selalu memakai yang dikerjakan.
    assert.ok(await page(`return ${R}.dom.beside.contains(document.activeElement)`));
    menu('undo');
    await until(`!${main}.info.dirty`, 'komentar diurungkan di sisi utama');
    assert.deepEqual(await notes(main), []);
    assert.equal(await page(`return S.activeDocument().fileName`), 'kontrak.pdf');
    menu('redo');
    await until(`${main}.info.dirty`, 'diulangi');
  });

  await step('"Kerjakan yang ini" menukar kedua sisi; perubahan dan riwayat urungkan tetap di dokumennya', async () => {
    await page(`${main}.view.goTo(2); ${peek}.view.goTo(5)`);
    await drawn(peek, 5);
    await click(`[...document.querySelectorAll('.rd-beside .rd-head .btn')].find((b) => b.textContent === 'Kerjakan yang ini')`);
    await until(`${R}.active.fileName === 'naskah.pdf' && ${R}.side?.begun`, 'bertukar');
    assert.deepEqual(await names(), ['naskah.pdf', 'kontrak.pdf']);
    assert.deepEqual(await spots(), [5, 2]);
    assert.equal(await page(`return document.querySelector('.rd-tab.active').title`), draft);
    assert.deepEqual(await page(`return [${main}.info.dirty, ${main}.info.canUndo, ${peek}.info.dirty, ${peek}.info.canUndo]`), [false, false, true, true]);
    assert.ok(await page(`return !document.querySelector('.rd-beside .rd-tab-dot').hidden`), 'tanda belum disimpan ikut pindah');
    await page(`await ${R}.change(${main}, 'sessionPages', { op: 'delete', pages: [0] })`);
    menu('undo');
    await until(`!${main}.info.dirty`, 'hanya naskah yang diurungkan');
    assert.equal(await page(`return ${peek}.info.dirty`), true);
    // Klik tab yang tampil di samping juga menukar.
    await click(`document.querySelector('.rd-tab .rd-tab-beside').closest('.rd-tab')`);
    await until(`${R}.active.fileName === 'kontrak.pdf'`, 'bertukar lagi');
    assert.deepEqual([await names(), await spots()], [['kontrak.pdf', 'naskah.pdf'], [2, 5]]);
  });

  await step('dua tempat di satu dokumen: setiap perubahan langsung terlihat, dan tempat membaca ikut halamannya', async () => {
    const book = await makePdf(at('buku.pdf'), pages('Bab', 10));
    const plan = await makePdf(at('denah.pdf'), pages('Denah', 2), layered);
    await page(`${R}.closeSide(); await ${R}.open(${q(book)})`);
    menu('split-view');
    await until(`${R}.side?.begun`, 'terbelah');
    await page(`${peek}.view.goTo(6, { y: 0.4 })`);
    await drawn(peek, 6);
    assert.equal(await page(`return ${peek}.sessionId === ${main}.sessionId && ${R}.tabs.filter((t) => t.filePath === ${q(book)}).length`), 1, 'dokumennya dibuka sekali saja');
    const top = await page(`return ${peek}.view.position().y`);
    /** Warna di kanan tengah sebuah halaman di samping. */
    const inkOf = (i) => page(`const c = ${peek}.view.mounted.get(${i}).base; return [...c.getContext('2d').getImageData(Math.round(c.width * 0.65), Math.round(c.height * 0.4), 1, 1).data.slice(0, 3)]`);
    const edit = (payload) => page(`await ${R}.change(${main}, 'sessionPages', ${q(payload)})`);
    /** Halaman yang sedang tampil di samping, dari teksnya. */
    const seen = async () => {
      await sleep(60);
      const i = await page(`return ${peek}.view.current`);
      await drawn(peek, i);
      return page(`return (await ${R}.text(${peek}, ${i}))[0]?.words.map((w) => w.t).join(' ') || '-'`);
    };
    assert.equal(await seen(), 'Bab 7');
    await edit({ op: 'delete', pages: [0, 1] });
    assert.deepEqual([await seen(), (await spots())[1]], ['Bab 7', 4]);
    assert.ok(Math.abs((await page(`return ${peek}.view.position().y`)) - top) < 0.02, 'geserannya di halaman tidak berubah');
    await edit({ op: 'insertBlank', at: 1 });
    assert.deepEqual([await seen(), (await spots())[1]], ['Bab 7', 5]);
    await edit({ op: 'reorder', order: [5, 0, 1, 2, 3, 4, 6, 7, 8] });
    assert.deepEqual([await seen(), (await spots())[1]], ['Bab 7', 0]);
    await edit({ op: 'delete', pages: [0] });
    assert.equal(await seen(), 'Bab 3', 'halamannya hilang: yang menggantikan tempatnya');
    for (let i = 0; i < 4; i++) {
      menu('undo');
      await sleep(150);
      await page(`await ${R}.settle(${main})`);
    }
    assert.equal(await page(`return ${main}.info.dirty`), false);
    assert.deepEqual(await texts(main), pages('Bab', 10).map(([title]) => title));

    await page(`${peek}.view.goTo(3)`);
    await edit({ op: 'rotate', pages: [3], delta: 90 });
    await drawn(peek, 3);
    assert.deepEqual(await page(`const p = ${peek}.view.pages[3]; return [p.width, p.height, ${peek}.view.current]`), [842, 595, 3]);

    // Komentar dari sisi utama tampil di samping, dan kartunya ikut berubah.
    await page(`${peek}.view.goTo(0)`);
    await drawn(peek, 0);
    const id = await page(`return ${R}.annot.create(${main}, { type: 'rectangle', pageIndex: 0, xNorm: 0.5, yNorm: 0.3, wNorm: 0.3, hNorm: 0.2, interiorColor: '#ff0000', color: '#ff0000', opacity: 1, contents: 'Periksa angka ini' })`);
    await drawn(peek, 0);
    const red = await inkOf(0);
    assert.ok(red[0] > 200 && red[1] < 60, `kotaknya belum tergambar di samping: ${red}`);
    await mouse(await spotOn(peek, 0, 0.65, 0.4));
    await until(`document.querySelector('.rd-beside .ann-card')`, 'kartu komentar');
    assert.match(await page(`return document.querySelector('.rd-beside .ann-card').innerText`), /Periksa angka ini/);
    assert.equal(await page(`return document.querySelectorAll('.rd-beside .ann-card :is(textarea, select, input)').length`), 0, 'kartunya tidak bisa diubah');
    await shot('samping-2');
    await page(`const ann = ${R}.objectsNow(${main}, 0).annotations[0]; await ${R}.annot.update(${main}, ann, { contents: 'Sudah dibetulkan' }, 'Ubah isi komentar')`);
    await until(`/Sudah dibetulkan/.test(document.querySelector('.rd-beside .ann-card')?.innerText)`, 'kartunya ikut berubah');
    await page(`await ${R}.change(${main}, 'sessionAnnotate', { actions: [{ action: 'delete', pageIndex: 0, id: ${q(id)} }] })`);
    await until(`!document.querySelector('.rd-beside .ann-card')`, 'kartunya ikut hilang');

    // Bertukar sisi di dokumen yang sama hanya menukar tempat membacanya.
    await page(`${main}.view.goTo(1); ${peek}.view.goTo(8); await ${R}.swapSides()`);
    assert.deepEqual([await names(), await spots()], [['buku.pdf', 'buku.pdf'], [8, 1]]);
    // Gambar mini yang baru tergulir ke layar dipasang satu bingkai kemudian.
    await until(`document.querySelector('#view-reader .th.now .th-label')?.textContent === '9'`, 'panel Halaman ikut menunjuk halaman yang baru', 3000);
    // Yang dicari di sisi utama ikut pindah, jadi daftar hasil dan kartu komentarnya tidak boleh tertinggal.
    await page(`${R}.openFind('Bab 4'); ${R}.openPanel('results')`);
    await until(`document.querySelectorAll('#view-reader .fr').length === 1 && ${main}.view.current === 3`, 'daftar hasil');
    await page(`${main}.view.root.focus(); await ${R}.annot.create(${main}, { type: 'note', pageIndex: 3, xNorm: 0.6, yNorm: 0.2, wNorm: 0.03, hNorm: 0.02, contents: 'Catatan' }); await ${R}.annot.focus(${main}, ${R}.objectsNow(${main}, 3).annotations[0], { open: true })`);
    await until(`document.querySelector('.ann-card')`, 'kartu komentar');
    const tops = () => page(`return [${main}, ${peek}].map((look) => Math.round(look.view.root.scrollTop / 4))`);
    const crossed = (await tops()).reverse();
    await page(`await ${R}.swapSides()`);
    assert.deepEqual(await page(`return [document.querySelectorAll('#view-reader .fr').length, document.querySelectorAll('.ann-card').length, ${R}.annot.selected()]`), [0, 0, null]);
    assert.deepEqual([await tops(), await page(`return ${peek}.find.query`)], [crossed, 'Bab 4']);
    // Bilah carinya ikut temuannya, jadi sorotan yang tertinggal di samping masih bisa ditutup.
    assert.equal(await page(`return document.querySelector('.rd-beside .rd-find:not([hidden]) input')?.value`), 'Bab 4');
    await page(`await ${R}.swapSides(); ${R}.openPanel('pages'); await ${R}.undo(); ${R}.openFind()`);
    await press('Escape');
    assert.equal(await page(`return Boolean(${main}.find)`), false);
    await page(`${main}.view.goTo(8); ${peek}.view.goTo(1)`);
    await page(`await ${R}.save(${main})`);
    assert.equal((await textsOf(book)).length, 10);
    assert.deepEqual(await spots(), [8, 1], 'menyimpan tidak menggeser tempat membaca');

    // Layer yang disembunyikan di sisi utama juga hilang di samping.
    await page(`${R}.closeSide(); await ${R}.open(${q(plan)}); await ${R}.openSide(${main}, { page: 2 })`);
    await drawn(peek, 2);
    assert.deepEqual(await inkOf(2), [255, 0, 0]);
    await page(`await ${R}.change(${main}, 'sessionLayer', { index: 0, visible: false })`);
    await drawn(peek, 2);
    assert.deepEqual(await inkOf(2), [255, 255, 255]);
    await page(`await ${R}.close(${main})`);
    assert.deepEqual(await names(), ['buku.pdf', null], 'menutup dokumennya menutup kedua sisinya');
  });

  await step('isi formulir terlihat di samping begitu diisi, dan pencarian di kedua sisi tidak saling menghentikan', async () => {
    const plain = await makePdf(at('polos.pdf'), pages('Formulir', 2));
    const made = await forms.fillAndCreateFormFields({ filePath: plain, outputPath: at('isian.pdf'), newFields: [{ kind: 'text', name: 'nama', pageIndex: 0, xNorm: 0.1, yNorm: 0.3, wNorm: 0.4, hNorm: 0.03 }] });
    assert.ok(made.ok, made.error);
    await page(`${R}.closeSide(); await ${R}.open(${q(at('isian.pdf'))}); await ${R}.openSide(${main})`);
    await until(`document.querySelector('.rd-pane:not(.rd-beside) .dv:not([hidden]) input.wg-text')`, 'kolom isian');
    assert.equal(await page(`return document.querySelectorAll('.rd-beside .dv-widgets').length`), 0, 'kolomnya tidak bisa diisi di samping');
    await page(`document.querySelector('.rd-pane:not(.rd-beside) .dv:not([hidden]) input.wg-text').focus()`);
    await type('Budi');
    await press('F6');
    await until(`${R}.objectsNow(${peek}, 0)?.widgets[0].value === 'Budi'`, 'nilai kolom');
    await drawn(peek, 0);
    const spot = await spotOn(peek, 0, 0.3, 0.315);
    win.webContents.sendInputEvent({ type: 'mouseMove', ...spot });
    await until(`document.querySelector('.rd-beside .rd-hint:not([hidden])')?.textContent === 'nama: Budi'`, 'petunjuk isi kolom');
    const found = await page(`const find = (seat) => ${R}.call(${main}, 'sessionSearch', { query: 'Formulir', seat }); return (await Promise.all([find('utama'), find('samping')])).map((r) => r.totalMatches)`);
    assert.deepEqual(found, [4, 4]);
    await page(`await ${R}.save(${main})`);
  });

  await step('batasnya bisa digeser dengan tetikus dan papan ketik, dan diingat', async () => {
    const widths = () => page(`return [...document.querySelectorAll('.rd-stage > .rd-pane')].map((n) => n.offsetWidth)`);
    const [a, b] = await widths();
    assert.ok(Math.abs(a - b) <= 2, `awalnya sama besar: ${a} ${b}`);
    await page(`document.querySelector('.rd-divide').focus()`);
    assert.equal(await page(`return getComputedStyle(document.querySelector('.rd-divide')).outlineStyle`), 'solid');
    const spotsBefore = await spots();
    await press('Right', ['shift']);
    const [c] = await widths();
    assert.ok(c > a + 40, `${a} → ${c}`);
    assert.deepEqual(await spots(), spotsBefore, 'panah di batas tidak ikut menggulir');
    const from = await center(`document.querySelector('.rd-divide')`);
    await drag(from, { x: from.x - 5000, y: from.y });
    const [least] = await widths();
    assert.equal(least, 250, 'tidak bisa lebih kecil dari yang enak dibaca');
    assert.deepEqual(await heads(), []);
    assert.deepEqual(await page(`const n = document.querySelector('.rd-divide'); return [n.getAttribute('aria-valuenow') === n.getAttribute('aria-valuemin'), n.getAttribute('aria-orientation')]`), [true, 'vertical']);
    await sleep(500);
    const ratio = (await saved()).reader.splitRatio;
    assert.ok(ratio > 0.1 && ratio < 0.4, `${ratio}`);
    await press('Enter');
    assert.ok(Math.abs((await widths())[0] - a) <= 2);
  });

  await step('jatah gambar dipakai bersama: tidak pernah lebih dari dua halaman digambar sekaligus', async () => {
    const most = await page(`
      const views = [${main}.view, ${peek}.view];
      let now = 0, most = 0;
      const renders = views.map((v) => v.render);
      views.forEach((v, i) => (v.render = async (request) => { most = Math.max(most, ++now); try { return await renders[i](request); } finally { now--; } }));
      for (const v of views) v.setZoom(1.7);
      await new Promise((done) => setTimeout(done, 1500));
      views.forEach((v, i) => { v.render = renders[i]; v.setZoomMode('width'); });
      return most`);
    assert.equal(most, 2);
    // Sisi samping berhenti tampil selagi memegang seluruh jatah: yang utama tetap mendapat gilirannya begitu jatahnya lepas.
    await page(`
      const [first, second] = [${main}.view, ${peek}.view];
      const { render } = second;
      let free;
      const held = new Promise((done) => (free = done));
      second.render = async (request) => (await held, render(request));
      second.setLayout({ columns: 2 });
      second.setZoom(0.4);
      await new Promise((done) => setTimeout(done, 400));
      if (second.inFlight !== 2) throw new Error('jatahnya belum penuh: ' + second.inFlight);
      first.setZoom(1.3);
      await new Promise((done) => setTimeout(done, 400));
      second.deactivate();
      free();
      second.render = render`);
    await drawn(main, 0);
    await page(`${peek}.view.activate(); ${peek}.view.setLayout({ columns: 1 }); for (const look of [${main}, ${peek}]) look.view.setZoomMode('width')`);
    await drawn(peek, 0);
  });

  await step('menutup: sisi samping, sisi utama, dan tab yang belum disimpan', async () => {
    await page(`${R}.closeSide(); await ${R}.activate(${tabOf(contract)}); await ${R}.openSide(${tabOf(draft)}); ${peek}.view.goTo(3)`);
    await until(`${R}.side.begun`);
    // Tab di samping punya perubahan: ditanyakan tanpa menukar sisi.
    await page(`await ${R}.change(${tabOf(draft)}, 'sessionPages', { op: 'delete', pages: [7] })`);
    await page(`${peek}.view.root.focus(); void ${R}.close(${tabOf(draft)})`);
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan');
    assert.deepEqual(await names(), ['kontrak.pdf', 'naskah.pdf']);
    assert.match(await page(`return document.querySelector('.modal.dlg').innerText`), /naskah\.pdf/);
    await inDialog('Batal');
    await sleep(100);
    assert.deepEqual([await names(), await page(`return ${peek}.info.dirty`)], [['kontrak.pdf', 'naskah.pdf'], true]);
    await page(`void ${R}.close(${tabOf(draft)})`);
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan');
    await inDialog('Simpan');
    await until(`!${R}.side`, 'sisinya ikut tertutup');
    assert.deepEqual([(await textsOf(draft)).length, (await textsOf(contract)).length, await page(`return ${main}.info.dirty`)], [7, 12, true], 'yang disimpan hanya dokumen yang ditutup');
    await until(`document.activeElement === ${main}.view.root`, 'fokus kembali ke dokumen yang tinggal');
    assert.deepEqual(await page(`return [${R}.active.fileName, document.querySelector('.rd-beside').hidden, document.querySelector('.rd-pane > .rd-head').hidden]`), ['kontrak.pdf', true, true]);

    // Menutup tab utama: yang di samping menjadi satu-satunya, di halaman yang tadi dibaca.
    await page(`await ${R}.openSide(${tabOf(third)})`);
    await until(`${R}.side.begun`);
    await page(`${peek}.view.goTo(2)`);
    await page(`void ${R}.close(${R}.active)`);
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan');
    await inDialog('Jangan Simpan');
    await until(`${main}?.fileName === 'ketiga.pdf'`, 'yang di samping menjadi utama');
    assert.deepEqual([await names(), await page(`return ${main}.view.current`)], [['ketiga.pdf', null], 2]);

    // Tombol tutup di sisi utama: tabnya tetap ada.
    await page(`await ${R}.openSide(${tabOf(at('buku.pdf'))})`);
    await until(`${R}.side.begun`);
    await click(`document.querySelector('.rd-pane:not(.rd-beside) > .rd-head > .tb')`);
    await until(`${main}?.fileName === 'buku.pdf' && !${R}.side`, 'tinggal buku');
    assert.ok(await page(`return Boolean(${tabOf(third)})`));
  });

  await step('menu klik kanan tab, menu tata letak, dan Ctrl+\\', async () => {
    await click(`document.querySelector('.rd-tab.active')`, { button: 'right' });
    assert.ok((await labels()).includes('Belah Dokumen Ini'));
    await press('Escape');
    await click(`[...document.querySelectorAll('.rd-tab')].find((n) => n.title === ${q(third)})`, { button: 'right' });
    await choose('Buka di Samping');
    await until(`${R}.side?.begun`);
    assert.deepEqual(await names(), ['buku.pdf', 'ketiga.pdf']);
    await page(`document.querySelector('.rd-bar [aria-label="Tata letak halaman"]').click()`);
    await choose('Tutup Tampilan Samping');
    assert.deepEqual(await names(), ['buku.pdf', null]);
    menu('split-view');
    await until(`${R}.side?.begun`);
    assert.deepEqual(await names(), ['buku.pdf', 'buku.pdf']);
    menu('split-view');
    assert.deepEqual(await names(), ['buku.pdf', null]);

    // Dibuka lagi padahal sudah tampil di samping: tidak menjadi dua, dan membukanya sebagai dokumen utama menukar sisinya.
    await page(`await ${R}.openSide(${tabOf(third)}); ${main}.view.root.focus(); await ${R}.openSide(${tabOf(third)})`);
    assert.deepEqual(await page(`return [${R}.dom.beside.querySelectorAll('.dv').length, document.activeElement === ${peek}.view.root]`), [1, true]);
    await page(`await ${R}.open(${q(third)})`);
    assert.deepEqual([await names(), await page(`return ${R}.tabs.filter((t) => t.filePath === ${q(third)}).length`)], [['ketiga.pdf', 'buku.pdf'], 1]);
    await page(`await ${R}.swapSides(); ${R}.closeSide()`);
  });

  await step('dengan sisi samping dipegang: simpan, cetak, daftar isi, file yang dijatuhkan, dan tutup, dibuktikan dari isi filenya', async () => {
    const letter = await makePdf(at('surat.pdf'), pages('Surat', 3));
    const annex = await makePdf(at('lampiran.pdf'), pages('Lampiran', 3));
    const dropped = await makePdf(at('jatuh.pdf'), pages('Jatuh', 1));
    const untouched = fs.readFileSync(annex);
    const drop = (tab, index) => page(`await ${R}.change(${tab}, 'sessionPages', { op: 'delete', pages: [${index}] })`);
    /** Klik halaman di samping seperti pembacanya, lalu pastikan fokusnya memang di sana. */
    const holdSide = async () => {
      await quietToasts();
      await page(`${peek}.view.goTo(0)`);
      await mouse(await spotOn(peek, 0, 0.7, 0.7));
      assert.ok(await page(`return document.activeElement === ${peek}.view.root`), 'fokusnya di sisi samping');
    };
    await page(`await ${R}.open(${q(letter)}); await ${R}.open(${q(annex)}, { activate: false }); await ${R}.openSide(${tabOf(annex)})`);
    await until(`${R}.side.begun`);
    await drop(main, 0);
    await drop(tabOf(annex), 2);

    await holdSide();
    menu('save-pdf');
    await until(`!${main}.info.dirty`, 'tersimpan');
    assert.match(await toast(), /"surat\.pdf" tersimpan/);
    assert.deepEqual(await textsOf(letter), pages('Surat', 3).slice(1).map((lines) => lines.join(' ')));
    assert.ok(fs.readFileSync(annex).equals(untouched) && (await page(`return ${peek}.info.dirty`)), 'yang di samping ikut tersimpan');
    // Tidak ada lagi yang perlu disimpan: pesannya menyebut dokumennya, karena yang di samping masih punya perubahan.
    for (const [action, said] of [['save-pdf', /Tidak ada perubahan baru di "surat\.pdf" untuk disimpan/], ['redo', /Tidak ada yang bisa diulangi di "surat\.pdf"/]]) {
      await holdSide();
      menu(action);
      await sleep(300);
      assert.match(await toast(), said);
    }
    assert.ok(fs.readFileSync(annex).equals(untouched) && (await page(`return ${peek}.info.dirty`)));

    await page(`window.realPrint = S.openPrintDialog; S.openPrintDialog = (job) => (window.printJob = job)`);
    await holdSide();
    menu('print-pdf');
    await until(`window.printJob`, 'dialog cetak');
    assert.deepEqual(await page(`S.openPrintDialog = window.realPrint; return [window.printJob.filePath, window.printJob.sessionId === ${main}.sessionId]`), [letter, true]);

    // Perintah untuk "halaman ini" tidak diam-diam memakai halaman di sebelahnya.
    for (const action of ['add-bookmark', 'read-qr', 'read-aloud']) {
      await holdSide();
      menu(action);
      await sleep(300);
      assert.match(await toast(), /sisi.*tekan "Kerjakan yang ini" dulu/i, action);
    }
    assert.deepEqual(await page(`return [${main}.info.outline.length, ${peek}.info.outline.length, ${main}.info.dirty, document.querySelectorAll('.modal.dlg, .speech-bar').length]`), [0, 0, false, 0]);

    // File yang dijatuhkan di atas sisi samping dibuka sebagai tab baru; yang di samping tetap.
    const spot = await spotOn(peek, 0, 0.5, 0.5);
    for (const kind of ['dragEnter', 'dragOver', 'drop']) await win.webContents.debugger.sendCommand('Input.dispatchDragEvent', { type: kind, ...spot, data: { items: [], files: [dropped], dragOperationsMask: 1 } });
    await until(`${main}?.fileName === 'jatuh.pdf'`, 'yang dijatuhkan');
    assert.deepEqual(await names(), ['jatuh.pdf', 'lampiran.pdf']);
    await page(`await ${R}.activate(${tabOf(letter)}); await ${R}.close(${tabOf(dropped)})`);
    assert.deepEqual(await names(), ['surat.pdf', 'lampiran.pdf']);

    const kept = fs.readFileSync(letter);
    await drop(main, 0);
    await holdSide();
    menu('close-tab');
    await until(`document.querySelector('.modal.dlg')`, 'pertanyaan');
    assert.match(await page(`return document.querySelector('.modal.dlg').innerText`), /surat\.pdf/);
    await inDialog('Jangan Simpan');
    await until(`${main}?.fileName === 'lampiran.pdf' && !${R}.side`, 'yang di samping menjadi utama');
    assert.ok(fs.readFileSync(letter).equals(kept) && fs.readFileSync(annex).equals(untouched));
    assert.deepEqual(await page(`return [${main}.info.dirty, ${main}.info.pageCount]`), [true, 2], 'perubahan di samping tidak ikut hilang');
    await page(`await ${R}.undo(); await ${R}.close(${main}); await ${R}.activate(${tabOf(at('buku.pdf'))})`);
  });

  await step('klik ganda pada "Kerjakan yang ini" menukar satu kali saja', async () => {
    await page(`await ${R}.openSide(${tabOf(third)})`);
    await until(`${R}.side.begun`);
    const button = await center(`document.querySelector('.rd-beside .rd-head .btn')`);
    await mouse(button);
    await mouse(button, { count: 2 });
    await sleep(300);
    assert.deepEqual(await names(), ['ketiga.pdf', 'buku.pdf']);
    await page(`await ${R}.swapSides(); ${R}.closeSide()`);
  });

  await step('dokumen berpassword di samping ditanyakan di sana', async () => {
    const locked = await makePdf(at('kunci.pdf'), pages('Rahasia', 3), null, 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
    await page(`await ${R}.open(${q(locked)}, { activate: false }); void ${R}.openSide(${tabOf(locked)})`);
    await until(`document.activeElement?.matches('.rd-beside .rd-card input')`, 'kolom password di samping');
    assert.equal(await page(`return ${R}.active.fileName`), 'buku.pdf');
    await shot('samping-3');
    await type('salah');
    await press('Enter');
    await until(`document.querySelector('.rd-beside .field-error') && document.activeElement?.matches('.rd-beside .rd-card input')`, 'password salah');
    await type('buka');
    await press('Enter');
    await until(`${R}.side?.begun`, 'terbuka');
    await drawn(peek, 0);
    assert.ok(await page(`return document.activeElement === ${peek}.view.root`), 'fokusnya tetap di samping');
    assert.deepEqual(await names(), ['buku.pdf', 'kunci.pdf']);

    // Yang utama menunggu passwordnya: sisi samping tetap bisa ditutup dan dibuka lagi.
    await page(`await ${R}.close(${tabOf(locked)}); await ${R}.openSide(${main}); await ${R}.open(${q(locked)})`);
    await until(`document.querySelector('.rd-pane:not(.rd-beside) .rd-card input')`, 'kolom password di sisi utama');
    assert.deepEqual(await names(), ['kunci.pdf', 'buku.pdf']);
    menu('split-view');
    assert.deepEqual(await names(), ['kunci.pdf', null]);
    await page(`await ${R}.close(${R}.active); await ${R}.activate(${tabOf(at('buku.pdf'))})`);
  });

  await step('mesin yang mati memulihkan kedua sisi beserta perubahannya', async () => {
    await page(`await ${R}.openSide(${main})`);
    await page(`await ${R}.change(${main}, 'sessionPages', { op: 'delete', pages: [0] }); ${main}.view.goTo(1); ${peek}.view.goTo(5)`);
    const recovery = path.join(electron.app.getPath('userData'), 'recovery');
    for (let i = 0; i < 60 && !(fs.existsSync(recovery) && fs.readdirSync(recovery).some((name) => name.endsWith('.json'))); i++) await sleep(100);
    await killReader();
    await page(`${peek}.view.goTo(6); ${peek}.view.setZoom(0.9)`); // yang pertama merasakan mesinnya mati adalah sisi samping
    await until(`/1 perubahan di "buku\\.pdf" dipulihkan/.test(document.getElementById('toast-container').innerText)`, 'kabar pemulihan', 30000);
    await drawn(main, 1);
    await drawn(peek, 6);
    assert.deepEqual([await names(), await spots()], [['buku.pdf', 'buku.pdf'], [1, 6]]);
    assert.equal(await page(`return ${main}.info.dirty && ${peek}.info.pageCount`), 9);
    menu('undo');
    await until(`${peek}.view.pages.length === 10 && ${peek}.view.current === 7`, 'urungan sampai di kedua sisi');
  });

  await step('presentasi memakai dokumen yang dikerjakan, dan halaman gelap berlaku di kedua sisi', async () => {
    await page(`await ${R}.openSide(${tabOf(third)}); ${peek}.view.root.focus()`);
    await page(`void ${R}.present()`);
    await until(`/^2 \\//.test(document.querySelector('.present-count')?.textContent || '')`, 'presentasi');
    menu('split-view');
    await press('F6');
    await press('Right');
    await press('Escape');
    await until(`!document.querySelector('.present') && ${main}.view.current === 2`, 'selesai');
    assert.deepEqual(await names(), ['buku.pdf', 'ketiga.pdf']);
    menu('toggle-night-page');
    await until(`getComputedStyle(${peek}.view.root.querySelector('.dv-base')).filter.includes('invert')`, 'gelap');
    menu('toggle-night-page');
  });

  await step('di jendela yang terlalu sempit sisinya bertumpuk, disembunyikan, atau ditolak dengan penjelasan', async () => {
    const way = () => page(`return ${R}.side?.shown ? ${R}.side.way : null`);
    await page(`${R}.togglePanel(true)`);
    win.setSize(960, 880);
    await until(`innerWidth <= 960`, 'jendela sempit');
    await sleep(400);
    await page(`await window.pdfApi.setSettings({ uiScale: 1.5 })`);
    await until(`innerWidth <= 640`, 'tampilan 150%');
    await until(`${R}.side.way === 'column'`, 'bertumpuk');
    await sleep(200);
    await shot('samping-4');
    const boxes = await page(`return [...document.querySelectorAll('.rd-stage > .rd-pane')].map((n) => n.offsetHeight)`);
    assert.ok(Math.min(...boxes) >= 180, `${boxes}`);
    assert.deepEqual(await heads(), []);
    win.setSize(960, 660);
    await until(`${R}.side.shown === false`, 'disembunyikan');
    await until(`/"ketiga\\.pdf" di samping disembunyikan/.test(document.querySelector('.rd-notices').innerText)`, 'penjelasan');
    assert.equal(await page(`return ${peek}.view.mounted.size`), 0, 'gambarnya dilepas');
    await shot('samping-5');
    await page(`${R}.closeSide()`);
    await quietToasts();
    menu('split-view');
    await until(`/Tempatnya tidak cukup untuk dua sisi\\. Tutup panel samping/.test(document.getElementById('toast-container').innerText)`, 'penolakan');
    assert.equal(await way(), null);
    await page(`document.querySelector('#toast-container .btn').click()`);
    await until(`${R}.side?.shown && ${R}.side.way === 'row'`, 'muat setelah panelnya ditutup');
    await sleep(200);
    await shot('samping-6');
    assert.deepEqual(await heads(), []);
    win.setSize(1320, 880);
    await page(`await window.pdfApi.setSettings({ uiScale: 1 }); ${R}.togglePanel(true)`);
    await until(`innerWidth > 1200 && ${R}.side.shown`, 'kembali lebar');
  });

  await step('yang tampil di samping dicatat untuk pemakaian berikutnya, dan tab lama tidak kehilangan halamannya', async () => {
    await page(`await ${R}.openSide(${tabOf(third)}); ${peek}.view.goTo(1); ${main}.view.goTo(4)`);
    await until(`${R}.side.begun`);
    await page(`${R}.saveReading()`);
    await sleep(300);
    let now = await saved();
    assert.deepEqual(now.sideTab, { path: third, page: 1 });
    assert.equal(now.activeTab, at('buku.pdf'));
    assert.equal(now.openTabs.find((t) => t.path === third).page, 1);
    await page(`${R}.closeSide(); ${R}.saveReading()`);
    await sleep(300);
    now = await saved();
    assert.equal(now.sideTab, null);
    assert.equal(now.openTabs.find((t) => t.path === third).page, 1, 'tempat membaca di samping diteruskan ke tabnya');
    assert.deepEqual([asked.length, answers.message.length], [0, 0]);
  });

  await step('dua tempat di satu dokumen juga kembali saat aplikasi dibuka lagi', async () => {
    await page(`await ${R}.openSide(${main}, { page: 8 }); ${main}.view.goTo(2); ${R}.saveReading()`);
    await sleep(500);
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await until(`window.pdfStudio?.TOOLS && document.querySelector('#view-home.active')`, 'jendela dimuat ulang');
    await page(`S.switchView('reader')`);
    await until(`${main} && ${R}.side?.begun`, 'kedua sisi');
    await drawn(peek, 8);
    assert.deepEqual([await names(), await spots()], [['buku.pdf', 'buku.pdf'], [2, 8]]);
    assert.equal(await page(`return ${R}.tabs.filter((t) => t.sessionId).length`), 1);
  });

  await step('sisi samping juga kembali bila dokumen utamanya masih menunggu password', async () => {
    await page(`void ${R}.open(${q(at('kunci.pdf'))})`);
    await until(`document.activeElement?.matches('.rd-pane:not(.rd-beside) .rd-card input')`, 'kolom password');
    await type('buka');
    await press('Enter');
    await until(`${main}?.fileName === 'kunci.pdf'`, 'terbuka');
    await page(`await ${R}.openSide(${tabOf(third)}, { page: 1 }); ${R}.saveReading()`);
    await sleep(500);
    win.webContents.reload();
    await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    await until(`window.pdfStudio?.TOOLS && document.querySelector('#view-home.active')`, 'jendela dimuat ulang');
    await page(`S.switchView('reader')`);
    await until(`${R}.side?.begun`, 'sisi samping');
    assert.deepEqual(await names(), ['kunci.pdf', 'ketiga.pdf']);
    assert.ok(await page(`return document.activeElement.matches('.rd-pane:not(.rd-beside) .rd-card input')`), 'passwordnya tinggal diketik');
    await type('buka');
    await press('Enter');
    await until(`${main}?.fileName === 'kunci.pdf'`, 'terbuka');
    assert.deepEqual([await names(), (await spots())[1], (await saved()).sideTab.path], [['kunci.pdf', 'ketiga.pdf'], 1, third]);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
