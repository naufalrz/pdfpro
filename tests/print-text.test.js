// Cetak sebagai teks asli: PDF lembarnya dibandingkan piksel demi piksel dengan lembar gambar, lalu pengirimannya ke
// Windows diperiksa dengan jendela tiruan. Tidak ada yang dikirim ke printer.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-print-text-test-'));
// Folder TEMP sendiri: folder sementara dihitung di sini, dan cetakan program lain tidak boleh ikut terhitung.
process.env.TEMP = process.env.TMP = tmp;
process.env.PDFPRO_RECOVERY_DIR = path.join(tmp, 'pemulihan');
const core = require('../src/main/pdf-core');
const { PAPERS, renderPrintSheets } = require('../src/main/pdf-print-engine');
const { createSheetWriter, matchesSource } = require('../src/main/pdf-print-text');
const { printDocument } = require('../src/main/print-service');
const session = require('../src/main/pdf-session-engine');

const [W, H] = PAPERS.A4;
const DPI = 200;
const BLOCK = 4; // yang dibandingkan rata-rata 4 x 4 piksel, supaya pembulatan letak ke piksel utuh tidak ikut terhitung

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

  const fontFile = path.join(process.env.SystemRoot || 'C:\\Windows', 'Fonts', 'arial.ttf');
  /**
   * Halaman dengan tulisan, garis miring, bidang warna di satu sudut, dan foto kecil, supaya putaran atau geseran sekecil
   * apa pun terlihat. `setup(doc, pageObj, resources)` menambahkan hal khusus.
   */
  function makePdf(name, pages, finish = null) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Arial', fs.readFileSync(fontFile)));
    const photo = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 40, 30], false);
    photo.getPixels().forEach((_, i, data) => (data[i] = 60 + ((i % 120) + (i % 3) * 40)));
    const image = doc.addImage(new mupdf.Image(photo));
    pages.forEach(({ box = [0, 0, W, H], rotate = 0, extra = '', setup = null }, i) => {
      const [x, y] = box;
      const [w, h] = [box[2] - x, box[3] - y];
      const resources = doc.addObject({ Font: { F1: font }, XObject: { Im1: image } });
      const lines = Array.from({ length: 12 }, (_, k) => `BT /F1 ${9 + k} Tf ${x + 60} ${y + h - 90 - k * 26} Td (Halaman ${i + 1} baris ${k + 1}: Perjanjian sewa rumah) Tj ET`);
      const content = [
        'q 0.1 0.4 0.8 rg', `${x + 10} ${y + h - 60} 90 50 re f`, 'Q',
        '0.3 w', `${x + 5} ${y + 5} m ${x + w - 5} ${y + h - 5} l S`,
        `q 120 0 0 90 ${x + w - 150} ${y + 30} cm /Im1 Do Q`,
        ...lines,
        extra,
      ].join('\n');
      const pageRef = doc.addPage(box, rotate, resources, content);
      setup?.(doc, pageRef, resources);
      doc.insertPage(-1, pageRef);
    });
    finish?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
    doc.destroy();
    return p(name);
  }

  const pixels = (pix) => {
    const n = pix.getNumberOfComponents();
    const [src, stride] = [pix.getPixels(), pix.getStride()];
    const out = { width: Math.floor(pix.getWidth() / BLOCK), height: Math.floor(pix.getHeight() / BLOCK), data: null };
    out.data = new Float32Array(out.width * out.height * 3);
    for (let y = 0; y < out.height * BLOCK; y++) {
      const row = Math.floor(y / BLOCK) * out.width;
      for (let x = 0; x < out.width * BLOCK; x++) for (let k = 0; k < 3; k++) out.data[(row + Math.floor(x / BLOCK)) * 3 + k] += src[y * stride + x * n + (n >= 3 ? k : 0)] / (BLOCK * BLOCK);
    }
    return out;
  };
  const jpegPixels = (file) => {
    const image = new mupdf.Image(fs.readFileSync(file));
    const pix = image.toPixmap();
    const out = pixels(pix);
    core.destroyQuietly(pix, image);
    return out;
  };
  const pdfPixels = (file) => {
    const doc = core.openAuthenticatedPdf(mupdf, file);
    const out = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      const pix = page.toPixmap(mupdf.Matrix.scale(DPI / 72, DPI / 72), mupdf.ColorSpace.DeviceRGB, false);
      out.push(pixels(pix));
      core.destroyQuietly(pix, page);
    }
    core.destroyQuietly(doc);
    return out;
  };
  /** Banyaknya kotak yang warnanya jelas berbeda. */
  const strangers = (a, b) => {
    let count = 0;
    for (let y = 0; y < Math.min(a.height, b.height); y++) {
      for (let x = 0; x < Math.min(a.width, b.width); x++) {
        const [i, j] = [(y * a.width + x) * 3, (y * b.width + x) * 3];
        if ([0, 1, 2].some((k) => Math.abs(a.data[i + k] - b.data[j + k]) > 120)) count++;
      }
    }
    return count;
  };
  const textOf = (file) => {
    const doc = core.openAuthenticatedPdf(mupdf, file);
    const out = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const page = doc.loadPage(i);
      const st = page.toStructuredText('');
      out.push(st.asText());
      core.destroyQuietly(st, page);
    }
    core.destroyQuietly(doc);
    return out;
  };

  let turn = 0;
  /** Cetak dengan kedua cara, lalu pastikan setiap lembarnya sama. */
  async function both(options) {
    const dir = p(`banding-${++turn}`);
    const picture = ok(await renderPrintSheets({ paperSize: 'A4', dpi: DPI, ...options, outputDir: path.join(dir, 'gambar') }));
    const text = ok(await renderPrintSheets({ paperSize: 'A4', dpi: DPI, ...options, quality: 'text', outputDir: path.join(dir, 'teks') }));
    assert.ok(text.pdf, `dicetak sebagai gambar: ${JSON.stringify(text.pictures)} ${text.warnings}`);
    assert.deepEqual([text.sheetCount, text.pageCount, text.landscape, text.paper, text.files], [picture.sheetCount, picture.pageCount, picture.landscape, picture.paper, undefined]);
    const sheets = pdfPixels(text.pdf);
    assert.equal(sheets.length, picture.files.length);
    picture.files.forEach((file, i) => {
      const expected = jpegPixels(file);
      assert.ok(Math.abs(sheets[i].width - expected.width) <= 1 && Math.abs(sheets[i].height - expected.height) <= 1, `ukuran lembar ${i + 1}`);
      const wrong = strangers(sheets[i], expected);
      assert.ok(wrong <= 4, `lembar ${i + 1} berbeda di ${wrong} kotak`);
    });
    return { text, picture };
  }

  console.log('\nMenjalankan pengujian cetak sebagai teks asli...\n');
  try {
    const upright = makePdf('tegak.pdf', Array.from({ length: 6 }, () => ({})));
    const mixed = makePdf('campur.pdf', [
      {},
      { box: [0, 0, H, W] },
      { rotate: 90 },
      { rotate: 180 },
      { rotate: 270 },
      { box: [100, 200, 100 + W, 200 + H] },
      { setup: (_doc, page) => page.put('CropBox', [40, 60, W - 80, H - 30]) },
      { setup: (_doc, page) => page.put('UserUnit', 1.5) },
    ]);

    await test('Satu per lembar: pas, perkecil, ukuran asli, dan skala sendiri sama dengan lembar gambar', async () => {
      const { text } = await both({ filePath: upright, pageRange: '1-2' });
      const [one, two] = pdfPixels(text.pdf);
      assert.ok(strangers(one, two) > 20, 'pembandingnya harus melihat beda satu angka di tiap baris');
      assert.deepEqual(text.pictures, []);
      assert.equal(text.warnings, undefined);
      assert.match(textOf(text.pdf)[1], /Halaman 2 baris 12: Perjanjian sewa rumah/, 'tulisannya tetap tulisan');
      await both({ filePath: upright, pageRange: '3', paperSize: 'A5', scaling: 'shrink' });
      await both({ filePath: upright, pageRange: '3', paperSize: 'A3', scaling: 'actual' });
      await both({ filePath: upright, pageRange: '3', scaling: 'custom', customScale: 60 });
      await both({ filePath: upright, pageRange: '3', scaling: 'custom', customScale: 180 });
    });

    await test('Halaman berputar, kotak yang digeser atau dipangkas, dan UserUnit jatuh di tempat yang sama', async () => {
      await both({ filePath: mixed });
      await both({ filePath: mixed, orientation: 'portrait' });
      await both({ filePath: mixed, orientation: 'landscape', scaling: 'actual' });
    });

    await test('Beberapa halaman per lembar, semua urutan, garis tepi, dan halaman yang diputar supaya muat', async () => {
      for (const perSheet of [2, 6]) await both({ filePath: mixed, layout: 'nup', perSheet, border: true });
      for (const order of ['vertical', 'horizontal-reversed']) await both({ filePath: upright, layout: 'nup', perSheet: 4, order, border: true });
      await both({ filePath: mixed, layout: 'nup', perSheet: 4, autoRotate: false });
    });

    await test('Buklet, bagian ganjil atau genap, dan urutan terbalik', async () => {
      await both({ filePath: upright, layout: 'booklet' });
      await both({ filePath: upright, layout: 'booklet', binding: 'right', bookletSide: 'back' });
      const { text } = await both({ filePath: upright, subset: 'odd', reverse: true });
      assert.deepEqual(textOf(text.pdf).map((t) => /Halaman (\d)/.exec(t)[1]), ['5', '3', '1']);
    });

    await test('Komentar, stabilo, dan isian formulir dari dokumen yang belum disimpan ikut; bisa juga ditinggalkan', async () => {
      const form = makePdf('formulir.pdf', [{}, {}], (doc) => {
        const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
        const look = doc.addStream('/Tx BMC q BT /Helv 14 Tf 0 0 1 rg 2 6 Td (Siti Rahma) Tj ET Q EMC', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 24], Resources: { Font: { Helv: font } } });
        // Matrix memutar tampilannya; Rect-nya tegak, seperti kolom di halaman yang dipindai miring.
        const turned = doc.addStream('1 0 0 rg 0 0 40 20 re f 0 0 1 rg 0 0 10 10 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 40, 20], Matrix: [0, 1, -1, 0, 20, 0] });
        const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: doc.newString('Nama'), V: doc.newString('Siti Rahma'), Rect: [300, 700, 500, 724], F: 4, AP: { N: look } });
        const stamp = doc.addObject({ Type: 'Annot', Subtype: 'Stamp', Rect: [400, 500, 440, 580], F: 4, AP: { N: turned } });
        const screenOnly = doc.addObject({ Type: 'Annot', Subtype: 'Stamp', Rect: [450, 500, 490, 580], F: 0, AP: { N: turned } });
        doc.findPage(0).put('Annots', [field, stamp, screenOnly]);
        core.getCatalog(doc).put('AcroForm', { Fields: [field] });
      });
      const { sessionId } = ok(await session.sessionOpen({ filePath: form }));
      const box = { pageIndex: 0, author: 'Budi' };
      ok(await session.sessionAnnotate({ sessionId, actions: [
        { action: 'create', spec: { ...box, type: 'rectangle', xNorm: 0.6, yNorm: 0.7, wNorm: 0.2, hNorm: 0.1, color: '#ff0000', interiorColor: '#00aa00', borderWidth: 3 } },
        { action: 'create', spec: { ...box, type: 'highlight', quads: [[0.1, 0.09, 0.5, 0.09, 0.1, 0.11, 0.5, 0.11]], color: '#ffff00' } },
      ] }));
      const { doc } = session.getSessionDocument(sessionId);
      const before = doc.countObjects();
      const from = { sessionId, filePath: form };
      const { text } = await both(from);
      assert.deepEqual(text.pictures, []);
      assert.match(textOf(text.pdf)[0], /Siti Rahma/);
      const { text: bare } = await both({ ...from, markup: 'document' });
      assert.match(textOf(bare.pdf)[0], /Siti Rahma/, 'isian formulir adalah bagian dokumen');
      assert.equal(doc.countObjects(), before, 'dokumen yang sedang dibuka tidak boleh berubah karena dicetak');
      await session.sessionClose({ sessionId });
    });

    await test('Layer mengikuti keadaannya di kertas, bukan di layar', async () => {
      const layered = (view, print) => makePdf(`layer-${view}-${print}.pdf`, [{}, { extra: '/OC /L1 BDC 1 0 0 rg 200 200 200 150 re f EMC' }], (doc) => {
        const layer = doc.addObject({ Type: 'OCG', Name: doc.newString('Draf'), Usage: { View: { ViewState: view }, Print: { PrintState: print } } });
        doc.findPage(1).get('Resources').put('Properties', { L1: layer });
        core.getCatalog(doc).put('OCProperties', { OCGs: [layer], D: { ON: [layer], Order: [layer] } });
      });
      assert.deepEqual((await both({ filePath: layered('OFF', 'ON') })).text.pictures, []);
      // PDFium tidak lagi tahu layer mana yang mati, jadi lembarnya dikirim sebagai gambar.
      const { text } = await both({ filePath: layered('ON', 'OFF') });
      assert.deepEqual(text.pictures, [{ sheet: 2, reason: 'layer' }]);
      assert.match(text.warnings.join(), /^Lembar 2 dicetak sebagai gambar/);
    });

    await test('Isi yang digambar lain oleh PDFium dipasang sebagai gambar, lembar lainnya tetap teks', async () => {
      const state = (values) => (doc, _page, resources) => resources.put('ExtGState', { G1: doc.addObject(values) });
      const mask = (doc) => doc.addStream(Buffer.alloc(8, 0xaa), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 1, ImageMask: true });
      const glyph = 'd0 1 0 0 1 0 0 cm BI /W 8 /H 8 /BPC 1 /IM true ID \xaa\xaa\xaa\xaa\xaa\xaa\xaa\xaa EI';
      const cases = {
        blend: { extra: '/G1 gs 1 0 0 rg 200 200 100 100 re f', setup: state({ BM: 'Difference' }) },
        mask: { extra: 'q 1 0 0 rg 100 0 0 100 200 200 cm /Mk Do Q', setup: (doc, _page, resources) => resources.get('XObject').put('Mk', mask(doc)) },
        pattern: {
          extra: '/Pattern cs /P1 scn 100 100 300 300 re f',
          setup: (doc, _page, resources) => resources.put('Pattern', { P1: doc.addStream('1 0 0 rg 0 0 3 3 re f', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 6, 6], XStep: 6, YStep: 6, Resources: {} }) }),
        },
        overprint: { setup: state({ OP: true, op: true }) },
        font: { setup: (_doc, _page, resources) => resources.get('Font').put('F2', { Type: 'Font', Subtype: 'TrueType', BaseFont: 'Bahnschrift' }) },
        transparent: { extra: '/G1 gs 1 0 0 rg 20 20 550 800 re f', setup: state({ ca: 0.2 }) },
      };
      cases.mask3 = { setup: (doc, _page, resources) => resources.get('Font').put('F2', { Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 8, 8], FontMatrix: [0.1, 0, 0, 0.1, 0, 0], CharProcs: { a: doc.addStream(glyph, {}) }, Encoding: { Differences: [97, 'a'] }, FirstChar: 97, LastChar: 97, Widths: [8] }) };
      const names = Object.keys(cases);
      const file = makePdf('ganjil.pdf', [...names.flatMap((name) => [{}, cases[name]]), {}]);
      const { text } = await both({ filePath: file });
      assert.deepEqual(text.pictures, names.map((name, i) => ({ sheet: 2 * i + 2, reason: name === 'mask3' ? 'mask' : name })));
      assert.match(text.warnings.join(), /^Lembar 2, 4, 6, 8, 10, 12, dan 1 lainnya dicetak sebagai gambar/);
      assert.match(textOf(text.pdf)[0], /baris 12/);
      assert.equal(textOf(text.pdf)[1].trim(), '');
    });

    await test('Huruf yang tidak ditanam dipercaya hanya bila memang ada di semua Windows', async () => {
      const named = (...fonts) => makePdf(`huruf-${++turn}.pdf`, [{ setup: (_doc, _page, resources) => fonts.forEach((name, i) => resources.get('Font').put(`G${i}`, { Type: 'Font', Subtype: 'TrueType', BaseFont: name })) }, {}, {}]);
      const pictures = async (file) => ok(await renderPrintSheets({ filePath: file, quality: 'text', dpi: 72, outputDir: p(`huruf-${++turn}`) })).pictures;
      assert.deepEqual(await pictures(named('ArialMT', 'Arial-BoldItalicMT', 'Arial,Bold', 'TimesNewRomanPS-BoldMT', 'TimesNewRoman,Italic', 'Times-Roman', 'Helvetica-BoldOblique', 'CourierNew', 'Symbol')), []);
      for (const name of ['Arial-Black', 'Helvetica-Light', 'ArialNarrow', 'Calibri']) assert.deepEqual(await pictures(named(name)), [{ sheet: 1, reason: 'font' }], name);
    });

    await test('Sedikit warna tembus pandang tetap teks; kelompok polos sehalaman dilepas supaya hurufnya tetap huruf', async () => {
      const small = makePdf('logo.pdf', [{
        extra: '/G1 gs 1 0 0 rg 200 60 60 60 re f q 50 0 0 50 300 60 cm /Lg Do Q',
        setup: (doc, _page, resources) => {
          const fade = doc.addStream(Buffer.from(Array.from({ length: 64 }, (_, i) => i * 4)), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: 'DeviceGray' });
          resources.get('XObject').put('Lg', doc.addStream(Buffer.alloc(64, 0), { Type: 'XObject', Subtype: 'Image', Width: 8, Height: 8, BitsPerComponent: 8, ColorSpace: 'DeviceGray', SMask: fade }));
          resources.put('ExtGState', { G1: { ca: 0.3 } });
        },
      }]);
      assert.deepEqual((await both({ filePath: small })).text.pictures, []);

      const grouped = makePdf('kelompok.pdf', [{
        extra: '/Fm Do',
        setup: (doc, _page, resources) => resources.get('XObject').put('Fm', doc.addStream('0 0.6 0 rg 60 60 400 60 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, W, H], Resources: {}, Group: { S: 'Transparency', I: true } })),
      }]);
      const { text } = await both({ filePath: grouped });
      assert.deepEqual(text.pictures, []);
      assert.doesNotMatch(fs.readFileSync(text.pdf, 'latin1'), /\/Group/);
    });

    await test('Poster, isian saja, dan dokumen yang kebanyakan lembarnya gambar memakai cara biasa dan memberi tahu', async () => {
      const wild = makePdf('tembus.pdf', [{}, ...Array.from({ length: 2 }, () => ({ extra: '/G1 gs 1 0 0 rg 200 200 100 100 re f', setup: (_doc, _page, resources) => resources.put('ExtGState', { G1: { BM: 'Screen' } }) }))]);
      for (const [options, message] of [
        [{ filePath: upright, pageRange: '1', layout: 'poster', customScale: 150 }, /^Poster dan isian formulir saja selalu dicetak sebagai gambar/],
        [{ filePath: upright, pageRange: '1', markup: 'formsOnly' }, /^Poster dan isian formulir saja/],
        [{ filePath: wild }, /^Dokumen ini dicetak sebagai gambar seperti biasa/],
      ]) {
        const res = ok(await renderPrintSheets({ paperSize: 'A4', dpi: 72, ...options, quality: 'text', outputDir: p(`biasa-${++turn}`) }));
        assert.equal(res.pdf, undefined);
        assert.equal(res.files.length, res.sheetCount);
        assert.match(res.warnings.join(), message);
      }
    });

    await test('Isi PDF lembar: hanya bahan yang dipakai, seukuran kertas, dan dialog Windows dilarang mengecilkannya', async () => {
      // Sebagian alat mendaftar semua gambar dokumen di setiap halaman.
      const heavy = makePdf('berat.pdf', [{ setup: (doc, _page, resources) => resources.get('XObject').put('Besar', doc.addRawStream(require('node:crypto').randomBytes(3e6), { Type: 'XObject', Subtype: 'Image', Width: 1000, Height: 1000, BitsPerComponent: 8, ColorSpace: 'DeviceRGB' })) }]);
      assert.ok(fs.statSync(heavy).size > 3e6);
      const { text } = await both({ filePath: heavy, paperSize: 'F4', color: false });
      assert.ok(fs.statSync(text.pdf).size < 1e6, `${fs.statSync(text.pdf).size} byte`);
      const doc = core.openAuthenticatedPdf(mupdf, text.pdf);
      assert.deepEqual([core.getCatalog(doc).get('ViewerPreferences', 'PrintScaling').toString(), doc.getMetaData('info:Title')], ['/None', 'PDF Studio Pro']);
      const page = doc.loadPage(0);
      assert.deepEqual(page.getBounds().map(Math.round), [0, 0, ...PAPERS.F4.map(Math.round)]);
      core.destroyQuietly(page, doc);
    });

    await test('Lembar yang hasil cangkokannya tidak sama dengan sumbernya dikenali', async () => {
      const doc = core.openAuthenticatedPdf(mupdf, upright);
      const writer = createSheetWriter(mupdf, doc, { width: W, height: H, comments: true, border: false });
      const cell = { pageIndex: 0, x: 12, y: 12, w: W - 24, h: ((W - 24) * H) / W, rotate: 0, scale: 1 };
      writer.addSheet([cell]);
      const check = (cells) => matchesSource(mupdf, doc, writer, cells, { height: H, comments: true });
      assert.equal(check([cell]), true);
      assert.equal(check([{ ...cell, x: cell.x + 4 }]), false, 'bergeser');
      assert.equal(check([{ ...cell, pageIndex: 1 }]), false, 'halaman lain');
      core.destroyQuietly(writer, doc);
    });

    // ---- Pengiriman ke Windows, dengan jendela tiruan ----
    /**
     * @param {object} act  viewer: jumlah lembar menurut penampil PDF (null = belum dimuat); print: yang dilakukan Windows;
     *                      load: dijalankan saat file dimuat
     */
    function fakeWindows({ viewer = async () => 3, print = (_win, _options, done) => done(true, ''), load = async () => {} } = {}) {
      const windows = [];
      const prints = [];
      class FakeWindow extends EventEmitter {
        constructor(options) {
          super();
          this.options = options;
          this.alive = true;
          this.webContents = Object.assign(new EventEmitter(), {
            isCrashed: () => false,
            mainFrame: { framesInSubtree: [{ url: 'file:///x' }, { url: 'chrome-extension://penampil/index.html', executeJavaScript: () => viewer(this) }] },
            print: (settings, done) => {
              prints.push({ file: this.file, settings, temp: fs.readdirSync(path.dirname(this.file)) });
              print(this, settings, done);
            },
          });
          windows.push(this);
        }
        async loadFile(file) {
          this.file = file;
          await load(this, file);
        }
        isDestroyed() {
          return !this.alive;
        }
        destroy() {
          this.alive = false;
          this.emit('closed');
        }
      }
      return { BrowserWindow: FakeWindow, windows, prints };
    }
    /** Mesin cetak tiruan yang mencatat cara yang diminta. */
    function fakeEngine(change = {}) {
      const asked = [];
      const renderSheets = async (payload) => {
        asked.push(payload.quality);
        const made = { ok: true, sheetCount: 3, pageCount: 3, landscape: false, paper: { name: 'A4', width: W, height: H }, dpi: 300 };
        if (change[payload.quality]) return change[payload.quality](made);
        fs.mkdirSync(payload.outputDir, { recursive: true });
        const file = path.join(payload.outputDir, payload.quality === 'text' ? 'lembar.pdf' : 'lembar-00001.jpg');
        fs.writeFileSync(file, 'x');
        return payload.quality === 'text' ? { ...made, pdf: file } : { ...made, files: [file] };
      };
      return { asked, renderSheets };
    }
    const settled = () => new Promise((resolve) => setTimeout(resolve, 60));
    const workDirs = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pdfpro-cetak-'));
    /** Komputer yang sibuk bisa butuh lebih dari sekejap untuk menghapus foldernya. */
    const emptied = async (count) => {
      for (const end = Date.now() + 5000; workDirs().length > count && Date.now() < end; ) await settled();
      assert.equal(workDirs().length, count, 'folder sementaranya dibersihkan');
    };

    await test('Perintah cetaknya sama untuk kedua cara, dan hanya dikirim setelah penampil memuat semua lembar', async () => {
      const payload = { silent: true, color: false, copies: 2, collate: false, duplex: 'longEdge', deviceName: 'Kantor' };
      const expected = {
        silent: true, printBackground: true, color: false, copies: 2, collate: false, landscape: false,
        pageSize: { width: 210002, height: 297000 }, margins: { marginType: 'none' }, duplexMode: 'longEdge', deviceName: 'Kantor',
      };
      let asked = 0;
      const text = fakeWindows({ viewer: async () => (++asked < 4 ? null : 3) });
      const engine = fakeEngine();
      const before = workDirs().length;
      const res = ok(await printDocument({ ...payload, quality: 'text' }, { ...engine, ...text }));
      assert.deepEqual([res.asText, res.sheetCount, res.warnings, engine.asked, asked], [true, 3, undefined, ['text'], 4]);
      assert.deepEqual(text.prints.map((x) => x.settings), [expected]);
      assert.equal(path.basename(text.prints[0].file), 'lembar.pdf');
      assert.deepEqual([text.windows[0].options.show, text.windows[0].options.webPreferences], [false, { sandbox: true }]);

      const picture = fakeWindows();
      const plain = ok(await printDocument(payload, { ...fakeEngine(), ...picture }));
      assert.equal(plain.asText, false, 'bawaannya tetap gambar');
      assert.deepEqual(picture.prints.map((x) => x.settings), [expected]);
      assert.equal(path.basename(picture.prints[0].file), 'cetak.html');
      assert.equal(picture.windows[0].options.webPreferences.javascript, false);
      await settled();
      assert.deepEqual([workDirs().length, text.windows[0].alive, picture.windows[0].alive], [before, false, false], 'jendela dan file sementaranya dibereskan');
    });

    await test('Gagal sebelum dikirim: lembarnya disiapkan ulang sebagai gambar, dan pengguna diberi tahu', async () => {
      const dying = async (win) => {
        if (win.file.endsWith('.pdf')) win.webContents.emit('render-process-gone');
        return null;
      };
      const cases = {
        'mesin gagal': [{ text: () => ({ ok: false, error: 'memori habis' }) }, {}],
        'mesin mati': [{ text: () => { throw new Error('proses berhenti'); } }, {}],
        'mesin memilih gambar sendiri': [{ text: (made) => ({ ...made, files: [], warnings: ['alasan'] }) }, {}, /^alasan$/],
        'jumlah lembarnya lain': [{}, { viewer: async () => 2 }],
        'penampil tidak pernah siap': [{}, { viewer: async () => null }],
        'penampil menolak ditanya': [{}, { viewer: async () => { throw new Error('mati'); } }],
        'jendelanya mati': [{}, { viewer: dying }],
        'PDF tidak bisa dimuat': [{}, { load: async (_win, file) => { if (file.endsWith('.pdf')) throw new Error('ERR_FAILED'); } }],
      };
      for (const [name, [change, act, warning = /Cara teks asli gagal disiapkan, jadi dokumen ini dicetak sebagai gambar/]] of Object.entries(cases)) {
        const fake = fakeWindows(act);
        const res = ok(await printDocument({ quality: 'text' }, { ...fakeEngine(change), ...fake, viewerTimeout: 200 }));
        assert.deepEqual([fake.prints.length, path.basename(fake.prints[0].file), res.asText], [1, 'cetak.html', false], name);
        assert.match(res.warnings.join(), warning, name);
      }
    });

    await test('Sesudah diserahkan ke Windows tidak pernah dicetak ulang, apa pun jawabannya', async () => {
      const answers = [
        [(_win, _options, done) => done(false, 'Invalid printer settings'), /Printer ini menolak pengaturan cetak atau sedang offline/],
        [(_win, _options, done) => done(false, 'Print job failed'), /Printer gagal mencetak \(Print job failed\)/],
        [(_win, _options, done) => done(false, 'Print job canceled'), /Pencetakan dibatalkan/],
        [(win) => win.webContents.emit('render-process-gone'), /Pengiriman ke printer terputus\. Periksa dulu antrean printer/],
        [(win) => win.destroy(), /Pengiriman ke printer terputus/],
        [() => { throw new Error('pilihan salah'); }, /Dokumen gagal dicetak/],
      ];
      for (const quality of ['text', 'picture']) {
        for (const [print, message] of answers) {
          const fake = fakeWindows({ print });
          const engine = fakeEngine();
          const res = await printDocument({ quality, silent: true }, { ...engine, ...fake });
          assert.equal(res.ok, false);
          assert.match(res.error, message);
          assert.equal(Boolean(res.canceled), /dibatalkan/.test(res.error));
          assert.deepEqual([fake.prints.length, engine.asked], [1, [quality]], String(message));
        }
      }
    });

    await test('Batal sebelum dikirim menghentikan semuanya; sesudahnya hanya memberi tahu', async () => {
      for (const quality of ['text', 'picture']) {
        const early = new AbortController();
        const fake = fakeWindows();
        const engine = fakeEngine();
        const res = await printDocument({ quality }, { ...fake, signal: early.signal, renderSheets: (p) => { early.abort(); return engine.renderSheets(p); } });
        assert.deepEqual([res.canceled, res.cancelled, fake.prints.length, engine.asked.length], [true, true, 0, 1]);
      }
      const waiting = new AbortController();
      const slow = fakeWindows({ viewer: async () => { waiting.abort(); return null; } });
      const res = await printDocument({ quality: 'text' }, { ...fakeEngine(), ...slow, signal: waiting.signal });
      assert.deepEqual([res.canceled, slow.prints.length, slow.windows.length], [true, 0, 1], 'tidak lanjut ke cara gambar');

      for (const answered of [true, false]) {
        const late = new AbortController();
        let answer = null;
        const sending = fakeWindows({ print: (_win, _options, done) => { answer = done; setTimeout(() => late.abort(), 10); } });
        const told = await printDocument({ quality: 'text' }, { ...fakeEngine(), ...sending, signal: late.signal, letGo: answered ? 2000 : 300 });
        assert.match(told.error, /sudah diserahkan ke Windows.*Batalkan lewat dialog cetak atau antrean printer/);
        assert.equal(told.canceled, undefined);
        await settled();
        assert.equal(sending.windows[0].alive, true, 'jendelanya masih dipakai Windows');
        if (answered) answer(true, '');
        else await new Promise((resolve) => setTimeout(resolve, 300)); // Windows tidak pernah menjawab
        await settled();
        assert.deepEqual([sending.windows[0].alive, fs.existsSync(sending.windows[0].file)], [false, false]);
      }
    });

    await test('Batal selagi lembarnya disiapkan langsung dijawab, dan penyiapannya berhenti di lembar berikutnya', async () => {
      const long = makePdf('panjang.pdf', Array.from({ length: 60 }, () => ({})));
      const before = workDirs().length;
      for (const quality of ['text', 'picture']) {
        const cancel = new AbortController();
        let [sheets, work] = [0, null];
        const fake = fakeWindows();
        const renderSheets = (payload) => (work = renderPrintSheets(payload, () => ++sheets === 1 && cancel.abort()));
        const res = await printDocument({ quality, filePath: long, dpi: 150 }, { ...fake, renderSheets, signal: cancel.signal });
        assert.deepEqual([res.canceled, fake.windows.length], [true, 0]);
        assert.ok(sheets < 10, `${quality}: baru dijawab sesudah ${sheets} lembar`);
        assert.equal((await work).ok, false);
        assert.ok(sheets < 50, `${quality}: tetap menyiapkan ${sheets} lembar`);
      }
      await emptied(before);
    });

    await test('Folder sementara yang masih ditahan program lain tetap terhapus sesudah dilepas', async () => {
      const before = workDirs().length;
      const { renderSheets } = fakeEngine();
      let holder = null;
      const held = async (payload) => {
        const made = await renderSheets(payload);
        // Seperti antivirus: folder yang menjadi folder kerja program lain tidak bisa dihapus Windows.
        holder = spawn(process.execPath, ['-e', 'console.log(1);setTimeout(() => {}, 60000)'], { cwd: payload.outputDir, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
        await new Promise((resolve) => holder.stdout.once('data', resolve));
        return made;
      };
      assert.equal((await printDocument({ quality: 'text', filePath: upright, dpi: 72 }, { ...fakeWindows(), renderSheets: held })).ok, true);
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(workDirs().length, before + 1, 'foldernya memang sedang ditahan');
      holder.kill();
      await emptied(before);
    });

    await test('Perubahan yang belum disimpan tidak pernah diganti diam-diam dengan isi file di disk', async () => {
      const lost = { sessionId: 'sudah-hilang', dirty: true, filePath: upright };
      for (const quality of ['text', 'picture']) assert.equal((await renderPrintSheets({ ...lost, quality, outputDir: p(`hilang-${quality}`) })).code, 'SESSION_LOST');
      assert.equal((await renderPrintSheets({ ...lost, maxEdge: 100 })).code, 'SESSION_LOST', 'pratinjau');

      // Mesin pembaca mati selagi menyiapkan teks aslinya; proses penggantinya tidak mengenal sesinya lagi.
      const stopped = { ok: false, code: 'ENGINE_STOPPED', error: 'Mesin PDF berhenti mendadak.' };
      const fake = fakeWindows();
      const res = await printDocument({ ...lost, quality: 'text', dpi: 72 }, { ...fake, renderSheets: async (payload) => (payload.quality === 'text' ? stopped : renderPrintSheets(payload)) });
      assert.deepEqual([res.ok, res.code, fake.prints.length], [false, 'SESSION_LOST', 0]);
      assert.match(res.error, /perlu dibuka ulang.*lalu cetak lagi/);
    });

    await test('Halaman dihapus atau dokumen ditutup selagi lembarnya disiapkan: tidak ada yang tercetak dengan halaman yang bergeser', async () => {
      const acts = {
        'halaman dihapus': (sessionId) => session.sessionPages({ sessionId, op: 'delete', pages: [0] }),
        'dokumen ditutup': (sessionId) => session.sessionClose({ sessionId }),
      };
      for (const [name, act] of Object.entries(acts)) {
        for (const quality of ['text', 'picture']) {
          const { sessionId } = ok(await session.sessionOpen({ filePath: upright }));
          let done = null;
          const fake = fakeWindows({ viewer: async () => 6 });
          const renderSheets = (payload) => renderPrintSheets(payload, () => (done ||= act(sessionId)));
          const res = await printDocument({ sessionId, dirty: true, filePath: upright, quality, dpi: 72 }, { ...fake, renderSheets });
          await done;
          assert.deepEqual([res.ok, fake.prints.length], [false, 0], `${name}, ${quality}`);
          assert.match(res.error, /Belum ada yang dicetak.*cetak lagi|perlu dibuka ulang/, name);
          await session.sessionClose({ sessionId });
        }
      }
      // Komentar baru tidak menggeser apa pun, jadi cetakannya jalan terus; kalau perlu sebagai gambar.
      for (const quality of ['text', 'picture']) {
        const { sessionId } = ok(await session.sessionOpen({ filePath: upright }));
        let noted = null;
        const fake = fakeWindows({ viewer: async () => 6 });
        const note = () => (noted ||= session.sessionAnnotate({ sessionId, actions: [{ action: 'create', spec: { type: 'note', pageIndex: 5, xNorm: 0.5, yNorm: 0.5, wNorm: 0.04, hNorm: 0.03, contents: 'x' } }] }));
        ok(await printDocument({ sessionId, dirty: true, filePath: upright, quality, dpi: 72 }, { ...fake, renderSheets: (payload) => renderPrintSheets(payload, note) }));
        ok(await noted);
        assert.equal(fake.prints.length, 1);
        await session.sessionClose({ sessionId });
      }
    });

    console.log(`\nHasil: ${passed}/${total} pengujian cetak sebagai teks asli lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
