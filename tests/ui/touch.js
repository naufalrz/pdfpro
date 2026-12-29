// Uji layar: layar sentuh. Sentuhannya dikirim lewat Chromium, jadi gulir, momentum, dan pembatalan penunjuknya sungguhan.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { start } = require('./app');
const { makePdf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-sentuh-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;
const near = (a, b, slack, what) => assert.ok(Math.abs(a - b) <= slack, `${what}: ${a}, seharusnya sekitar ${b}`);

async function run() {
  const book = await makePdf(at('buku.pdf'), Array.from({ length: 8 }, (_, i) => [`Halaman ${i + 1}`, 'Kalimat pertama untuk dipilih dengan jari', 'Alamat ada di sini']), (mupdf, doc) => {
    doc.loadPage(0).createLink([72, 90, 300, 130], 'https://example.com/');
  });
  const form = await makePdf(at('formulir.pdf'), ['Isian', 'Lanjutan'], (_mupdf, doc) => {
    const first = doc.findPage(0);
    const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString('nama'), Rect: [72, 480, 320, 510], F: 4, P: first });
    first.put('Annots', doc.addObject([field]));
    doc.getTrailer().get('Root').resolve().put('AcroForm', { Fields: [field], DA: doc.newString('/Helv 11 Tf 0 g') });
  });
  const app = await start();
  const { page, until, step, sleep, win } = app;
  const V = 'S.reader.current().view';

  // ---- Jari ----
  const send = (type, points = []) => win.webContents.debugger.sendCommand('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y, id], i) => ({ x, y, id: id ?? i })) });
  const down = (...points) => send('touchStart', points);
  const to = async (...points) => {
    await send('touchMove', points);
    await sleep(16);
  };
  /** Tanpa titik semua jari diangkat; dengan titik hanya jari-jari itu. Angka ketiga sebuah titik = jari keberapa. */
  const lift = (...points) => send('touchEnd', points);
  const slide = async (from, dest, steps = 10) => {
    for (let i = 1; i <= steps; i++) await to(from.map((v, k) => v + ((dest[k] - v) * i) / steps));
  };
  const swipe = async (from, dest) => {
    await down(from);
    await slide(from, dest);
    await lift();
  };
  /** `shake` = sejauh apa ujung jarinya bergetar sebelum diangkat. */
  const tap = async (point, shake = 0) => {
    await down(point);
    await sleep(40);
    if (shake) await slide(point, [point[0] + shake, point[1]], 2);
    await lift();
    await sleep(60);
  };
  const hold = async (point) => {
    await down(point);
    await sleep(650);
  };
  const spread = async (centre, from, dest, shift = 0) => {
    for (let i = 0; i <= 12; i++) {
      const gap = from + ((dest - from) * i) / 12;
      const y = centre[1] + (shift * i) / 12;
      await (i ? to : down)([centre[0] - gap / 2, y], [centre[0] + gap / 2, y]);
    }
  };

  // ---- Halaman ----
  const reader = async (file) => {
    await page(`await S.reader.open(${q(file)})`);
    await until(`S.reader.current()?.filePath === ${q(file)} && S.reader.current().state === 'open' && S.reader.textNow(S.reader.current(), 0) && S.reader.objectsNow(S.reader.current(), 0)`, 'dokumen di pembaca');
  };
  const tool = async (view, file) => {
    await page(`S.switchView(${q(view)}); await S.tools[${q(view)}].tool.open(${q(file)}, { force: true })`);
    await until(`S.tools[${q(view)}].tool.state === 'ready' && S.tools[${q(view)}].tool.viewer.mounted.get(0)?.baseKey`, 'dokumen di alat');
  };
  /** Titik di halaman (0..1) menjadi titik di layar. */
  const spot = (x, y, pageIndex = 0, view = V) => page(`const p = ${view}.toClient(${pageIndex}, ${x}, ${y}); return [Math.round(p.x), Math.round(p.y)]`);
  /** Titik di baris ke-n sebuah daftar; `v` = seberapa jauh dari tepi atas baris itu (0..1). */
  const rowSpot = (selector, n, v = 0.5) => page(`const r = document.querySelectorAll(${q(selector)})[${n}].getBoundingClientRect(); return [Math.round(r.left + r.width * 0.45), Math.round(r.top + r.height * ${v})]`);
  /** Sejauh mana halaman bergulir sejak home(): di sana tepi atas layar 10 piksel di bawah awal panggung. */
  const top = (view = V) => page(`return ${view}.root.scrollTop - 10`);
  const still = async (view = V) => {
    for (let last = -1, now = await top(view); now !== last; now = await top(view)) {
      last = now;
      await sleep(120);
    }
    return top(view);
  };
  const home = (view = V) => page(`${view}.setZoomMode('width'); ${view}.goTo(0); getSelection().removeAllRanges(); S.reader.clearSelection(S.reader.current()); S.ui.closeMenu()`).then(() => sleep(250));

  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  await reader(book);

  await step('satu jari menggulir dengan momentum dan tidak memilih teks', async () => {
    await home();
    const from = await spot(0.5, 0.45);
    await swipe(from, [from[0], from[1] - 240]);
    const released = await top();
    assert.ok(released > 150, `belum bergulir: ${released}`);
    assert.ok((await still()) > released + 20, 'tidak ada momentum');
    assert.equal(await page(`return Boolean(S.reader.current().selection)`), false);
  });

  await step('dua jari memperbesar di titik tengahnya dan ikut menggeser halaman', async () => {
    for (const early of [true, false]) {
      await home();
      const zoom = await page(`return ${V}.shownZoom`);
      const centre = await spot(0.4, 0.3);
      if (!early) {
        // Jari pertama sudah menggulir ketika jari kedua menyentuh.
        await down(centre);
        await slide(centre, [centre[0], centre[1] - 60], 5);
        centre[1] -= 60;
      }
      const seen = await page(`const p = ${V}.locate(${centre}); return [p.page, p.x, p.y]`);
      await spread(centre, 100, 220, 80);
      await sleep(80);
      const now = await page(`return ${V}.shownZoom`);
      const [i, x, y] = await page(`const p = ${V}.locate(${centre[0]}, ${centre[1] + 80}); return [p.page, p.x, p.y]`);
      await lift();
      await still();
      near(now / zoom, 220 / 120, 0.12, 'perbesaran'); // baru dihitung sesudah jarak jarinya jelas berubah
      assert.equal(i, seen[0]);
      near(x, seen[1], 0.04, 'titik tengah mendatar');
      near(y, seen[2], 0.04, 'titik tengah tegak');
      assert.equal(await page(`return Boolean(S.reader.current().selection) || Boolean(document.querySelector('.pop-menu'))`), false);
    }
  });

  await step('ketuk mengikuti tautan; mengangkat satu dari dua jari tidak', async () => {
    await home();
    const link = await page(`const l = S.reader.objectsNow(S.reader.current(), 0).links[0]; return [l.xNorm + l.wNorm / 2, l.yNorm + l.hNorm / 2]`);
    const point = await spot(...link);
    const before = app.asked.length;
    await down(point, [point[0] + 120, point[1]]);
    await sleep(40);
    await lift(point);
    await sleep(40);
    await lift();
    await sleep(300);
    assert.equal(app.asked.length, before, 'jari yang diangkat dianggap klik');
    await tap(point);
    for (let i = 0; i < 40 && app.asked.length === before; i++) await sleep(50);
    assert.equal(app.asked.length, before + 1, 'tautan tidak ditanyakan');
  });

  await step('ketuk dua kali: ukuran sebenarnya, lalu selebar layar lagi', async () => {
    await home();
    const point = await spot(0.5, 0.45);
    await tap(point);
    await tap(point);
    assert.deepEqual(await page(`return [${V}.zoomMode, ${V}.shownZoom]`), ['custom', 1]);
    await sleep(400);
    await tap(point);
    await tap(point);
    assert.equal(await page(`return ${V}.zoomMode`), 'width');
  });

  await step('tekan lama memilih kata dan membuka menu klik kanan; digeser, pilihannya memanjang', async () => {
    await home();
    const word = (n) => page(`const w = S.reader.textNow(S.reader.current(), 0)[1].words[${n}]; const p = ${V}.toClient(0, w.x + w.w / 2, w.y + w.h / 2); return [Math.round(p.x), Math.round(p.y)]`);
    const chosen = () => page(`return S.reader.selectionText(S.reader.current())`);
    const first = await word(0);
    await hold(first);
    assert.equal(await chosen(), 'Kalimat');
    await lift(first);
    await until(`document.querySelector('.pop-menu')`, 'menu klik kanan', 3000);
    assert.ok(await page(`return [...document.querySelectorAll('.pop-menu .pop-label')].some((n) => n.textContent === 'Salin')`));
    await page(`S.ui.closeMenu(); S.reader.clearSelection(S.reader.current())`);
    const before = await top();
    await hold(first);
    const last = await word(2);
    await slide(first, last);
    await lift(last);
    await sleep(100);
    assert.equal(await chosen(), 'Kalimat pertama untuk');
    assert.equal(await top(), before, 'halaman ikut bergulir');
    assert.deepEqual(await page(`return [Boolean(document.querySelector('.pop-menu')), document.querySelector('.rd-quick').hidden]`), [false, false]);
  });

  await step('jari lain yang diam di luar halaman, seperti tangan yang memegang tablet, tidak mematikan ketukan, cubitan, dan alat gambar', async () => {
    await home();
    const thumb = await rowSpot('.rd-tab', 0);
    const point = await page(`const l = S.reader.objectsNow(S.reader.current(), 0).links[0]; const p = ${V}.toClient(0, l.xNorm + l.wNorm / 2, l.yNorm + l.hNorm / 2); return [Math.round(p.x), Math.round(p.y)]`);
    const before = app.asked.length;
    await down(thumb);
    await down(thumb, point);
    await sleep(40);
    await lift([...point, 1]);
    for (let i = 0; i < 40 && app.asked.length === before; i++) await sleep(50);
    assert.equal(app.asked.length, before + 1, 'tautan tidak ditanyakan');

    const zoom = await page(`return ${V}.shownZoom`);
    const [x, y] = await spot(0.5, 0.45);
    await down(thumb, [x - 50, y]);
    await down(thumb, [x - 50, y], [x + 50, y]);
    for (let i = 1; i <= 8; i++) await to(thumb, [x - 50 - i * 8, y], [x + 50 + i * 8, y]);
    await sleep(60);
    assert.ok((await page(`return ${V}.shownZoom`)) > zoom * 1.3, 'cubitannya tidak memperbesar');
    await lift();
    await page(`S.ui.closeMenu(); S.reader.setTool('snapshot')`);
    await home();
    await down(thumb);
    await down(thumb, [x, y]);
    for (let i = 1; i <= 5; i++) await to(thumb, [x + i * 15, y + i * 10]);
    assert.equal(await page(`return Boolean(document.querySelector('.dv-marquee'))`), true, 'alatnya tidak menerima jari di halaman');
    await send('touchCancel');
    await page(`S.ui.closeMenu(); S.reader.setTool('select')`);
  });

  // ---- Komentar, formulir, dan alat gambar di pembaca ----
  const notes = (type) => page(`return S.reader.objectsNow(S.reader.current(), 0).annotations.filter((a) => a.type === ${q(type)}).map(({ xNorm, yNorm }) => [xNorm, yNorm])`);
  const preview = `document.querySelector('.dv-draw, .ann-ghost')`;

  await step('komentar: ketuk membukanya, yang sudah dipilih bisa digeser, jari kedua mengembalikannya', async () => {
    await home();
    await page(`const tab = S.reader.current(); await S.reader.annot.create(tab, { type: 'rectangle', pageIndex: 0, xNorm: 0.5, yNorm: 0.25, wNorm: 0.2, hNorm: 0.08, color: '#ff0000', interiorColor: '#ffff00', borderWidth: 2, contents: '' }); await S.reader.annot.create(tab, { type: 'note', pageIndex: 0, xNorm: 0.8, yNorm: 0.1, wNorm: 0.034, hNorm: 0.024, contents: 'Periksa' }); S.reader.annot.select(tab, null)`);
    await until(`S.reader.objectsNow(S.reader.current(), 0)?.annotations.length === 2`, 'komentar');
    await tap(await spot(0.817, 0.112));
    await until(`document.querySelector('.ann-card textarea')?.value === 'Periksa'`, 'kartu komentar', 3000);
    await page(`S.reader.annot.closePopover(); S.reader.annot.select(S.reader.current(), null)`);
    await sleep(400);

    // Belum dipilih: jari di atasnya menggulir.
    const [[x0, y0]] = await notes('rectangle');
    const body = await spot(0.6, 0.29);
    await swipe(body, [body[0], body[1] - 120]);
    assert.ok((await still()) > 60, 'jari di atas komentar tidak menggulir');
    assert.deepEqual(await notes('rectangle'), [[x0, y0]]);

    await home();
    await tap(body);
    await until(`S.reader.annot.selected()?.type === 'rectangle'`, 'komentar terpilih', 3000);
    await sleep(500);
    await down(body);
    await slide(body, [body[0] + 60, body[1] + 40], 5);
    await down([body[0] + 60, body[1] + 40], [body[0] + 200, body[1] + 40]); // jari kedua
    await to([body[0] + 90, body[1] + 60], [body[0] + 230, body[1] + 60]);
    await lift();
    await sleep(300);
    assert.deepEqual(await notes('rectangle'), [[x0, y0]], 'geseran yang dibatalkan tetap tersimpan');
    assert.equal(await page(`return Boolean(${preview})`), false, 'bayangan geserannya tertinggal');

    await home();
    await swipe(body, [body[0] + 60, body[1] + 40]);
    await until(`S.reader.objectsNow(S.reader.current(), 0)?.annotations.some((a) => a.type === 'rectangle' && a.xNorm > ${x0 + 0.02})`, 'komentar bergeser', 5000);
    assert.equal(await top(), 0, 'halaman ikut bergulir');
    await page(`S.reader.annot.select(S.reader.current(), null)`);
  });

  await step('ujung jari yang bergetar tidak mengubah komentar, dan tombol di dekat pegangannya tetap tombol', async () => {
    await home();
    const shape = () => page(`const a = S.reader.objectsNow(S.reader.current(), 0).annotations.find((n) => n.type === 'rectangle'); return [a.xNorm, a.yNorm, a.wNorm, a.hNorm]`);
    const before = await shape();
    await page(`const tab = S.reader.current(); S.reader.annot.select(tab, S.reader.objectsNow(tab, 0).annotations.find((n) => n.type === 'rectangle'))`);
    await until(`document.querySelector('.ann-frame .ann-dot')`, 'pegangan komentar');
    const [corner, edge, button] = await page(`return ['.ann-dot.se', '.ann-dot.n', '.ann-bar button'].map((s) => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2), Math.round(r.bottom)] })`);
    await tap([corner[0] + 14, corner[1] + 10], 6);
    await sleep(400);
    assert.deepEqual(await shape(), before, 'getaran di dekat pegangan mengubah ukurannya');
    const low = [button[0], button[2] - 5];
    assert.ok(Math.hypot(low[0] - edge[0], low[1] - edge[1]) < 24, 'tombolnya tidak lagi dekat pegangan, jadi langkah ini tidak menguji apa pun');
    await tap(low, 6);
    await until(`document.querySelector('.ann-card')`, 'kartu komentar', 3000);
    await sleep(300);
    assert.deepEqual(await shape(), before, 'mengetuk tombol ikut menarik pegangan');
    await page(`S.reader.annot.closePopover(); S.reader.annot.select(S.reader.current(), null)`);

    const word = await page(`const w = S.reader.textNow(S.reader.current(), 0)[1].words[0]; const p = ${V}.toClient(0, w.x + w.w / 2, w.y + w.h / 2); return [Math.round(p.x), Math.round(p.y)]`);
    await hold(word);
    await slide(word, [word[0] + 6, word[1]], 2);
    await lift();
    await until(`document.querySelector('.pop-menu')`, 'menu sesudah tekan lama yang bergetar', 3000);
    assert.equal(await page(`return S.reader.selectionText(S.reader.current())`), 'Kalimat');
    await page(`S.ui.closeMenu(); S.reader.clearSelection(S.reader.current())`);
  });

  await step('alat pena: satu jari menggambar; jari kedua membatalkan goresan dan menggeser halaman', async () => {
    await home();
    await page(`S.reader.setTool('ink')`);
    await sleep(200);
    const from = await spot(0.2, 0.3);
    await down(from);
    await slide(from, [from[0] + 90, from[1] + 20], 6);
    assert.ok(await page(`return Boolean(${preview})`), 'goresan tidak terlihat');
    await down([from[0] + 90, from[1] + 20], [from[0] + 200, from[1] + 20]);
    for (let i = 1; i <= 8; i++) await to([from[0] + 90, from[1] + 20 - i * 15], [from[0] + 200, from[1] + 20 - i * 15]);
    await sleep(60);
    assert.ok((await top()) > 60, 'dua jari tidak menggeser halaman');
    await lift();
    await sleep(1300);
    assert.deepEqual(await notes('ink'), []);
    assert.equal(await page(`return Boolean(${preview})`), false, 'goresan yang dibatalkan tertinggal di layar');

    await home();
    const again = await spot(0.2, 0.3);
    await swipe(again, [again[0] + 90, again[1] + 20]);
    await until(`S.reader.objectsNow(S.reader.current(), 0)?.annotations.some((a) => a.type === 'ink')`, 'goresan tersimpan', 5000);
    assert.equal(await top(), 0);
    assert.equal((await notes('ink')).length, 1);
  });

  await step('pena tetap menggambar seperti mouse, dan telapak tangan di dekatnya tidak berpengaruh', async () => {
    const pen = (type, [x, y], buttons) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1, pointerType: 'pen' });
    await home();
    const from = await spot(0.2, 0.36);
    const palm = await spot(0.7, 0.5);
    await pen('mousePressed', from, 1);
    for (let i = 1; i <= 8; i++) {
      await pen('mouseMoved', [from[0] + i * 10, from[1]], 1);
      await sleep(16);
    }
    await pen('mouseReleased', [from[0] + 80, from[1]], 0);
    await swipe(palm, [palm[0], palm[1] - 120]);
    await until(`S.reader.objectsNow(S.reader.current(), 0)?.annotations.filter((a) => a.type === 'ink').length === 2`, 'goresan pena tersimpan', 5000);
    await sleep(1200);
    assert.equal((await notes('ink')).length, 2, 'telapak tangan ikut menggambar');
    assert.equal(await top(), 0, 'telapak tangan menggulir');
    await page(`S.reader.setTool('select')`);
  });

  await step('ketuk mengisi kolom formulir, dan jari di atas kolom tetap bisa menggulir', async () => {
    await reader(form);
    await home();
    await until(`document.querySelector('.dv-widgets input')`, 'kolom formulir');
    const field = await page(`const r = document.querySelector('.dv-widgets input').getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]`);
    await tap(field);
    assert.equal(await page(`return document.activeElement?.matches('.dv-widgets input')`), true, 'kolom tidak terbuka');
    await app.type('Siti');
    await page(`document.activeElement.blur()`);
    await until(`S.reader.objectsNow(S.reader.current(), 0)?.widgets[0].value === 'Siti'`, 'isian tersimpan');
    await until(`document.querySelector('.dv-widgets input')`, 'kolom formulir');
    await swipe(field, [field[0], field[1] - 120]);
    assert.ok((await still()) > 60, 'jari di atas kolom tidak menggulir');
  });

  await step('satu halaman: usapan di ujung halaman berpindah halaman', async () => {
    await reader(book);
    await page(`${V}.setLayout({ scrolling: false }); ${V}.setZoomMode('page'); ${V}.goTo(0)`);
    await sleep(300);
    const point = await spot(0.5, 0.6);
    await swipe(point, [point[0], point[1] - 200]);
    await until(`${V}.current === 1`, 'halaman berikutnya', 3000);
    await swipe(point, [point[0], point[1] + 200]);
    await until(`${V}.current === 0`, 'halaman sebelumnya', 3000);
    await page(`${V}.setLayout({ scrolling: true })`);
  });

  // ---- Kotak di atas halaman (alat) ----
  await step('sensor: jari menggambar, menggeser, dan menarik pegangan; jari kedua membatalkannya', async () => {
    await tool('redact', book);
    const T = 'S.tools.redact.tool';
    const view = `${T}.viewer`;
    const boxes = () => page(`return ${T}.boxes.boxes.map(({ xNorm, yNorm, wNorm, hNorm }) => [xNorm, yNorm, wNorm, hNorm])`);
    const [a, b] = [await spot(0.3, 0.25, 0, view), await spot(0.5, 0.35, 0, view)];
    const zoom = await page(`return ${view}.shownZoom`);

    // Jari kedua datang selagi kotaknya masih digambar.
    await down(a);
    await slide(a, b, 6);
    assert.ok(await page(`return Boolean(document.querySelector('.bx-new'))`), 'kotak tidak digambar');
    await down(b, [b[0] + 100, b[1]]);
    await to([b[0] - 20, b[1]], [b[0] + 120, b[1]]);
    await to([b[0] - 40, b[1]], [b[0] + 140, b[1]]);
    await sleep(60);
    await lift();
    assert.deepEqual(await boxes(), [], 'kotak setengah jadi tertinggal');
    assert.equal(await page(`return Boolean(document.querySelector('.bx-new'))`), false);
    near((await page(`return ${view}.shownZoom`)) / zoom, 180 / 140, 0.05, 'perbesaran');

    await page(`${view}.setZoomMode('width'); ${view}.goTo(0)`);
    await sleep(250);
    await swipe(a, b);
    const [made] = await boxes();
    near(made[0], 0.3, 0.02, 'kiri kotak');
    near(made[2], 0.2, 0.02, 'lebar kotak');
    assert.equal(await top(view), 0, 'halaman ikut bergulir');

    // Pegangan sudut tertangkap walau jarinya meleset ke luar kotak, dan ukurannya tidak melompat ke ujung jari.
    const corner = [b[0] + 14, b[1] + 12];
    await swipe(corner, [corner[0] + 70, corner[1] + 50]);
    const [sized] = await boxes();
    const shift = await page(`const { width } = ${view}.root.querySelector('.dv-page').getBoundingClientRect(); return 70 / width`);
    near(sized[2] - made[2], shift, 0.012, 'tambahan lebar');
    near(sized[0], made[0], 0.001, 'sisi kiri');

    const middle = await spot(sized[0] + sized[2] / 2, sized[1] + sized[3] / 2, 0, view);
    await down(middle);
    await slide(middle, [middle[0] + 60, middle[1] + 60], 5);
    await down([middle[0] + 60, middle[1] + 60], [middle[0] + 200, middle[1] + 60]);
    await lift();
    assert.deepEqual(await boxes(), [sized], 'geseran yang dibatalkan tetap terjadi');
    await swipe(middle, [middle[0] + 60, middle[1] + 60]);
    assert.ok((await boxes())[0][0] > sized[0] + 0.03, 'kotak tidak bergeser');

    // Tanpa alat gambar, jari di luar kotak menggulir.
    await page(`${T}.setPen(false)`);
    const out = await spot(0.2, 0.5, 0, view);
    await swipe(out, [out[0], out[1] - 150]);
    assert.ok((await still(view)) > 80, 'jari tidak menggulir');
    assert.equal((await boxes()).length, 1);
    await page(`${T}.boxes.set([]); ${T}.setDirty(false)`);
  });

  await step('kotak yang berdempetan: ketukan memilih kotak yang disentuh, dan getarannya tidak menggesernya', async () => {
    const T = 'S.tools.redact.tool';
    const view = `${T}.viewer`;
    await page(`${T}.setPen(true); ${view}.goTo(0)`);
    await sleep(250);
    const boxes = () => page(`return [${T}.boxes.boxes.map(({ xNorm, yNorm, wNorm, hNorm }) => [xNorm, yNorm, wNorm, hNorm]), ${T}.boxes.past.length]`);
    const chosen = () => page(`return ${T}.boxes.boxes.findIndex((b) => ${T}.boxes.selection.has(b.id))`);
    await swipe(await spot(0.3, 0.25, 0, view), await spot(0.5, 0.28, 0, view));
    await swipe(await spot(0.5, 0.315, 0, view), await spot(0.3, 0.285, 0, view));
    const before = await boxes();
    assert.deepEqual([before[0].length, await chosen()], [2, 1]);
    const upper = await spot(0.4, 0.265, 0, view);
    const handle = await page(`const r = document.querySelector('#view-redact .bx.on .bx-h.n').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]`);
    assert.ok(Math.hypot(upper[0] - handle[0], upper[1] - handle[1]) < 24, 'kotaknya tidak cukup berdempetan untuk menguji apa pun');
    await tap(upper, 6);
    assert.equal(await chosen(), 0, 'yang terpilih bukan kotak yang diketuk');
    await sleep(400);
    await tap(upper, 6);
    assert.deepEqual(await boxes(), before, 'getaran jari menggeser kotaknya');
    await page(`${T}.boxes.set([]); ${T}.setDirty(false)`);
  });

  await step('edit PDF: objek di halaman digeser setelah tekan lama, ketukan membuka teksnya, dan bentuk baru digambar dengan jari', async () => {
    await tool('editor', book);
    const T = 'S.tools.editor.tool';
    const view = `${T}.viewer`;
    await page(`${view}.setZoomMode('width'); ${view}.goTo(0)`);
    await until(`${T}.boxes.onPage(0).length > 0 && document.querySelector('#view-editor .bx')`, 'objek halaman');
    await sleep(250);
    const count = () => page(`return ${T}.boxes.boxes.length`);
    const target = await page(`const b = ${T}.boxes.onPage(0)[0]; const p = ${view}.toClient(0, b.xNorm + b.wNorm / 2, b.yNorm + b.hNorm / 2); return [Math.round(p.x), Math.round(p.y)]`);
    await swipe(target, [target[0], target[1] - 80]);
    assert.ok((await still(view)) > 40, 'jari di atas objek asli tidak menggulir');
    assert.equal(await count(), 0, 'objek asli bergeser saat menggulir');
    await page(`${view}.goTo(0)`);
    await sleep(250);
    await hold(target);
    await slide(target, [target[0] + 80, target[1] + 60]);
    await lift();
    assert.deepEqual([await count(), await page(`return ${T}.boxes.selection.size`), await top(view)], [1, 1, 0], 'tekan lama tidak menggeser objeknya');
    await page(`${T}.boxes.undo(); ${T}.boxes.select([])`);
    assert.equal(await count(), 0);
    await tap(target);
    assert.equal(await page(`return Boolean(document.activeElement?.closest('#view-editor .bx, #view-editor .ed-typing, #view-editor [contenteditable]'))`), true, 'ketukan tidak membuka teksnya');
    await app.press('Escape');
    await page(`${T}.boxes.select([])`);
    await page(`${T}.palette.querySelector('[data-key="rect"]').click()`);
    const [a, b] = [await spot(0.3, 0.35, 0, view), await spot(0.5, 0.45, 0, view)];
    await down(a);
    await slide(a, b, 5);
    await down(b, [b[0] + 100, b[1]]);
    await lift();
    await sleep(100);
    assert.equal(await count(), 0, 'bentuk setengah jadi tertinggal');
    await swipe(a, b);
    await sleep(100);
    assert.equal(await count(), 1, 'bentuk tidak digambar');
    await page(`${T}.setDirty(false)`);
  });

  await step('menggambar tanda tangan: jari kedua, telapak tangan, dan sentuhan yang dibatalkan tidak meninggalkan goresan', async () => {
    await page(`void S.signatures.create()`);
    await until(`document.querySelector('.sg-pad')`, 'papan tanda tangan');
    const pad = await page(`const r = document.querySelector('.sg-pad').getBoundingClientRect(); return [Math.round(r.left + 60), Math.round(r.top + 60)]`);
    const button = (label) => `[...document.querySelectorAll('.dlg .sg-tools .btn')].find((n) => n.textContent === ${q(label)})`;
    const count = async () => {
      await sleep(80);
      let n = 0;
      for (; !(await page(`return ${button('Goresan Terakhir')}.disabled`)); n++) {
        await page(`${button('Goresan Terakhir')}.click()`);
        await sleep(60);
      }
      return n;
    };
    const pen = (type, [x, y], buttons) => win.webContents.debugger.sendCommand('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons, clickCount: 1, pointerType: 'pen' });

    await down(pad);
    await slide(pad, [pad[0] + 100, pad[1] + 20], 4);
    await down([pad[0] + 100, pad[1] + 20], [pad[0] + 200, pad[1] + 60]);
    await to([pad[0] + 120, pad[1] + 20], [pad[0] + 220, pad[1] + 60]);
    await lift();
    assert.equal(await count(), 1, 'jari kedua membuat goresan sendiri');

    await down(pad);
    await slide(pad, [pad[0] + 100, pad[1] + 20], 4);
    await send('touchCancel');
    assert.equal(await count(), 0, 'goresan yang dibatalkan tertinggal');

    await pen('mousePressed', pad, 1);
    for (let i = 1; i <= 5; i++) await pen('mouseMoved', [pad[0] + i * 15, pad[1]], 1);
    await pen('mouseReleased', [pad[0] + 75, pad[1]], 0);
    await swipe([pad[0] + 200, pad[1] + 60], [pad[0] + 240, pad[1] + 60]);
    assert.equal(await count(), 1, 'telapak tangan ikut menggores');
    await app.press('Escape');
  });

  // ---- Daftar yang diurutkan dengan menyeret ----
  const scrolled = (selector) => page(`return document.querySelector(${q(selector)}).scrollTop`);
  const lifted = () => page(`return document.querySelectorAll('.lifted, .th-ghost, .fl-row.dragging').length`);
  /** Tekan lama di `from`, geser ke `dest`; `second` = jari kedua datang sebelum dilepas. */
  const carry = async (from, dest, second = false) => {
    await hold(from);
    assert.equal(await lifted(), 1, 'baris yang ditekan lama tidak terlihat terangkat');
    await slide(from, dest);
    if (second) await down(dest, [dest[0] + 40, dest[1] + 40]);
    await lift();
    await sleep(80);
    assert.equal(await lifted(), 0, 'tanda seretannya tertinggal');
  };

  await step('daftar file: jari menggulir, tekan lama lalu geser mengurutkan', async () => {
    const F = 'S.tools.merge.tool.files';
    const files = Array.from({ length: 16 }, (_, i) => at(`berkas ${i + 10}.pdf`));
    for (const file of files) fs.copyFileSync(form, file);
    await page(`S.switchView('merge'); await ${F}.add(${q(files)})`);
    await until(`${F}.items.length === 16 && ${F}.items.every((i) => i.state === 'ok')`, 'file diperiksa');
    const names = () => page(`return ${F}.items.slice(0, 4).map((i) => i.fileName)`);
    const before = await names();
    const row = '#view-merge .fl-row';
    const list = () => page(`return ${F}.list.scrollTop`);
    await swipe(await rowSpot(row, 4), await rowSpot(row, 1));
    await sleep(700);
    assert.ok((await list()) > 80, 'daftar tidak menggulir');
    assert.deepEqual(await names(), before, 'menggulir mengubah urutan');
    await page(`${F}.list.scrollTop = 0`);
    await sleep(120);
    await carry(await rowSpot(row, 0), await rowSpot(row, 2, 0.8), true);
    assert.deepEqual(await names(), before, 'seretan yang dibatalkan tetap mengurutkan');
    await carry(await rowSpot(row, 0), await rowSpot(row, 2, 0.8));
    assert.deepEqual(await names(), [before[1], before[2], before[0], before[3]]);
    await page(`${F}.clear()`);
  });

  await step('panel Halaman: jari menggulir, ketuk membuka halaman, tekan lama membuka menu atau memindahkan', async () => {
    await reader(book);
    await home();
    await page(`S.reader.openPanel('pages')`);
    await until(`document.querySelectorAll('.th').length > 3`, 'gambar mini');
    const first = () => page(`return (await S.reader.text(S.reader.current(), 0))[0].words.map((w) => w.t).join(' ')`);
    await swipe(await rowSpot('.th[data-i="3"]', 0, 0.2), await rowSpot('.th[data-i="1"]', 0, 0.2));
    await sleep(700);
    assert.ok((await scrolled('.th-list')) > 80, 'panel tidak menggulir');
    assert.equal(await page(`return S.reader.current().info.dirty`), true, 'komentar tadi'); // dari langkah komentar, bukan dari sini
    await page(`document.querySelector('.th-list').scrollTop = 0`);
    await sleep(150);
    await tap(await rowSpot('.th[data-i="2"]', 0));
    await until(`${V}.current === 2`, 'halaman yang diketuk', 3000);
    await hold(await rowSpot('.th[data-i="1"]', 0));
    await lift();
    await until(`[...document.querySelectorAll('.pop-menu .pop-label')].some((n) => n.textContent.startsWith('Putar'))`, 'menu halaman', 3000);
    await page(`S.ui.closeMenu()`);
    assert.equal(await first(), 'Halaman 1');
    await carry(await rowSpot('.th[data-i="0"]', 0), await rowSpot('.th[data-i="1"]', 0, 0.95));
    await until(`S.reader.current().info.undoLabel && (await S.reader.text(S.reader.current(), 0))[0]?.words[1].t === '2'`, 'halaman berpindah', 5000);
    await page(`await S.reader.undo()`);
    assert.equal(await first(), 'Halaman 1');
  });

  await step('daftar isi: jari menggulir, tekan lama lalu geser memindahkan judul', async () => {
    const tree = Array.from({ length: 50 }, (_, i) => ({ title: `Bab ${i + 1}`, pageIndex: i % 8, children: [] }));
    await page(`await S.reader.change(S.reader.current(), 'sessionOutline', { tree: ${q(tree)} }); S.reader.openPanel('outline')`);
    await until(`document.querySelectorAll('.ol-row').length === 50`, 'daftar isi');
    const titles = () => page(`return S.reader.current().info.outline.slice(0, 4).map((n) => n.title)`);
    await swipe(await rowSpot('.ol-row', 12), await rowSpot('.ol-row', 6));
    await sleep(700);
    assert.ok((await scrolled('.ol')) > 80, 'daftar isi tidak menggulir');
    assert.deepEqual(await titles(), ['Bab 1', 'Bab 2', 'Bab 3', 'Bab 4']);
    await page(`document.querySelector('.ol').scrollTop = 0`);
    await sleep(120);
    await tap(await rowSpot('.ol-row', 3));
    await until(`${V}.current === 3`, 'judul yang diketuk', 3000);
    await carry(await rowSpot('.ol-row', 0), await rowSpot('.ol-row', 2, 0.9));
    await until(`S.reader.current().info.outline[0].title === 'Bab 2'`, 'judul berpindah', 5000);
    assert.deepEqual(await titles(), ['Bab 2', 'Bab 3', 'Bab 1', 'Bab 4']);
  });

  await step('tab: tekan lama membuka menunya, dan tab bisa digeser dari sana', async () => {
    const order = () => page(`return S.reader.tabs.map((t) => t.fileName)`);
    assert.deepEqual(await order(), ['buku.pdf', 'formulir.pdf']);
    await hold(await rowSpot('.rd-tab', 0));
    await lift();
    await until(`[...document.querySelectorAll('.pop-menu .pop-item')].some((n) => n.textContent.includes('Geser ke Kanan') && !n.disabled)`, 'menu tab', 3000);
    assert.equal(await page(`const n = [...document.querySelectorAll('.pop-menu .pop-item')].find((n) => n.textContent.includes('Geser ke Kiri')); return n.disabled || n.getAttribute('aria-disabled') === 'true'`), true);
    await page(`[...document.querySelectorAll('.pop-menu .pop-item')].find((n) => n.textContent.includes('Geser ke Kanan')).click()`);
    assert.deepEqual(await order(), ['formulir.pdf', 'buku.pdf']);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
