// Uji layar untuk gambar WebP dan HEIC serta daftar file: gambarnya dibaca Chromium di jendela tersembunyi, yang rusak
// ditandai di barisnya, dan perubahan daftar bisa diurungkan. Tidak ada permintaan ke internet.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { start, ROOT } = require('./app');
const { makePdf, textsOf, HEIC, webp, webpHeader, turnedWebp, animatedWebp } = require('./files');
const core = require(path.join(ROOT, 'src', 'main', 'pdf-core.js'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-gambar-'));
const at = (name) => path.join(tmp, name);
const q = JSON.stringify;

async function run() {
  const { win, page, until, menu, type, press, step, finish, sleep, answers, asked, problems } = await start();
  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  const pictures = require(path.join(ROOT, 'src', 'main', 'picture-service.js'));

  /** WebP bergambar: merah di kiri atas, biru di kanan bawah. `ground` null = tembus pandang. */
  const draw = async (width, height, { ground = 'white', quality = 0.9, noise = false } = {}) =>
    Buffer.from(
      await page(`const c = new OffscreenCanvas(${width}, ${height}); const g = c.getContext('2d');
        if (${q(ground)}) { g.fillStyle = ${q(ground)}; g.fillRect(0, 0, c.width, c.height); }
        if (${noise}) { const d = g.getImageData(0, 0, c.width, c.height); let v = 7; for (let i = 0; i < d.data.length; i++) if (i % 4 < 3) { v = (Math.imul(v, 1103515245) + 12345) >>> 0; d.data[i] = 90 + ((v >>> 16) % 80); } g.putImageData(d, 0, 0); }
        g.fillStyle = 'red'; g.fillRect(0, 0, c.width / 4, c.height / 3); g.fillStyle = 'blue'; g.fillRect(c.width * 3 / 4, c.height * 2 / 3, c.width / 4, c.height / 3);
        return new Uint8Array(await (await c.convertToBlob({ type: 'image/webp', quality: ${quality} })).arrayBuffer());`)
    );
  const cornersOf = async (filePath) => {
    const mupdf = await core.getMuPDF();
    const pixmap = new mupdf.Image(fs.readFileSync(filePath)).toPixmap();
    const [width, height, step] = [pixmap.getWidth(), pixmap.getHeight(), pixmap.getNumberOfComponents()];
    const pixels = Buffer.from(pixmap.getPixels());
    const color = (x, y) => {
      const p = (Math.floor(y * height) * width + Math.floor(x * width)) * step;
      const [red, green, blue] = pixels.subarray(p, p + 3);
      return red > 200 && green > 200 && blue > 200 ? 'putih' : red > 180 && blue < 90 ? 'merah' : blue > 180 && red < 90 ? 'biru' : 'lain';
    };
    return { size: `${width}x${height}`, corners: [color(0.1, 0.1), color(0.9, 0.1), color(0.9, 0.9), color(0.1, 0.9)].join(' ') };
  };
  let folders = 0;
  const convert = (name, bytes, options = {}) => {
    fs.writeFileSync(at(name), bytes);
    return pictures.convertPicture(at(name), { folder: at(`hasil ${++folders}`), BrowserWindow: electron.BrowserWindow, getMainWindow: () => null, ...options });
  };

  await step('WebP: foto menjadi JPG, sedikit warna atau tembus pandang menjadi PNG', async () => {
    const photo = await convert('Foto.webp', await draw(400, 300, { noise: true }));
    assert.deepEqual([photo.ok, path.basename(photo.filePath), photo.width, photo.height], [true, 'Foto.jpg', 400, 300], photo.error);
    assert.equal(path.extname((await convert('garis.webp', await draw(400, 300, { quality: 1 }))).filePath), '.png');
    const clear = await convert('logo.webp', await draw(400, 300, { ground: null }));
    assert.equal(path.extname(clear.filePath), '.png');
    const mupdf = await core.getMuPDF();
    const mask = new mupdf.Image(fs.readFileSync(clear.filePath)).toPixmap();
    assert.ok(mask.getAlpha(), 'bagian tembus pandangnya hilang');
    const heavy = await convert('foto tanpa susut.webp', await draw(400, 300, { noise: true, quality: 1 }));
    assert.equal(path.extname(heavy.filePath), '.jpg', 'foto sebagai PNG terlalu besar');
  });

  await step('WebP: arah foto dari kamera diterapkan tepat sekali', async () => {
    const still = await draw(400, 300);
    const seen = [];
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) seen.push(await cornersOf((await convert(`arah ${orientation}.webp`, turnedWebp(still, orientation, 400, 300))).filePath));
    assert.deepEqual(seen.map((s) => s.size), [...Array(4).fill('400x300'), ...Array(4).fill('300x400')]);
    assert.deepEqual(seen.map((s) => s.corners), [
      'merah putih biru putih', 'putih merah putih biru', 'biru putih merah putih', 'putih biru putih merah',
      'merah putih biru putih', 'putih merah putih biru', 'biru putih merah putih', 'putih biru putih merah',
    ]);
    const small = await convert('kecil.webp', turnedWebp(still, 6, 400, 300), { maxEdge: 100 });
    assert.deepEqual([small.width, small.height, await cornersOf(small.filePath)], [300, 400, { size: '75x100', corners: 'putih merah putih biru' }]);
  });

  await step('WebP: animasi diambil bingkai pertamanya; yang rusak dan yang terlalu besar dijelaskan', async () => {
    const [first, second] = [await draw(400, 300), await draw(400, 300, { ground: 'lime' })];
    const moving = await convert('gerak.webp', animatedWebp([first, second], 400, 300));
    assert.equal((await cornersOf(moving.filePath)).corners, 'merah putih biru putih');
    assert.match(moving.warnings[0], /bingkai pertamanya/);
    const broken = await convert('rusak.webp', first.subarray(0, 60));
    assert.deepEqual([broken.ok, broken.code], [false, 'BROKEN']);
    const large = await convert('raksasa.webp', webp([webpHeader(0, 16000, 16000), ['VP8 ', Buffer.alloc(11)]]));
    assert.deepEqual([large.ok, large.code], [false, 'TOO_LARGE']);
    assert.ok((await convert('sesudahnya.webp', first)).ok, 'jendelanya masih bisa dipakai');
  });

  await step('jendela pembacanya tersembunyi, tidak bisa ke internet atau ke file, dan ditutup sesudah dipakai', async () => {
    const cage = electron.BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === 'https://gambar.invalid/');
    assert.equal(cage.isVisible(), false);
    const before = problems.length;
    const reach = (url) => cage.webContents.executeJavaScript(`fetch(${q(url)}, { mode: 'no-cors' }).then(() => 'sampai', () => 'gagal')`);
    for (const url of ['https://gambar.invalid.example/', 'http://127.0.0.1:9/', `file:///${at('Foto.webp').replace(/\\/g, '/')}`]) assert.equal(await reach(url), 'gagal', url);
    await sleep(100);
    const refused = problems.splice(before); // Chromium mencatat setiap permintaan yang ditolaknya
    assert.ok(refused.length && refused.every((text) => /Content Security Policy/.test(text)), refused.join('\n'));
    assert.equal(await cage.webContents.executeJavaScript('typeof require + typeof process'), 'undefinedundefined');
    const controller = new AbortController();
    const waiting = convert('dibatalkan.webp', await draw(3000, 2000, { noise: true }), { signal: controller.signal });
    controller.abort();
    assert.equal((await waiting).cancelled, true);
    pictures.closePictures();
    assert.equal(electron.BrowserWindow.getAllWindows().length, 1);
  });

  await step('jendela pembacanya mati di tengah gambar: gambarnya dijelaskan, jendelanya tidak tertinggal, dan gambar berikutnya tetap dibaca', async () => {
    const large = await draw(6000, 4000, { noise: true });
    const waiting = convert('berat.webp', large);
    let cage;
    while (!(cage = electron.BrowserWindow.getAllWindows().find((w) => w !== win && w.webContents.getURL() === 'https://gambar.invalid/' && !w.webContents.isLoading()))) await sleep(5);
    await sleep(50);
    const before = problems.length;
    cage.webContents.forcefullyCrashRenderer();
    assert.equal((await waiting).code, 'TOO_LARGE');
    await sleep(200);
    assert.match(problems.splice(before).join(), /^jendela berhenti: \w+$/);
    assert.equal(electron.BrowserWindow.getAllWindows().length, 1, 'jendela yang tertinggal menahan aplikasi saat ditutup');
    assert.ok((await convert('sesudah mati.webp', await draw(400, 300))).ok);
    pictures.closePictures();
  });

  // ---------------------------------------------------------------------------
  // Di alat-alatnya
  // ---------------------------------------------------------------------------
  const photo = await draw(400, 300);
  fs.writeFileSync(at('Kebun 1.webp'), turnedWebp(photo, 6, 400, 300));
  fs.writeFileSync(at('Kebun 2.webp'), await draw(400, 300, { ground: null }));
  fs.writeFileSync(at('Cacat.webp'), photo.subarray(0, 60));
  fs.writeFileSync(at('IMG 0001.HEIC'), HEIC);
  const [one, two, three] = [await makePdf(at('Bab 1.pdf'), ['Satu 1', 'Satu 2', 'Satu 3']), await makePdf(at('Bab 2.pdf'), ['Dua 1']), await makePdf(at('Bab 3.pdf'), ['Tiga 1'])];
  const locked = await makePdf(at('Terkunci.pdf'), ['Rahasia 1'], null, 'encrypt=aes-256,user-password=buka,owner-password=buka');

  const tool = (view) => `S.tools[${q(view)}].tool`;
  const names = (view) => page(`return ${tool(view)}.files.items.map((i) => i.fileName.replace(/\\.\\w+$/, ''))`);
  const settled = (view, count) => until(`${tool(view)}.files?.items.length === ${count} && ${tool(view)}.files.items.every((i) => i.state !== 'reading')`, `${count} file di daftar`);
  const fill = async (view, files) => {
    await page(`S.switchView(${q(view)}); const t = ${tool(view)}; t.hideResult(); t.files.clear(); t.files.forget(); await t.take(${q(files)})`);
    await settled(view, files.length);
  };
  const rowText = (view, i) => page(`return ${tool(view)}.files.items[${i}].node.innerText`);
  const resultText = (view) => page(`const r = document.querySelector('#view-${view} .tl-result'); return r.hidden ? '' : r.innerText`);
  const press2 = (label, within) => page(`[...document.querySelectorAll(${q(`${within} button`)})].find((b) => b.offsetParent && b.textContent.trim() === ${q(label)}).click()`);
  const pageSizes = async (file) => {
    const mupdf = await core.getMuPDF();
    const doc = new mupdf.PDFDocument(fs.readFileSync(file));
    const sizes = Array.from({ length: doc.countPages() }, (_, i) => doc.loadPage(i).getBounds().slice(2).map(Math.round));
    doc.destroy();
    return sizes;
  };
  const undo = () => press('z', ['control']);
  const redo = () => press('y', ['control']);

  await step('Buat PDF: WebP tampil tegak di daftar, yang rusak langsung ditandai di barisnya', async () => {
    await fill('create', [at('Kebun 1.webp'), at('Cacat.webp'), at('Kebun 2.webp')]);
    await until(`document.querySelectorAll('#view-create .fl-thumb img').length === 2 && document.querySelector('#view-create .fl-bad')`, 'gambar kecil');
    const shown = await page(`return [0, 2].map((i) => { const img = ${tool('create')}.files.items[i].node.querySelector('img'); return [img.naturalWidth, img.naturalHeight]; })`);
    assert.deepEqual(shown, [[300, 400], [400, 300]]);
    assert.match(await rowText('create', 1), /rusak atau belum selesai disalin/);
    assert.ok((await page(`return ${tool('create')}.files.filters()[0].extensions`)).join().includes('webp,heic,heif'));
  });

  await step('Buat PDF terpisah: yang rusak disebut, yang lain tetap jadi', async () => {
    await page(`const f = ${tool('create')}.form; f.mode.value = 'apart'; f.size.value = 'auto'; ${tool('create')}.changed()`);
    await page(`await ${tool('create')}.execute()`);
    assert.match(await resultText('create'), /2 dari 3 file menjadi PDF[\s\S]*1 file gagal/);
    assert.match(await rowText('create', 0), /Menjadi Kebun 1\.pdf/);
    assert.match(await rowText('create', 1), /rusak atau belum selesai disalin/);
    assert.deepEqual([await pageSizes(at('Kebun 1.pdf')), await pageSizes(at('Kebun 2.pdf'))], [[[225, 300]], [[300, 225]]]);
    assert.equal(fs.existsSync(at('Cacat.pdf')), false);
  });

  await step('Buat PDF menjadi satu: berhenti dengan menyebut filenya, lalu jadi setelah file itu dikeluarkan', async () => {
    await page(`${tool('create')}.form.mode.value = 'one'; ${tool('create')}.changed()`);
    answers.save.push(at('satu.pdf'));
    await page(`await ${tool('create')}.execute()`);
    assert.match(await resultText('create'), /^Cacat\.webp: File ini rusak/);
    assert.match(await rowText('create', 1), /rusak atau belum selesai disalin/);
    assert.doesNotMatch(await rowText('create', 0), /rusak/);
    assert.equal(fs.existsSync(at('satu.pdf')), false);
    await page(`${tool('create')}.files.remove(${tool('create')}.files.items[1])`);
    answers.save.push(at('satu.pdf'));
    await page(`await ${tool('create')}.execute()`);
    assert.deepEqual(await pageSizes(at('satu.pdf')), [[225, 300], [300, 225]]);
    answers.save.push(at('satu.pdf'));
    await page(`const t = ${tool('create')}; const work = t.execute(); while (!t.jobId) await new Promise((r) => setTimeout(r)); await t.take([${q(at('Kebun 1.webp'))}]); await work`);
    assert.match(await resultText('create'), /2 halaman dari 2 file/, 'yang ditambahkan sesudah pekerjaan dimulai tidak ikut dihitung');
  });

  await step('Foto HEIC dari iPhone: tampil dan bisa digabung, atau barisnya menjelaskan apa yang perlu dipasang', async () => {
    await fill('merge', [at('IMG 0001.HEIC'), one]);
    await until(`document.querySelector('#view-merge .fl-bad') || ${tool('merge')}.files.items[0].thumb`, 'foto dibaca');
    answers.save.push(at('foto.pdf'));
    await page(`${tool('merge')}.form.imageSize.value = 'auto'; await ${tool('merge')}.execute()`);
    if (/Microsoft Store/.test(await rowText('merge', 0))) {
      assert.match(await resultText('merge'), /IMG 0001\.HEIC: Windows di komputer ini belum bisa membuka foto HEIC\. Pasang "HE/);
      return;
    }
    assert.deepEqual((await pageSizes(at('foto.pdf')))[0], [225, 300]);
  });

  await step('Gabungkan File per halaman: gambar WebP tegak, yang rusak disebut di atas halaman', async () => {
    await fill('merge', [at('Kebun 1.webp'), one, at('Cacat.webp')]);
    await press2('Per Halaman', '#view-merge');
    await until(`${tool('merge')}.board.order.length === 5 && !${tool('merge')}.board.loading`, 'halaman siap');
    assert.deepEqual(await page(`const b = ${tool('merge')}.board.order[0]; return [b.width, b.height, b.node.naturalWidth]`), [300, 400, 300]);
    assert.match(await page(`return document.querySelector('#view-merge .mg-notes').innerText`), /Cacat\.webp: File ini rusak/);
    answers.save.push(at('gabung.pdf'));
    await page(`await ${tool('merge')}.execute()`);
    assert.match(await resultText('merge'), /^Cacat\.webp: File ini rusak/);
    await press2('Keluarkan', '#view-merge .mg-notes');
    assert.deepEqual(await names('merge'), ['Kebun 1', 'Bab 1']);
    await undo();
    assert.deepEqual([await names('merge'), await page(`return ${tool('merge')}.board.order.length`)], [['Kebun 1', 'Bab 1', 'Cacat'], 5], 'yang dikeluarkan lewat catatan juga bisa dikembalikan');
    await redo();
    answers.save.push(at('gabung.pdf'));
    await page(`await ${tool('merge')}.execute()`);
    assert.deepEqual(await textsOf(at('gabung.pdf')), ['', 'Satu 1', 'Satu 2', 'Satu 3']);
    await press2('Per File', '#view-merge');
  });

  await step('stempel dan Edit PDF menerima WebP lewat pengubah yang sama', async () => {
    await page(`S.switchView('editor'); await ${tool('editor')}.open(${q(one)})`);
    await until(`${tool('editor')}.state === 'ready'`, 'dokumen terbuka');
    await page(`await ${tool('editor')}.take([${q(at('Kebun 1.webp'))}, ${q(at('Cacat.webp'))}])`);
    await until(`${tool('editor')}.boxes.boxes.length === 1`, 'gambar di halaman');
    const box = await page(`const [b] = ${tool('editor')}.boxes.boxes; return { path: b.art.path, pixels: b.pixels }`);
    assert.deepEqual([path.basename(box.path), box.pixels], ['Kebun 1.png', [300, 400]]);
    assert.match(await page(`return document.querySelector('#toast-container').innerText`), /Cacat\.webp: File ini rusak/);
    await page(`${tool('editor')}.setDirty(false); await ${tool('editor')}.clear()`);
    assert.equal(path.extname(await page(`return S.pictureFile(${q(at('Kebun 2.webp'))})`)), '.png');
  });

  // ---------------------------------------------------------------------------
  // Mengurungkan perubahan daftar
  // ---------------------------------------------------------------------------
  await step('daftar file: hapus, geser, urutkan, dan kosongkan bisa diurungkan dan diulangi', async () => {
    await fill('merge', [one, two, three]);
    await page(`${tool('merge')}.files.move(0, 3)`);
    await page(`${tool('merge')}.files.remove(${tool('merge')}.files.items[0])`);
    await page(`const { files } = ${tool('merge')}; files.move(1, 1); files.move(-1, 1)`); // tempat yang sama, dan baris yang hilang selagi diseret: tidak menjadi langkah
    assert.deepEqual(await names('merge'), ['Bab 3', 'Bab 1']);
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 2', 'Bab 3', 'Bab 1']);
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 2', 'Bab 3']);
    await undo();
    await redo();
    await redo();
    assert.deepEqual(await names('merge'), ['Bab 3', 'Bab 1']);
    await page(`await ${tool('merge')}.take([${q(at('Kebun 2.webp'))}])`);
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 2', 'Bab 3', 'Bab 1', 'Kebun 2'], 'file yang ditambahkan sesudahnya tetap ada');
  });

  await step('menghapus baris dengan papan ketik memindahkan fokus ke baris berikutnya', async () => {
    await fill('merge', [one, two, three]);
    const focused = () => page(`const n = document.activeElement; return [n.title, n.closest('.fl-row')?.querySelector('.fl-name').textContent || '']`);
    const remove = async () => {
      await press('Enter');
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
      await sleep(100);
      return focused();
    };
    await page(`document.querySelectorAll('#view-merge .fl-row')[1].querySelector('[title="Hapus dari daftar"]').focus()`);
    assert.deepEqual(await remove(), ['Hapus dari daftar', 'Bab 3.pdf']);
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 3']);
    assert.deepEqual(await remove(), ['Hapus dari daftar', 'Bab 1.pdf'], 'baris terakhir: ke baris di atasnya');
  });

  await step('baris file: keterangan yang tidak muat terbaca utuh saat ditunjuk', async () => {
    await page(`${tool('merge')}.files.items[0].info.hasSignatures = true; ${tool('merge')}.files.render()`);
    assert.match(await page(`return document.querySelector('#view-merge .fl-info').title`), /^3 halaman · .* · Bertanda tangan digital · /);
  });

  await step('Kosongkan menawarkan Urungkan; rentang halaman dan password yang sudah diketik ikut kembali', async () => {
    await fill('merge', [one, locked]);
    await page(`const input = document.querySelector('#view-merge .fl-range'); input.value = '2-3'; input.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#view-merge .fl-pass input').focus()`);
    await type('buka');
    await page(`document.activeElement.blur(); document.querySelector('#view-merge [aria-label="Kosongkan daftar"]').click()`);
    assert.deepEqual(await names('merge'), []);
    await press2('Urungkan', '#toast-container');
    assert.deepEqual(await names('merge'), ['Bab 1', 'Terkunci']);
    assert.deepEqual(await page(`return [document.querySelector('#view-merge .fl-range').value, document.querySelector('#view-merge .fl-pass input').value]`), ['2-3', 'buka']);
    await press2('Buka', '#view-merge .fl-pass');
    await until(`${tool('merge')}.files.ready.length === 2`, 'terbuka');
    await page(`${tool('merge')}.files.clear()`);
    await undo();
    assert.deepEqual(await page(`return ${tool('merge')}.files.items.map((i) => [i.state, i.range || '', i.password])`), [['ok', '2-3', ''], ['ok', '', 'buka']]);
  });

  await step('alat banyak file lainnya juga: file yang dihapus lalu ditambahkan lagi tidak menjadi dua', async () => {
    for (const view of ['unlock', 'bates', 'batch']) {
      await fill(view, [one, two]);
      await page(`${tool(view)}.files.remove(${tool(view)}.files.items[0]); await ${tool(view)}.take([${q(one)}])`);
      assert.deepEqual(await names(view), ['Bab 2', 'Bab 1'], view);
      await undo();
      assert.deepEqual(await names(view), ['Bab 1', 'Bab 2'], view);
      await settled(view, 2);
    }
  });

  await step('dihapus selagi masih diperiksa, lalu dikembalikan: pemeriksaannya dilanjutkan', async () => {
    await page(`S.switchView('merge'); const { files } = ${tool('merge')}; files.clear(); files.forget(); await files.add(${q([one, two, three, at('Kebun 1.webp')])}); files.clear(); files.undo()`);
    await settled('merge', 4);
    await until(`${tool('merge')}.files.items[3].thumb && ${tool('merge')}.files.items.every((i) => i.state === 'ok')`, 'semua diperiksa');
  });

  await step('susunan per halaman memakai riwayatnya sendiri', async () => {
    await fill('merge', [one, two, three]);
    await page(`${tool('merge')}.files.remove(${tool('merge')}.files.items[2])`);
    await press2('Per Halaman', '#view-merge');
    await until(`${tool('merge')}.board.order.length === 4 && !${tool('merge')}.board.loading`, 'halaman siap');
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 2'], 'riwayat daftar tidak ikut diurungkan di sini');
    await page(`const { grid } = ${tool('merge')}.board; grid.selection.add(3); ${tool('merge')}.board.remove()`);
    assert.deepEqual(await names('merge'), ['Bab 1']);
    await press2('Per File', '#view-merge');
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 1'], 'catatan sebelum susunan halaman diubah tidak dipakai lagi');
  });

  // ---------------------------------------------------------------------------
  // Menutup aplikasi atau mengganti daftar
  // ---------------------------------------------------------------------------
  const closing = async (answer) => {
    asked.length = 0;
    answers.message.push(answer);
    win.close();
    await sleep(100);
    for (let i = 0; i < 60 && !asked.length; i++) await sleep(50);
    return asked[0];
  };

  await step('menutup aplikasi menyebut daftar gabungan yang belum digabungkan; satu file tidak perlu ditanyakan', async () => {
    await fill('merge', [one, two]);
    const question = await closing(2);
    assert.match(question.detail, /^• 2 file belum digabungkan \(Gabungkan File\)$/);
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 2']);
    await page(`${tool('merge')}.files.remove(${tool('merge')}.files.items[0])`);
    assert.equal(await page(`return S.tools.merge.isDirty()`), false);
    await undo();
    assert.equal(await page(`return S.tools.merge.isDirty()`), true);
  });

  await step('sesudah digabungkan tidak ditanyakan lagi, juga setelah diubah lalu diurungkan', async () => {
    answers.save.push(at('jadi.pdf'));
    await page(`await ${tool('merge')}.execute()`);
    const waiting = () => page(`return S.tools.merge.isDirty()`);
    assert.equal(await waiting(), false);
    await page(`${tool('merge')}.files.move(0, 2)`);
    assert.equal(await waiting(), true, 'urutan baru belum digabungkan');
    await undo();
    assert.equal(await waiting(), false);
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 2'], 'langkah sebelum digabungkan sudah dilupakan');
    await page(`await S.combineFiles(${q([three])})`);
    await settled('merge', 1);
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 3'], 'file yang sudah digabungkan tidak muncul lagi di daftar baru');
  });

  await step('sesudah digabungkan, nomor halaman yang salah ketik tidak membuat aplikasinya macet dan tidak bisa ditutup', async () => {
    await fill('merge', [one, two]);
    answers.save.push(at('jadi.pdf'));
    await page(`await ${tool('merge')}.execute()`);
    await page(`const input = document.querySelector('#view-merge .fl-range'); input.value = '1-99999999999'; input.dispatchEvent(new Event('input', { bubbles: true }))`);
    assert.match((await closing(2))?.detail || 'tidak ditanya', /2 file belum digabungkan/);
  });

  await step('mengganti daftar yang belum digabungkan lewat Windows bertanya dulu, dan masih bisa diurungkan', async () => {
    await fill('merge', [one, two]);
    page(`await S.combineFiles(${q([three])})`).catch(() => {});
    await until(`document.querySelector('.modal')`, 'pertanyaan');
    await press2('Daftar Baru', '.modal');
    await until(`${tool('merge')}.files.items.length === 1`, 'daftar baru');
    await undo();
    assert.deepEqual(await names('merge'), ['Bab 1', 'Bab 2', 'Bab 3']);
  });

  await step('Simpan di pertanyaan sebelum menutup menggabungkan daftarnya lebih dulu', async () => {
    let closed = 0;
    electron.ipcMain.removeHandler('app:close-now');
    electron.ipcMain.handle('app:close-now', () => closed++);
    await page(`S.switchView('home')`);
    answers.save.push(at('sebelum tutup.pdf'));
    await closing(0);
    for (let i = 0; i < 100 && !closed; i++) await sleep(50);
    assert.equal(closed, 1);
    assert.deepEqual(await textsOf(at('sebelum tutup.pdf')), ['Satu 1', 'Satu 2', 'Satu 3', 'Dua 1', 'Tiga 1']);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
