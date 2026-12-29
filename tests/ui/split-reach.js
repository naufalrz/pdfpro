// Uji layar: sisi samping dengan pembaca layar, papan ketik, dan jari. Yang di sana hanya dibaca, jadi tidak ada yang boleh
// mengubah dokumen atau sampai ke sisi utama.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('./app');
const { makePdf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-raih-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a}, seharusnya sekitar ${b}`);

/** Halaman pertama: tautan ke halaman 6, tautan web, dan kolom "nama" berisi Budi. */
function furnish(_mupdf, doc) {
  const first = doc.loadPage(0);
  first.createLink([70, 120, 250, 150], '#page=6');
  first.createLink([70, 160, 250, 190], 'https://example.com/panduan');
  const page = doc.findPage(0);
  const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString('nama'), V: doc.newString('Budi'), Rect: [72, 480, 320, 510], F: 4, P: page });
  const annots = page.get('Annots');
  annots.push(field);
  doc.getTrailer().get('Root').resolve().put('AcroForm', { Fields: [field], DA: doc.newString('/Helv 11 Tf 0 g') });
}
const pages = (title, count) => Array.from({ length: count }, (_, i) => [`${title} ${i + 1}`, 'Lihat halaman enam', 'Situs contoh']);

async function run() {
  const main = await makePdf(at('utama.pdf'), pages('Utama', 12));
  const book = await makePdf(at('buku.pdf'), pages('Buku', 12), furnish);
  const app = await start();
  const { page, until, step, sleep, press, win, asked, menu } = app;
  const R = 'S.reader';
  const here = `${R}.current()`;
  const peek = `${R}.side.peek`;
  const tabOf = (file) => `${R}.tabs.find((t) => t.filePath === ${q(file)})`;
  const ask = (method, params) => win.webContents.debugger.sendCommand(method, params);
  const spots = () => page(`return [${here}.view.current, ${peek}.view.current]`);
  const drawn = (look, i) => until(`${look}.view.mounted.get(${i})?.baseKey === ${look}.view.baseJob(${i}).key`, `halaman ${i + 1} tergambar`);
  const hints = () => page(`return [${R}.dom.hint, document.querySelector('.rd-beside .rd-hint')].map((n) => (n.hidden ? null : n.textContent))`);
  const beside = '.rd-beside .dv-page';
  /** Yang diucapkan sejak pemanggilan terakhir. */
  const heard = () => page('return window.heard.splice(0)');
  const toast = () => page(`return document.getElementById('toast-container').innerText.replace(/\\s+/g, ' ')`);
  const quietToasts = () => page(`document.getElementById('toast-container').replaceChildren()`);
  const focused = () => page(`const n = document.activeElement; return { name: n.getAttribute('aria-label'), page: n.closest('.dv-page')?.dataset.page ?? null, beside: Boolean(n.closest('.rd-beside')), root: n === ${peek}.view.root }`);

  /** Pohon aksesibilitas di bawah sebuah elemen, seperti yang diterima Narrator: [peran, nama atau isi]. */
  async function tree(inside) {
    const { result } = await ask('Runtime.evaluate', { expression: `document.querySelector(${q(inside)})` });
    const { node } = await ask('DOM.describeNode', { objectId: result.objectId });
    const { nodes } = await ask('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const out = [];
    const walk = (n) => {
      if (!n || n.role?.value === 'InlineTextBox') return '';
      const item = { role: n.role?.value, name: n.name?.value || '' };
      if (!n.ignored) out.push(item);
      const below = (n.childIds || []).map((id) => walk(byId.get(id))).join('');
      return (item.text = item.role === 'StaticText' ? item.name : below);
    };
    walk(nodes.find((n) => n.backendDOMNodeId === node.backendNodeId));
    return out;
  }

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  await ask('Accessibility.enable');
  await ask('DOM.enable');
  await page(`window.heard = []; new MutationObserver((list) => { for (const { target } of list) if (target.textContent) window.heard.push(target.textContent); }).observe(document.querySelector('.sr[aria-live]'), { childList: true })`);
  await page(`await ${R}.open(${q(main)}); await ${R}.open(${q(book)}, { activate: false }); await ${R}.openSide(${tabOf(book)})`);
  await until(`${R}.side?.begun`, 'kedua sisi');
  await drawn(peek, 0);

  // ---- Pembaca layar dan papan ketik ----
  await step('halaman di samping terbaca seperti di sisi utama: nomornya, teksnya, dan tautannya', async () => {
    await until(`document.querySelectorAll('${beside}[data-page="0"] .dv-link').length === 2`, 'tautan di samping');
    const parts = (await tree(`${beside}[data-page="0"]`)).filter((n) => ['region', 'paragraph', 'link'].includes(n.role));
    assert.deepEqual(parts.map((n) => [n.role, n.role === 'paragraph' ? n.text.trim() : n.name]), [
      ['region', 'Halaman 1 dari 12'],
      ['paragraph', 'Buku 1'],
      ['paragraph', 'Lihat halaman enam'],
      ['link', 'Lihat halaman enam, ke halaman 6'],
      ['paragraph', 'Situs contoh'],
      ['link', 'Situs contoh, ke https://example.com/panduan'],
    ]);
    const [root] = await tree('.rd-beside .dv');
    assert.deepEqual([root.role, root.name], ['document', 'Isi buku.pdf, di samping dan hanya dibaca']);
  });

  await step('Tab dan Enter pada tautan di samping: petunjuk, halaman tujuan, dan fokusnya tetap di sisi itu', async () => {
    await page(`${peek}.view.root.focus()`);
    await press('Tab');
    assert.deepEqual(await focused(), { name: 'Lihat halaman enam, ke halaman 6', page: '0', beside: true, root: false });
    assert.equal(await page(`const s = getComputedStyle(document.activeElement); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2`), true, 'tanpa garis fokus');
    assert.deepEqual(await hints(), [null, 'Ke halaman 6']);
    await sleep(1200); // nomor halaman baru diucapkan 0,7 detik sesudah tempatnya berubah
    await heard();
    await press('Enter');
    await until(`${peek}.view.current === 5`, 'halaman 6 di samping');
    assert.deepEqual(await focused(), { name: 'Halaman 6 dari 12', page: '5', beside: true, root: false });
    assert.deepEqual([await spots(), await page(`return [${here}.trail.length, ${peek}.trail.length]`), await hints()], [[0, 5], [0, 1], [null, null]]);
    await sleep(1200);
    assert.deepEqual(await heard(), [], 'halaman yang sudah memegang fokus diucapkan lagi');
    // Digulir jauh sampai halamannya dilepas: papan ketik tetap di sisi samping.
    await page(`${peek}.view.goTo(11)`);
    await until(`!${peek}.view.mounted.has(5)`, 'halaman 6 dilepas');
    assert.equal((await focused()).root, true);
    await press('Left', ['alt']);
    assert.deepEqual(await spots(), [0, 0], 'kembali di samping');

    const before = asked.length;
    await until(`document.querySelectorAll('${beside}[data-page="0"] .dv-link').length === 2`, 'tautan di samping');
    await page(`document.querySelectorAll('${beside}[data-page="0"] .dv-link')[1].focus()`);
    await press('Enter');
    for (let i = 0; i < 40 && asked.length === before; i++) await sleep(50);
    assert.match(JSON.stringify(asked.at(-1)), /example\.com\/panduan/, 'alamat web ditanyakan dulu');
  });

  await step('nomor halaman hanya diucapkan untuk sisi yang sedang dilihat, dan satu kali walau dokumennya ada di kedua sisi', async () => {
    await page(`await ${R}.activate(${tabOf(book)}); await ${R}.openSide(${here}); ${here}.view.goTo(0); ${peek}.view.goTo(0)`);
    await until(`${R}.side.begun && ${R}.side.tab === ${R}.active`, 'satu dokumen di dua sisi');
    await sleep(1200);
    await page(`${peek}.view.root.focus()`);
    await sleep(1000);
    await heard();
    await page(`${peek}.view.goTo(3)`);
    await sleep(1200);
    assert.deepEqual(await heard(), ['Halaman 4 dari 12']);
    await page(`${here}.view.goTo(7)`); // sisi yang tidak sedang dilihat
    await sleep(1200);
    assert.deepEqual(await heard(), []);
    await page(`${here}.view.goTo(1); ${peek}.view.goTo(4)`);
    await sleep(1200);
    assert.deepEqual(await heard(), ['Halaman 5 dari 12']);
    await press('F6');
    await sleep(1200);
    assert.deepEqual(await heard(), ['Halaman 2 dari 12'], 'tempat di sisi yang baru dipegang');
    await press('F6');
    await sleep(1200);
    assert.deepEqual(await heard(), ['Halaman 5 dari 12']);
    await press('F6');
    await sleep(1000);
    await heard();
  });

  await step('menghapus halaman memberi nomor baru di kedua sisi, juga pada nama tautannya', async () => {
    await page(`${here}.view.goTo(0); ${peek}.view.goTo(0)`);
    const both = (label, link) => until(`[...document.querySelectorAll('.rd-stage .dv:not([hidden]) .dv-page[data-page="0"]')].filter((n) => n.getAttribute('aria-label') === ${q(label)} && n.querySelector('.dv-link')?.getAttribute('aria-label') === ${q(link)}).length === 2`, `${label}, ${link}`, 6000);
    await both('Halaman 1 dari 12', 'Lihat halaman enam, ke halaman 6');
    await page(`await ${R}.change(${here}, 'sessionPages', { op: 'delete', pages: [2] })`);
    await both('Halaman 1 dari 11', 'Lihat halaman enam, ke halaman 5');
    await page(`await ${R}.undo()`);
    await both('Halaman 1 dari 12', 'Lihat halaman enam, ke halaman 6');
  });

  await step('F3 dari kolom formulir meninggalkan halamannya tanpa menghilangkan fokus, dan diam selama Atur Halaman terbuka', async () => {
    const field = `${here}.view.root.querySelector('.dv-widgets input')`;
    const findAt = () => page(`return ${here}.find.at`);
    await page(`${here}.view.goTo(0); ${here}.view.root.focus(); ${R}.openFind()`);
    await until(`document.activeElement?.matches('.rd-find input')`, 'kolom cari');
    await app.type('Buku');
    await until(`${here}.find?.matches.length === 12 && ${field}`, 'temuan');
    await page(`${field}.focus()`);
    for (let i = 0; i < 6; i++) await press('F3');
    await until(`${here}.view.current === 6 && !${here}.view.mounted.has(0)`, 'halaman formulirnya dilepas');
    assert.equal(await page(`return document.activeElement === ${here}.view.root`), true, 'fokusnya hilang bersama kolomnya');

    const before = await findAt();
    await page(`${R}.organize(true)`);
    await press('F3');
    await sleep(200);
    assert.equal(await findAt(), before, 'temuannya bergeser di balik Atur Halaman');
    await page(`${R}.organize(false); document.querySelector('.rd-find input').focus()`);
    await press('Escape');
  });

  // ---- Jari ----
  const send =(type, points = []) => ask('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y, id], i) => ({ x, y, id: id ?? i })) });
  const down = (...points) => send('touchStart', points);
  const lift = (...points) => send('touchEnd', points);
  const to = async (...points) => {
    await send('touchMove', points);
    await sleep(16);
  };
  const slide = async (from, dest, steps = 10) => {
    for (let i = 1; i <= steps; i++) await to(from.map((v, k) => v + ((dest[k] - v) * i) / steps));
  };
  const swipe = async (from, dest) => {
    await down(from);
    await slide(from, dest);
    await lift();
  };
  const tap = async (point) => {
    await down(point);
    await sleep(40);
    await lift();
    await sleep(80);
  };
  const spot = (look, x, y, i = 0) => page(`const p = ${look}.view.toClient(${i}, ${x}, ${y}); return [Math.round(p.x), Math.round(p.y)]`);
  const tops = () => page(`return [${here}, ${peek}].map((look) => Math.round(look.view.root.scrollTop))`);
  const still = async () => {
    for (let last = '', now = q(await tops()); now !== last; now = q(await tops())) {
      last = now;
      await sleep(120);
    }
    return tops();
  };
  const home = async () => {
    await page(`for (const look of [${here}, ${peek}]) { look.view.setZoomMode('width'); look.view.goTo(0); ${R}.clearSelection(look); } S.ui.closeMenu(); document.activeElement.blur()`);
    await sleep(350);
    return tops();
  };
  const marks = `{ type: 'rectangle', pageIndex: 0, xNorm: 0.5, yNorm: 0.25, wNorm: 0.3, hNorm: 0.12, color: '#ff0000', interiorColor: '#ffff00', borderWidth: 2, contents: 'Periksa' }`;
  const state = () => page(`const tab = ${here}; return JSON.stringify([tab.info.revision, tab.info.dirty, (await ${R}.objects(tab, 0)).annotations.map((a) => [a.xNorm, a.yNorm, a.wNorm, a.hNorm]), Boolean(tab.selection), ${R}.annot.selected()?.id || null])`);

  await step('satu jari menggulir sisi samping, juga selama alat gambar dipilih atau sebuah komentar terpilih di sisi utama', async () => {
    await page(`await ${R}.annot.create(${here}, ${marks})`);
    await until(`${R}.annot.selected()`, 'komentar terpilih di sisi utama');
    const before = await state();
    for (const tool of ['select', 'hand', 'ink', 'highlight', 'qr']) {
      await page(`${R}.setTool(${q(tool)})`);
      if (tool === 'select') await page(`${R}.annot.select(${here}, ${R}.objectsNow(${here}, 0).annotations[0])`);
      const [left, right] = await home();
      await quietToasts();
      const from = await spot(peek, 0.6, 0.31); // di atas kotak yang terpilih di sebelah
      await swipe(from, [from[0], from[1] - 160]);
      const [now, moved] = await still();
      assert.ok(moved > right + 80, `${tool}: sisi samping tidak bergulir (${right} → ${moved})`);
      assert.equal(now, left, `${tool}: sisi utama ikut bergulir`);
      assert.equal(await toast(), '', `${tool}: menggulir memunculkan pesan`);
    }
    await page(`${R}.setTool('select')`);
    assert.equal(JSON.stringify(JSON.parse(await state()).slice(0, 4)), JSON.stringify(JSON.parse(before).slice(0, 4)), 'dokumennya berubah');
  });

  await step('mencubit dan mengetuk dua kali hanya memperbesar sisi samping', async () => {
    await home();
    const zooms = () => page(`return [${here}, ${peek}].map((look) => look.view.shownZoom)`);
    const [left, right] = await zooms();
    const [x, y] = await spot(peek, 0.5, 0.55);
    for (let i = 0; i <= 12; i++) await (i ? to : down)([x - 50 - i * 4, y], [x + 50 + i * 4, y]);
    await sleep(80);
    await lift();
    await still();
    const [now, bigger] = await zooms();
    assert.ok(bigger > right * 1.4, `tidak membesar: ${right} → ${bigger}`);
    assert.equal(now, left);
    await home();
    await tap([x, y]);
    await tap([x, y]);
    assert.deepEqual(await page(`return [${peek}.view.zoomMode, ${peek}.view.shownZoom, ${here}.view.zoomMode]`), ['custom', 1, 'width']);
    await sleep(400);
  });

  await step('ketukan di samping: tautan dibuka di sana, isi kolom dan komentar terbaca, dan tidak ada yang berubah', async () => {
    await home();
    const before = await state();
    const link = await page(`const l = ${R}.objectsNow(${peek}, 0).links[0]; return [l.xNorm + l.wNorm / 2, l.yNorm + l.hNorm / 2]`);
    await tap(await spot(peek, 0.3, 0.41)); // kolom "nama"
    assert.deepEqual(await hints(), [null, 'nama: Budi']);
    await sleep(400);
    await tap(await spot(peek, 0.65, 0.31));
    await until(`/Periksa/.test(document.querySelector('.rd-beside .ann-card')?.innerText)`, 'kartu komentar', 3000);
    assert.deepEqual(await hints(), [null, null], 'petunjuk kolom tadi tertinggal');
    await sleep(400);
    await tap(await spot(peek, ...link));
    await until(`${peek}.view.current === 5`, 'halaman 6 di samping', 3000);
    assert.equal(await page(`return ${here}.view.current`), 0);
    assert.equal(await page(`return Boolean(document.querySelector('.ann-card'))`), false);
    assert.equal(await state(), before);
  });

  await step('selama alat gambar dipilih, mengetuk tautan dan kolom di samping tetap membukanya; di tempat kosong dijelaskan', async () => {
    for (const tool of ['ink', 'highlight', 'qr']) {
      await page(`${R}.setTool(${q(tool)})`);
      await home();
      await quietToasts();
      const before = await state();
      await tap(await spot(peek, 0.3, 0.41)); // kolom "nama"
      assert.equal((await hints())[1], 'nama: Budi', tool);
      await sleep(400);
      await tap(await spot(peek, 0.25, 0.16));
      await until(`${peek}.view.current === 5`, `${tool}: halaman 6 di samping`, 3000);
      assert.deepEqual([await toast(), await page(`return ${here}.view.current`), await state()], ['', 0, before], tool);
    }
    await home();
    await tap(await spot(peek, 0.8, 0.5));
    assert.match(await toast(), /hanya untuk dibaca/);
    await page(`${R}.setTool('select')`);
    await quietToasts();
    await sleep(400);
  });

  await step('tekan lama di samping memilih kata untuk disalin, dan digeser pilihannya memanjang', async () => {
    await home();
    const word = (li, wi) => page(`const w = ${R}.textNow(${peek}, 0)[${li}].words[${wi}]; const p = ${peek}.view.toClient(0, w.x + w.w / 2, w.y + w.h / 2); return [Math.round(p.x), Math.round(p.y)]`);
    const chosen = () => page(`return [await ${R}.selectionText(${here}), await ${R}.selectionText(${peek})]`);
    const first = await word(1, 0);
    await down(first);
    await sleep(650);
    assert.deepEqual(await chosen(), ['', 'Lihat']);
    await lift();
    await until(`document.querySelector('.pop-menu')`, 'menu', 3000);
    const items = await page(`return [...document.querySelectorAll('.pop-menu .pop-label')].map((n) => n.textContent)`);
    assert.ok(items.includes('Salin') && items.includes('Kerjakan yang ini') && !items.includes('Stabilo'), items.join());
    await home();
    await down(first);
    await sleep(650);
    await slide(first, await word(1, 2));
    await lift();
    await sleep(100);
    assert.deepEqual(await chosen(), ['', 'Lihat halaman enam']);
    assert.equal(await page(`return document.querySelector('.rd-quick').hidden`), true, 'bilah stabilo muncul di samping');
  });

  await step('jari di satu sisi tidak mengganggu yang sedang dikerjakan jari di sisi lain', async () => {
    await home();
    const box = () => page(`const a = (await ${R}.objects(${here}, 0)).annotations[0]; return [a.xNorm, a.yNorm]`);
    const [x0, y0] = await box();
    const body = await spot(here, 0.65, 0.31);
    const thumb = await spot(peek, 0.5, 0.6);
    await page(`${R}.annot.select(${here}, ${R}.objectsNow(${here}, 0).annotations[0])`);
    await until(`document.querySelector('.ann-frame')`, 'komentar terpilih');
    await down(body);
    for (let i = 1; i <= 4; i++) await to([body[0] + i * 6, body[1] + i * 5]);
    // Ibu jari menyentuh sisi samping lalu diangkat, selagi komentarnya masih diseret.
    await down([body[0] + 24, body[1] + 20], thumb);
    await sleep(40);
    await lift([...thumb, 1]);
    for (let i = 5; i <= 8; i++) await to([body[0] + i * 6, body[1] + i * 5]);
    await lift();
    await until(`${R}.objectsNow(${here}, 0)?.annotations[0]?.xNorm > ${x0 + 0.02}`, 'komentar bergeser', 4000);
    assert.ok((await box())[1] > y0 + 0.01);
    assert.equal(await page(`return Boolean(${here}.selection || ${peek}.selection)`), false);
    await page(`${R}.annot.select(${here}, null)`);
  });

  await step('batas kedua sisi digeser dengan jari, tidak ikut jari kedua, dan ketuk dua kali membaginya sama besar', async () => {
    const ratio = () => page(`return Number(${R}.dom.pane.style.flexGrow)`);
    const middle = async () => page(`const r = document.querySelector('.rd-divide').getBoundingClientRect(); return [r.left + r.width / 2, Math.round(r.top + r.height / 2)]`);
    const before = await tops();
    const wide = await page(`return ${R}.dom.stage.clientWidth`);
    const from = await middle();
    const off = [from[0] + 11, from[1]]; // ujung jari jarang tepat di garisnya
    await swipe(off, [off[0] + 120, off[1]]);
    near(await ratio(), 0.5 + 120 / wide, 0.02, 'bagian sisi utama');
    near((await middle())[0], from[0] + 120, 4, 'letak batasnya');
    const now = await middle();
    await down(now);
    await slide(now, [now[0] - 60, now[1]], 5);
    await down([now[0] - 60, now[1]], [now[0] - 60, now[1] + 60]);
    await to([now[0] - 60, now[1]], [now[0] + 140, now[1] + 60]);
    await lift([now[0] + 140, now[1] + 60, 1]);
    near((await middle())[0], now[0] - 60, 4, 'batasnya mengikuti jari kedua');
    await lift();
    assert.equal(await page(`return Boolean(document.querySelector('.rd-divide.held'))`), false);
    await sleep(400);
    await tap(await middle());
    await tap(await middle());
    await until(`Math.abs(Number(${R}.dom.pane.style.flexGrow) - 0.5) < 0.001`, 'sama besar', 3000);
    await sleep(200);
    assert.deepEqual(await page(`return [${here}, ${peek}].map((look) => look.view.current)`), [0, 0]);
    assert.ok(before.length === 2);
    menu('undo');
    await sleep(200);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
