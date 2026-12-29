const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const core = require('../src/main/pdf-core');
const optimizer = require('../src/main/pdf-optimize-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { ColorSpace, Matrix } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-optimize-test-'));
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

  // ---------------------------------------------------------------- gambar uji
  const byte = (v) => Math.max(0, Math.min(255, Math.round(v)));

  /** Piksel RGB mirip foto: gradasi, gelombang, dan butir halus. `seed` membuat tiap gambar berbeda. */
  function photo(width, height, seed = 1) {
    const px = Buffer.alloc(width * height * 3);
    for (let y = 0, o = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const wave = Math.sin((x / width) * 14 + seed) * Math.cos((y / height) * 11 - seed);
        const grain = ((Math.imul(x * 73 + y * 151 + seed, 2654435761) >>> 24) % 9) - 4;
        px[o++] = byte(110 + (90 * x) / width + 40 * wave + grain);
        px[o++] = byte(90 + (90 * y) / height - 30 * wave + grain);
        px[o++] = byte(170 - (80 * x) / width + 35 * wave + grain);
      }
    }
    return px;
  }

  /** Empat bidang warna (merah, hijau / biru, kuning) untuk menguji arah gambar. */
  function quadrants(width, height) {
    const colors = [[220, 30, 30], [30, 170, 40], [30, 60, 220], [240, 220, 40]];
    const px = Buffer.alloc(width * height * 3);
    for (let y = 0, o = 0; y < height; y++) for (let x = 0; x < width; x++) for (const v of colors[(y * 2 >= height ? 2 : 0) + (x * 2 >= width ? 1 : 0)]) px[o++] = v;
    return px;
  }

  function jpegOf(data, width, height, { n = 3, quality = 92, dpi = 0 } = {}) {
    const pixmap = new mupdf.Pixmap(n === 1 ? ColorSpace.DeviceGray : ColorSpace.DeviceRGB, [0, 0, width, height], false);
    pixmap.getPixels().set(data);
    const jpeg = Buffer.from(pixmap.asJPEG(quality, false));
    pixmap.destroy();
    assert.equal(jpeg.toString('latin1', 6, 10), 'JFIF');
    jpeg[13] = dpi ? 1 : 0; // satuan kerapatan: 1 = titik per inci, 0 = tanpa keterangan
    jpeg.writeUInt16BE(dpi || 1, 14);
    jpeg.writeUInt16BE(dpi || 1, 16);
    return jpeg;
  }

  function withOrientation(jpeg, orientation) {
    const exif = Buffer.from('Exif\0\0II*\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\0\0\0\0\0\0\0\0', 'latin1');
    exif.writeUInt16LE(orientation, 24);
    const head = Buffer.from([0xff, 0xe1, 0, exif.length + 2]);
    return Buffer.concat([jpeg.subarray(0, 2), head, exif, jpeg.subarray(2)]);
  }

  const jpegSegment = (marker, text) => Buffer.concat([Buffer.from([0xff, marker, (text.length + 2) >> 8, (text.length + 2) & 255]), Buffer.from(text, 'latin1')]);

  function pngOf(data, width, height, channels, dpi = 0, interlaced = false) {
    const chunk = (type, body) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length, 0);
      head.write(type, 4, 'latin1');
      const tail = Buffer.alloc(4);
      tail.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])), 0);
      return Buffer.concat([head, body, tail]);
    };
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = { 1: 0, 3: 2, 4: 6 }[channels];
    ihdr[12] = interlaced ? 1 : 0;
    const phys = Buffer.alloc(9);
    phys.writeUInt32BE(Math.round(dpi / 0.0254), 0);
    phys.writeUInt32BE(Math.round(dpi / 0.0254), 4);
    phys[8] = 1;
    // Adam7: tujuh putaran [x awal, y awal, langkah x, langkah y]
    const passes = interlaced ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
    const rows = [];
    for (const [x0, y0, dx, dy] of passes) {
      for (let y = y0; y < height; y += dy) {
        rows.push(Buffer.from([0]));
        for (let x = x0; x < width; x += dx) rows.push(data.subarray((y * width + x) * channels, (y * width + x + 1) * channels));
      }
    }
    return Buffer.concat([
      Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
      chunk('IHDR', ihdr),
      ...(dpi ? [chunk('pHYs', phys)] : []),
      chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }

  /** GIF dengan kode LZW selebar 8 bit (kamus dikosongkan sebelum kodenya melebar). `frames` = nomor warna per piksel. */
  function gifOf(frames, width, height, palette, clearIndex) {
    const size = (v) => [v & 255, v >> 8];
    const parts = [Buffer.from('GIF89a', 'latin1'), Buffer.from([...size(width), ...size(height), 0xf6, 0, 0]), Buffer.concat([Buffer.from(palette.flat()), Buffer.alloc(384 - palette.length * 3)])];
    for (const indexes of frames) {
      const codes = [];
      indexes.forEach((v, i) => codes.push(...(i % 100 ? [v] : [128, v])));
      codes.push(129);
      parts.push(Buffer.from([0x21, 0xf9, 4, 1, 10, 0, clearIndex, 0, 0x2c, 0, 0, 0, 0, ...size(width), ...size(height), 0, 7]));
      for (let i = 0; i < codes.length; i += 255) parts.push(Buffer.from([Math.min(255, codes.length - i), ...codes.slice(i, i + 255)]));
      parts.push(Buffer.from([0]));
    }
    return Buffer.concat([...parts, Buffer.from([0x3b])]);
  }

  /** TIFF tanpa kompresi; satu direktori per bingkai. */
  function tiffOf(frames) {
    const parts = [Buffer.from([0x49, 0x49, 42, 0, 0, 0, 0, 0])];
    let size = 8;
    const add = (bytes) => {
      parts.push(bytes);
      size += bytes.length;
      return size - bytes.length;
    };
    let link = (at) => parts[0].writeUInt32LE(at, 4);
    for (const { data, width, height, n = 3, dpi = 100 } of frames) {
      const strip = add(data.length % 2 ? Buffer.concat([data, Buffer.alloc(1)]) : data);
      const rational = Buffer.alloc(8);
      rational.writeUInt32LE(dpi, 0);
      rational.writeUInt32LE(1, 4);
      const resolution = add(rational);
      const bits = add(Buffer.from([8, 0, 8, 0, 8, 0]));
      const entries = [[256, 4, 1, width], [257, 4, 1, height], [258, 3, n, n === 1 ? 8 : bits], [259, 3, 1, 1], [262, 3, 1, n === 1 ? 1 : 2], [273, 4, 1, strip], [277, 3, 1, n], [278, 4, 1, height], [279, 4, 1, data.length], [282, 5, 1, resolution], [283, 5, 1, resolution], [296, 3, 1, 2]];
      const dir = Buffer.alloc(2 + entries.length * 12 + 4);
      dir.writeUInt16LE(entries.length, 0);
      entries.forEach(([tag, type, count, value], i) => {
        dir.writeUInt16LE(tag, 2 + i * 12);
        dir.writeUInt16LE(type, 4 + i * 12);
        dir.writeUInt32LE(count, 6 + i * 12);
        dir.writeUInt32LE(value, 10 + i * 12);
      });
      link(add(dir));
      link = (at) => dir.writeUInt32LE(at, dir.length - 4);
    }
    return Buffer.concat(parts);
  }

  // ---------------------------------------------------------------- PDF uji
  const num = (v) => +v.toFixed(3);
  const line = (text, x, y, size = 12, font = 'F1') => `BT /${font} ${size} Tf ${num(x)} ${num(y)} Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET`;
  const draw = (name, x, y, w, h) => `q ${w} 0 0 ${h} ${x} ${y} cm /${name} Do Q`;

  /** pages: [{ ops, width, height, rotate, images: { Nama: rujukan } }]; `after(doc)` untuk tambahan lain. */
  function makePdf(name, build, saveOptions = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const { pages, after } = build(doc);
    for (const pg of pages) {
      const obj = doc.addPage([0, 0, pg.width || 595, pg.height || 842], pg.rotate || 0, doc._toPDFObject({ Font: { F1: font, ...(pg.fonts || {}) }, XObject: pg.images || {} }), [].concat(pg.ops || []).join('\n'));
      doc.insertPage(-1, obj);
    }
    after?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(saveOptions).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const rawImage = (doc, data, width, height, extra = {}) =>
    doc.addStream(data, { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: 'DeviceRGB', ...extra });
  const jpegImage = (doc, jpeg, width, height, extra = {}) =>
    doc.addRawStream(jpeg, { Type: 'XObject', Subtype: 'Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: 'DeviceRGB', Filter: 'DCTDecode', ...extra });

  const open = (file, password = '') => core.openAuthenticatedPdf(mupdf, file, password);
  const pageText = (doc, i = 0) => doc.loadPage(i).toStructuredText('preserve-whitespace').asText();
  const allText = (file, password) => {
    const doc = open(file, password);
    return Array.from({ length: doc.countPages() }, (_, i) => pageText(doc, i)).join('\f');
  };
  function render(file, i = 0, scale = 1, space = ColorSpace.DeviceRGB) {
    const doc = typeof file === 'string' ? open(file) : file;
    const px = doc.loadPage(i).toPixmap(Matrix.scale(scale, scale), space, false, true);
    const n = px.getNumberOfComponents();
    const out = { width: px.getWidth(), height: px.getHeight(), n, data: Buffer.from(px.getPixels()) };
    px.destroy();
    return { ...out, at: (x, y) => [...out.data.subarray((y * out.width + x) * n, (y * out.width + x) * n + n)] };
  }
  /** Kemiripan dua gambar dalam desibel; di atas 30 sulit dibedakan mata. */
  function likeness(a, b) {
    assert.deepEqual([a.width, a.height], [b.width, b.height]);
    let sum = 0;
    for (let i = 0; i < a.data.length; i++) sum += (a.data[i] - b.data[i]) ** 2;
    return sum ? 10 * Math.log10(65025 / (sum / a.data.length)) : 99;
  }
  const near = (color, expected, tolerance = 40) => color.every((v, i) => Math.abs(v - expected[i]) <= tolerance);
  const RED = [220, 30, 30], GREEN = [30, 170, 40], BLUE = [30, 60, 220], YELLOW = [240, 220, 40];

  /** Semua image XObject di sebuah PDF (tanpa yang berperan sebagai mask). */
  function imagesIn(file, password) {
    const doc = open(file, password);
    const list = [];
    const masks = new Set();
    for (let i = 1; i < doc.countObjects(); i++) {
      const ref = doc.newIndirect(i);
      if (!ref.isStream() || String(ref.get('Subtype')) !== '/Image') continue;
      for (const key of ['SMask', 'Mask']) if (ref.get(key).isStream()) masks.add(ref.get(key).asIndirect());
      list.push({ num: i, ref, width: ref.get('Width').asNumber(), height: ref.get('Height').asNumber(), bpc: ref.get('BitsPerComponent').asNumber(), filter: String(ref.get('Filter')).slice(1), raw: Buffer.from(ref.readRawStream().asUint8Array()) });
    }
    return list.filter((im) => !masks.has(im.num));
  }
  const decodeImage = (file) => {
    const image = new mupdf.Image(fs.readFileSync(file));
    const px = image.toPixmap();
    return { width: px.getWidth(), height: px.getHeight(), n: px.getNumberOfComponents(), alpha: Boolean(px.getAlpha()), data: Buffer.from(px.getPixels()) };
  };
  const hasWarning = (res, pattern) => (res.warnings || []).some((w) => pattern.test(w));

  /** Jalankan `fn` selagi MuPDF dipaksa gagal dengan `message` setiap membuka halaman ke-`index`. */
  async function whilePageFails(index, message, fn) {
    const original = mupdf.PDFDocument.prototype.loadPage;
    mupdf.PDFDocument.prototype.loadPage = function (i) {
      if (i === index) throw new Error(message);
      return original.call(this, i);
    };
    try {
      return await fn();
    } finally {
      mupdf.PDFDocument.prototype.loadPage = original;
    }
  }

  /** Dokumen lengkap: foto 288 DPI, teks, garis, tautan, formulir, dan daftar isi. */
  const PHOTO = [1200, 900];
  const richPdf = (name = 'lengkap.pdf', save = 'compress') =>
    makePdf(
      name,
      (doc) => {
        const im = jpegImage(doc, jpegOf(photo(...PHOTO), ...PHOTO), ...PHOTO);
        return {
          pages: [
            { ops: [line('Laporan Panen Kebun Sei Rokan', 60, 760, 18), '0.1 0.3 0.8 rg 60 730 300 6 re f 0 g', draw('Foto', 60, 480, 300, 225), line('Produksi naik 12,5 persen.', 60, 440)], images: { Foto: im } },
            { ops: [line('Halaman kedua: rincian', 60, 760), draw('Foto', 60, 600, 150, 112.5)], images: { Foto: im } },
          ],
          after: () => {
            const page = doc.loadPage(0);
            page.createLink([60, 400, 200, 420], 'https://contoh.id/panen');
            page.createLink([60, 420, 200, 440], doc.formatLinkURI({ type: 'Fit', chapter: 0, page: 1 }));
            const note = page.createAnnotation('Highlight');
            note.setQuadPoints([[60, 390, 230, 390, 60, 405, 230, 405]]);
            note.setContents('Periksa angka ini');
            note.update();
            const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(Nama)', V: '(Budi Santoso)', DA: '(/Helv 12 Tf 0 g)', Rect: [60, 300, 260, 320], F: 4 });
            field.put('P', doc.findPage(0));
            doc.findPage(0).get('Annots').push(field);
            const form = doc.addObject({ Fields: [field], DA: '(/Helv 12 Tf 0 g)', DR: { Font: { Helv: doc.addSimpleFont(new mupdf.Font('Helvetica')) } } });
            doc.getTrailer().get('Root').put('AcroForm', form);
            for (const w of doc.loadPage(0).getWidgets()) w.update();
            core.writeOutline(mupdf, doc, [{ title: 'Ringkasan', pageIndex: 0, children: [{ title: 'Rincian', pageIndex: 1 }] }]);
          },
        };
      },
      save
    );

  console.log('\nMenjalankan pengujian optimasi & gambar (pdf-optimize-engine)...\n');
  try {
    // ============================================================== compressPdf
    await test('Kompresi: teks, garis, tautan, komentar, formulir, dan daftar isi tetap hidup di semua tingkat', async () => {
      const source = richPdf();
      const before = open(source);
      const links = (doc) => doc.loadPage(0).getLinks().map((l) => l.getURI());
      const outline = (doc) => JSON.stringify(doc.loadOutline().map((o) => [o.title, o.page, (o.down || []).map((c) => c.title)]));
      for (const level of ['lossless', 'balanced', 'maximum']) {
        const res = await optimizer.compressPdf({ filePath: source, level, outputPath: p(`lengkap-${level}.pdf`) });
        assert.equal(res.ok, true, res.error);
        const doc = open(res.outputPath);
        assert.equal(allText(res.outputPath), allText(source), `teks berubah di tingkat ${level}`);
        assert.ok(pageText(doc).includes('Produksi naik 12,5 persen.'));
        assert.deepEqual(links(doc), links(before));
        assert.equal(outline(doc), outline(before));
        assert.equal(doc.loadPage(0).getAnnotations().length, 1);
        const [field] = doc.loadPage(0).getWidgets();
        assert.equal(field.getValue(), 'Budi Santoso');
        // Garis biru tetap vektor: pada pembesaran 8× tepinya setajam aslinya
        assert.ok(likeness(render(source, 0, 2), render(res.outputPath, 0, 2)) > 32, `tampilan ${level}`);
        assert.ok(res.outputSize <= res.originalSize && fs.statSync(res.outputPath).size === res.outputSize);
      }
    });

    await test('Kompresi menghemat nyata dan melaporkan angkanya dengan benar', async () => {
      const source = richPdf();
      const [lossless, balanced, maximum] = await Promise.all(['lossless', 'balanced', 'maximum'].map((level) => optimizer.compressPdf({ filePath: source, level, outputPath: p(`hemat-${level}.pdf`) })));
      assert.ok(balanced.outputSize < lossless.outputSize * 0.4 && maximum.outputSize < balanced.outputSize);
      assert.equal(balanced.originalSize, fs.statSync(source).size);
      assert.equal(balanced.savedBytes, balanced.originalSize - balanced.outputSize);
      assert.equal(balanced.savedPercent, Math.round((balanced.savedBytes / balanced.originalSize) * 1000) / 10);
      assert.equal(balanced.pageCount, 2);
      assert.equal(balanced.imagesProcessed, 1);
      assert.equal(balanced.unchanged, false);
      // Lokasi baku: di samping sumber, tidak menimpa hasil sebelumnya
      const first = await optimizer.compressPdf({ filePath: source, level: 'lossless' });
      const second = await optimizer.compressPdf({ filePath: source, level: 'lossless' });
      assert.equal(first.outputFileName, 'lengkap_compressed.pdf');
      assert.notEqual(first.outputPath, second.outputPath);
    });

    await test('Kompresi tidak pernah menghasilkan file yang lebih besar dari aslinya', async () => {
      const small = makePdf('kecil.pdf', () => ({ pages: Array.from({ length: 6 }, (_, i) => ({ ops: line(`Surat pendek halaman ${i + 1}`, 60, 760) })) }), 'garbage=4,compress,objstms');
      for (const level of ['lossless', 'balanced', 'maximum']) {
        const once = await optimizer.compressPdf({ filePath: small, level, outputPath: p('sekali.pdf') });
        assert.ok(once.ok && once.outputSize <= once.originalSize, `${level}: ${once.originalSize} → ${once.outputSize}`);
        const twice = await optimizer.compressPdf({ filePath: once.outputPath, level, outputPath: p('dua-kali.pdf') });
        assert.ok(twice.outputSize <= twice.originalSize);
        assert.equal(allText(twice.outputPath), allText(small));
        if (twice.unchanged) {
          assert.ok(fs.readFileSync(twice.outputPath).equals(fs.readFileSync(once.outputPath)), 'harus salinan persis');
          assert.ok(hasWarning(twice, /salinan file asli/));
          assert.equal(twice.savedBytes, 0);
        }
      }
    });

    await test('Gambar hanya diturunkan bila lebih rapat dari DPI sasaran, menurut ukuran tampil terbesarnya', async () => {
      const source = makePdf('dpi.pdf', (doc) => {
        const big = rawImage(doc, photo(1200, 900, 2), 1200, 900);
        const low = rawImage(doc, photo(200, 150, 3), 200, 150);
        return {
          pages: [
            { ops: [draw('Besar', 50, 500, 150, 112.5), draw('Rendah', 50, 300, 150, 112.5)], images: { Besar: big, Rendah: low } },
            { width: 842, height: 595, rotate: 90, ops: draw('Besar', 50, 100, 300, 225), images: { Besar: big } },
          ],
        };
      });
      // Gambar besar tampil paling lebar 300 pt (288 DPI); gambar rendah 96 DPI
      const sizes = async (payload) => {
        const res = await optimizer.compressPdf({ filePath: source, outputPath: p('dpi-hasil.pdf'), ...payload });
        assert.equal(res.ok, true, res.error);
        for (const i of [0, 1]) assert.ok(likeness(render(source, i), render(res.outputPath, i)) > 30, `halaman ${i + 1}`);
        return { res, sizes: imagesIn(res.outputPath).map((im) => `${im.width}x${im.height}`).sort() };
      };
      assert.deepEqual((await sizes({ level: 'balanced' })).sizes, ['200x150', '600x450']);
      assert.deepEqual((await sizes({ level: 'maximum' })).sizes, ['200x150', '400x300']);
      assert.deepEqual((await sizes({ level: 'lossless' })).sizes, ['1200x900', '200x150']);
      const custom = await sizes({ level: 'custom', custom: { imageDpi: 72, jpegQuality: 80 } });
      assert.deepEqual(custom.sizes, ['150x113', '300x225']);
      assert.equal(custom.res.details.imagesDownsampled, 2);
    });

    await test('Jenis gambar khusus tetap benar: transparansi, hitam-putih, palet, CMYK, dan colour key', async () => {
      const [w, h] = [900, 600];
      const rgb = photo(w, h, 5);
      const fade = Buffer.from(Array.from({ length: w * h }, (_, i) => byte(((i % w) / w) * 255)));
      const stride = Math.ceil(2400 / 8);
      const bits = Buffer.alloc(stride * 1600);
      for (let y = 0; y < 1600; y++) for (let x = 0; x < 2400; x++) if ((x >> 4) % 5 === 0 || (y >> 4) % 7 === 0) bits[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
      const indexed = Buffer.from(Array.from({ length: w * h }, (_, i) => ((i % w >> 5) + ((i / w) >> 5)) % 4));
      const cmyk = Buffer.alloc(w * h * 4);
      for (let i = 0; i < w * h; i++) cmyk.set([255 - rgb[i * 3], 255 - rgb[i * 3 + 1], 255 - rgb[i * 3 + 2], i % w < 60 ? 120 : 0], i * 4);
      const keyed = Buffer.from(rgb);
      for (let i = 0; i < w * h; i++) if ((i % w >> 6) % 3 === 0) keyed.set([0, 255, 0], i * 3);
      const source = makePdf('jenis.pdf', (doc) => {
        const mask = rawImage(doc, fade, w, h, { ColorSpace: 'DeviceGray' });
        const images = {
          Alfa: rawImage(doc, rgb, w, h, { SMask: mask }),
          Bit: rawImage(doc, bits, 2400, 1600, { BitsPerComponent: 1, ColorSpace: 'DeviceGray', Decode: [1, 0] }),
          Stensil: doc.addStream(bits, { Type: 'XObject', Subtype: 'Image', ImageMask: true, Width: 2400, Height: 1600, BitsPerComponent: 1 }),
          Palet: rawImage(doc, indexed, w, h, { ColorSpace: ['Indexed', 'DeviceRGB', 3, '(\\377\\000\\000\\000\\200\\000\\000\\000\\377\\377\\377\\000)'] }),
          Cmyk: rawImage(doc, cmyk, w, h, { ColorSpace: 'DeviceCMYK' }),
          Kunci: rawImage(doc, keyed, w, h, { Mask: [0, 0, 255, 255, 0, 0] }),
        };
        const ops = ['0.9 0.8 1 rg 0 0 595 842 re f 0 0 0.6 rg'];
        Object.keys(images).forEach((name, i) => ops.push(draw(name, 40 + (i % 2) * 270, 560 - Math.floor(i / 2) * 260, 216, 144)));
        return { pages: [{ ops, images }] };
      });
      for (const level of ['lossless', 'balanced', 'maximum']) {
        const res = await optimizer.compressPdf({ filePath: source, level, outputPath: p('jenis-hasil.pdf') });
        assert.ok(res.ok && !res.unchanged, res.error || String(res.warnings));
        const score = likeness(render(source, 0, level === 'lossless' ? 2 : 1), render(res.outputPath, 0, level === 'lossless' ? 2 : 1));
        assert.ok(score > (level === 'lossless' ? 60 : 30), `${level}: ${score.toFixed(1)} dB`);
        const list = imagesIn(res.outputPath);
        assert.equal(list.length, 6);
        assert.equal(list.filter((im) => im.ref.get('SMask').isStream()).length, 1, 'mask transparansi hilang');
        assert.equal(list.filter((im) => im.ref.get('Mask').isArray()).length, 1, 'colour key hilang');
        assert.ok(list.filter((im) => im.bpc === 1).length >= 2, 'gambar 1 bit harus tetap 1 bit');
        assert.ok(res.outputSize < res.originalSize * (level === 'lossless' ? 0.95 : 0.35), `${level}: ${res.originalSize} → ${res.outputSize}`);
      }
    });

    await test('Pindaian hitam-putih dipadatkan tanpa mengubah satu piksel pun', async () => {
      let seed = 11;
      const letters = 'aiueonmkrstldpgbyjhcw    ';
      const words = () => Array.from({ length: 75 }, () => letters[((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 12) % letters.length]).join('');
      const text = render(makePdf('sumber-pindai.pdf', () => ({ pages: [{ ops: Array.from({ length: 45 }, (_, i) => line(words(), 60, 790 - i * 16, 11)) }] })), 0, 300 / 72, ColorSpace.DeviceGray);
      const stride = Math.ceil(text.width / 8);
      const bits = Buffer.alloc(stride * text.height);
      for (let y = 0; y < text.height; y++) for (let x = 0; x < text.width; x++) if (text.data[y * text.width + x] > 127) bits[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
      const source = makePdf('pindai-hitam-putih.pdf', (doc) => {
        const image = doc.addRawStream(zlib.deflateSync(bits, { level: 9 }), { Type: 'XObject', Subtype: 'Image', Width: text.width, Height: text.height, BitsPerComponent: 1, ColorSpace: 'DeviceGray', Filter: 'FlateDecode' });
        return { pages: [{ ops: draw('Pindai', 0, 0, 595, 842), images: { Pindai: image } }] };
      });
      for (const level of ['lossless', 'maximum']) {
        const res = await optimizer.compressPdf({ filePath: source, level, outputPath: p('pindai-hasil.pdf') });
        assert.ok(res.ok && res.outputSize < res.originalSize * 0.75, `${res.originalSize} → ${res.outputSize}`);
        const [image] = imagesIn(res.outputPath);
        assert.deepEqual([image.filter, image.width, image.height, image.bpc], ['CCITTFaxDecode', text.width, text.height, 1]);
        const scale = text.width / 595;
        assert.equal(likeness(render(source, 0, scale), render(res.outputPath, 0, scale)), 99);
      }
    });

    await test('Pindaian JPEG dipadatkan tanpa mengubah JPEG-nya, dan file aslinya tetap bisa diambil kembali', async () => {
      const text = render(makePdf('sumber-jpeg.pdf', () => ({ pages: [{ ops: Array.from({ length: 18 }, (_, i) => line(`Baris ${i + 1}: catatan harian afdeling tiga`, 60, 780 - i * 20)) }] })), 0, 200 / 72);
      const jpeg = jpegOf(text.data, text.width, text.height, { quality: 80 });
      const source = makePdf('pindai-jpeg.pdf', (doc) => ({ pages: [{ ops: draw('Pindai', 0, 0, 595, 842), images: { Pindai: jpegImage(doc, jpeg, text.width, text.height) } }] }));
      const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('pindai-jpeg-hasil.pdf') });
      assert.ok(res.ok && res.outputSize < res.originalSize * 0.75, res.error || `${res.originalSize} → ${res.outputSize}`);
      assert.equal(likeness(render(source, 0, 2), render(res.outputPath, 0, 2)), 99);
      const taken = await optimizer.extractImages({ filePath: res.outputPath, outputDir: p('pindai-jpeg') });
      assert.ok(taken.ok && taken.files[0].original && fs.readFileSync(taken.files[0].outputPath).equals(jpeg), 'JPEG asli berubah');
    });

    await test('JPEG terbungkus ASCII85: bungkus, lokasi foto, dan video yang menempel dibuang tanpa mengubah gambar', async () => {
      const plain = jpegOf(photo(320, 240), 320, 240, { quality: 90 });
      const tail = Buffer.concat([Buffer.from('MotionPhoto_Data'), photo(90, 90, 9)]);
      const jpeg = Buffer.concat([plain.subarray(0, 20), jpegSegment(0xe1, 'Exif\0\0LOKASI-RAHASIA'), plain.subarray(20), tail]);
      const ascii85 = (bytes) => {
        let out = '';
        for (let i = 0; i < bytes.length; i += 4) {
          const part = bytes.subarray(i, i + 4);
          let v = 0;
          for (let k = 0; k < 4; k++) v = v * 256 + (part[k] || 0);
          const digits = [52200625, 614125, 7225, 85, 1].map((unit) => String.fromCharCode(33 + (Math.floor(v / unit) % 85)));
          out += v === 0 && part.length === 4 ? 'z' : digits.slice(0, part.length + 1).join('');
        }
        return Buffer.from(`${out}~>`, 'latin1');
      };
      const source = makePdf('ascii85.pdf', (doc) => ({ pages: [{ ops: draw('Foto', 60, 400, 320, 240), images: { Foto: jpegImage(doc, ascii85(jpeg), 320, 240, { Filter: ['ASCII85Decode', 'DCTDecode'] }) } }] }));
      const res = await optimizer.compressPdf({ filePath: source, level: 'custom', custom: { imageDpi: 0, jpegQuality: 0, removeMetadata: true }, outputPath: p('ascii85-hasil.pdf') });
      assert.ok(res.ok && !res.unchanged, res.error || String(res.warnings));
      assert.equal(likeness(render(source), render(res.outputPath)), 99);
      const [image] = imagesIn(res.outputPath);
      const kept = image.filter === 'DCTDecode' ? image.raw : zlib.inflateSync(image.raw); // boleh dibungkus Flate bila lebih kecil
      assert.ok(!image.filter.includes('ASCII85') && kept.equals(plain), image.filter);

      // Foto bergerak dari ponsel: videonya tidak ikut ditanam saat foto dijadikan PDF
      fs.writeFileSync(p('bergerak.jpg'), jpeg);
      const made = await optimizer.imagesToPdf({ imagePaths: [p('bergerak.jpg')], pageSize: 'auto', outputPath: p('bergerak.pdf') });
      assert.ok(made.ok && imagesIn(made.outputPath)[0].raw.equals(jpeg.subarray(0, jpeg.length - tail.length)), made.error);
    });

    await test('Profil warna ICC tetap dipakai setelah gambar dikompres ulang', async () => {
      // Profil RGB kecil dengan primer merah dan hijau yang sengaja ditukar: kehilangannya langsung terlihat
      const fixed = (v) => {
        const b = Buffer.alloc(4);
        b.writeInt32BE(Math.round(v * 65536), 0);
        return b;
      };
      const xyz = (...v) => Buffer.concat([Buffer.from('XYZ \0\0\0\0', 'latin1'), ...v.map(fixed)]);
      const curve = Buffer.from('curv\0\0\0\0\0\0\0\x01\x02\x33\0\0', 'latin1');
      const desc = Buffer.concat([Buffer.from('desc\0\0\0\0\0\0\0\x05Uji1\0', 'latin1'), Buffer.alloc(79)]);
      const tags = [['desc', desc], ['wtpt', xyz(0.9642, 1, 0.8249)], ['rXYZ', xyz(0.3851, 0.7169, 0.0971)], ['gXYZ', xyz(0.4361, 0.2225, 0.0139)], ['bXYZ', xyz(0.1431, 0.0606, 0.7141)], ['rTRC', curve], ['gTRC', curve], ['bTRC', curve]];
      const table = Buffer.alloc(4 + tags.length * 12);
      table.writeUInt32BE(tags.length, 0);
      const bodies = [];
      let at = 128 + table.length;
      tags.forEach(([name, body], i) => {
        table.write(name, 4 + i * 12, 'latin1');
        table.writeUInt32BE(at, 8 + i * 12);
        table.writeUInt32BE(body.length, 12 + i * 12);
        bodies.push(body, Buffer.alloc(-body.length & 3));
        at += body.length + (-body.length & 3);
      });
      const header = Buffer.alloc(128);
      header.writeUInt32BE(at, 0);
      header.write('\x02\x10\0\0mntrRGB XYZ ', 8, 'latin1');
      header.write('acsp', 36, 'latin1');
      Buffer.concat([fixed(0.9642), fixed(1), fixed(0.8249)]).copy(header, 68);
      const icc = Buffer.concat([header, table, ...bodies]);

      const [w, h] = [900, 600];
      const source = makePdf('icc.pdf', (doc) => {
        const profile = doc.addStream(icc, { N: 3, Alternate: 'DeviceRGB' });
        const plain = rawImage(doc, quadrants(w, h), w, h);
        const managed = rawImage(doc, photo(w, h, 4).map((v, i) => (Math.floor(i / 3) % w < 300 ? RED[i % 3] : v)), w, h);
        managed.put('ColorSpace', doc._toPDFObject(['ICCBased', profile]));
        return { pages: [{ ops: [draw('Biasa', 50, 500, 216, 144), draw('Icc', 50, 300, 216, 144)], images: { Biasa: plain, Icc: managed } }] };
      });
      const before = render(source);
      assert.ok(!near(before.at(80, 480), RED, 60), 'profil uji harus mengubah warna');
      for (const level of ['balanced', 'lossless']) {
        const res = await optimizer.compressPdf({ filePath: source, level, outputPath: p('icc-hasil.pdf') });
        assert.ok(res.ok && !res.unchanged, res.error);
        assert.ok(likeness(before, render(res.outputPath)) > 32, level);
        assert.equal(imagesIn(res.outputPath).filter((im) => String(im.ref.get('ColorSpace').resolve()).includes('ICCBased')).length, 1);
      }
    });

    await test('Font tertanam dipangkas dan disatukan tanpa mengubah satu huruf pun', async () => {
      const words = ['Anggaran pemupukan 2026: Rp 1.250.000,00', 'Catatan kebun: jalan afdeling tiga rusak.'];
      const source = makePdf('font.pdf', (doc) => ({
        pages: words.map((text) => {
          const font = new mupdf.Font('Times-Roman');
          const hex = [...text].map((c) => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('');
          return { fonts: { T1: doc.addFont(font) }, ops: `BT /T1 16 Tf 60 700 Td <${hex}> Tj ET` };
        }),
      }));
      const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('font-hasil.pdf') });
      assert.ok(res.ok && res.details.fontsSubset, res.error);
      assert.ok(res.outputSize < res.originalSize * 0.5, `${res.originalSize} → ${res.outputSize}`);
      assert.equal(allText(res.outputPath), allText(source));
      assert.ok(allText(source).includes('Rp 1.250.000,00'));
      for (const i of [0, 1]) assert.equal(likeness(render(source, i, 3), render(res.outputPath, i, 3)), 99);
    });

    await test('Huruf yang baru tampil saat kotak dicentang atau layer dinyalakan tidak ikut terpangkas', async () => {
      for (const place of ['centang', 'layer', 'anotasi']) {
        const source = makePdf(`huruf-${place}.pdf`, (doc) => {
          const font = new mupdf.Font('Times-Roman');
          const embedded = doc.addFont(font);
          const show = (text, x, y) => `BT /T1 20 Tf ${x} ${y} Td <${[...text].map((c) => font.encodeCharacter(c.codePointAt(0)).toString(16).padStart(4, '0')).join('')}> Tj ET`;
          const form = (ops) => doc.addStream(ops, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 30], Resources: { Font: { T1: embedded } } });
          return {
            pages: [{ fonts: { T1: embedded }, ops: [show('Teks biasa', 60, 760), ...(place === 'layer' ? ['/OC /L BDC', show('QZXW', 62, 505), 'EMC'] : [])] }],
            after: () => {
              const root = doc.getTrailer().get('Root');
              if (place === 'layer') {
                const layer = doc.addObject({ Type: 'OCG', Name: '(Catatan)' });
                doc.findPage(0).get('Resources').put('Properties', { L: layer });
                root.put('OCProperties', { OCGs: [layer], D: { Order: [layer], OFF: [layer] } });
                return;
              }
              const states = { centang: { Subtype: 'Widget', FT: 'Btn', T: '(Setuju)', V: 'Off', AS: 'Off', F: 4, AP: { N: { Ya: form(show('QZXW', 2, 5)), Off: form('') } } }, anotasi: { Subtype: 'FreeText', F: 2, Contents: '(x)', DA: '(/T1 20 Tf)', AP: { N: form(show('QZXW', 2, 5)) } } };
              const annot = doc.addObject({ Type: 'Annot', Rect: [60, 500, 260, 530], ...states[place] });
              doc.findPage(0).put('Annots', [annot]);
              if (place === 'centang') root.put('AcroForm', { Fields: [annot] });
            },
          };
        });
        const res = await optimizer.compressPdf({ filePath: source, level: 'maximum', outputPath: p('huruf-hasil.pdf') });
        assert.equal(res.ok, true, res.error);
        const reveal = (file) => {
          const doc = open(file);
          if (place === 'layer') doc.setLayerVisible(0, true);
          if (place === 'centang') doc.findPage(0).get('Annots', 0).put('AS', 'Ya');
          if (place === 'anotasi') doc.findPage(0).get('Annots', 0).put('F', 4);
          return render(doc, 0, 2);
        };
        const before = reveal(source);
        assert.ok(likeness(before, render(source, 0, 2)) < 50, 'huruf uji harus benar-benar muncul');
        assert.equal(likeness(before, reveal(res.outputPath)), 99, `huruf hilang: ${place}`);
      }
    });

    await test('Lebar huruf pecahan di font tetap persis setelah font dipangkas', async () => {
      const widths = Array.from({ length: 95 }, (_, i) => 500 + ((i * 37) % 400) + 0.123);
      const source = makePdf('lebar-huruf.pdf', (doc) => {
        // Program font diambil dari font tertanam yang sah, lalu dipakai sebagai TrueType biasa dengan /Widths sendiri
        const system = path.join(process.env.WINDIR || 'C:/Windows', 'Fonts', 'arial.ttf');
        if (!fs.existsSync(system)) return { pages: [{ ops: line('Tanpa font uji', 60, 760) }] };
        const program = doc.addStream(fs.readFileSync(system), {});
        const descriptor = doc.addObject({ Type: 'FontDescriptor', FontName: 'ArialMT', Flags: 32, FontBBox: [-665, -325, 2000, 1040], ItalicAngle: 0, Ascent: 905, Descent: -212, CapHeight: 716, StemV: 80, FontFile2: program });
        const font = doc.addObject({ Type: 'Font', Subtype: 'TrueType', BaseFont: 'ArialMT', FirstChar: 32, LastChar: 126, Widths: widths, Encoding: 'WinAnsiEncoding', FontDescriptor: descriptor });
        return { pages: [{ fonts: { T1: font }, ops: line('Harga Rp 1.250', 60, 700, 16, 'T1') }] };
      });
      const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('lebar-hasil.pdf') });
      assert.equal(res.ok, true, res.error);
      if (allText(source).includes('Tanpa font uji')) return;
      assert.ok(res.details.fontsSubset && res.outputSize < res.originalSize * 0.3, `${res.originalSize} → ${res.outputSize}`);
      const kept = open(res.outputPath).findPage(0).get('Resources', 'Font', 'T1').get('Widths');
      assert.deepEqual(Array.from({ length: kept.length }, (_, i) => +kept.get(i).asNumber().toFixed(3)), widths.map((v) => +v.toFixed(3)));
      assert.equal(likeness(render(source, 0, 3), render(res.outputPath, 0, 3)), 99);
    });

    await test('Hasil yang tampilannya rusak tidak pernah diberikan: pengguna menerima salinan aslinya', async () => {
      const source = richPdf('jaring.pdf');
      const original = mupdf.PDFDocument.prototype.subsetFonts;
      // Pustaka sengaja dibuat keliru: teks halaman kedua hilang di tengah proses
      mupdf.PDFDocument.prototype.subsetFonts = function () {
        this.findPage(1).put('Contents', this.addStream('', {}));
      };
      try {
        const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('jaring-hasil.pdf') });
        assert.equal(res.ok, true, res.error);
        assert.ok(allText(res.outputPath).includes('Halaman kedua: rincian'), 'halaman rusak lolos pemeriksaan');
        assert.equal(likeness(render(source, 1), render(res.outputPath, 1)), 99);
      } finally {
        mupdf.PDFDocument.prototype.subsetFonts = original;
      }
    });

    await test('Tautan yang sama di tiap halaman dan layer bernama sama tidak dilebur menjadi satu', async () => {
      const source = makePdf('kembar.pdf', (doc) => ({
        pages: [0, 1, 2].map((i) => ({ ops: i ? line(`Hal ${i}`, 60, 760) : ['/OC /A BDC 1 0 0 rg 60 500 80 80 re f EMC', '/OC /B BDC 0 0 1 rg 200 500 80 80 re f EMC', ...Array(300).fill('0 g')] })),
        after: () => {
          for (const i of [0, 1, 2]) doc.findPage(i).put('Annots', [doc.addObject({ Type: 'Annot', Subtype: 'Link', Rect: [50, 700, 200, 720], Border: [0, 0, 0], A: { S: 'URI', URI: '(https://contoh.id/)' } })]);
          const layers = [0, 1].map(() => doc.addObject({ Type: 'OCG', Name: '(Dimensi)' }));
          doc.findPage(0).get('Resources').put('Properties', { A: layers[0], B: layers[1] });
          doc.getTrailer().get('Root').put('OCProperties', { OCGs: layers, D: { Order: layers, OFF: [layers[1]] } });
        },
      }));
      const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('kembar-hasil.pdf') });
      assert.ok(res.ok && !res.unchanged, res.error || String(res.warnings));
      const doc = open(res.outputPath);
      const links = [0, 1, 2].map((i) => doc.findPage(i).get('Annots', 0));
      assert.equal(new Set(links.map((l) => l.asIndirect())).size, 3, 'tautan tiga halaman menjadi satu objek');
      links.forEach((l, i) => assert.equal(l.get('P').asIndirect(), doc.findPage(i).asIndirect()));
      assert.deepEqual([0, 1].map((i) => doc.isLayerVisible(i)).sort(), [false, true]);
      const page = render(doc);
      assert.ok(near(page.at(100, 300), [255, 0, 0], 8) && near(page.at(240, 300), [255, 255, 255], 8));
    });

    await test('Resource halaman templat formulir dan sel tabel kosong yang kembar tetap ada', async () => {
      const source = makePdf('templat.pdf', (doc) => ({
        pages: [{ ops: [line('Halaman biasa', 60, 760), ...Array(300).fill('0 g')] }],
        after: () => {
          const root = doc.getTrailer().get('Root');
          const page = doc.findPage(0);
          const shared = doc.addObject({ Font: { F1: page.get('Resources', 'Font', 'F1'), F2: doc.addSimpleFont(new mupdf.Font('Courier')) } });
          page.put('Resources', shared);
          const template = doc.addObject({ Type: 'Template', MediaBox: [0, 0, 595, 842], Resources: shared, Contents: doc.addStream(line('Lembar tambahan', 60, 760, 12, 'F2'), {}) });
          root.put('Names', { Templates: { Names: ['(Lembar)', template] } });
          const tree = doc.addObject({ Type: 'StructTreeRoot' });
          const row = doc.addObject({ Type: 'StructElem', S: 'TR', P: tree });
          row.put('K', [0, 1, 2].map(() => doc.addObject({ Type: 'StructElem', S: 'TD', P: row })));
          tree.put('K', row);
          root.put('StructTreeRoot', tree);
        },
      }));
      const res = await optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('templat-hasil.pdf') });
      assert.ok(res.ok && !res.unchanged, res.error || String(res.warnings));
      const root = open(res.outputPath).getTrailer().get('Root');
      assert.equal(String(root.get('Names', 'Templates', 'Names', 1, 'Resources', 'Font', 'F2', 'BaseFont')), '/Courier', 'font halaman templat hilang');
      const cells = root.get('StructTreeRoot', 'K', 'K');
      assert.equal(new Set([0, 1, 2].map((i) => cells.get(i).asIndirect())).size, 3, 'sel kosong dilebur menjadi satu');
    });

    await test('Dokumen bertanda tangan digital disalin utuh; kompresi hanya bila diminta tegas', async () => {
      const source = makePdf('ttd.pdf', (doc) => ({
        pages: [{ ops: [line('Surat perjanjian', 60, 760), ...Array(400).fill('0 g')] }],
        after: () => {
          const value = doc.addObject({ Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached', ByteRange: [0, 10, 20, 10] });
          const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: '(TandaTangan)', V: value, Rect: [60, 600, 200, 640], F: 4 });
          doc.findPage(0).put('Annots', [field]);
          doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], SigFlags: 3 });
        },
      }), '');
      const kept = await optimizer.compressPdf({ filePath: source, level: 'maximum', outputPath: p('ttd-aman.pdf') });
      assert.ok(kept.ok && kept.unchanged && hasWarning(kept, /bertanda tangan digital/));
      assert.ok(fs.readFileSync(kept.outputPath).equals(fs.readFileSync(source)));
      const forced = await optimizer.compressPdf({ filePath: source, level: 'maximum', outputPath: p('ttd-paksa.pdf'), breakSignatures: true });
      assert.ok(forced.ok && !forced.unchanged && forced.outputSize < forced.originalSize && hasWarning(forced, /tidak berlaku lagi/));
    });

    await test('Password dan izin dokumen tetap sama setelah dikompres', async () => {
      const source = richPdf('terkunci.pdf', 'encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-3904');
      const locked = await optimizer.compressPdf({ filePath: source, level: 'balanced' });
      assert.deepEqual([locked.ok, locked.code], [false, 'PASSWORD_REQUIRED']);
      const wrong = await optimizer.compressPdf({ filePath: source, password: 'salah', level: 'balanced' });
      assert.deepEqual([wrong.ok, wrong.code], [false, 'PASSWORD_WRONG']);
      const res = await optimizer.compressPdf({ filePath: source, password: 'buka', level: 'balanced', outputPath: p('terkunci-hasil.pdf') });
      assert.ok(res.ok && !res.unchanged, res.error);
      const bytes = fs.readFileSync(res.outputPath);
      const access = (password) => {
        const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
        assert.equal(doc.needsPassword(), true);
        return [doc.authenticatePassword(password) > 0, doc.hasPermission('edit')];
      };
      assert.equal(access('salah')[0], false);
      assert.deepEqual(access('buka'), [true, false]);
      assert.deepEqual(access('pemilik'), [true, true]);
      assert.ok(allText(res.outputPath, 'buka').includes('Laporan Panen'));
    });

    await test('Tingkat custom: abu-abu, hapus metadata (termasuk lokasi foto), gambar mini, dan ratakan formulir', async () => {
      const secret = 'Orang-Rahasia';
      const base = jpegOf(photo(400, 300), 400, 300, { quality: 70 });
      const jpeg = Buffer.concat([base.subarray(0, 20), jpegSegment(0xe1, `Exif\0\0GPS ${secret}`), jpegSegment(0xfe, secret), base.subarray(20)]);
      const source = makePdf('custom.pdf', (doc) => {
        const image = jpegImage(doc, jpeg, 400, 300);
        return {
          pages: [{ ops: [line('Isi dokumen', 60, 760), draw('Foto', 60, 400, 300, 225)], images: { Foto: image } }],
          after: () => {
            doc.setMetaData('info:Author', secret);
            const xmp = () => doc.addStream(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${secret}</x:xmpmeta>`, { Type: 'Metadata', Subtype: 'XML' });
            doc.getTrailer().get('Root').put('Metadata', xmp());
            image.put('Metadata', xmp());
            const page = doc.findPage(0);
            page.put('PieceInfo', { Illustrator: { Private: doc.addStream(secret.repeat(50), {}) } });
            page.put('Thumb', rawImage(doc, photo(80, 100), 80, 100));
            const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(Kota)', V: '(Pekanbaru)', DA: '(/Helv 12 Tf 0 g)', Rect: [60, 300, 260, 320], F: 4 });
            page.put('Annots', [field]);
            doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], DA: '(/Helv 12 Tf 0 g)' });
            for (const w of doc.loadPage(0).getWidgets()) w.update();
          },
        };
      });
      const holds = (file) => {
        const doc = open(file);
        return String(doc.getTrailer()).includes(secret) || Array.from({ length: doc.countObjects() - 1 }, (_, i) => doc.newIndirect(i + 1)).some((o) => o.toString().includes(secret) || (o.isStream() && Buffer.from(o.readRawStream().asUint8Array()).includes(secret)) || (o.isStream() && !String(o.get('Filter')).includes('DCT') && Buffer.from(o.readStream().asUint8Array()).includes(secret)));
      };
      const run = (custom) => optimizer.compressPdf({ filePath: source, level: 'custom', custom: { imageDpi: 0, jpegQuality: 0, ...custom }, outputPath: p('custom-hasil.pdf') });

      const plain = await run({});
      assert.ok(plain.ok && holds(plain.outputPath), 'tanpa diminta, metadata harus tetap ada');
      assert.ok(open(plain.outputPath).findPage(0).get('Thumb').isStream());

      const clean = await run({ removeMetadata: true, removeThumbnails: true });
      assert.ok(clean.ok && !holds(clean.outputPath), 'masih ada metadata yang tertinggal');
      assert.equal(clean.details.removed.thumbnails, 1);
      assert.ok(!open(clean.outputPath).findPage(0).get('Thumb').isStream());
      assert.equal(likeness(render(source), render(clean.outputPath)), 99);
      assert.equal(open(clean.outputPath).loadPage(0).getWidgets().length, 1);

      const flat = await run({ flattenForms: true });
      const doc = open(flat.outputPath);
      assert.ok(flat.ok && hasWarning(flat, /1 kolom formulir diratakan/));
      assert.equal(doc.loadPage(0).getWidgets().length, 0);
      assert.ok(pageText(doc).includes('Pekanbaru'));

      const gray = await run({ grayscale: true });
      const picture = render(gray.outputPath).at(200, 300);
      assert.ok(gray.ok && gray.imagesProcessed === 1 && Math.max(...picture) - Math.min(...picture) <= 2, `piksel ${picture}`);
    });

    await test('Kompres membuang data privat aplikasi lain, tetapi nama stempel dari aplikasi ini tetap bisa dibaca Hapus Stempel', async () => {
      const stamp = require('../src/main/pdf-stamp-engine');
      const px = photo(1200, 900);
      const make = (name, foreign) => makePdf(name, (doc) => ({
        pages: [{ ops: [draw('Foto', 60, 300, 400, 300)], images: { Foto: rawImage(doc, px, 1200, 900) } }],
        after: () => foreign && doc.findPage(0).put('PieceInfo', { Illustrator: { Private: doc.addStream('rahasia '.repeat(50), {}) } }),
      }));
      for (const foreign of [false, true]) {
        const stamped = await stamp.applyWatermarkAndPageNumbers({ filePath: make(`stempel-${foreign}.pdf`, foreign), watermark: { enabled: true, text: 'RAHASIA KANTOR' }, outputPath: p(`stempel-${foreign}-cap.pdf`) });
        assert.equal(stamped.ok, true, stamped.error);
        const names = async (file) => (await stamp.listStamps({ filePath: file })).stamps.map((m) => [m.label, Boolean(m.created)]);
        const before = await names(stamped.outputPath);
        assert.ok(before.length && before[0][0], 'stempelnya bernama');
        const small = await optimizer.compressPdf({ filePath: stamped.outputPath, level: 'maximum', outputPath: p(`stempel-${foreign}-kecil.pdf`) });
        assert.equal(small.ok, true, small.error);
        assert.deepEqual(await names(small.outputPath), before);
        assert.equal((small.warnings || []).some((w) => /Data khusus aplikasi/.test(w)), foreign);
        assert.ok(open(small.outputPath).findPage(0).get('PieceInfo').isNull());
        const bare = await optimizer.compressPdf({ filePath: stamped.outputPath, level: 'custom', custom: { imageDpi: 150, jpegQuality: 70, removeMetadata: true }, outputPath: p(`stempel-${foreign}-polos.pdf`) });
        assert.equal((await names(bare.outputPath))[0][0], '', 'bila metadata diminta dibuang, nama stempelnya ikut');
      }
    });

    await test('Pilihan abu-abu menyebut halaman yang masih berwarna karena teks dan garisnya', async () => {
      const source = makePdf('abu.pdf', (doc) => {
        const images = { Foto: jpegImage(doc, jpegOf(photo(400, 300), 400, 300), 400, 300) };
        return { pages: [{ ops: [line('Hitam', 60, 760), draw('Foto', 60, 400, 300, 225)], images }, { ops: ['0 0 1 rg', line('Tautan biru', 60, 760, 9), draw('Foto', 60, 400, 300, 225)], images }, { ops: line('Hitam lagi', 60, 760) }] };
      });
      const res = await optimizer.compressPdf({ filePath: source, level: 'custom', custom: { grayscale: true }, outputPath: p('abu-hasil.pdf') });
      assert.ok(res.ok && hasWarning(res, /hanya mengubah gambar, bukan teks dan garis\. Halaman 2 masih memuat warna/), String(res.warnings));
      const picture = render(res.outputPath, 1).at(200, 300);
      assert.ok(Math.max(...picture) - Math.min(...picture) <= 2);
    });

    await test('Memori habis disebut apa adanya, tidak disamarkan sebagai halaman rusak atau hasil yang lolos', async () => {
      const source = makePdf('memori.pdf', () => ({ pages: [1, 2, 3].map((i) => ({ width: 200, height: 100, ops: [line(`Hal ${i}`, 20, 40), ...Array(200).fill('0 g')] })) }));
      const unchecked = await whilePageFails(1, 'malloc of 5242880 bytes failed', () => optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('memori.pdf.hasil') }));
      assert.deepEqual([unchecked.ok, unchecked.code, fs.existsSync(p('memori.pdf.hasil'))], [false, 'OUT_OF_MEMORY', false]);
      assert.match(unchecked.error, /Memori tidak cukup/);
      const partly = await whilePageFails(1, 'malloc of 5242880 bytes failed', () => optimizer.pdfToImages({ filePath: source, dpi: 72, outputDir: p('memori') }));
      assert.ok(partly.ok && partly.count === 2 && hasWarning(partly, /Halaman 2 dilewati karena memorinya tidak cukup/), String(partly.warnings));
      const broken = await whilePageFails(1, 'cannot find page object', () => optimizer.pdfToImages({ filePath: source, dpi: 72, outputDir: p('memori') }));
      assert.ok(broken.ok && hasWarning(broken, /Halaman 2 tidak bisa digambar karena isinya rusak/));
      const noted = await whilePageFails(1, 'cannot find page object', () => optimizer.compressPdf({ filePath: source, level: 'lossless', outputPath: p('memori-hasil.pdf') }));
      assert.ok(noted.ok && hasWarning(noted, /Halaman 2 rusak di file sumber dan tidak bisa digambar/), String(noted.warnings));
    });

    await test('Masukan salah pada kompresi menghasilkan pesan yang jelas dan tidak membuat file', async () => {
      const source = makePdf('wajar.pdf', () => ({ pages: [{ ops: line('Isi', 60, 760) }] }));
      fs.writeFileSync(p('palsu.pdf'), 'ini bukan pdf');
      const cases = [
        [{ filePath: p('tidak-ada.pdf') }, /tidak ditemukan/],
        [{ filePath: p('palsu.pdf') }, /bukan dokumen PDF/],
        [{ filePath: source, level: 'ultra' }, /Tingkat kompresi tidak dikenal/],
        [{ filePath: source, level: 'custom', custom: { imageDpi: 5 } }, /36–1200/],
        [{ filePath: source, level: 'custom', custom: { jpegQuality: 300 } }, /Mutu JPEG/],
      ];
      for (const [payload, pattern] of cases) {
        const res = await optimizer.compressPdf({ ...payload, outputPath: p('gagal.pdf') });
        assert.equal(res.ok, false);
        assert.match(res.error, pattern);
        assert.ok(!fs.existsSync(p('gagal.pdf')));
      }
      assert.equal((await optimizer.compressPdf()).ok, false);
    });

    // ---------------------------------------------------------------- sampai ukuran tertentu
    const KB = 1024;
    /** Piksel dengan rincian kasar sampai halus, sehingga ukurannya turun setahap demi setahap seperti foto sungguhan. */
    function scenery(width, height, seed) {
      const px = photo(width, height, seed);
      const cell = (x, y, size) => ((Math.imul(Math.floor(x / size) * 73856093 + Math.floor(y / size) * 19349663 + seed, 2654435761) >>> 24) % 41) - 20;
      for (let y = 0, o = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const detail = cell(x, y, 5) + cell(x, y, 11) + cell(x, y, 29);
          for (let c = 0; c < 3; c++, o++) px[o] = byte(px[o] + detail);
        }
      }
      return px;
    }
    /** Dokumen dengan foto yang berbeda di tiap halaman; `sides` = lebar piksel tiap foto. */
    const album = (name, sides, more = null) =>
      makePdf(name, (doc) => ({
        pages: sides.map((w, i) => {
          const h = Math.round(w * 0.75);
          return { ops: [line(`Foto nomor ${i + 1}`, 60, 760), draw('Foto', 60, 300, 440, 330)], images: { Foto: jpegImage(doc, jpegOf(scenery(w, h, i + 1), w, h), w, h) } };
        }),
        after: () => more?.(doc),
      }));
    const toSize = (filePath, targetBytes, extra = {}, onProgress = undefined) => optimizer.compressPdf({ filePath, level: 'target', targetBytes, outputPath: p('ukuran.pdf'), ...extra }, onProgress);

    await test('Sampai ukuran tertentu: hasilnya muat, jatahnya terpakai, dan batas yang longgar memberi gambar lebih bagus', async () => {
      const source = album('album.pdf', [1200, 900]);
      const original = fs.statSync(source).size;
      let sharper = 0;
      for (const target of [40 * KB, 100 * KB, 260 * KB]) {
        assert.ok(original > target * 1.1, `contohnya harus lebih besar: ${original}`);
        const steps = [];
        const res = await toSize(source, target, {}, (s) => steps.push(s.current));
        assert.equal(res.ok, true, res.error);
        // Pas menurut dua hitungan: 1 KB = 1024 byte dan 1 KB = 1000 byte
        assert.ok(res.outputSize <= (target / 1024) * 1000 && fs.statSync(res.outputPath).size === res.outputSize, `${res.outputSize} dari ${target}`);
        assert.ok(res.outputSize > target * 0.75, `jatahnya tidak dipakai: ${res.outputSize} dari ${target}`);
        assert.deepEqual([res.alreadySmall, res.targetBytes, res.targetMissed], [false, target, undefined]);
        assert.equal(allText(res.outputPath), allText(source));
        const alike = likeness(render(source, 0, 2), render(res.outputPath, 0, 2));
        assert.ok(alike > sharper, `batas ${target}: ${alike} setelah ${sharper}`);
        sharper = alike;
        assert.ok(steps.at(-1) === 100 && steps.every((v, i) => !i || v >= steps[i - 1]), 'kemajuan tidak boleh mundur');
      }
    });

    await test('Sampai ukuran tertentu: tiap gambar cukup diurai sekali walau beberapa mutu dicoba', async () => {
      const source = album('sekali-urai.pdf', [1000, 900, 800]);
      const original = mupdf.Image.prototype.toPixmap;
      let decoded = 0;
      mupdf.Image.prototype.toPixmap = function (...args) {
        decoded++;
        return original.apply(this, args);
      };
      try {
        const res = await toSize(source, 90 * KB);
        assert.ok(res.ok, res.error);
      } finally {
        mupdf.Image.prototype.toPixmap = original;
      }
      assert.equal(decoded, 3);
    });

    await test('Sampai ukuran tertentu: dokumen dengan banyak gambar dicari dari sebagian gambarnya dan tetap muat', async () => {
      const source = album('banyak.pdf', Array.from({ length: 21 }, (_, i) => [700, 420, 240][i % 3]));
      for (const target of [270 * KB, 420 * KB]) {
        const res = await toSize(source, target);
        assert.ok(res.ok && res.outputSize <= target && res.outputSize > target * 0.75, `${res.error || res.outputSize} dari ${target}`);
        assert.equal(allText(res.outputPath), allText(source));
      }
    });

    await test('File yang sudah di bawah ukuran tujuan hanya dirapikan, gambarnya tidak berubah satu piksel pun', async () => {
      const source = album('sudah-kecil.pdf', [600]);
      const res = await toSize(source, 2048 * KB);
      assert.ok(res.ok && res.alreadySmall && res.outputSize <= res.originalSize, res.error);
      assert.equal(likeness(render(source, 0, 2), render(res.outputPath, 0, 2)), 99);
      const again = await toSize(res.outputPath, 2048 * KB, { outputPath: p('sudah-kecil-2.pdf') });
      assert.equal(again.unchanged, true);
      assert.ok(hasWarning(again, /sudah di bawah 2 MB dan tidak bisa dipadatkan lagi, jadi yang disimpan adalah salinan file asli/), String(again.warnings));
    });

    await test('Ukuran yang tidak tercapai: tidak ada yang tertulis sampai pengguna memilih menyimpan yang terkecil', async () => {
      const source = album('mustahil.pdf', [800, 700]);
      const target = 12 * KB;
      const out = p('mustahil-hasil.pdf');
      const res = await toSize(source, target, { outputPath: out });
      assert.deepEqual([res.ok, res.code, fs.existsSync(out)], [false, 'TARGET_MISSED', false]);
      assert.match(res.error, /^Ukuran 12 KB tidak tercapai\. Yang terkecil dari file ini \d+(,\d)? KB\.$/);
      assert.ok(res.smallestSize > target && res.smallestSize < res.originalSize && fs.statSync(res.heldPath).size === res.smallestSize);
      assert.ok(res.warnings.some((w) => /diturunkan sampai 72 dpi/.test(w)));

      const kept = optimizer.keepCompressed({ heldPath: res.heldPath, outputPath: out });
      assert.deepEqual([kept.ok, kept.outputPath, kept.outputSize], [true, out, res.smallestSize]);
      assert.equal(allText(out), allText(source));
      assert.equal(fs.existsSync(path.dirname(res.heldPath)), false, 'salinan sementaranya tertinggal');
      assert.match(optimizer.keepCompressed({ heldPath: res.heldPath, outputPath: out }).error, /sudah terhapus/);

      const dropped = await toSize(source, target, { outputPath: p('tidak-jadi.pdf') });
      assert.deepEqual(optimizer.keepCompressed({ heldPath: dropped.heldPath }), { ok: true });
      assert.ok(!fs.existsSync(dropped.heldPath) && !fs.existsSync(p('tidak-jadi.pdf')));
      // Lokasinya datang dari jendela, jadi folder lain tidak boleh tersentuh
      assert.equal(optimizer.keepCompressed({ heldPath: source }).ok, false);
      assert.ok(fs.existsSync(source));

      const forced = await toSize(source, target, { allowLarger: true, outputPath: p('terkecil.pdf') });
      assert.ok(forced.ok && forced.targetMissed && hasWarning(forced, /^Ukuran 12 KB tidak tercapai/), forced.error);
      assert.equal(forced.outputSize, res.smallestSize);
    });

    await test('Sampai ukuran tertentu: isi selain gambar yang sudah terlalu besar disebut, dan pindaian hitam-putih ikut diperkecil', async () => {
      let seed = 3;
      const noise = (n) => Buffer.from(Array.from({ length: n }, () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 16) & 255));
      const heavy = album('lampiran-besar.pdf', [900], (doc) => doc.getTrailer().get('Root').put('Names', { EmbeddedFiles: { Names: [doc.newString('data.bin'), core.createFileSpec(doc, { name: 'data.bin', bytes: noise(60000) })] } }));
      const res = await toSize(heavy, 30 * KB);
      assert.equal(res.code, 'TARGET_MISSED');
      assert.match(res.error, /karena isi selain gambarnya saja sudah \d+(,\d)? KB/);
      optimizer.keepCompressed({ heldPath: res.heldPath });

      // 300 dpi, 1 bit: di tingkat lain dibiarkan, di sini boleh turun sampai 200 dpi
      const [w, h] = [2480, 3508];
      const bits = Buffer.alloc((w / 8) * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w / 8; x++) bits[y * (w / 8) + x] = y % 40 < 24 && (Math.imul((y >> 2) * 131 + (x >> 1), 2654435761) >>> 29) > 3 ? 0x0f : 0xff;
      const fax = makePdf('hitam-putih.pdf', (doc) => ({ pages: [{ ops: draw('Pindai', 0, 0, 595, 842), images: { Pindai: rawImage(doc, bits, w, h, { BitsPerComponent: 1, ColorSpace: 'DeviceGray' }) } }] }));
      const lossless = await optimizer.compressPdf({ filePath: fax, level: 'lossless', outputPath: p('hitam-putih-utuh.pdf') });
      const small = await toSize(lossless.outputPath, Math.round(lossless.outputSize * 0.8));
      assert.ok(small.ok, small.error);
      const [image] = imagesIn(small.outputPath);
      assert.deepEqual([image.width, image.bpc], [1653, 1]);
    });

    await test('Sampai ukuran tertentu: jatah gambar dihitung ulang bila font ternyata tidak boleh dipangkas', async () => {
      const source = album('font-utuh.pdf', [1400, 1000], (doc) => {
        let seed = 5;
        doc.getTrailer().get('Root').put('XXFont', doc.addStream(Buffer.from(Array.from({ length: 50000 }, () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 16) & 255)), {}));
      });
      const original = mupdf.PDFDocument.prototype.subsetFonts;
      let calls = 0;
      // Pustaka sengaja dibuat keliru: 50 KB "font" hilang bersama teks halaman kedua
      mupdf.PDFDocument.prototype.subsetFonts = function () {
        calls++;
        this.getTrailer().get('Root').delete('XXFont');
        this.findPage(1).put('Contents', this.addStream('', {}));
      };
      try {
        const res = await toSize(source, 100 * KB);
        assert.ok(res.ok && calls > 0, res.error);
        assert.ok(res.outputSize <= 100 * KB && res.outputSize > 60 * KB, String(res.outputSize));
        assert.equal(allText(res.outputPath), allText(source));
      } finally {
        mupdf.PDFDocument.prototype.subsetFonts = original;
      }
    });

    await test('Sampai ukuran tertentu: ukuran yang tidak wajar ditolak, dan dokumen bertanda tangan tidak diam-diam disalin', async () => {
      const source = album('biasa.pdf', [900]);
      for (const targetBytes of [undefined, 0, 'dua', 500]) {
        const res = await toSize(source, targetBytes, { outputPath: p('tolak.pdf') });
        assert.ok(!res.ok && /^Isi ukuran yang ingin dicapai, paling kecil 10 KB\.$/.test(res.error), res.error);
      }
      const signed = album('biasa-ttd.pdf', [900], (doc) => {
        const value = doc.addObject({ Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached', ByteRange: [0, 10, 20, 10] });
        const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig', T: '(TandaTangan)', V: value, Rect: [60, 100, 200, 140], F: 4 });
        doc.findPage(0).put('Annots', [field]);
        doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], SigFlags: 3 });
      });
      const res = await toSize(signed, 20 * KB, { outputPath: p('tolak.pdf') });
      assert.ok(!res.ok && /bertanda tangan digital.*ukuran 20 KB tidak bisa dicapai\. Belum ada yang disimpan\./.test(res.error), res.error);
      assert.equal(fs.existsSync(p('tolak.pdf')), false);
      const forced = await toSize(signed, 40 * KB, { breakSignatures: true });
      assert.ok(forced.ok && forced.outputSize <= 40 * KB && hasWarning(forced, /tidak berlaku lagi/), forced.error);
    });

    // ============================================================== auditSpaceUsage
    await test('Audit ruang: jumlah kategori sama dengan ukuran file dan tiap kategori masuk akal', async () => {
      const jpeg = jpegOf(photo(800, 600), 800, 600);
      let seed = 7;
      const attached = Buffer.from(Array.from({ length: 30000 }, () => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >> 16) & 255)); // acak, jadi tidak bisa dipadatkan
      const source = makePdf('audit.pdf', (doc) => ({
        pages: [{ ops: [line('Audit', 60, 760), draw('Foto', 60, 400, 300, 225)], images: { Foto: jpegImage(doc, jpeg, 800, 600) }, fonts: { T1: doc.addFont(new mupdf.Font('Times-Roman')) } }, { ops: line('Hal 2', 60, 760) }],
        after: () => {
          const spec = core.createFileSpec(doc, { name: 'data.bin', bytes: attached });
          doc.getTrailer().get('Root').put('Names', { EmbeddedFiles: { Names: ['(data.bin)', spec] } });
          const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(A)', V: '(isi)', DA: '(/Helv 12 Tf 0 g)', Rect: [60, 300, 260, 320], F: 4 });
          doc.findPage(0).put('Annots', [field]);
          doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], DA: '(/Helv 12 Tf 0 g)' });
          for (const w of doc.loadPage(0).getWidgets()) w.update();
        },
      }));
      const res = await optimizer.auditSpaceUsage({ filePath: source });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(Object.keys(res.bytes), ['images', 'fonts', 'content', 'forms', 'attachments', 'metadata', 'other']);
      assert.equal(Object.values(res.bytes).reduce((a, b) => a + b, 0), fs.statSync(source).size);
      assert.equal(res.fileSize, fs.statSync(source).size);
      assert.ok(res.bytes.images >= jpeg.length && res.bytes.images < jpeg.length + 1500, `gambar ${res.bytes.images} vs ${jpeg.length}`);
      assert.ok(res.bytes.attachments >= attached.length * 0.9 && res.bytes.fonts > 10000 && res.bytes.forms > 100 && res.bytes.content > 20);
      assert.deepEqual(res.counts, { images: 1, fonts: 1, attachments: 1, formFields: 1 });
      const picture = res.largest.find((item) => item.category === 'images');
      assert.deepEqual([picture.label, picture.pageNumber, picture.bytes], ['Gambar 800 × 600 (JPEG)', 1, jpeg.length]);
    });

    // ============================================================== pdfToImages
    const pngHead = (bytes) => {
      const at = bytes.indexOf('pHYs', 0, 'latin1');
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), depth: bytes[24], type: bytes[25], dpi: at > 0 ? Math.round(bytes.readUInt32BE(at + 4) * 0.0254) : 0 };
    };

    await test('PDF ke gambar: A3 pada 300 DPI benar-benar 300 DPI, digambar per pita tanpa sambungan', async () => {
      const source = makePdf('a3.pdf', (doc) => ({
        pages: [{ width: 842, height: 1191, ops: [draw('Foto', 0, 0, 842, 1191), ...Array.from({ length: 40 }, (_, i) => line(`Denah kebun baris ${i + 1}`, 60 + i * 8, 1150 - i * 28, 20))], images: { Foto: jpegImage(doc, jpegOf(photo(800, 1100), 800, 1100), 800, 1100) } }],
      }));
      const res = await optimizer.pdfToImages({ filePath: source, format: 'png', dpi: 300, outputDir: p('a3') });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.files[0].fileName, 'a3_hal-1.png');
      const bytes = fs.readFileSync(res.files[0].outputPath);
      const [width, height] = [Math.round((842 * 300) / 72), Math.round((1191 * 300) / 72)];
      assert.deepEqual(pngHead(bytes), { width, height, depth: 8, type: 2, dpi: 300 });
      assert.equal(res.warnings, undefined);
      // Dibandingkan dengan gambar utuh sekali jadi: sambungan atau baris yang hilang akan langsung terlihat
      const doc = open(source);
      const whole = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, width, height], false);
      whole.clear(255);
      const device = new mupdf.DrawDevice(Matrix.scale(width / 842, height / 1191), whole);
      doc.loadPage(0).run(device, Matrix.identity);
      device.close();
      const result = decodeImage(res.files[0].outputPath);
      const score = likeness({ width, height, data: whole.getPixels() }, result);
      whole.destroy();
      assert.ok(score > 50, `ada sambungan antarpita: ${score.toFixed(1)} dB`);
    });

    await test('TIFF: semua halaman dalam satu file, dengan ukuran, arah, dan DPI tiap halaman', async () => {
      const source = makePdf('tiga.pdf', () => ({ pages: [{ ops: line('Satu', 60, 700, 40) }, { rotate: 90, ops: line('Dua', 60, 700, 40) }, { width: 300, height: 200, ops: line('Tiga', 60, 100, 40) }] }));
      const res = await optimizer.pdfToImages({ filePath: source, format: 'tiff', dpi: 144, outputDir: p('tif') });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual([res.count, res.files.length, res.files[0].pageCount, path.basename(res.outputPath)], [3, 1, 3, 'tiga.tif']);
      const bytes = fs.readFileSync(res.outputPath);
      const frames = [];
      for (let at = bytes.readUInt32LE(4); at; ) {
        const tags = new Map();
        const count = bytes.readUInt16LE(at);
        for (let i = 0; i < count; i++) tags.set(bytes.readUInt16LE(at + 2 + i * 12), at + 2 + i * 12);
        const value = (tag) => (bytes.readUInt16LE(tags.get(tag) + 2) === 3 ? bytes.readUInt16LE(tags.get(tag) + 8) : bytes.readUInt32LE(tags.get(tag) + 8));
        frames.push({ width: value(256), height: value(257), dpi: bytes.readUInt32LE(value(282)) / bytes.readUInt32LE(value(282) + 4) });
        at = bytes.readUInt32LE(at + 2 + count * 12);
      }
      assert.deepEqual(frames, [{ width: 1190, height: 1684, dpi: 144 }, { width: 1684, height: 1190, dpi: 144 }, { width: 600, height: 400, dpi: 144 }]);
      const back = mupdf.Document.openDocument(bytes, 'image/tiff');
      assert.equal(back.countPages(), 3);
      const single = await optimizer.pdfToImages({ filePath: source, format: 'tiff', dpi: 72, multiPage: false, outputDir: p('tif-pisah') });
      assert.deepEqual(single.files.map((f) => f.fileName), ['tiga_hal-1.tif', 'tiga_hal-2.tif', 'tiga_hal-3.tif']);
      const image = decodeImage(single.files[2].outputPath);
      assert.ok(likeness(image, render(source, 2)) > 45);
    });

    await test('JPEG, abu-abu, latar transparan, komentar, dan rentang halaman', async () => {
      const source = makePdf('pilihan.pdf', (doc) => ({
        pages: [{ width: 200, height: 100, ops: '1 0 0 rg 10 10 30 30 re f' }, { width: 200, height: 100, ops: '0 0 1 rg 10 10 30 30 re f' }, { width: 200, height: 100 }],
        after: () => {
          const page = doc.loadPage(0);
          const note = page.createAnnotation('Square');
          note.setRect([100, 20, 140, 60]);
          note.setColor([0, 0.5, 0]);
          note.setInteriorColor([0, 0.5, 0]);
          note.update();
          const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(B)', V: '(X)', DA: '(/Helv 12 Tf 0 g)', Rect: [160, 10, 190, 40], F: 4, MK: { BG: [0, 0, 0] } });
          doc.findPage(0).get('Annots').push(field);
          doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], DA: '(/Helv 12 Tf 0 g)' });
          for (const w of doc.loadPage(0).getWidgets()) w.update();
        },
      }));
      const make = async (payload) => {
        const res = await optimizer.pdfToImages({ filePath: source, dpi: 72, outputDir: p('pilihan'), ...payload });
        assert.equal(res.ok, true, res.error);
        const image = decodeImage(res.files[0].outputPath);
        return { res, ...image, at: (x, y) => [...image.data.subarray((y * image.width + x) * image.n, (y * image.width + x) * image.n + image.n)], bytes: fs.readFileSync(res.files[0].outputPath) };
      };
      const jpeg = await make({ format: 'jpg', dpi: 150, jpegQuality: 90, pageRange: '2' });
      assert.deepEqual([jpeg.res.count, jpeg.res.files[0].pageNumber, jpeg.res.files[0].fileName], [1, 2, 'pilihan_hal-2.jpg']);
      assert.deepEqual([jpeg.width, jpeg.height, jpeg.bytes[13], jpeg.bytes.readUInt16BE(14)], [417, 208, 1, 150]);
      assert.ok(near(jpeg.at(52, 155), [0, 0, 255], 12));

      const gray = await make({ colorMode: 'gray' });
      assert.deepEqual([gray.n, pngHead(gray.bytes).type], [1, 0]);

      const clear = await make({ transparent: true });
      assert.equal(pngHead(clear.bytes).type, 6);
      assert.deepEqual([clear.at(195, 5)[3], clear.at(25, 75)], [0, [255, 0, 0, 255]]);

      const shown = await make({});
      const hidden = await make({ includeAnnotations: false });
      assert.ok(near(shown.at(120, 40), [0, 128, 0], 10), `komentar ${shown.at(120, 40)}`);
      assert.deepEqual(hidden.at(120, 40), [255, 255, 255]);
      assert.deepEqual(hidden.at(165, 65), shown.at(165, 65)); // kolom formulir tetap bagian dari dokumen
      assert.ok(near(hidden.at(165, 65), [0, 0, 0], 10));

      const bad = await optimizer.pdfToImages({ filePath: source, pageRange: '9', outputDir: p('pilihan') });
      assert.equal(bad.ok, false);
      assert.match((await optimizer.pdfToImages({ filePath: source, format: 'webp' })).error, /Format gambar tidak dikenal/);
    });

    await test('Resolusi yang tidak bisa dipenuhi selalu diberitahukan, tidak diam-diam dikecilkan', async () => {
      const source = makePdf('panjang.pdf', () => ({ pages: [{ width: 9000, height: 20, ops: '0 0 1 rg 0 0 4500 20 re f' }] }));
      const long = await optimizer.pdfToImages({ filePath: source, format: 'jpeg', dpi: 600, colorMode: 'gray', outputDir: p('panjang') });
      assert.ok(long.ok && hasWarning(long, /Halaman 1 terlalu besar untuk 600 DPI, jadi dibuat pada 524 DPI/), String(long.warnings));
      const head = decodeImage(long.files[0].outputPath);
      assert.deepEqual([head.width, long.files[0].width, long.files[0].dpi], [65500, 65500, 524]);
      const low = await optimizer.pdfToImages({ filePath: source, dpi: 10, outputDir: p('panjang') });
      assert.ok(low.ok && low.dpi === 72 && hasWarning(low, /10 DPI di luar batas 72–600/));
    });

    await test('ZIP berisi semua halaman dan bisa dibaca kembali', async () => {
      const source = makePdf('arsip.pdf', () => ({ pages: Array.from({ length: 12 }, (_, i) => ({ width: 200, height: 100, ops: line(`Hal ${i + 1}`, 20, 40, 30) })) }));
      const res = await optimizer.pdfToImages({ filePath: source, outputMode: 'zip', zipPath: p('arsip.zip'), dpi: 72, pageRange: '2-12' });
      assert.equal(res.ok, true, res.error);
      const zip = fs.readFileSync(res.zipPath);
      assert.equal(res.zipSize, zip.length);
      const names = [];
      let at = zip.readUInt32LE(zip.length - 6);
      for (let i = 0; i < zip.readUInt16LE(zip.length - 12); i++) {
        const [size, nameLength, offset] = [zip.readUInt32LE(at + 24), zip.readUInt16LE(at + 28), zip.readUInt32LE(at + 42)];
        names.push(zip.toString('utf8', at + 46, at + 46 + nameLength));
        const body = zip.subarray(offset + 30 + nameLength, offset + 30 + nameLength + size);
        assert.equal(zlib.crc32(body), zip.readUInt32LE(at + 16));
        assert.equal(pngHead(body).width, 200);
        at += 46 + nameLength;
      }
      assert.deepEqual(names, res.files.map((f) => f.fileName));
      assert.deepEqual([names.length, names[0], names[10]], [11, 'arsip_hal-02.png', 'arsip_hal-12.png']);
    });

    // ============================================================== extractImages
    await test('Ambil gambar asli: JPEG persis sama, PNG membawa transparansi, gambar berulang hanya sekali', async () => {
      const jpeg = jpegOf(photo(320, 240, 7), 320, 240);
      const [w, h] = [160, 120];
      const colors = quadrants(w, h);
      const alpha = Buffer.from(Array.from({ length: w * h }, (_, i) => (i % w) + 40));
      const source = makePdf('ambil.pdf', (doc) => {
        const photoRef = jpegImage(doc, jpeg, 320, 240);
        const logo = rawImage(doc, colors, w, h, { SMask: rawImage(doc, alpha, w, h, { ColorSpace: 'DeviceGray' }) });
        return { pages: [{ ops: [draw('Foto', 50, 500, 200, 150), draw('Logo', 300, 500, 80, 60)], images: { Foto: photoRef, Logo: logo } }, { ops: draw('Logo', 50, 700, 80, 60), images: { Logo: logo, Nganggur: rawImage(doc, photo(50, 50), 50, 50) } }] };
      });
      const res = await optimizer.extractImages({ filePath: source, outputDir: p('ambil') });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual(res.files.map((f) => [f.format, f.original, f.width, f.height, f.pages]), [['jpeg', true, 320, 240, [1]], ['png', false, 160, 120, [1, 2]]]);
      assert.ok(fs.readFileSync(res.files[0].outputPath).equals(jpeg), 'JPEG berubah');
      const bytes = fs.readFileSync(res.files[1].outputPath);
      assert.deepEqual([pngHead(bytes).width, pngHead(bytes).type], [160, 6]);
      const idat = bytes.indexOf('IDAT', 0, 'latin1');
      const rows = zlib.inflateSync(bytes.subarray(idat + 4, idat + 4 + bytes.readUInt32BE(idat - 4)));
      assert.equal(rows.length, (w * 4 + 1) * h);
      const image = new mupdf.Image(bytes);
      const mask = image.getMask()?.toPixmap() || null;
      const back = image.toPixmap();
      if (mask) assert.ok(Buffer.from(mask.getPixels()).equals(alpha), 'alpha berubah');
      else assert.equal(back.getPixels()[5 * 4 + 3], 45);
      const none = await optimizer.extractImages({ filePath: makePdf('polos.pdf', () => ({ pages: [{ ops: line('Teks saja', 60, 760) }] })), outputDir: p('kosong') });
      assert.deepEqual([none.ok, none.code], [false, 'NO_IMAGES']);
      assert.ok(!fs.existsSync(p('kosong')));
    });

    await test('Gambar di layer yang sedang disembunyikan ikut diambil dan ikut dikompres', async () => {
      const source = makePdf('layer-gambar.pdf', (doc) => {
        const layer = doc.addObject({ Type: 'OCG', Name: '(Foto)' });
        return {
          pages: [{ ops: ['/OC /L BDC', draw('Foto', 60, 400, 300, 225), 'EMC'], images: { Foto: jpegImage(doc, jpegOf(photo(...PHOTO), ...PHOTO), ...PHOTO) } }],
          after: () => {
            doc.findPage(0).get('Resources').put('Properties', { L: layer });
            doc.getTrailer().get('Root').put('OCProperties', { OCGs: [layer], D: { Order: [layer], OFF: [layer] } });
          },
        };
      });
      const taken = await optimizer.extractImages({ filePath: source, outputDir: p('layer-gambar') });
      assert.deepEqual(taken.files?.map((f) => [f.width, f.height]), [PHOTO], taken.error);
      const res = await optimizer.compressPdf({ filePath: source, level: 'balanced', outputPath: p('layer-hasil.pdf') });
      assert.deepEqual(imagesIn(res.outputPath).map((im) => [im.width, im.height]), [[600, 450]]);
      const shown = [source, res.outputPath].map((file) => {
        const doc = open(file);
        assert.equal(doc.isLayerVisible(0), false, 'layer harus tetap tersembunyi');
        assert.ok(near(render(doc).at(200, 300), [255, 255, 255], 0));
        doc.setLayerVisible(0, true);
        return render(doc);
      });
      assert.ok(likeness(...shown) > 32);
    });

    // ============================================================== imagesToPdf
    await test('Foto dengan arah EXIF 1–8 semuanya tampil tegak', async () => {
      const [w, h] = [240, 160];
      const upright = quadrants(w, h);
      // Letak piksel (x, y) tegak di dalam file untuk tiap nilai orientasi
      const stored = {
        1: (x, y) => [x, y, w], 2: (x, y) => [w - 1 - x, y, w], 3: (x, y) => [w - 1 - x, h - 1 - y, w], 4: (x, y) => [x, h - 1 - y, w],
        5: (x, y) => [y, x, h], 6: (x, y) => [y, w - 1 - x, h], 7: (x, y) => [h - 1 - y, w - 1 - x, h], 8: (x, y) => [h - 1 - y, x, h],
      };
      const files = Object.entries(stored).map(([orientation, place]) => {
        const px = Buffer.alloc(upright.length);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const [sx, sy, stride] = place(x, y);
            upright.copy(px, (sy * stride + sx) * 3, (y * w + x) * 3, (y * w + x) * 3 + 3);
          }
        }
        const [fw, fh] = orientation >= 5 ? [h, w] : [w, h];
        fs.writeFileSync(p(`arah-${orientation}.jpg`), withOrientation(jpegOf(px, fw, fh, { dpi: 72 }), Number(orientation)));
        return p(`arah-${orientation}.jpg`);
      });
      const res = await optimizer.imagesToPdf({ imagePaths: files, pageSize: 'auto', marginPt: 0, outputPath: p('arah.pdf') });
      assert.ok(res.ok && res.pageCount === 8, res.error);
      for (let i = 0; i < 8; i++) {
        const page = render(res.outputPath, i);
        assert.deepEqual([page.width, page.height], [w, h], `orientasi ${i + 1}`);
        const corners = [page.at(40, 40), page.at(200, 40), page.at(40, 120), page.at(200, 120)];
        [RED, GREEN, BLUE, YELLOW].forEach((color, k) => assert.ok(near(corners[k], color, 25), `orientasi ${i + 1}, sudut ${k + 1}: ${corners[k]}`));
      }
    });

    await test('Ukuran halaman mengikuti DPI gambar, bukan satu piksel = satu titik', async () => {
      const px = quadrants(600, 900);
      fs.writeFileSync(p('300dpi.jpg'), jpegOf(px, 600, 900, { dpi: 300 }));
      fs.writeFileSync(p('200dpi.png'), pngOf(px, 600, 900, 3, 200));
      fs.writeFileSync(p('100dpi.tif'), tiffOf([{ data: px, width: 600, height: 900, dpi: 100 }]));
      fs.writeFileSync(p('tanpa.jpg'), jpegOf(px, 600, 900));
      fs.writeFileSync(p('tanpa.png'), pngOf(px, 600, 900, 3));
      const res = await optimizer.imagesToPdf({ imagePaths: ['300dpi.jpg', '200dpi.png', '100dpi.tif', 'tanpa.jpg', 'tanpa.png'].map(p), pageSize: 'auto', marginPt: 0, outputPath: p('ukuran.pdf') });
      assert.equal(res.ok, true, res.error);
      const doc = open(res.outputPath);
      const sizes = Array.from({ length: 5 }, (_, i) => doc.loadPage(i).getBounds().slice(2).map(Math.round));
      assert.deepEqual(sizes, [[144, 216], [216, 324], [432, 648], [450, 675], [450, 675]]);
      for (let i = 0; i < 5; i++) {
        const page = render(doc, i);
        const at = (u, v) => page.at(Math.round(page.width * u), Math.round(page.height * v));
        [at(0.2, 0.2), at(0.8, 0.2), at(0.2, 0.8), at(0.8, 0.8)].forEach((color, k) => assert.ok(near(color, [RED, GREEN, BLUE, YELLOW][k], 12), `gambar ${i + 1}, sudut ${k + 1}: ${color}`));
      }
    });

    await test('Semua halaman TIFF masuk, urutan file dipertahankan, dan kertas A4 tetap A4', async () => {
      const frame = (color, width, height) => ({ width, height, data: Buffer.from(Array.from({ length: width * height * 3 }, (_, i) => color[i % 3])) });
      fs.writeFileSync(p('tiga.tif'), tiffOf([frame(RED, 120, 80), frame(GREEN, 80, 120), frame(BLUE, 100, 100)]));
      fs.writeFileSync(p('akhir.png'), pngOf(frame(YELLOW, 100, 100).data, 100, 100, 3));
      const res = await optimizer.imagesToPdf({ imagePaths: [p('akhir.png'), p('tiga.tif')], outputPath: p('tiff.pdf') });
      assert.equal(res.ok, true, res.error);
      assert.deepEqual([res.pageCount, res.imageCount, res.skipped], [4, 4, []]);
      const pages = [0, 1, 2, 3].map((i) => render(res.outputPath, i));
      [YELLOW, RED, GREEN, BLUE].forEach((color, i) => assert.ok(near(pages[i].at(297, 421), color, 6), `halaman ${i + 1}: ${pages[i].at(297, 421)}`));
      pages.forEach((page) => assert.deepEqual([page.width, page.height], [596, 842]));
    });

    await test('File hilang atau rusak dilaporkan satu per satu, sisanya tetap diproses', async () => {
      const good = jpegOf(photo(200, 150), 200, 150);
      fs.writeFileSync(p('baik.jpg'), good);
      const one = await optimizer.imagesToPdf({ imagePaths: [p('baik.jpg'), p('hilang.jpg')], outputPath: p('satu.pdf') });
      assert.ok(one.ok && one.pageCount === 1, one.error);
      assert.deepEqual(one.skipped?.map((s) => s.fileName), ['hilang.jpg'], 'file hilang dilewati diam-diam');
      fs.writeFileSync(p('terpotong.jpg'), good.subarray(0, good.length >> 1));
      fs.writeFileSync(p('palsu.png'), 'bukan gambar');
      fs.writeFileSync(p('kosong.jpg'), '');
      const res = await optimizer.imagesToPdf({ imagePaths: ['baik.jpg', 'hilang.jpg', 'terpotong.jpg', 'palsu.png', 'kosong.jpg', 'baik.jpg'].map(p), outputPath: p('sebagian.pdf') });
      assert.ok(res.ok && res.pageCount === 2, res.error);
      assert.deepEqual(res.skipped.map((s) => s.fileName), ['hilang.jpg', 'terpotong.jpg', 'palsu.png', 'kosong.jpg']);
      assert.match(res.skipped[0].error, /tidak ditemukan/);
      assert.match(res.skipped[1].error, /terpotong/);
      assert.ok(hasWarning(res, /4 gambar dilewati: hilang\.jpg/));
      const none = await optimizer.imagesToPdf({ imagePaths: [p('hilang.jpg'), p('palsu.png')], outputPath: p('tidak-jadi.pdf') });
      assert.equal(none.ok, false);
      assert.equal(none.skipped.length, 2);
      assert.ok(!fs.existsSync(p('tidak-jadi.pdf')));
      assert.equal((await optimizer.imagesToPdf({ imagePaths: [] })).ok, false);
    });

    await test('JPEG ditanam tanpa dikompres ulang dan transparansi PNG tetap ada', async () => {
      const jpeg = jpegOf(photo(300, 200), 300, 200, { quality: 60 });
      fs.writeFileSync(p('asli.jpg'), jpeg);
      const rgba = Buffer.alloc(100 * 100 * 4);
      for (let i = 0; i < 100 * 100; i++) rgba.set([200, 0, 0, i % 100 < 50 ? 0 : 255], i * 4);
      fs.writeFileSync(p('logo.png'), pngOf(rgba, 100, 100, 4));
      const res = await optimizer.imagesToPdf({ imagePaths: [p('asli.jpg'), p('logo.png')], pageSize: 'auto', marginPt: 0, outputPath: p('tanam.pdf') });
      assert.equal(res.ok, true, res.error);
      const list = imagesIn(res.outputPath);
      assert.ok(list.some((im) => im.filter === 'DCTDecode' && im.raw.equals(jpeg)), 'JPEG dikompres ulang');
      assert.equal(list.filter((im) => im.ref.get('SMask').isStream()).length, 1);
      const page = open(res.outputPath).loadPage(1).toPixmap(Matrix.identity, ColorSpace.DeviceRGB, true, true);
      const at = (x, y) => [...page.getPixels().subarray((y * page.getWidth() + x) * 4, (y * page.getWidth() + x) * 4 + 4)];
      assert.deepEqual([at(10, 40)[3], at(60, 40)], [0, [200, 0, 0, 255]]);
    });

    await test('GIF transparan dan animasi, PNG berjalin, serta BMP tampil dengan warna yang benar', async () => {
      const [w, h] = [80, 60];
      const px = quadrants(w, h);
      const index = (shift) => Array.from({ length: w * h }, (_, i) => (((i % w) * 2 >= w ? 1 : 0) + (i >= (w * h) / 2 ? 2 : 0) + shift) % 4);
      fs.writeFileSync(p('gerak.gif'), gifOf([index(0), index(1)], w, h, [RED, GREEN, BLUE, YELLOW], 3));
      fs.writeFileSync(p('jalin.png'), pngOf(px, w, h, 3, 0, true));
      const bmp = Buffer.alloc(54 + w * h * 3);
      bmp.write('BM', 0, 'latin1');
      for (const [at, v] of [[2, bmp.length], [10, 54], [14, 40], [18, w], [22, h], [34, w * h * 3], [38, 3937], [42, 3937]]) bmp.writeUInt32LE(v, at); // 3937 titik/meter = 100 DPI
      bmp.writeUInt16LE(1, 26);
      bmp.writeUInt16LE(24, 28);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) bmp[54 + ((h - 1 - y) * w + x) * 3 + c] = px[(y * w + x) * 3 + 2 - c];
      fs.writeFileSync(p('peta.bmp'), bmp);
      const res = await optimizer.imagesToPdf({ imagePaths: ['gerak.gif', 'jalin.png', 'peta.bmp'].map(p), pageSize: 'auto', marginPt: 0, outputPath: p('jenis-gambar.pdf') });
      assert.ok(res.ok && res.pageCount === 3, res.error);
      assert.ok(hasWarning(res, /GIF animasi hanya bisa diambil bingkai pertamanya: gerak\.gif/) && res.warnings.length === 1);
      const doc = open(res.outputPath);
      assert.deepEqual([0, 1, 2].map((i) => doc.loadPage(i).getBounds().slice(2).map((v) => +v.toFixed(1))), [[60, 45], [60, 45], [57.6, 43.2]]);
      for (const i of [0, 1, 2]) {
        const page = render(doc, i);
        const expected = [RED, GREEN, BLUE, i ? YELLOW : [255, 255, 255]]; // warna ke-3 di GIF ditandai tembus pandang
        [page.at(12, 10), page.at(45, 10), page.at(12, 32), page.at(45, 32)].forEach((color, k) => assert.ok(near(color, expected[k], 4), `gambar ${i + 1}, sudut ${k + 1}: ${color}`));
      }
    });

    await test('Penempatan: muat di margin, memenuhi area, ukuran asli, dan beberapa gambar per halaman', async () => {
      const px = quadrants(400, 200);
      fs.writeFileSync(p('lebar.jpg'), jpegOf(px, 400, 200, { dpi: 200 }));
      const files = Array(4).fill(p('lebar.jpg'));
      const make = async (payload) => {
        const res = await optimizer.imagesToPdf({ imagePaths: files.slice(0, 1), pageSize: { width: 400, height: 400 }, marginPt: 50, outputPath: p('tata.pdf'), ...payload });
        assert.equal(res.ok, true, res.error);
        return { res, page: render(res.outputPath) };
      };
      const isWhite = (c) => near(c, [255, 255, 255], 3);
      const fit = (await make({ fitMode: 'fit' })).page; // 300 × 150 di tengah
      assert.ok(near(fit.at(55, 130), RED) && near(fit.at(345, 270), YELLOW) && isWhite(fit.at(200, 115)) && isWhite(fit.at(40, 200)));
      const fill = (await make({ fitMode: 'fill' })).page; // 300 × 300 penuh, sisi kiri-kanan terpotong
      assert.ok(near(fill.at(55, 55), RED) && near(fill.at(345, 345), YELLOW) && isWhite(fill.at(40, 200)) && isWhite(fill.at(200, 355)));
      const actual = (await make({ fitMode: 'actual' })).page; // 144 × 72 pt
      assert.ok(near(actual.at(135, 170), RED) && isWhite(actual.at(120, 200)) && isWhite(actual.at(200, 160)));
      const four = await make({ imagePaths: files, imagesPerPage: 4, marginPt: 20 });
      assert.deepEqual([four.res.pageCount, four.res.imageCount], [1, 4]);
      assert.ok(imagesIn(four.res.outputPath).length === 1, 'gambar yang sama cukup ditanam sekali');
      const land = await make({ pageSize: 'a4', orientation: 'landscape' });
      assert.deepEqual([land.page.width, land.page.height], [842, 596]);
      const auto = await make({ pageSize: 'a4', orientation: 'auto' });
      assert.deepEqual([auto.page.width, auto.page.height], [842, 596]);
      assert.match((await optimizer.imagesToPdf({ imagePaths: files, pageSize: 'b7' })).error, /Ukuran halaman tidak dikenal/);
    });

    // ============================================================== extractText
    await test('Urutan baca: dua kolom dibaca per kolom, footer di akhir walau ditulis lebih dulu', async () => {
      const left = ['Produksi tandan buah segar naik', 'karena cuaca baik sepanjang', 'tahun dan pemupukan dilakukan', 'tepat waktu di semua afdeling', 'yang berada di wilayah barat.'];
      const right = ['Biaya angkut turun setelah jalan', 'kebun diperbaiki pada bulan', 'Maret sehingga truk tidak lagi', 'memutar lewat jalan provinsi', 'yang jaraknya dua kali lipat.'];
      const source = makePdf('kolom.pdf', () => ({
        pages: [{ ops: [line('Halaman 1 dari 1', 250, 40, 9), line('Laporan Tahunan', 60, 780, 20), ...left.flatMap((t, i) => [line(right[i], 310, 720 - i * 15), line(t, 60, 720 - i * 15)])] }],
      }));
      const res = await optimizer.extractText({ filePath: source, includePageHeaders: false });
      assert.equal(res.ok, true, res.error);
      const flat = res.text.replace(/\s+/g, ' ');
      assert.equal(flat, ['Laporan Tahunan', ...left, ...right, 'Halaman 1 dari 1'].join(' '));
    });

    await test('Tabel menjadi baris ber-TAB, dan mode tata letak meniru posisi kolom', async () => {
      const rows = [['Kebun', 'Luas (Ha)', 'Produksi'], ['Sei Rokan', '1.250', '24.500,75'], ['Tandun', '980', '18.200,10']];
      const xs = [60, 220, 340];
      const grid = [...[0, 1, 2, 3].map((i) => `55 ${715 - i * 20} m 455 ${715 - i * 20} l S`), ...[55, 215, 335, 455].map((x) => `${x} 715 m ${x} 655 l S`)];
      const source = makePdf('tabel.pdf', () => ({ pages: [{ ops: [...rows.flatMap((r, i) => r.map((t, k) => line(t, xs[k], 700 - i * 20))), ...grid] }] }));
      const res = await optimizer.extractText({ filePath: source, includePageHeaders: false });
      assert.equal(res.text, rows.map((r) => r.join('\t')).join('\n'));
      const layout = await optimizer.extractText({ filePath: source, includePageHeaders: false, layout: true });
      const lines = layout.text.split('\n').filter(Boolean);
      assert.equal(lines.length, 3);
      const at = (text, k) => lines[k].indexOf(text);
      assert.ok(at('Luas (Ha)', 0) === at('1.250', 1) && at('1.250', 1) === at('980', 2) && at('Produksi', 0) === at('18.200,10', 2) && !layout.text.includes('\t'));
    });

    await test('Teks ditulis tepat di file pilihan pengguna walau file itu sudah ada', async () => {
      const source = makePdf('teks.pdf', () => ({ pages: [1, 2, 3].map((i) => ({ ops: `BT /F1 12 Tf 60 760 Td (Isi halaman ${i}: caf\\351 \\200 5) Tj ET` })) }));
      const target = p('hasil.txt');
      fs.writeFileSync(target, 'isi lama yang harus hilang');
      const res = await optimizer.extractText({ filePath: source, saveTxtPath: target });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.outputPath, target);
      assert.deepEqual(fs.readdirSync(tmp).filter((f) => f.startsWith('hasil')), ['hasil.txt']);
      assert.equal(fs.readFileSync(target, 'utf8'), res.text);
      assert.equal(res.text, [1, 2, 3].map((i) => `=== Halaman ${i} ===\nIsi halaman ${i}: café € 5`).join('\n\n'));
      assert.equal(res.outputSize, fs.statSync(target).size);

      const part = await optimizer.extractText({ filePath: source, pageRange: '2-3', includePageHeaders: false, bom: true, saveTxtPath: target });
      assert.deepEqual([part.pageCount, part.totalPages, part.truncated], [2, 3, false]);
      const bytes = fs.readFileSync(target);
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
      assert.equal(bytes.toString('utf8', 3), 'Isi halaman 2: café € 5\n\nIsi halaman 3: café € 5');
      const self = await optimizer.extractText({ filePath: source, saveTxtPath: source });
      assert.ok(!self.ok && /tidak boleh menimpa PDF/.test(self.error) && allText(source).includes('Isi halaman 1'));
    });

    await test('Teks yang dipotong selalu ditandai, tetapi file yang disimpan tetap lengkap', async () => {
      const source = makePdf('panjang-teks.pdf', () => ({ pages: Array.from({ length: 5 }, (_, k) => ({ ops: Array.from({ length: 30 }, (_, i) => line(`Baris ${k + 1}.${i + 1} berisi catatan panen harian`, 60, 780 - i * 20)) })) }));
      const full = await optimizer.extractText({ filePath: source });
      assert.ok(full.truncated === false && full.text.length > 5000 && !full.warnings);
      const cut = await optimizer.extractText({ filePath: source, maxChars: 1000, saveTxtPath: p('utuh.txt') });
      assert.deepEqual([cut.truncated, cut.text.length, cut.charCount], [true, 1000, full.charCount]);
      assert.ok(hasWarning(cut, /1\.000 karakter pertama/));
      assert.equal(fs.readFileSync(p('utuh.txt'), 'utf8'), full.text);
    });

    await test('Halaman hasil pindai memberi saran OCR; isi formulir ikut terbaca', async () => {
      const source = makePdf('pindai.pdf', (doc) => ({
        pages: [{ ops: draw('Foto', 0, 0, 595, 842), images: { Foto: jpegImage(doc, jpegOf(photo(300, 420), 300, 420), 300, 420) } }, {}, { ops: line('Nama:', 60, 700) }],
        after: () => {
          const field = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: '(Nama)', V: '(Siti Aminah)', DA: '(/Helv 12 Tf 0 g)', Rect: [120, 695, 300, 715], F: 4 });
          doc.findPage(2).put('Annots', [field]);
          doc.getTrailer().get('Root').put('AcroForm', { Fields: [field], DA: '(/Helv 12 Tf 0 g)' });
          for (const w of doc.loadPage(2).getWidgets()) w.update();
        },
      }));
      const res = await optimizer.extractText({ filePath: source });
      assert.ok(res.ok && hasWarning(res, /Halaman 1 berupa gambar tanpa teks.*OCR/), String(res.warnings));
      assert.equal(res.warnings.length, 1, 'halaman kosong tidak perlu diperingatkan');
      assert.match(res.pages[2].text, /Nama:\s+Siti Aminah/);
    });

    await test('Kolom tanda tangan kosong tidak meninggalkan cap "SIGN" di gambar maupun teks', async () => {
      const source = makePdf('belum-ttd.pdf', (doc) => ({
        pages: [{ ops: [line('Kontrak', 60, 760)] }],
        after() {
          const pageObj = doc.findPage(0);
          const widget = doc.newDictionary();
          for (const [key, value] of Object.entries({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig' })) widget.put(key, doc.newName(value));
          widget.put('T', doc.newString('Direktur'));
          widget.put('F', 4);
          widget.put('Rect', [60, 300, 360, 420]);
          const ref = doc.addObject(widget);
          const annots = doc.newArray();
          annots.push(ref);
          pageObj.put('Annots', annots);
          const form = doc.newDictionary();
          const fields = doc.newArray();
          fields.push(ref);
          form.put('Fields', fields);
          core.getCatalog(doc).put('AcroForm', form);
        },
      }));
      const read = await optimizer.extractText({ filePath: source });
      assert.equal(read.pages[0].text.trim(), 'Kontrak');
      for (const includeAnnotations of [true, false]) {
        const res = await optimizer.pdfToImages({ filePath: source, dpi: 72, includeAnnotations, outputDir: p(`belum-ttd-${includeAnnotations}`) });
        assert.equal(res.ok, true, res.error);
        const px = new mupdf.Image(fs.readFileSync(res.files[0].outputPath)).toPixmap();
        const [data, n] = [px.getPixels(), px.getNumberOfComponents()];
        let red = 0;
        for (let i = 0; i < data.length; i += n) if (data[i] > 180 && data[i + 1] < 120 && data[i + 2] < 120) red++;
        assert.equal(red, 0, `cap merah ikut tergambar (komentar ${includeAnnotations})`);
      }
    });

    await test('Kemajuan setiap pekerjaan dilaporkan berurutan dengan keterangan', async () => {
      const source = makePdf('maju.pdf', (doc) => ({ pages: [1, 2, 3].map((i) => ({ ops: [line(`Hal ${i}`, 60, 760), draw('Foto', 60, 400, 100, 75)], images: { Foto: jpegImage(doc, jpegOf(photo(80, 60, i), 80, 60), 80, 60) } })) }));
      fs.writeFileSync(p('maju.jpg'), jpegOf(photo(80, 60), 80, 60));
      const jobs = {
        compressPdf: { filePath: source, level: 'balanced', outputPath: p('maju-hasil.pdf') },
        auditSpaceUsage: { filePath: source },
        pdfToImages: { filePath: source, dpi: 72, outputDir: p('maju') },
        extractImages: { filePath: source, outputDir: p('maju') },
        imagesToPdf: { imagePaths: [p('maju.jpg'), p('maju.jpg')], outputPath: p('maju-gambar.pdf') },
        extractText: { filePath: source },
      };
      for (const [name, payload] of Object.entries(jobs)) {
        const steps = [];
        const res = await optimizer[name](payload, (step) => steps.push(step));
        assert.equal(res.ok, true, `${name}: ${res.error}`);
        assert.ok(steps.length >= 2, name);
        steps.forEach((step, i) => assert.ok(step.total > 0 && step.current >= (steps[i - 1]?.current || 0) && step.current <= step.total && step.stage && step.message, `${name}: ${JSON.stringify(step)}`));
        assert.equal(steps.at(-1).current, steps.at(-1).total, `${name} tidak selesai di 100%`);
      }
    });

    await test('Tidak ada file sementara yang tertinggal', () => {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [e.name]));
      assert.deepEqual(walk(tmp).filter((name) => name.startsWith('.pdfpro-')), []);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed} dari ${total} pengujian lolos.\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
