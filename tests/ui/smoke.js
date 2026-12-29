// Uji layar: aplikasi dijalankan, setiap alat dibuka, dan alur yang paling sering dipakai dicoba dari awal sampai file tersimpan.
//   npm run test:ui
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start } = require('./app');
const { makePdf, textsOf, notesOf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-file-'));
const at = (name) => path.join(tmp, name);

/** PDF contoh: teks, daftar isi, dan tautan. */
const sample = (name, title, pages) =>
  makePdf(at(name), Array.from({ length: pages }, (_, i) => [`${title} halaman ${i + 1}`, 'Nomor kontrak 2026']), (mupdf, doc) => {
    doc.outlineIterator().insert({ title: 'Bagian awal', uri: '#page=1', open: false });
    doc.loadPage(0).createLink([72, 650, 200, 670], 'https://example.com/');
  });

async function run() {
  const first = await sample('pertama.pdf', 'Laporan', 3);
  const second = await sample('kedua.pdf', 'Surat', 1);
  const reading = await sample('dibaca.pdf', 'Perjanjian', 3);
  const app = await start();
  const { page, until, menu, type, step, sleep, answers, asked } = app;
  const q = JSON.stringify;
  const addNote = (contents) => `await S.reader.change(S.reader.current(), 'sessionAnnotate', { actions: [{ action: 'create', spec: { type: 'note', pageIndex: 0, xNorm: 0.5, yNorm: 0.3, wNorm: 0.04, hNorm: 0.03, author: 'Uji', contents: ${q(contents)} } }], label: 'Tambah catatan' })`;

  /** Hasil Edit PDF langsung terbuka di pembaca. */
  const opened = (name) => until(`document.querySelector('#view-reader.active .dv-page.ready') && S.reader.current()?.fileName === ${q(name)} && S.tools.editor.tool.state === 'empty'`, `${name} terbuka`);

  await step('beranda menampilkan semua alat', async () => {
    await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
    const { listed, panels } = await page(`const keys = S.TOOLS.flatMap(([, list]) => list.map(([key]) => key)); return { listed: keys.length, panels: keys.filter((key) => !document.getElementById('view-' + key)) }`);
    assert.ok(listed >= 20);
    assert.deepEqual(panels, [], 'alat tanpa layar');
  });

  const tools = await page(`return S.TOOLS.flatMap(([, list]) => list.map(([key, , name]) => [key, name]))`);
  for (const [view, name] of tools) {
    await step(`alat ${name}`, async () => {
      await page(`S.switchView(${q(view)})`);
      // Atur Halaman dan Komentar bekerja di pembaca begitu ada dokumen yang terbuka di sana.
      await until(`document.querySelector('#view-${view}.active, #view-reader.active')`, 'layar alat');
      if (await page(`return !document.querySelector('#view-${view}.active')`)) return assert.ok(['organize', 'review'].includes(view), 'berpindah ke pembaca');
      const kind = await page(`const { tool } = S.tools[${q(view)}] || {}; return tool ? tool.kind : ''`);
      if (kind === 'multi') await page(`await S.tools[${q(view)}].tool.take([${q(first)}, ${q(second)}])`);
      else if (kind !== 'free' && kind) await page(`await S.tools[${q(view)}].tool.open(${q(first)}, { force: true })`);
      await sleep(300);
      const state = await page(`const { tool } = S.tools[${q(view)}] || {}; return tool?.state || ''`);
      assert.ok(!['failed', 'locked', 'opening'].includes(state), `keadaan: ${state}`);
    });
  }

  await step('pembaca membuka, mencari, mengomentari, dan menyimpan', async () => {
    answers.open.push(reading);
    menu('open-pdf');
    await until(`S.reader.current()?.state === 'open' && S.reader.current().filePath.endsWith('dibaca.pdf') && document.querySelector('#view-reader.active .dv-page.ready')`, 'halaman pertama');
    menu('find-text');
    await until(`S.reader.isTyping()`, 'kolom cari');
    await type('kontrak');
    await until(`document.querySelector('#view-reader .dv-page .dv-marks.found i')`, 'hasil pencarian');
    await page(addNote('Catatan uji'));
    await until(`S.reader.current().info.dirty`, 'tanda belum disimpan');
    menu('save-pdf');
    await until(`!S.reader.current().info.dirty`, 'tersimpan');
    assert.deepEqual((await notesOf(reading))[0], ['Catatan uji']);
  });

  await step('Edit PDF menambah teks, menyimpan, lalu dokumen berikutnya bersih', async () => {
    const tool = 'S.tools.editor.tool';
    await page(`S.switchView('editor'); await ${tool}.open(${q(first)}, { force: true })`);
    await until(`${tool}.viewer.mounted.get(0)?.baseKey && ${tool}.read.has(0)`, 'halaman editor');
    await page(`${tool}.boxes.add([{ kind: 'text', pageIndex: 0, xNorm: 0.2, yNorm: 0.5, wNorm: 0.5, hNorm: 0.05, rotation: 0, opacity: 1, align: 'left', lineHeight: 1.2, fill: null, runs: [{ text: 'Tambahan uji', fontFamily: 'Arial', fontSize: 24, bold: false, italic: false, underline: false, color: '#ff0000' }] }])`);
    await until(`${tool}.viewer.inFlight === 0 && ${tool}.dirty`, 'pratinjau');
    answers.save.push(at('diedit.pdf'));
    menu('save-pdf-as');
    await opened('diedit.pdf');
    assert.match((await textsOf(at('diedit.pdf')))[0], /Tambahan uji/);
    await page(`S.switchView('editor'); await ${tool}.open(${q(first)}, { force: true })`);
    await until(`${tool}.viewer.mounted.get(0)?.baseKey && ${tool}.read.has(0)`, 'halaman editor');
    // Rancangan dokumen sebelumnya tidak boleh ikut tergambar di dokumen yang baru dibuka.
    await page(`${tool}.boxes.add([{ kind: 'rect', pageIndex: 0, xNorm: 0.1, yNorm: 0.6, wNorm: 0.8, hNorm: 0.2, rotation: 0, opacity: 1, stroke: '#ff0000', fill: '#ff0000', weight: 1, dash: 'solid', radius: 0 }])`);
    await until(`${tool}.viewer.inFlight === 0`, 'pratinjau kotak');
    await page(`await ${tool}.open(${q(second)}, { force: true })`);
    await until(`${tool}.viewer.mounted.get(0)?.baseKey && ${tool}.viewer.inFlight === 0`, 'halaman kedua');
    const pixel = await page(`const c = ${tool}.viewer.mounted.get(0).base; return [...c.getContext('2d').getImageData(c.width * 0.5, c.height * 0.7, 1, 1).data]`);
    assert.deepEqual(pixel.slice(0, 3), [255, 255, 255]);
  });

  await step('Edit PDF: sekali klik dengan pena menjadi titik yang bisa digeser, dan tetap ada sesudah disimpan', async () => {
    const tool = 'S.tools.editor.tool';
    await page(`${tool}.palette.querySelector('[data-key="pen"]').click()`);
    const spot = await page(`const p = ${tool}.viewer.toClient(0, 0.4, 0.6); return { x: Math.round(p.x), y: Math.round(p.y) }`);
    const mouse = (type, { x, y }) => app.win.webContents.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
    mouse('mouseMove', spot);
    mouse('mouseDown', spot);
    mouse('mouseUp', spot);
    await until(`${tool}.boxes.boxes.length === 1`, 'titik');
    // Garis lurus sempurna juga tidak punya tinggi.
    const far = { x: spot.x + 120, y: spot.y + 60 };
    const near = { x: spot.x + 20, y: spot.y + 60 };
    mouse('mouseDown', near);
    for (const x of [near.x + 40, far.x]) mouse('mouseMove', { x, y: near.y });
    mouse('mouseUp', far);
    await until(`${tool}.boxes.boxes.length === 2`, 'garis');
    const boxes = await page(`return ${tool}.boxes.boxes.map(({ xNorm, yNorm, wNorm, hNorm, points }) => [xNorm, yNorm, wNorm, hNorm, ...points.flat()])`);
    assert.ok(boxes.flat().every(Number.isFinite), q(boxes));
    assert.ok(boxes.every(([, , w, h]) => w > 0 && h > 0), q(boxes));
    await page(`const t = ${tool}; t.boxes.select([t.boxes.boxes[0].id]); t.viewer.root.focus()`);
    for (let i = 0; i < 3; i++) await app.press('Right');
    await until(`${tool}.viewer.inFlight === 0`, 'pratinjau');
    const [x, y, w, h] = await page(`const [b] = ${tool}.boxes.boxes; return [b.xNorm, b.yNorm, b.wNorm, b.hNorm]`);
    assert.ok(x > boxes[0][0] && Math.abs(y - boxes[0][1]) < 1e-6 && Math.abs(w - boxes[0][2]) < 1e-6 && h > 0, q([x, y, w, h]));
    answers.save.push(at('titik.pdf'));
    menu('save-pdf-as');
    await opened('titik.pdf');
    const mupdf = await require('../../src/main/pdf-core').getMuPDF();
    const doc = mupdf.Document.openDocument(fs.readFileSync(at('titik.pdf')), 'application/pdf');
    const picture = doc.loadPage(0).toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false);
    const inked = (u, v) => picture.getPixels()[Math.round(v * picture.getHeight()) * picture.getStride() + Math.round(u * picture.getWidth()) * 3] < 128;
    assert.ok(inked(x + w / 2, y + h / 2), 'titiknya tidak tergambar');
  });

  await step('Cari di Banyak File menemukan kata dan membuka dokumen tepat di halamannya', async () => {
    const tool = 'S.tools.search.tool';
    // Folder yang diserahkan diperiksa dulu (async) sebelum masuk daftar tempat, jadi ditunggu seperti pengguna menunggu chip-nya muncul.
    await page(`S.switchView('search'); await ${tool}.hook('take', [${q(tmp)}]); ${tool}.form.words.value = 'Laporan halaman 2'; ${tool}.sync(); await ${tool}.execute()`);
    assert.deepEqual(await page(`return ${tool}.results.map((f) => [f.fileName, f.total])`), [['pertama.pdf', 1], ['diedit.pdf', 1]].sort());
    await page(`document.querySelector('#view-search .sf-hit').click()`);
    await until(`S.reader.current()?.state === 'open' && S.reader.current().view.current === 1 && document.querySelector('#view-reader .dv-page .dv-marks.found i')`, 'temuan di halaman 2');
  });

  await step('isi file yang sudah dicari diingat, bisa dikosongkan, dan bisa dimatikan', async () => {
    const tool = 'S.tools.search.tool';
    const folder = path.join(electron.app.getPath('userData'), 'search-cache');
    const kept = () => (fs.existsSync(folder) ? fs.readdirSync(folder).filter((name) => name.endsWith('.isi')).length : 0);
    const button = `[...document.querySelectorAll('#view-search .btn')].find((b) => b.textContent.startsWith('Kosongkan'))`;
    const flip = (on) => page(`const box = [...document.querySelectorAll('#view-search label')].find((l) => l.textContent.startsWith('Ingat isi file')).querySelector('input'); if (box.checked !== ${on}) box.click()`);
    const search = () => page(`await ${tool}.execute(); return ${tool}.results.map((f) => [f.fileName, f.total, f.matches.map((m) => m.pageIndex)])`);
    await page(`S.switchView('search')`);
    assert.ok(kept() >= 3, `baru ${kept()} file tersimpan`);
    await until(`!${button}.disabled && /\\d/.test(${button}.textContent)`, 'ukuran simpanan');
    const before = await search();
    await page(`${button}.click()`);
    await until(`${button}.disabled`, 'simpanan dikosongkan');
    assert.equal(fs.existsSync(folder), false);
    assert.deepEqual(await search(), before);
    assert.ok(kept() >= 3, 'pencarian berikutnya mengisinya lagi');
    await flip(false);
    await until(`${button}.disabled`, 'simpanan dimatikan');
    assert.deepEqual(await search(), before);
    assert.equal(fs.existsSync(folder), false, 'dimatikan tetapi masih menyimpan');
    await flip(true);
    assert.deepEqual(await search(), before);
    assert.ok(kept() >= 3);
  });

  await step('menutup aplikasi menanyakan perubahan yang belum disimpan', async () => {
    await page(`await S.reader.open(${q(second)})`);
    await until(`S.reader.current()?.state === 'open' && S.reader.current().filePath.endsWith('kedua.pdf')`, 'dokumen kedua');
    await page(addNote('Belum disimpan'));
    await until(`S.reader.current().info.dirty`, 'tanda belum disimpan');
    asked.length = 0;
    answers.message.push(2); // Batal
    app.win.close();
    await sleep(800);
    assert.equal(app.win.isDestroyed(), false, 'jendela tertutup padahal dibatalkan');
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].buttons, ['Simpan', 'Jangan Simpan', 'Batal']);
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  app.finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
