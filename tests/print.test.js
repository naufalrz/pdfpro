// Mesin cetak: susunan lembar, hasil gambarnya, dan halaman HTML yang dikirim ke printer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-print-test-'));
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const { PAPERS, resolvePaper, planSheets, selectPages, renderPrintSheets } = require('../src/main/pdf-print-engine');
const { buildPrintHtml } = require('../src/main/print-service');
const session = require('../src/main/pdf-session-engine');

const A4 = { width: PAPERS.A4[0], height: PAPERS.A4[1] };
/** Warna penuh tiap halaman, supaya letaknya di lembar bisa dibaca dari gambar. */
const COLORS = [[255, 0, 0], [0, 170, 0], [0, 0, 255], [255, 170, 0], [170, 0, 170], [0, 170, 170]];
const near = (a, b, tolerance = 1) => Math.abs(a - b) <= tolerance;

async function runTests() {
  const mupdf = await core.getMuPDF();
  const p = (name) => path.join(tmp, name);
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  function makePdf(name, pages, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    pages.forEach(({ box = [0, 0, 595.28, 841.89], rotate = 0, color = null, extra = '' }, i) => {
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      const resources = doc.newDictionary();
      resources.put('Font', fonts);
      const [r, g, b] = (color || COLORS[i % COLORS.length]).map((v) => (v / 255).toFixed(4));
      doc.insertPage(-1, doc.addPage(box, rotate, resources, `${r} ${g} ${b} rg ${box[0]} ${box[1]} ${box[2] - box[0]} ${box[3] - box[1]} re f ${extra}`));
    });
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  /** Warna di titik lembar (0..1 dari kiri atas): nomor halaman, 'putih', atau nilai RGB. */
  const colorAt = (sheet, x, y) => {
    const i = (Math.min(sheet.height - 1, Math.floor(y * sheet.height)) * sheet.width + Math.min(sheet.width - 1, Math.floor(x * sheet.width))) * 4;
    const rgb = [...sheet.data.slice(i, i + 3)];
    if (rgb.every((v) => v > 248)) return 'putih';
    const page = COLORS.findIndex((c) => c.every((v, k) => near(v, rgb[k], 12)));
    return page >= 0 ? page + 1 : rgb;
  };
  const preview = (payload) => renderPrintSheets({ maxEdge: 600, ...payload }).then(ok);
  const jpeg = (file) => {
    const image = new mupdf.Image(fs.readFileSync(file));
    const pix = image.toPixmap();
    const n = pix.getNumberOfComponents();
    const out = { width: pix.getWidth(), height: pix.getHeight(), data: new Uint8ClampedArray(pix.getWidth() * pix.getHeight() * 4).fill(255) };
    const src = pix.getPixels();
    const stride = pix.getStride();
    for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) for (let k = 0; k < 3; k++) out.data[(y * out.width + x) * 4 + k] = src[y * stride + x * n + (n >= 3 ? k : 0)];
    core.destroyQuietly(pix, image);
    return out;
  };

  console.log('\nMenjalankan pengujian mesin cetak...\n');
  try {
    const six = makePdf('enam.pdf', Array.from({ length: 6 }, () => ({})));
    const landscape = makePdf('lanskap.pdf', [{ box: [0, 0, 841.89, 595.28] }, { box: [0, 0, 595.28, 841.89] }, { box: [0, 0, 841.89, 595.28] }]);

    await test('Memilih halaman: rentang, ganjil-genap, halaman ini, urutan terbalik, dan pesan bila kosong', async () => {
      assert.deepEqual(selectPages(5, {}), [0, 1, 2, 3, 4]);
      assert.deepEqual(selectPages(5, { pageRange: '2' }), [1]);
      assert.deepEqual(selectPages(5, { pageRange: '1-3, 5' }), [0, 1, 2, 4]);
      assert.deepEqual(selectPages(5, { pageRange: '2-', subset: 'odd' }), [2, 4]);
      assert.deepEqual(selectPages(5, { subset: 'even', reverse: true }), [3, 1]);
      assert.deepEqual(selectPages(5, { pageMode: 'current', currentPage: 3 }), [3]);
      assert.deepEqual(selectPages(5, { pageMode: 'current', currentPage: 99 }), [4]);
      assert.throws(() => selectPages(5, { pageRange: '9' }), /hanya punya 5 halaman/);
      assert.throws(() => selectPages(1, { subset: 'even' }), /Tidak ada halaman/);
    });

    await test('Kertas otomatis memakai ukuran baku terdekat, ukuran lain dipertahankan', async () => {
      assert.equal(resolvePaper('auto', { width: 594, height: 842 }).name, 'A4');
      assert.equal(resolvePaper('auto', { width: 842, height: 594 }).name, 'A4');
      assert.equal(resolvePaper('auto', { width: 612, height: 935 }).name, 'F4');
      assert.equal(resolvePaper('Legal', { width: 595, height: 842 }).height, 1008);
      const odd = resolvePaper('auto', { width: 300, height: 400 });
      assert.deepEqual([odd.name, odd.width, odd.height], ['custom', 300, 400]);
    });

    await test('Satu halaman per lembar: muat di dalam margin, ukuran asli, dan perkecil saja', async () => {
      const paper = { name: 'A4', ...A4 };
      const one = (page, options) => planSheets([page], [0], { paper, ...options })[0];
      const fit = one(A4, {}).cells[0];
      assert.ok(fit.x >= 12 - 1e-6 && fit.y >= 12 - 1e-6 && near(fit.x * 2 + fit.w, A4.width, 0.01) && near(fit.y * 2 + fit.h, A4.height, 0.01));
      const actual = one(A4, { scaling: 'actual' }).cells[0];
      assert.deepEqual([actual.scale, near(actual.x, 0, 0.01), near(actual.y, 0, 0.01)], [1, true, true]);
      const small = { width: 200, height: 300 };
      assert.ok(one(small, { scaling: 'fit' }).cells[0].scale > 2);
      assert.equal(one(small, { scaling: 'shrink' }).cells[0].scale, 1);
      assert.equal(one(small, { scaling: 'custom', customScale: 50 }).cells[0].w, 100);
      // Arah kertas mengikuti halaman; bila dipaksa potret, halaman lanskap diputar supaya tetap besar.
      const wide = { width: A4.height, height: A4.width };
      assert.equal(one(wide, {}).landscape, true);
      const turned = one(wide, { orientation: 'portrait' });
      assert.deepEqual([turned.landscape, turned.cells[0].rotate], [false, 90]);
      assert.equal(one(wide, { orientation: 'portrait', autoRotate: false }).cells[0].rotate, 0);
    });

    await test('Beberapa halaman per lembar: urutan mendatar, menurun, dan kanan ke kiri', async () => {
      const at = (sheet) => [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([x, y]) => colorAt(sheet, x, y));
      const base = { filePath: six, layout: 'nup', perSheet: 4, paperSize: 'A4' };
      const first = await preview(base);
      assert.equal(first.sheetCount, 2);
      assert.deepEqual(at(first), [1, 2, 3, 4]);
      assert.deepEqual(at(await preview({ ...base, sheetIndex: 1 })), [5, 6, 'putih', 'putih']);
      assert.deepEqual(at(await preview({ ...base, order: 'vertical' })), [1, 3, 2, 4]);
      assert.deepEqual(at(await preview({ ...base, order: 'horizontal-reversed' })), [2, 1, 4, 3]);
      const two = await preview({ ...base, perSheet: 2 });
      assert.equal(two.landscape, true, 'dua halaman potret bersebelahan di kertas lanskap');
      assert.deepEqual([colorAt(two, 0.25, 0.5), colorAt(two, 0.75, 0.5), two.sheetCount], [1, 2, 3]);
    });

    await test('Buklet: pasangan halaman benar sesudah dilipat, sisi depan saja, dan jilid kanan', async () => {
      const paper = { name: 'A4', ...A4 };
      const pages = Array.from({ length: 6 }, () => A4);
      const pairs = (options) => planSheets(pages, [0, 1, 2, 3, 4, 5], { paper, layout: 'booklet', ...options }).map((s) => {
        const side = (right) => s.cells.find((c) => (c.x + c.w / 2 > A4.height / 2) === right)?.pageIndex ?? null;
        return [side(false), side(true)].map((i) => (i === null ? '-' : i + 1)).join('|');
      });
      assert.deepEqual(pairs({}), ['-|1', '2|-', '6|3', '4|5']);
      assert.deepEqual(pairs({ bookletSide: 'front' }), ['-|1', '6|3']);
      assert.deepEqual(pairs({ bookletSide: 'back' }), ['2|-', '4|5']);
      assert.deepEqual(pairs({ binding: 'right' }), ['1|-', '-|2', '3|6', '5|4']);
    });

    await test('Poster: ubin saling tumpang tindih dan menutup seluruh halaman tanpa celah', async () => {
      const paper = { name: 'A4', ...A4 };
      const sheets = planSheets([A4], [0], { paper, layout: 'poster', customScale: 200, overlapPt: 14 });
      const { rows, cols } = sheets[0].tile;
      assert.equal(sheets.length, rows * cols);
      const covered = (axis, size, count, pick) => {
        let end = 0;
        for (let i = 0; i < count; i++) {
          const cell = pick(i).cells[0];
          const start = cell.clip[axis] - cell[axis];
          assert.ok(start <= end + 1e-6, 'ada celah di antara ubin');
          end = start + cell.clip[axis === 'x' ? 'w' : 'h'];
        }
        assert.ok(end >= size - 1e-6, 'tepi halaman tidak tercetak');
      };
      covered('x', A4.width * 2, cols, (i) => sheets[i]);
      covered('y', A4.height * 2, rows, (i) => sheets[i * cols]);
      const res = await renderPrintSheets({ filePath: six, pageRange: '1', layout: 'poster', customScale: 5000, paperSize: 'A5' });
      assert.match(res.error, /Skala poster terlalu besar/);
    });

    await test('Poster raksasa: setiap lembar menggambar bagiannya sendiri, jadi memorinya mengikuti kertas, bukan posternya', async () => {
      const [w, h] = [A4.width / 2, A4.height / 2];
      const quarter = (color, x, y) => `${color.map((v) => (v / 255).toFixed(4)).join(' ')} rg ${x} ${y} ${w} ${h} re f`;
      const file = makePdf('empat.pdf', [{ extra: [quarter(COLORS[1], w, h), quarter(COLORS[2], 0, 0), quarter(COLORS[3], w, 0)].join(' ') }]);
      const huge = { filePath: file, paperSize: 'A4', layout: 'poster', customScale: 1500, maxEdge: 2400 };
      for (const options of [{}, { markup: 'document' }]) {
        const { tile, sheetCount } = await preview({ ...huge, ...options });
        assert.equal(sheetCount, tile.rows * tile.cols);
        const corners = [0, tile.cols - 1, sheetCount - tile.cols, sheetCount - 1];
        const seen = [];
        for (const sheetIndex of corners) seen.push(colorAt(await preview({ ...huge, ...options, sheetIndex }), 0.5, 0.5));
        assert.deepEqual(seen, [1, 2, 3, 4]);
      }
      // Satu lembar dengan skala besar hanya memperlihatkan bagian tengah halaman.
      const middle = await preview({ filePath: file, paperSize: 'A4', scaling: 'custom', customScale: 1000, maxEdge: 2400 });
      assert.deepEqual([[0.3, 0.3], [0.7, 0.3], [0.3, 0.7], [0.7, 0.7]].map(([x, y]) => colorAt(middle, x, y)), [1, 2, 3, 4]);
      const large = { filePath: file, paperSize: 'A4', scaling: 'custom', customScale: 1000, color: false, outputDir: p('besar'), dpi: 300 };
      assert.deepEqual([ok(await renderPrintSheets(large)).dpi, jpeg(p('besar/lembar-00001.jpg')).width], [300, 2480]);
    });

    await test('Watermark yang hanya muncul saat dicetak ikut di poster; resolusinya turun bila halamannya terlalu besar', async () => {
      const doc = new mupdf.PDFDocument();
      const state = (view, print) => doc.addObject({ Type: 'OCG', Name: doc.newString(view), Usage: { View: { ViewState: view }, Print: { PrintState: print } } });
      const layers = { P1: state('OFF', 'ON'), P2: state('ON', 'OFF') };
      doc.insertPage(-1, doc.addPage([0, 0, 200, 200], 0, { Properties: layers }, '/OC /P1 BDC 0 0 1 rg 0 0 100 200 re f EMC /OC /P2 BDC 1 0 0 rg 100 0 100 200 re f EMC'));
      core.getCatalog(doc).put('OCProperties', { OCGs: Object.values(layers), D: { ON: Object.values(layers), Order: Object.values(layers) } });
      fs.writeFileSync(p('layer.pdf'), Buffer.from(doc.saveToBuffer('').asUint8Array()));
      doc.destroy();
      const poster = { filePath: p('layer.pdf'), layout: 'poster', customScale: 300 };
      const { tile, sheetCount } = await preview(poster);
      assert.ok(tile.cols > 2);
      assert.deepEqual([colorAt(await preview(poster), 0.5, 0.5), colorAt(await preview({ ...poster, sheetIndex: sheetCount - 1 }), 0.5, 0.5)], [3, 'putih']);
      const printed = ok(await renderPrintSheets({ filePath: p('layer.pdf'), scaling: 'custom', customScale: 1000, outputDir: p('layer'), dpi: 600 }));
      assert.ok(printed.dpi < 600);
      assert.match(printed.warnings.join(), /Resolusi cetak diturunkan ke \d+ DPI karena ukuran cetak halamannya sangat besar/);
      assert.equal(colorAt(jpeg(printed.files[0]), 0.25, 0.5), 3);
    });

    await test('Hasil cetak sama dengan pratinjaunya, berwarna maupun hitam putih', async () => {
      const options = { filePath: six, layout: 'nup', perSheet: 4, paperSize: 'A4', border: true };
      const printed = ok(await renderPrintSheets({ ...options, outputDir: p('cetak'), dpi: 72 }));
      assert.deepEqual([printed.files.length, printed.sheetCount, printed.pageCount], [2, 2, 6]);
      const paperImage = jpeg(printed.files[0]);
      const shown = await preview({ ...options, maxEdge: Math.max(paperImage.width, paperImage.height) });
      assert.ok(near(shown.width, paperImage.width) && near(shown.height, paperImage.height));
      for (const [x, y] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) assert.equal(colorAt(paperImage, x, y), colorAt(shown, x, y));
      const gray = jpeg(ok(await renderPrintSheets({ ...options, color: false, outputDir: p('abu'), dpi: 72 })).files[0]);
      for (const [x, y] of [[0.25, 0.25], [0.75, 0.75]]) {
        const at = (Math.floor(y * gray.height) * gray.width + Math.floor(x * gray.width)) * 4;
        const [r, g, b] = gray.data.slice(at, at + 3);
        assert.ok(near(r, g, 3) && near(g, b, 3), 'masih berwarna');
      }
    });

    await test('Dokumen campuran: semua lembar satu pekerjaan searah supaya printer tidak salah putar', async () => {
      const printed = ok(await renderPrintSheets({ filePath: landscape, paperSize: 'A4', outputDir: p('campur'), dpi: 72 }));
      assert.equal(printed.landscape, true, 'dua dari tiga halaman lanskap');
      const sizes = printed.files.map((f) => jpeg(f)).map((i) => i.width > i.height);
      assert.deepEqual(sizes, [true, true, true]);
      assert.deepEqual(printed.files.map((f) => colorAt(jpeg(f), 0.5, 0.5)), [1, 2, 3]);
    });

    await test('Halaman berputar dan kotak halaman yang tidak mulai dari nol tercetak di tempat yang benar', async () => {
      // Kotak biru di kiri bawah halaman asli; sesudah /Rotate 90 letaknya di kiri atas.
      const mark = '0 0 1 rg 100 200 120 120 re f';
      const file = makePdf('geser.pdf', [
        { box: [100, 200, 695.28, 1041.89], color: [255, 255, 255], extra: mark },
        { box: [100, 200, 695.28, 1041.89], rotate: 90, color: [255, 255, 255], extra: mark },
      ]);
      const upright = await preview({ filePath: file, paperSize: 'A4', scaling: 'actual' });
      assert.deepEqual([colorAt(upright, 0.08, 0.94), colorAt(upright, 0.08, 0.06), colorAt(upright, 0.5, 0.5)], [3, 'putih', 'putih']);
      const turned = await preview({ filePath: file, paperSize: 'A4', scaling: 'actual', sheetIndex: 1 });
      assert.equal(turned.landscape, true);
      assert.deepEqual([colorAt(turned, 0.05, 0.08), colorAt(turned, 0.95, 0.92)], [3, 'putih']);
    });

    await test('Komentar yang belum disimpan ikut tercetak dari sesi, dan bisa ditinggalkan', async () => {
      const white = makePdf('putih.pdf', [{ color: [255, 255, 255] }]);
      const info = ok(await session.sessionOpen({ filePath: white }));
      const { sessionId } = info;
      ok(await session.sessionAnnotate({ sessionId, actions: [{ action: 'create', spec: { type: 'rectangle', pageIndex: 0, xNorm: 0.3, yNorm: 0.3, wNorm: 0.4, hNorm: 0.4, color: '#0000ff', interiorColor: '#0000ff', borderWidth: 2, author: 'Budi' } }] }));
      const from = { sessionId, filePath: white, paperSize: 'A4', scaling: 'actual' };
      assert.equal(colorAt(await preview(from), 0.5, 0.5), 3);
      assert.equal(colorAt(await preview({ ...from, markup: 'document' }), 0.5, 0.5), 'putih');
      assert.equal(colorAt(await preview({ ...from, markup: 'formsOnly' }), 0.5, 0.5), 'putih');
      assert.equal(colorAt(await preview({ filePath: white, paperSize: 'A4' }), 0.5, 0.5), 'putih', 'file di disk belum berubah');
      await session.sessionClose({ sessionId });
      const lost = await renderPrintSheets({ sessionId, paperSize: 'A4' });
      assert.equal(lost.code, 'SESSION_LOST');
      ok(await renderPrintSheets({ ...from, maxEdge: 200 }));
    });

    await test('Password, kertas raksasa, dan rentang yang salah ditangani dengan pesan jelas', async () => {
      const locked = makePdf('terkunci.pdf', [{}], 'encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=0');
      assert.equal((await renderPrintSheets({ filePath: locked })).code, 'PASSWORD_REQUIRED');
      ok(await renderPrintSheets({ filePath: locked, password: 'buka', maxEdge: 200 }));
      const wrongRange = await renderPrintSheets({ filePath: six, pageRange: '8-9' });
      assert.match(wrongRange.error, /hanya punya 6 halaman/);
      const huge = makePdf('raksasa.pdf', [{ box: [0, 0, 1700, 2550] }]);
      const printed = ok(await renderPrintSheets({ filePath: huge, outputDir: p('raksasa'), dpi: 600 }));
      assert.ok(printed.dpi < 600);
      assert.match(printed.warnings.join(' '), /Resolusi cetak diturunkan/);
    });

    await test('Halaman HTML untuk printer: ukuran kertas pas dan nama folder aneh tetap terbaca', async () => {
      const html = buildPrintHtml([path.join(tmp, 'Laporan #1 & "revisi" 100%', 'lembar-1.jpg'), path.join(tmp, 'b.jpg')], '210.00', '297.00');
      assert.match(html, /@page \{ size: 210\.00mm 297\.00mm; margin: 0 \}/);
      const sources = [...html.matchAll(/<img src="([^"]*)">/g)].map((m) => m[1]);
      assert.equal(sources.length, 2);
      assert.match(sources[0], /%231/);
      assert.match(sources[0], /&amp;/);
      assert.doesNotMatch(sources[0], /[#"<>]/);
    });

    console.log(`\nHasil: ${passed}/${total} pengujian mesin cetak lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
