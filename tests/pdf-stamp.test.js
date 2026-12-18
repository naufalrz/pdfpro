const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const core = require('../src/main/pdf-core');
const stamp = require('../src/main/pdf-stamp-engine');

const RED = [230, 0, 0];
const GREEN = [0, 150, 0];
const BLUE = [0, 0, 230];
const mm = (value) => (value * 72) / 25.4;

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-stamp-test-'));
  const p = (...names) => path.join(tmp, ...names);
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

  // ------------------------------------------------------------------
  // Bahan uji
  // ------------------------------------------------------------------
  /**
   * Buat PDF uji. Halaman: { text, lines:[[teks, x, y, ukuran]], raw, rotate, box, crop }, koordinat dari kiri bawah.
   * `inherit` menaruh MediaBox dan Resources di simpul induk, seperti keluaran banyak program.
   */
  function makePdf(name, pages, { inherit = false, after = null, save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const fonts = doc.newDictionary();
    fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')));
    const resources = doc.newDictionary();
    resources.put('Font', fonts);
    for (const pg of pages) {
      const lines = [...(pg.text ? [[pg.text, 80, 600, 14]] : []), ...(pg.lines || [])];
      const ops = [...lines.map(([text, x, y, size = 14]) => `BT /F1 ${size} Tf ${x} ${y} Td (${text}) Tj ET`), pg.raw || ''].join('\n');
      const own = doc.newDictionary();
      own.put('Font', fonts);
      const obj = doc.addPage(pg.box || [0, 0, 595, 842], pg.rotate || 0, own, ops);
      if (pg.crop) obj.put('CropBox', pg.crop);
      if (inherit) ['Resources', 'MediaBox'].forEach((key) => obj.delete(key));
      doc.insertPage(-1, obj);
    }
    if (inherit) {
      const parent = doc.getTrailer().get('Root', 'Pages');
      parent.put('Resources', resources);
      parent.put('MediaBox', [0, 0, 595, 842]);
    }
    if (after) after(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(save).asUint8Array()));
    doc.destroy();
    return p(name);
  }

  const blank = (name, count = 1) => makePdf(name, Array.from({ length: count }, () => ({})));

  /** Gambar dari fungsi warna; `paint(x, y)` menerima posisi 0..1 dan mengembalikan [r, g, b]. */
  function makeImage(width, height, paint, format = 'png') {
    const px = new mupdf.Pixmap(ColorSpace.DeviceRGB, [0, 0, width, height], false);
    const data = px.getPixels();
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(paint((x + 0.5) / width, (y + 0.5) / height), (y * width + x) * 3);
    const bytes = Buffer.from(format === 'jpeg' ? px.asJPEG(95, false) : px.asPNG());
    px.destroy();
    return bytes;
  }
  const dataUrl = (bytes, type = 'png') => `data:image/${type};base64,${bytes.toString('base64')}`;
  const solid = (color, width = 40, height = 20) => dataUrl(makeImage(width, height, () => color));

  /** Kolom tanda tangan terisi cukup untuk membuat file diperlakukan sebagai dokumen bertanda tangan digital. */
  const addSignatureField = (doc) => {
    const value = doc.newDictionary();
    value.put('Type', doc.newName('Sig'));
    const field = doc.newDictionary();
    field.put('FT', doc.newName('Sig'));
    field.put('T', doc.newString('ttd'));
    field.put('V', doc.addObject(value));
    const form = doc.newDictionary();
    form.put('Fields', [doc.addObject(field)]);
    doc.getTrailer().get('Root').put('AcroForm', doc.addObject(form));
  };

  // ------------------------------------------------------------------
  // Pemeriksa hasil
  // ------------------------------------------------------------------
  function withDoc(file, fn, password = '') {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    try {
      return fn(doc);
    } finally {
      doc.destroy();
    }
  }
  const textOf = (file, i = 0, password = '') =>
    withDoc(file, (doc) => doc.loadPage(i).toStructuredText('preserve-whitespace').asText().replace(/\s+/g, ' ').trim(), password);

  /** Semua isi file tanpa kompresi, untuk memastikan sesuatu benar-benar tidak ada lagi di dalamnya. */
  const rawOf = (file) => withDoc(file, (doc) => Buffer.from(doc.saveToBuffer('decompress').asUint8Array()).toString('latin1'));

  /** Letak teks di halaman sebagaimana ditampilkan (titik, dari kiri atas), dan apakah tulisannya tegak. */
  function find(file, i, needle) {
    return withDoc(file, (doc) => {
      const hits = doc.loadPage(i).search(needle);
      assert.ok(hits.length > 0, `"${needle}" harus ada di halaman ${i + 1}: ${JSON.stringify(textOf(file, i))}`);
      const quads = hits[0];
      const xs = quads.flatMap((q) => [q[0], q[2], q[4], q[6]]);
      const ys = quads.flatMap((q) => [q[1], q[3], q[5], q[7]]);
      const [ulx, uly, urx, ury] = quads[0];
      return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), count: hits.length, upright: urx > ulx && Math.abs(ury - uly) < 0.5 };
    });
  }

  function snapshot(doc, i, { scale = 1, usage = 'View' } = {}) {
    const page = doc.loadPage(i);
    const b = page.getBounds();
    const px = page.toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceRGB, false, true, usage);
    const shot = { data: px.getPixels().slice(), w: px.getWidth(), h: px.getHeight(), scale, width: b[2] - b[0], height: b[3] - b[1] };
    px.destroy();
    return shot;
  }
  const shoot = (file, i = 0, options = {}) => withDoc(file, (doc) => snapshot(doc, i, options), options.password);
  const colorAt = (shot, x, y) => [...shot.data.subarray((Math.floor(y * shot.scale) * shot.w + Math.floor(x * shot.scale)) * 3).subarray(0, 3)];
  const near = (color, slack = 70) => (r, g, b) => Math.abs(r - color[0]) < slack && Math.abs(g - color[1]) < slack && Math.abs(b - color[2]) < slack;
  const inked = (r, g, b) => Math.min(r, g, b) < 200;

  /** Kotak piksel yang cocok, dalam titik dari kiri atas; null bila tidak ada. */
  function boxOf(shot, match = inked) {
    let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
    for (let y = 0, i = 0; y < shot.h; y++) {
      for (let x = 0; x < shot.w; x++, i += 3) {
        if (!match(shot.data[i], shot.data[i + 1], shot.data[i + 2])) continue;
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x + 1);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y + 1);
      }
    }
    return x1 < 0 ? null : [x0, y0, x1, y1].map((v) => v / shot.scale);
  }

  /** Banyaknya piksel yang berbeda nyata. Ukuran yang berbeda dianggap berbeda seluruhnya. */
  function diffCount(a, b, threshold = 12) {
    if (a.w !== b.w || a.h !== b.h) return Infinity;
    let count = 0;
    for (let i = 0; i < a.data.length; i += 3) {
      if (Math.abs(a.data[i] - b.data[i]) > threshold || Math.abs(a.data[i + 1] - b.data[i + 1]) > threshold || Math.abs(a.data[i + 2] - b.data[i + 2]) > threshold) count++;
    }
    return count;
  }

  function closeTo(actual, expected, slack, label) {
    expected.forEach((v, k) => assert.ok(Math.abs(actual[k] - v) <= slack, `${label}: ${actual.map((n) => +n.toFixed(2))}, seharusnya ${expected.map((n) => +n.toFixed(2))}`));
  }

  /** Hasil sukses; kegagalan langsung menampilkan pesan mesinnya. */
  function ok(result) {
    assert.equal(result.ok, true, result.error);
    return result;
  }
  const notesOf = (result) => (result.warnings || []).join(' | ');

  /** Hasil gagal dengan kalimat Indonesia yang bisa ditindaklanjuti, bukan pesan teknis. */
  function refused(result, code, pattern) {
    assert.equal(result.ok, false, `seharusnya ditolak (${code}): ${JSON.stringify({ ...result, previewDataUrl: undefined })}`);
    if (code) assert.equal(result.code, code, result.error);
    assert.match(result.error, pattern || /[a-z]/);
    assert.doesNotMatch(result.error, /ENOENT|EPERM|undefined|\bnull\b|cannot|failed|error|invalid|object/i);
  }

  const stampText = (name, watermark, more = {}) =>
    stamp.applyWatermarkAndPageNumbers({ filePath: more.filePath || blank(`${name}.pdf`), outputPath: p(`${name}-hasil.pdf`), watermark: { enabled: true, ...watermark }, ...more });

  console.log('\nMenjalankan pengujian mesin stempel (pdf-stamp-engine)...\n');
  try {
    // ================================================================
    // Cacat versi lama
    // ================================================================
    await test('Huruf beraksen, Kiril, dan simbol tercetak benar di semua jenis stempel', async () => {
      fs.mkdirSync(p('huruf'));
      const a = ok(
        await stamp.applyWatermarkAndPageNumbers({
          filePath: blank('huruf.pdf'),
          outputPath: p('huruf-1.pdf'),
          watermark: { enabled: true, text: 'Café Ж ✓ Ω', angle: 0, fontSize: 30 },
          pageNumbers: { enabled: true, format: 'Halaman {n} – Édition №' },
        })
      );
      const b = ok(await stamp.applyHeaderFooter({ filePath: a.outputPath, outputPath: p('huruf-2.pdf'), header: { left: 'Perjanjian Ünal & Şahin' }, footer: { right: 'Документ' } }));
      const c = ok(
        await stamp.signPdf({
          filePath: b.outputPath,
          outputPath: p('huruf-3.pdf'),
          placements: [{ pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.6, wNorm: 0.2, hNorm: 0.05, caption: 'Siti Žižek – Direktur' }],
        })
      );
      const d = ok(await stamp.applyBatesNumbering({ filePaths: [c.outputPath], outputDir: p('huruf'), prefix: 'É-Ж-', position: 'top-right' }));
      const text = textOf(p('huruf', d.files[0].fileName));
      for (const expected of ['Café Ж ✓ Ω', 'Halaman 1 – Édition №', 'Perjanjian Ünal & Şahin', 'Документ', 'Siti Žižek – Direktur', 'É-Ж-000001']) {
        assert.ok(text.includes(expected), `"${expected}" harus terbaca di: ${text}`);
      }

      // Teks yang bisa disalin belum tentu tergambar benar, jadi bentuk hurufnya ikut diperiksa.
      const sizeOf = async (letter) => {
        const out = ok(await stampText('bentuk', { text: letter, angle: 0, opacity: 1, color: '#000000', fontSize: 160 }));
        const [x0, y0, x1, y1] = boxOf(shoot(out.outputPath));
        return { w: x1 - x0, h: y1 - y0 };
      };
      const plain = await sizeOf('E');
      const accented = await sizeOf('É');
      const cyrillic = await sizeOf('Ж');
      assert.ok(accented.h > plain.h * 1.15 && Math.abs(accented.w - plain.w) < 2, 'aksen tergambar di atas huruf E');
      assert.ok(cyrillic.w / cyrillic.h > 1.1, 'Ж tergambar sebagai Ж, bukan kotak kosong atau tanda tanya');
    });

    await test('Watermark kedua di halaman yang sama tidak mengubah watermark pertama', async () => {
      const dark = { angle: 0, color: '#000000', fontSize: 40 };
      const one = ok(await stampText('ganda', { ...dark, text: 'SATU', position: 'top', opacity: 1 }));
      const two = ok(await stampText('ganda2', { ...dark, text: 'DUA', position: 'bottom', opacity: 0.1 }, { filePath: one.outputPath }));
      const shot = shoot(two.outputPath);
      const darkest = (from, to) => {
        let value = 255;
        for (let y = from; y < to; y++) for (let x = 0; x < shot.w; x++) value = Math.min(value, shot.data[(y * shot.w + x) * 3]);
        return value;
      };
      assert.ok(darkest(0, 400) < 10, `watermark pertama tetap pekat (${darkest(0, 400)})`);
      assert.ok(Math.abs(darkest(440, 842) - 230) < 8, `watermark kedua tetap samar (${darkest(440, 842)})`);
      assert.match(textOf(two.outputPath), /SATU.*DUA/);
    });

    await test('Tanda tangan berikutnya di halaman yang sama tidak menggantikan yang sudah ada', async () => {
      const at = (color, yNorm) => ({ pageIndex: 0, imageDataUrl: solid(color), xNorm: 0.1, yNorm, wNorm: 0.2, hNorm: 0.05, keepAspect: false });
      const first = ok(await stamp.signPdf({ filePath: blank('paraf.pdf'), outputPath: p('paraf-1.pdf'), placements: [at(RED, 0.3), at(BLUE, 0.4)] }));
      const second = ok(await stamp.signPdf({ filePath: first.outputPath, outputPath: p('paraf-2.pdf'), placements: [at(GREEN, 0.5)] }));
      const signed = shoot(second.outputPath);
      for (const [color, yNorm] of [[RED, 0.3], [BLUE, 0.4], [GREEN, 0.5]]) {
        const box = boxOf(signed, near(color));
        assert.ok(box, `tanda tangan di ${yNorm} masih ada`);
        closeTo(box, [59.5, yNorm * 842, 178.5, (yNorm + 0.05) * 842], 1.5, `tanda tangan di ${yNorm}`);
      }
    });

    await test('Letak dan arah benar di halaman rotasi 0/90/180/270 dengan CropBox bergeser dan Resources warisan', async () => {
      const rotations = [90, 180, 270, 0];
      const pages = rotations.map((rotate) => ({ rotate, crop: [40, 60, 540, 760] }));
      const src = makePdf('putar.pdf', pages, { inherit: true });
      const a = ok(
        await stamp.applyWatermarkAndPageNumbers({
          filePath: src,
          outputPath: p('putar-1.pdf'),
          watermark: { enabled: true, text: 'TENGAH', angle: 0, fontSize: 40 },
          pageNumbers: { enabled: true, format: 'Hal {n}', position: 'bottom-center', fontSize: 11, margin: 26 },
        })
      );
      const b = ok(await stamp.applyHeaderFooter({ filePath: a.outputPath, outputPath: p('putar-2.pdf'), header: { left: 'KEPALA' }, footer: { right: 'KAKI' }, marginX: 36, marginY: 24 }));
      const c = ok(
        await stamp.signPdf({
          filePath: b.outputPath,
          outputPath: p('putar-3.pdf'),
          placements: pages.map((_, pageIndex) => ({ pageIndex, imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.2, wNorm: 0.2, hNorm: 0.1, keepAspect: false })),
        })
      );
      fs.mkdirSync(p('putar'));
      const d = ok(await stamp.applyBatesNumbering({ filePaths: [c.outputPath], outputDir: p('putar'), prefix: 'BT-', position: 'top-right', marginPt: 30 }));
      const file = p('putar', d.files[0].fileName);
      for (let i = 0; i < 4; i++) {
        const label = `rotasi ${rotations[i]}`;
        const shot = shoot(file, i);
        const { width, height } = shot;
        assert.deepEqual([width, height], rotations[i] % 180 ? [700, 500] : [500, 700], label);
        closeTo(boxOf(shot, near(RED, 40)), [0.1 * width, 0.2 * height, 0.3 * width, 0.3 * height], 1.5, `${label}: tanda tangan`);

        const hits = Object.fromEntries(['KEPALA', 'KAKI', 'TENGAH', `Hal ${i + 1}`, `BT-00000${i + 1}`].map((t) => [t.slice(0, 3), find(file, i, t)]));
        for (const [name, hit] of Object.entries(hits)) assert.ok(hit.upright, `${label}: ${name} tegak`);
        closeTo([hits.KEP.x0], [36], 1, `${label}: header dari kiri`);
        assert.ok(hits.KEP.y0 > 15 && hits.KEP.y1 < 45, `${label}: header di atas (${hits.KEP.y0})`);
        closeTo([hits.KAK.x1], [width - 36], 1, `${label}: footer dari kanan`);
        assert.ok(hits.KAK.y1 > height - 35 && hits.KAK.y1 < height - 12, `${label}: footer di bawah (${hits.KAK.y1})`);
        closeTo([(hits.Hal.x0 + hits.Hal.x1) / 2], [width / 2], 1, `${label}: nomor di tengah`);
        assert.ok(hits.Hal.y1 > height - 40, `${label}: nomor di bawah`);
        closeTo([hits['BT-'].x1], [width - 30], 1, `${label}: Bates dari kanan`);
        closeTo([(hits.TEN.x0 + hits.TEN.x1) / 2, (hits.TEN.y0 + hits.TEN.y1) / 2], [width / 2, height / 2], 6, `${label}: watermark di tengah`);
      }
    });

    await test('Posisi 0 di sudut kiri atas tidak melompat ke posisi bawaan', async () => {
      const r = ok(await stamp.signPdf({ filePath: blank('nol.pdf'), outputPath: p('nol-hasil.pdf'), placements: [{ pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0, yNorm: 0, wNorm: 0.2, hNorm: 0.1, keepAspect: false }] }));
      closeTo(boxOf(shoot(r.outputPath), near(RED)), [0, 0, 119, 84.2], 1.5, 'tanda tangan');
    });

    await test('Rentang di luar dokumen ditolak, bukan mengenai halaman lain', async () => {
      const src = blank('rentang.pdf', 2);
      const before = fs.readdirSync(tmp).length;
      const pageRange = '9-12';
      const image = { imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1 };
      const calls = {
        header: () => stamp.applyHeaderFooter({ filePath: src, header: { left: 'X' }, pageRange }),
        watermark: () => stamp.applyWatermarkAndPageNumbers({ filePath: src, watermark: { enabled: true, text: 'X', pageRange } }),
        nomor: () => stamp.applyWatermarkAndPageNumbers({ filePath: src, pageNumbers: { enabled: true, pageRange } }),
        latar: () => stamp.applyWatermarkAndPageNumbers({ filePath: src, background: { enabled: true, color: '#ffeeaa', pageRange } }),
        potong: () => stamp.cropPdfPages({ filePath: src, pageScope: 'custom', pageRange }),
        tandaTangan: () => stamp.signPdf({ filePath: src, placements: [{ ...image, pageRange }] }),
        margin: () => stamp.detectContentMargins({ filePath: src, pageScope: 'custom', pageRange }),
        hapus: () => stamp.removeStamps({ filePath: src, pageRange }),
      };
      for (const call of Object.values(calls)) refused(await call(), 'BAD_RANGE', /Halaman 9 tidak ada\. Dokumen ini hanya punya 2 halaman/);
      refused(await stamp.signPdf({ filePath: src, placements: [{ ...image, pageIndex: 7 }] }), 'BAD_PAGE', /Halaman 8 .* tidak ada/);
      assert.equal(fs.readdirSync(tmp).length, before, 'tidak ada file yang tertulis');
    });

    await test('Nomor awal 0 tetap 0 pada nomor halaman dan header/footer', async () => {
      const src = blank('awal.pdf', 2);
      const a = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('awal-1.pdf'), pageNumbers: { enabled: true, format: 'No-{n}', startNumber: 0 } }));
      assert.deepEqual([0, 1].map((i) => textOf(a.outputPath, i)), ['No-0', 'No-1']);
      for (const key of ['startPage', 'startNumber']) {
        const b = ok(await stamp.applyHeaderFooter({ filePath: src, outputPath: p(`awal-${key}.pdf`), header: { left: 'No-{n}' }, [key]: 0 }));
        assert.deepEqual([0, 1].map((i) => textOf(b.outputPath, i)), ['No-0', 'No-1'], key);
      }
    });

    await test('Nomor awal 0 tetap 0 pada Bates', async () => {
      fs.mkdirSync(p('awal'));
      const c = ok(await stamp.applyBatesNumbering({ filePaths: [blank('awal-bates.pdf', 2)], outputDir: p('awal'), prefix: 'A', startNumber: 0, digits: 3 }));
      assert.deepEqual([c.firstBates, c.lastBates], ['A000', 'A001']);
      assert.equal(textOf(p('awal', c.files[0].fileName)), 'A000');
    });

    await test('Dua file sumber bernama sama menghasilkan dua file Bates, di folder maupun di ZIP', async () => {
      ['a', 'b', 'bates'].forEach((dir) => fs.mkdirSync(p(dir)));
      const one = makePdf('a/Surat.pdf', [{ text: 'Isi A' }]);
      const two = makePdf('b/Surat.pdf', [{ text: 'Isi B' }, { text: 'Isi B2' }]);
      const r = ok(await stamp.applyBatesNumbering({ filePaths: [one, two], outputDir: p('bates'), prefix: 'X-', digits: 4 }));
      const files = r.files.map((f) => f.fileName);
      assert.equal(new Set(files).size, 2, `nama hasil harus berbeda: ${files}`);
      assert.match(textOf(p('bates', files[0])), /Isi A.*X-0001/);
      assert.match(textOf(p('bates', files[1])), /Isi B X-0002/);
      assert.match(textOf(p('bates', files[1]), 1), /Isi B2.*X-0003/);

      const zipped = ok(await stamp.applyBatesNumbering({ filePaths: [one, two], outputMode: 'zip', zipPath: p('bates.zip') }));
      const zip = await JSZip.loadAsync(fs.readFileSync(zipped.outputPath));
      assert.deepEqual(Object.keys(zip.files).sort(), ['Surat_bates (2).pdf', 'Surat_bates.pdf', 'bates_index.csv']);
    });

    await test('bates_index.csv yang sudah ada tidak tertimpa', async () => {
      fs.mkdirSync(p('indeks'));
      fs.writeFileSync(p('indeks', 'bates_index.csv'), 'indeks lama');
      const r = ok(await stamp.applyBatesNumbering({ filePaths: [blank('indeks.pdf')], outputDir: p('indeks') }));
      assert.equal(fs.readFileSync(p('indeks', 'bates_index.csv'), 'utf8'), 'indeks lama');
      assert.equal(path.basename(r.indexPath), 'bates_index (2).csv');
    });

    await test('Potong halaman hanya mengubah CropBox: isi tetap tersimpan dan bisa dikembalikan', async () => {
      const src = makePdf('potong.pdf', [{ lines: [['Pinggir', 10, 820], ['Tengah', 250, 420]] }]);
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('potong-1.pdf'), cropNorm: { left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 } }));
      const boxes = (file) => withDoc(file, (doc) => ['MediaBox', 'CropBox'].map((key) => doc.findPage(0).get(key)).map((box) => (box.isNull() ? null : [0, 1, 2, 3].map((k) => Math.round(box.get(k).asNumber() * 10) / 10))));
      assert.deepEqual(boxes(r.outputPath), [[0, 0, 595, 842], [59.5, 84.2, 535.5, 757.8]]);
      assert.equal(r.contentOutsideKept, true);
      assert.doesNotMatch(textOf(r.outputPath), /Pinggir/);
      assert.match(rawOf(r.outputPath), /Pinggir/);

      const back = ok(await stamp.cropPdfPages({ filePath: r.outputPath, outputPath: p('potong-2.pdf'), reset: true }));
      assert.equal(diffCount(shoot(back.outputPath), shoot(src)), 0);
      refused(await stamp.cropPdfPages({ filePath: src, reset: true }), 'NOTHING_TO_CROP', /Tidak ada potongan yang bisa dikembalikan/);
    });

    // ================================================================
    // Watermark & latar
    // ================================================================
    await test('Watermark beberapa baris memakai font, tebal/miring, dan perataan yang dipilih', async () => {
      const r = ok(await stampText('baris', { text: 'SANGAT RAHASIA\nuntuk internal\n{nama_file} hal {n}', angle: 0, align: 'left', fontFamily: 'Times New Roman', bold: true, italic: true, fontSize: 30, opacity: 1 }));
      const lines = ['SANGAT RAHASIA', 'untuk internal', 'baris hal 1'].map((t) => find(r.outputPath, 0, t));
      closeTo(lines.map((l) => l.x0), [lines[0].x0, lines[0].x0, lines[0].x0], 1, 'rata kiri');
      closeTo([lines[1].y0 - lines[0].y0, lines[2].y0 - lines[1].y0], [36, 36], 0.6, 'jarak baris 1,2 × ukuran huruf');
      closeTo([(Math.min(...lines.map((l) => l.x0)) + Math.max(...lines.map((l) => l.x1))) / 2], [297.5], 1.5, 'blok di tengah halaman');
      const fonts = new Set();
      withDoc(r.outputPath, (doc) => doc.loadPage(0).toStructuredText().walk({ onChar: (_c, _o, font) => fonts.add(`${font.getName()}|${font.isBold()}|${font.isItalic()}`) }));
      assert.equal(fonts.size, 1);
      assert.match([...fonts][0], /Times.*\|true\|true/);
      assert.equal(r.warnings, undefined);

      const missing = ok(await stampText('fontlain', { text: 'ABC', fontFamily: 'Font Tidak Ada' }));
      assert.match(notesOf(missing), /Font "Font Tidak Ada" tidak terpasang/);
      const glyph = ok(await stampText('tanpahuruf', { text: 'A\u{10ABCD}' }));
      assert.match(notesOf(glyph), /tidak ada di font yang dipilih maupun font penggantinya/);
    });

    await test('Font biasa dan tebal dari satu berkas koleksi (.ttc) tidak tertukar', async () => {
      for (const [name, text] of [['latin', 'Contoh Agung'], ['hindi', 'हिन्दी']]) {
        const style = { text, fontFamily: 'Nirmala UI', angle: 0, opacity: 1, fontSize: 60, color: '#000000' };
        const r = ok(
          await stamp.applyWatermarkAndPageNumbers({
            filePath: blank(`koleksi-${name}.pdf`, 2),
            outputPath: p(`koleksi-${name}-hasil.pdf`),
            watermarks: [{ ...style, bold: false, pageRange: '1' }, { ...style, bold: true, pageRange: '2' }],
          })
        );
        const [plain, heavy] = [0, 1].map((i) => shoot(r.outputPath, i, { scale: 2 }).data.reduce((sum, value) => sum + (value < 128), 0));
        assert.ok(heavy > plain * 1.25, `${name}: tebal ${heavy} piksel, biasa ${plain}`);
        assert.equal(textOf(r.outputPath, 1), text);
      }
    });

    await test('Sembilan posisi, margin, dan geseran watermark jatuh tepat', async () => {
      const src = blank('kisi.pdf');
      const inkOf = async (options) => {
        const r = ok(await stampText('kisi', { text: 'HH', angle: 0, opacity: 1, color: '#000000', fontSize: 50, bold: false, ...options }, { filePath: src }));
        return boxOf(shoot(r.outputPath, 0, { scale: 2 }));
      };
      const [w, h] = await inkOf({ position: 'center' }).then(([x0, y0, x1, y1]) => [x1 - x0, y1 - y0]);
      const columns = { left: [20, 20 + w], center: [297.5 - w / 2, 297.5 + w / 2], right: [575 - w, 575] };
      const rows = { top: [20, 20 + h], middle: [421 - h / 2, 421 + h / 2], bottom: [822 - h, 822] };
      for (const row of Object.keys(rows)) {
        for (const column of Object.keys(columns)) {
          const box = await inkOf({ position: `${row}-${column}`, margin: 20 });
          // Lebar huruf H punya sisi kosong ±4 pt di kiri dan kanannya.
          closeTo(box, [columns[column][0], rows[row][0], columns[column][1], rows[row][1]], 5.5, `${row}-${column}`);
        }
      }
      const base = await inkOf({ position: 'top-left', margin: 20 });
      const moved = await inkOf({ position: 'top-left', margin: mm(0) + 20, offsetX: '10 mm', offsetY: '5 mm' });
      closeTo([moved[0] - base[0], moved[1] - base[1]], [mm(10), mm(5)], 0.6, 'geser ke kanan dan ke bawah');
      const out = ok(await stampText('keluar', { text: 'HH', angle: 0, offsetX: 900 }));
      assert.match(notesOf(out), /jatuh di luar halaman 1/);
    });

    await test('Putaran, skala, dan transparansi watermark sesuai pengaturan', async () => {
      const ink = { text: 'UKUR', color: '#000000', opacity: 1 };
      const tall = ok(await stampText('putar90', { ...ink, angle: 90 }));
      const [x0, y0, x1, y1] = boxOf(shoot(tall.outputPath));
      assert.ok(y1 - y0 > (x1 - x0) * 2, 'sudut 90° berdiri');
      const wide = ok(await stampText('skala', { ...ink, angle: 0, scale: 0.8 }));
      const box = boxOf(shoot(wide.outputPath));
      assert.ok(Math.abs((box[2] - box[0]) / 595 - 0.8) < 0.03, `lebar 80% halaman: ${(box[2] - box[0]) / 595}`);

      // Huruf yang saling menindih tidak boleh tampak lebih gelap, jadi teks digabung sebagai satu kelompok.
      const faint = ok(await stampText('samar', { text: 'WWWW\nWWWW\nWWWW', angle: 0, color: '#000000', opacity: 0.25, fontSize: 90, lineSpacing: 0.6 }));
      const shot = shoot(faint.outputPath);
      const darkest = shot.data.reduce((a, b) => Math.min(a, b), 255);
      assert.ok(Math.abs(darkest - 191) <= 3, `kepekatan 25% di mana-mana: ${darkest}`);
    });

    await test('Watermark di bawah isi tertutup isi asli, di atas isi tidak; halaman tertutup penuh diperingatkan', async () => {
      const square = '0 0 0.9 rg 250 380 100 100 re f';
      const src = makePdf('lapis.pdf', [{ raw: square }, { raw: '0 0 0.9 rg 0 0 595 842 re f' }]);
      const wm = { text: 'HHHH', angle: 0, opacity: 1, color: '#e60000', fontSize: 100 };
      const over = ok(await stampText('lapis-atas', { ...wm, layer: 'over', pageRange: '1' }, { filePath: src }));
      const under = ok(await stampText('lapis-bawah', { ...wm, layer: 'under' }, { filePath: src }));
      const inSquare = (file) => {
        const shot = shoot(file);
        let count = 0;
        for (let y = 365; y < 460; y++) for (let x = 252; x < 348; x++) if (near(RED)(...colorAt(shot, x, y))) count++;
        return count;
      };
      assert.ok(inSquare(over.outputPath) > 500);
      assert.equal(inSquare(under.outputPath), 0);
      assert.ok(boxOf(shoot(under.outputPath), near(RED)), 'bagian di luar kotak tetap terlihat');
      assert.equal(over.warnings, undefined);
      assert.match(notesOf(under), /Watermark berada di bawah isi dan tidak terlihat .* halaman 2\./);
      refused(await stampText('lapis-salah', { ...wm, layer: 'samping' }, { filePath: src }), 'BAD_VALUE', /Lapisan "samping" tidak dikenal/);
    });

    await test('Watermark berulang memenuhi halaman dan mengikuti jarak yang diminta', async () => {
      const src = blank('ubin.pdf');
      const tile = async (options) => {
        const r = ok(await stampText('ubin', { text: 'ULANG', position: 'tile', fontSize: 24, angle: 30, color: '#e60000', opacity: 1, ...options }, { filePath: src }));
        return { count: find(r.outputPath, 0, 'ULANG').count, shot: shoot(r.outputPath) };
      };
      const loose = await tile({});
      for (const [x, y] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const shot = loose.shot;
        const part = boxOf({ ...shot, data: shot.data.map((v, i) => (Math.floor((i / 3 / shot.w) * 2 / shot.h) === y && Math.floor((((i / 3) % shot.w) * 2) / shot.w) === x ? v : 255)) }, near(RED));
        assert.ok(part, `seperempat halaman ${x},${y} terisi`);
      }
      const tight = await tile({ tileGapX: 10, tileGapY: 10 });
      assert.ok(tight.count > loose.count * 2, `${tight.count} berbanding ${loose.count}`);
      assert.equal((await tile({ tileGapX: '', tileGapY: null })).count, loose.count, 'kolom jarak yang kosong berarti otomatis');
      refused(await stampText('ubin-salah', { text: 'A', position: 'tile', tileGapX: -5 }, { filePath: src }), 'BAD_VALUE', /tidak boleh negatif/);
    });

    await test('Gambar dan halaman PDF bisa menjadi watermark', async () => {
      const picture = ok(await stampText('gambar', { type: 'image', imageDataUrl: solid(BLUE, 200, 100), scale: 0.5, opacity: 1 }));
      closeTo(boxOf(shoot(picture.outputPath), near(BLUE)), [148.75, 421 - 74.4, 446.25, 421 + 74.4], 1.5, 'setengah lebar halaman, sisi tetap 2:1');

      // Sumbernya berotasi, ber-CropBox, dan punya komentar: hasilnya harus sama dengan tampilan halaman itu.
      const letterhead = makePdf('kop.pdf', [{}, { lines: [['KOP SURAT', 100, 700, 30]], raw: '0 0.6 0 rg 60 80 200 60 re f', rotate: 90, crop: [40, 60, 540, 760] }], {
        after: (doc) => {
          const note = doc.loadPage(1).createAnnotation('Square');
          note.setRect([300, 300, 400, 380]);
          note.setColor([1, 0, 0]);
          note.setInteriorColor([1, 0.8, 0]);
          note.update();
        },
      });
      const target = makePdf('lanskap.pdf', [{ box: [0, 0, 700, 500] }]);
      const pdf = ok(await stampText('kop-hasil', { type: 'pdf', pdfPath: letterhead, pdfPageIndex: 1, opacity: 1 }, { filePath: target }));
      assert.ok(diffCount(shoot(pdf.outputPath), shoot(letterhead, 1), 60) < 40, 'halaman sumber tampil utuh');
      assert.match(textOf(pdf.outputPath), /KOP SURAT/);
      refused(await stampText('kop-salah', { type: 'pdf', pdfPath: letterhead, pdfPageIndex: 4 }), 'BAD_PAGE', /Halaman 5 tidak ada di "kop\.pdf"/);
    });

    await test('Layer dan komentar yang tidak tampil di PDF sumber tidak ikut tertempel', async () => {
      const write = (text, x, y) => `BT /F1 20 Tf 0 g ${x} ${y} Td (${text}) Tj ET`;
      const layered = (name, raw) =>
        makePdf(name, [{ raw }], {
          after: (doc) => {
            const on = doc.addObject({ Type: 'OCG', Name: '(Kop)' });
            const off = doc.addObject({ Type: 'OCG', Name: '(Draf)' });
            const both = doc.addObject({ Type: 'OCMD', OCGs: [on, off], P: 'AllOn' });
            const anyOff = doc.addObject({ Type: 'OCMD', OCGs: [on, off], P: 'AnyOff' });
            const form = (ops, entries) => {
              const ref = doc.addStream(ops, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842] });
              for (const [key, value] of Object.entries(entries)) ref.put(key, value);
              return ref;
            };
            const resources = doc.findPage(0).get('Resources');
            const font = { F1: resources.get('Font', 'F1') };
            resources.put('Properties', { Nyala: on, Mati: off, Keduanya: both, SalahSatu: anyOff });
            resources.put('XObject', {
              Draf: form(write('MATI-FORM', 60, 620), { Resources: { Font: font }, OC: off }),
              Dalam: form(`/OC /X BDC ${write('MATI-DALAM', 60, 580)} EMC ${write('NYALA-DALAM', 300, 580)}`, { Resources: { Font: font, Properties: { X: off } } }),
            });
            doc.getTrailer().get('Root').put('OCProperties', { OCGs: [on, off], D: { OFF: [off] } });
            const page = doc.loadPage(0);
            for (const [x, color, flags, layer] of [[60, [1, 0, 0], 4, off], [160, [1, 0, 0], 36, null], [300, [0, 0.6, 0], 4, on]]) {
              const note = page.createAnnotation('Square');
              note.setRect([x, 400, x + 60, 440]);
              note.setColor(color);
              note.setInteriorColor(color);
              note.update();
              note.setFlags(flags);
              if (layer) note.getObject().put('OC', layer);
            }
          },
        });
      const source = layered(
        'berlayer.pdf',
        [
          `/OC /Nyala BDC ${write('NYALA-LAYER', 300, 700)} EMC /OC /Mati BDC /P <</MCID 0>> BDC ${write('MATI-LAYER', 60, 700)} EMC EMC`,
          `/OC /SalahSatu BDC ${write('NYALA-SYARAT', 300, 660)} EMC /OC /Keduanya BDC ${write('MATI-SYARAT', 60, 660)} EMC`,
          '/Draf Do /Dalam Do',
          'q /OC /Mati BDC 0 0 0.9 rg 1 0 0 1 300 500 cm 0 0 80 40 re W f EMC 0 0 300 300 re f Q', // warna, letak, dan klipnya tetap berlaku
        ].join('\n')
      );
      for (const part of ['watermark', 'background']) {
        const r = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: blank('berlayer-tujuan.pdf'), outputPath: p(`berlayer-${part}.pdf`), [part]: { enabled: true, type: 'pdf', pdfPath: source, opacity: 1 } }));
        assert.deepEqual(textOf(r.outputPath).match(/(NYALA|MATI)-\w+/g).sort(), ['NYALA-DALAM', 'NYALA-LAYER', 'NYALA-SYARAT'], part);
        assert.doesNotMatch(rawOf(r.outputPath), /MATI-|\/OCG|\/OCMD|Draf\)/, 'yang tidak tampil tidak tersimpan di file');
        const shot = shoot(r.outputPath);
        closeTo(boxOf(shot, near(BLUE)), [300, 842 - 540, 380, 842 - 500], 1, 'isi sesudah layer mati tetap di tempatnya');
        closeTo(boxOf(shot, near(GREEN)), [300, 400, 360, 440], 2, 'komentar yang tampil ikut');
        assert.equal(boxOf(shot, near(RED)), null, 'komentar di layer mati dan komentar khusus cetak tidak ikut');
        assert.match(notesOf(r), /"berlayer\.pdf" yang tidak tampil di layar .* tidak ikut ditempel/);
      }
      // Letak "IKUT" bergantung pada lebar teks yang dibuang; lebih baik ditolak daripada bergeser diam-diam.
      const joined = layered('berlayer-sambung.pdf', 'BT /F1 20 Tf 60 300 Td /OC /Mati BDC (MATI-PANJANG) Tj EMC (IKUT) Tj ET');
      refused(await stampText('berlayer-tolak', { type: 'pdf', pdfPath: joined }), 'ART_LAYERS', /Layer di "berlayer-sambung\.pdf" tidak bisa diratakan/);
    });

    await test('Foto ponsel yang miring di EXIF ditempel tegak', async () => {
      // Kiri merah, kanan biru. Orientasi 6 berarti kolom paling kiri adalah bagian atas foto.
      const jpeg = makeImage(80, 40, (x) => (x < 0.5 ? RED : BLUE), 'jpeg');
      const withOrientation = (value) => {
        const tiff = Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, value, 0, 0, 0, 0, 0, 0, 0]);
        const body = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
        const head = Buffer.from([0xff, 0xe1, 0, 0]);
        head.writeUInt16BE(body.length + 2, 2);
        return Buffer.concat([jpeg.subarray(0, 2), head, body, jpeg.subarray(2)]);
      };
      const place = async (value) => {
        const r = ok(await stamp.signPdf({ filePath: blank('foto.pdf'), outputPath: p(`foto-${value}.pdf`), placements: [{ pageIndex: 0, imageDataUrl: dataUrl(withOrientation(value), 'jpeg'), xNorm: 0.1, yNorm: 0.1, wNorm: 0.2 }] }));
        const shot = shoot(r.outputPath);
        return { red: boxOf(shot, near(RED)), blue: boxOf(shot, near(BLUE)) };
      };
      const upright = await place(6);
      closeTo([upright.red[2] - upright.red[0], upright.red[3] - upright.red[1]], [119, 119], 3, 'separuh atas merah');
      assert.ok(upright.blue[1] >= upright.red[3] - 2, 'biru di bawah merah');
      const flipped = await place(3);
      assert.ok(flipped.blue[2] <= flipped.red[0] + 2, 'terbalik 180°: biru di kiri');
    });

    await test('Stempel hanya layar dan hanya cetak muncul di tempat yang benar', async () => {
      const src = blank('tampak.pdf');
      const text = { angle: 0, opacity: 1, fontSize: 30 };
      const r = ok(
        await stamp.applyWatermarkAndPageNumbers({
          filePath: src,
          outputPath: p('tampak-1.pdf'),
          watermarks: [
            { ...text, text: 'LAYAR', color: '#e60000', position: 'top', visibility: 'screen' },
            { ...text, text: 'CETAK', color: '#0000e6', position: 'bottom', visibility: 'print' },
          ],
        })
      );
      const seen = (usage) => {
        const shot = shoot(r.outputPath, 0, { usage });
        return [Boolean(boxOf(shot, near(RED))), Boolean(boxOf(shot, near(BLUE)))];
      };
      assert.deepEqual(seen('View'), [true, false]);
      assert.deepEqual(seen('Print'), [false, true]);
      const clean = ok(await stamp.removeStamps({ filePath: r.outputPath, outputPath: p('tampak-2.pdf') }));
      assert.equal(withDoc(clean.outputPath, (doc) => core.getCatalog(doc).get('OCProperties').isNull()), true, 'layer ikut dibuang');
      refused(await stampText('tampak-salah', { ...text, text: 'A', visibility: 'kadang' }), 'BAD_VALUE', /Pilihan tampilan "kadang" tidak dikenal/);

      // Dokumen yang mematikan semua layernya secara bawaan: layer stempel harus disebut menyala.
      const dark = makePdf('tampak-gelap.pdf', [{}], { after: (doc) => doc.getTrailer().get('Root').put('OCProperties', { OCGs: [doc.addObject({ Type: 'OCG', Name: '(Lain)' })], D: { BaseState: 'OFF' } }) });
      const lit = ok(await stampText('tampak-nyala', { ...text, text: 'LAYAR', color: '#e60000', visibility: 'screen' }, { filePath: dark }));
      const listed = withDoc(lit.outputPath, (doc) => core.getCatalog(doc).get('OCProperties', 'D', 'ON').get(0).get('Name').asString());
      assert.equal(listed, 'Stempel hanya di layar');
      assert.ok(boxOf(shoot(lit.outputPath), near(RED)));
      const bare = ok(await stamp.removeStamps({ filePath: lit.outputPath, outputPath: p('tampak-nyala2.pdf') }));
      assert.equal(withDoc(bare.outputPath, (doc) => core.getCatalog(doc).get('OCProperties', 'D', 'ON').length), 0, 'sebutannya ikut dicabut, layer asli tinggal');
    });

    await test('Latar warna dan gambar menutup penuh, berada di bawah isi dan watermark', async () => {
      const src = makePdf('latar.pdf', [{ raw: '0 0 0.9 rg 100 600 60 60 re f' }, { rotate: 90, crop: [40, 60, 540, 760] }, {}]);
      const r = ok(
        await stamp.applyWatermarkAndPageNumbers({
          filePath: src,
          outputPath: p('latar-1.pdf'),
          background: { enabled: true, color: '#ffe699', pageRange: '1-2' },
          watermark: { enabled: true, text: 'BAWAH', layer: 'under', angle: 0, opacity: 1, color: '#e60000' },
        })
      );
      for (const i of [0, 1]) {
        const shot = shoot(r.outputPath, i);
        for (const [x, y] of [[1, 1], [shot.width - 1.5, 1], [1, shot.height - 1.5], [shot.width - 1.5, shot.height - 1.5]]) closeTo(colorAt(shot, x, y), [255, 230, 153], 3, `halaman ${i + 1} sudut ${x},${y}`);
        assert.ok(boxOf(shot, near(RED)), 'watermark di atas latar');
      }
      assert.ok(boxOf(shoot(r.outputPath, 0), near(BLUE)), 'isi asli di atas latar');
      closeTo(colorAt(shoot(r.outputPath, 2), 5, 5), [255, 255, 255], 0, 'halaman 3 tidak diberi latar');

      const halves = dataUrl(makeImage(100, 50, (x) => (x < 0.5 ? RED : GREEN)));
      for (const [fit, expected] of [['stretch', [RED, GREEN]], ['contain', [[255, 255, 255], [255, 255, 255]]]]) {
        const b = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p(`latar-${fit}.pdf`), background: { enabled: true, imageDataUrl: halves, fit, pageRange: '3' } }));
        const shot = shoot(b.outputPath, 2);
        closeTo([...colorAt(shot, 20, 20), ...colorAt(shot, 575, 20)], expected.flat(), 4, fit);
      }
    });

    await test('Teks Arab disambung hurufnya dan tetap bisa dicari', async () => {
      const r = ok(await stampText('arab', { text: 'ببب', angle: 0, opacity: 1, color: '#000000', fontSize: 150, bold: false }));
      assert.ok(textOf(r.outputPath).includes('ببب'), textOf(r.outputPath));
      const shot = shoot(r.outputPath);
      // Tersambung: 1 badan huruf + 3 titik. Tidak tersambung: 3 badan + 3 titik.
      const dark = Array.from({ length: shot.w * shot.h }, (_, i) => shot.data[i * 3] < 128);
      let shapes = 0;
      for (let start = 0; start < dark.length; start++) {
        if (!dark[start]) continue;
        shapes++;
        const stack = [start];
        dark[start] = false;
        while (stack.length) {
          const at = stack.pop();
          for (const next of [at - 1, at + 1, at - shot.w, at + shot.w]) {
            if (!dark[next]) continue;
            dark[next] = false;
            stack.push(next);
          }
        }
      }
      assert.equal(shapes, 4);
    });

    await test('Huruf yang terpecah atau bertukar letak saat digambar tetap terbaca dan bisa dicari', async () => {
      // Vokalnya tergambar di kiri atau di kedua sisi konsonan. Versi awal mesin ini gagal total pada teks Tamil.
      const words = { Tamil: 'மொழி', Bengali: 'যৌগিক', Dewanagari: 'हिन्दी', Khmer: 'ខ្មែរ', Thai: 'น้ำ' };
      const src = blank('aksara.pdf', Object.keys(words).length);
      const watermarks = Object.values(words).map((text, i) => ({ text, angle: 0, fontSize: 40, pageRange: String(i + 1) }));
      const r = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('aksara-1.pdf'), watermarks }));
      assert.equal(r.warnings, undefined);
      Object.entries(words).forEach(([script, word], i) => {
        assert.equal(textOf(r.outputPath, i), word, script);
        assert.equal(find(r.outputPath, i, word).count, 1, script);
      });
    });

    await test('Simbol dan emoji tercetak, pengatur tak terlihat tidak menjadi kotak kosong', async () => {
      const dark = { angle: 0, opacity: 1, color: '#000000', fontSize: 60, bold: false };
      const r = ok(await stampText('simbol', { ...dark, text: '⚠\uFE0F A\u200BB\u00ADC 🔒' }));
      assert.equal(r.warnings, undefined);
      assert.equal(textOf(r.outputPath), '⚠ ABC 🔒');
      const plain = ok(await stampText('simbol-polos', { ...dark, text: '⚠ ABC 🔒' }));
      assert.equal(diffCount(shoot(r.outputPath), shoot(plain.outputPath), 0), 0, 'karakter tak terlihat tidak meninggalkan jejak');
      const mixed = ok(await stampText('simbol-arab', { ...dark, text: 'مرحبا 🔒' }));
      assert.equal(mixed.warnings, undefined);
      assert.match(textOf(mixed.outputPath), /🔒/);
    });

    // ================================================================
    // Nomor halaman, header & footer
    // ================================================================
    await test('Enam posisi nomor halaman memakai margin yang diminta, dalam pt maupun mm', async () => {
      const src = blank('slot.pdf');
      for (const position of ['top-left', 'top-center', 'top-right', 'bottom-left', 'bottom-center', 'bottom-right']) {
        const r = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('slot-1.pdf'), pageNumbers: { enabled: true, format: 'H{n}H', position, units: 'mm', marginX: 15, marginY: '10', fontSize: 20, color: '#000000', fontFamily: 'Arial' } }));
        const [x0, y0, x1, y1] = boxOf(shoot(r.outputPath, 0, { scale: 2 }));
        const [band, side] = position.split('-');
        if (band === 'top') closeTo([y0], [mm(10)], 1, position);
        else closeTo([y1], [842 - mm(10)], 1, position);
        if (side === 'left') closeTo([x0], [mm(15)], 2.5, position);
        else if (side === 'right') closeTo([x1], [595 - mm(15)], 2.5, position);
        else closeTo([(x0 + x1) / 2], [297.5], 2, position);
      }
      const standard = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('slot-2.pdf'), pageNumbers: { enabled: true } }));
      assert.equal(textOf(standard.outputPath), 'Halaman 1 dari 1');
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src, pageNumbers: { enabled: true, position: 'samping' } }), 'BAD_VALUE', /Posisi "samping" tidak dikenal/);
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src, pageNumbers: { enabled: true, margin: -3 } }), 'BAD_VALUE', /Margin tidak boleh negatif/);
    });

    await test('Semua token terisi, termasuk bentuk lama dan format tanggal sendiri', async () => {
      const title = (doc) => doc.setMetaData('info:Title', 'Laporan Kuartal – Ü');
      const src = makePdf('Akta Nomor 5.pdf', [{}, {}], { after: title });
      const r = ok(
        await stamp.applyHeaderFooter({
          filePath: src,
          outputPath: p('token.pdf'),
          now: new Date(2026, 2, 5, 7, 8, 9).getTime(),
          header: { left: '{judul}', center: '{tanggal} {jam}', right: '{nama_file}' },
          footer: { left: '{page}/{total} {date}', center: '{bates}', right: '{filename}|{file}' },
          bates: { prefix: 'K-', digits: 4, startNumber: 9 },
          fontSize: 8,
        })
      );
      const text = textOf(r.outputPath, 1);
      for (const expected of ['Laporan Kuartal – Ü', '05/03/2026 07.08', 'Akta Nomor 5', '2/2 05/03/2026', 'K-0010', 'Akta Nomor 5|Akta Nomor 5']) assert.ok(text.includes(expected), `"${expected}" di ${text}`);
      assert.equal(r.warnings, undefined);

      const odd = ok(await stamp.applyHeaderFooter({ filePath: blank('tanpajudul.pdf'), outputPath: p('token2.pdf'), now: new Date(2026, 2, 5).getTime(), header: { left: '{tanggal:dddd, d mmmm yyyy}', center: '{judul}' }, footer: { left: 'sisa {xyz}' } }));
      const shown = textOf(odd.outputPath);
      for (const expected of ['Kamis, 5 Maret 2026', 'tanpajudul', 'sisa {xyz}']) assert.ok(shown.includes(expected), `"${expected}" di ${shown}`);
      assert.match(notesOf(odd), /Kode \{xyz\} tidak dikenal/);
      assert.match(notesOf(odd), /tidak punya judul/);
    });

    await test('Gaya nomor, jumlah digit, rentang, dan cara menghitung', async () => {
      const src = blank('gaya.pdf', 5);
      const numbers = async (options, pageCount = 5) => {
        const r = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('gaya-1.pdf'), pageNumbers: { enabled: true, format: '{n}/{total}', ...options } }));
        return Array.from({ length: pageCount }, (_, i) => textOf(r.outputPath, i));
      };
      assert.deepEqual(await numbers({ numberStyle: 'roman' }), ['i/v', 'ii/v', 'iii/v', 'iv/v', 'v/v']);
      assert.deepEqual(await numbers({ numberStyle: 'ROMAN', startNumber: 9 }), ['IX/XIII', 'X/XIII', 'XI/XIII', 'XII/XIII', 'XIII/XIII']);
      assert.deepEqual(await numbers({ numberStyle: 'alpha', startNumber: 25 }), ['y/cc', 'z/cc', 'aa/cc', 'bb/cc', 'cc/cc']);
      assert.deepEqual(await numbers({ digits: 3 }), ['001/005', '002/005', '003/005', '004/005', '005/005']);
      assert.deepEqual(await numbers({ pageRange: '3-' }), ['', '', '1/3', '2/3', '3/3']);
      assert.deepEqual(await numbers({ pageRange: '3-', countFrom: 'document' }), ['', '', '3/5', '4/5', '5/5']);

      // Kunci lama `startPage` tetap menghitung dari halaman pertama dokumen.
      const legacy = ok(await stamp.applyHeaderFooter({ filePath: src, outputPath: p('gaya-2.pdf'), footer: { center: '{page}/{total}' }, startPage: 1, pageRange: '4-5' }));
      assert.deepEqual([2, 3, 4].map((i) => textOf(legacy.outputPath, i)), ['', '4/5', '5/5']);
      assert.equal(legacy.pagesModified, 2);

      const zero = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('gaya-3.pdf'), pageNumbers: { enabled: true, numberStyle: 'roman', startNumber: 0 } }));
      assert.match(notesOf(zero), /Nomor 0 tidak bisa ditulis dengan angka Romawi/);
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src, pageNumbers: { enabled: true, startNumber: 'lima' } }), 'BAD_VALUE', /Nomor awal harus bilangan bulat/);
    });

    await test('Cetak bolak-balik menukar kiri dan kanan di halaman genap', async () => {
      const r = ok(await stamp.applyHeaderFooter({ filePath: blank('cermin.pdf', 2), outputPath: p('cermin-1.pdf'), header: { left: 'DALAM', right: 'LUAR' }, mirror: true, marginX: 40 }));
      closeTo([find(r.outputPath, 0, 'DALAM').x0, find(r.outputPath, 0, 'LUAR').x1], [40, 555], 1, 'halaman ganjil');
      closeTo([find(r.outputPath, 1, 'LUAR').x0, find(r.outputPath, 1, 'DALAM').x1], [40, 555], 1, 'halaman genap');
    });

    await test('Header yang terlalu panjang diperkecil dan yang bertumpuk diperingatkan', async () => {
      const long = 'Perjanjian kerja sama penyediaan barang dan jasa antara pihak pertama dan pihak kedua tentang pengadaan tahun anggaran berjalan';
      const r = ok(await stamp.applyHeaderFooter({ filePath: blank('panjang.pdf'), outputPath: p('panjang-1.pdf'), header: { left: long }, fontSize: 14 }));
      const hit = find(r.outputPath, 0, long);
      assert.ok(hit.x0 >= 35 && hit.x1 <= 560, `muat di antara margin: ${hit.x0}–${hit.x1}`);
      assert.match(notesOf(r), /terlalu panjang untuk lebar halaman 1, jadi hurufnya diperkecil/);
      const crowded = ok(await stamp.applyHeaderFooter({ filePath: blank('padat.pdf'), outputPath: p('padat-1.pdf'), footer: { left: long.slice(0, 60), center: long.slice(0, 60) } }));
      assert.match(notesOf(crowded), /Teks bawah kiri dan tengah bertumpuk di halaman 1/);
    });

    // ================================================================
    // Menghapus & mendaftar stempel
    // ================================================================
    /** Satu halaman dengan semua jenis stempel di atas isi dan artefak milik aplikasi lain. */
    const foreign = '/Artifact <</Type/Pagination/Subtype/Watermark>> BDC 0 0.6 0 rg 400 100 50 50 re f EMC';
    async function stampEverything(name, pages) {
      const src = makePdf(`${name}.pdf`, pages);
      fs.mkdirSync(p(name));
      const a = ok(
        await stamp.applyWatermarkAndPageNumbers({
          filePath: src,
          outputPath: p(`${name}-1.pdf`),
          background: { enabled: true, color: '#fff3c4' },
          watermarks: [{ text: 'WM-ATAS' }, { text: 'WM-BAWAH', layer: 'under', visibility: 'screen' }],
          pageNumbers: { enabled: true, format: 'NO-{n}' },
        })
      );
      const b = ok(await stamp.applyHeaderFooter({ filePath: a.outputPath, outputPath: p(`${name}-2.pdf`), header: { left: 'KEPALA' }, footer: { right: 'KAKI' } }));
      const c = ok(await stamp.signPdf({ filePath: b.outputPath, outputPath: p(`${name}-3.pdf`), placements: [{ allPages: true, imageDataUrl: solid(RED), xNorm: 0.5, yNorm: 0.5, wNorm: 0.1, hNorm: 0.05, caption: 'PARAF' }] }));
      const d = ok(await stamp.applyBatesNumbering({ filePaths: [c.outputPath], outputDir: p(name), prefix: 'BT-', position: 'top-right' }));
      return { src, stamped: d.files[0].outputPath };
    }

    await test('Penghapusan mencabut tepat stempel aplikasi ini; isi asli dan artefak aplikasi lain utuh', async () => {
      const { src, stamped } = await stampEverything('cabut', [{ text: 'Naskah asli', raw: foreign }, { text: 'Halaman dua', raw: foreign, rotate: 90 }]);
      const list = ok(await stamp.listStamps({ filePath: stamped }));
      assert.deepEqual(list.counts, { background: 1, watermark: 2, pageNumber: 1, headerFooter: 1, signature: 1, bates: 1 });
      assert.deepEqual(list.stamps.find((s) => s.label === 'WM-ATAS').pages, [0, 1]);
      assert.ok(list.stamps.every((s) => !s.legacy && Date.now() - new Date(s.created).getTime() < 600000));

      const some = ok(await stamp.removeStamps({ filePath: stamped, outputPath: p('cabut-a.pdf'), kinds: ['watermark', 'bates'], pageRange: '2' }));
      assert.deepEqual(some.removedByKind, { watermark: 2, bates: 1 });
      assert.equal(some.pagesModified, 1);
      assert.match(textOf(some.outputPath, 0), /WM-ATAS/);
      const second = textOf(some.outputPath, 1);
      assert.doesNotMatch(second, /WM-|BT-/);
      for (const kept of ['Halaman dua', 'NO-2', 'KEPALA', 'KAKI', 'PARAF']) assert.ok(second.includes(kept), `${kept} tetap ada: ${second}`);

      // Tanpa `kinds`: semua kecuali tanda tangan, yang harus diminta secara eksplisit.
      const standard = ok(await stamp.removeStamps({ filePath: stamped, outputPath: p('cabut-b.pdf') }));
      assert.equal(textOf(standard.outputPath), 'Naskah asli PARAF');
      const all = ok(await stamp.removeStamps({ filePath: standard.outputPath, outputPath: p('cabut-c.pdf'), kinds: ['signature'] }));
      for (const i of [0, 1]) assert.equal(diffCount(shoot(all.outputPath, i), shoot(src, i), 0), 0, `halaman ${i + 1} kembali persis seperti semula`);
      assert.doesNotMatch(rawOf(all.outputPath), /PSPStamp|PSPKind|PDFStudioPro/);
      assert.ok(all.outputSize < fs.statSync(src).size + 1500, `font dan gambar stempel ikut hilang: ${all.outputSize}`);
      refused(await stamp.removeStamps({ filePath: all.outputPath }), 'NOTHING_TO_REMOVE', /Tidak ada watermark.*Stempel buatan aplikasi lain tidak bisa dicabut/);
      refused(await stamp.removeStamps({ filePath: stamped, kinds: ['cap'] }), 'BAD_VALUE', /Jenis stempel "cap" tidak dikenal/);

      const id = list.stamps.find((s) => s.label === 'WM-BAWAH').id;
      const single = ok(await stamp.removeStamps({ filePath: stamped, outputPath: p('cabut-d.pdf'), kinds: ['watermark'], ids: [id] }));
      assert.match(textOf(single.outputPath), /WM-ATAS/);
      assert.doesNotMatch(textOf(single.outputPath), /WM-BAWAH/);
    });

    await test('Stempel tetap bisa dicabut setelah file dirapikan program lain', async () => {
      const { src, stamped } = await stampEverything('rapi', [{ text: 'Naskah asli', raw: foreign }]);
      withDoc(stamped, (doc) => fs.writeFileSync(p('rapi-bersih.pdf'), Buffer.from(doc.saveToBuffer('garbage=4,clean,sanitize,compress').asUint8Array())));
      const r = ok(await stamp.removeStamps({ filePath: p('rapi-bersih.pdf'), outputPath: p('rapi-a.pdf'), kinds: ['watermark', 'headerFooter', 'pageNumber', 'bates', 'background', 'signature'] }));
      assert.deepEqual(r.removedByKind, { background: 1, watermark: 2, pageNumber: 1, headerFooter: 2, signature: 1, bates: 1 });
      assert.equal(diffCount(shoot(r.outputPath), shoot(src)), 0);
    });

    await test('Stempel tetap dikenali dan tercabut bersih setelah halaman dipotong permanen', async () => {
      const { src, stamped } = await stampEverything('potong', [{ text: 'Naskah asli', raw: foreign }]);
      const cropNorm = { left: 0.03, top: 0.03, right: 0.97, bottom: 0.97 };
      const cropped = ok(await stamp.cropPdfPages({ filePath: stamped, outputPath: p('potong-a.pdf'), cropNorm, permanent: true }));
      const { stamps } = ok(await stamp.listStamps({ filePath: cropped.outputPath }));
      assert.deepEqual(stamps.filter((s) => s.kind === 'watermark').map((s) => s.label).sort(), ['WM-ATAS', 'WM-BAWAH']);
      assert.ok(stamps.every((s) => s.id && s.created), 'catatan pemasangan ikut terbawa');
      const r = ok(await stamp.removeStamps({ filePath: cropped.outputPath, outputPath: p('potong-b.pdf'), kinds: ['watermark', 'headerFooter', 'pageNumber', 'bates', 'background', 'signature'] }));
      const plain = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('potong-c.pdf'), cropNorm, permanent: true }));
      assert.equal(diffCount(shoot(r.outputPath), shoot(plain.outputPath), 0), 0);
      assert.doesNotMatch(rawOf(r.outputPath), /PSPKind|PDFStudioPro|WM-ATAS/, 'data stempel tidak tertinggal di file');
      assert.ok(r.outputSize < plain.outputSize + 1500, `${r.outputSize} dibanding ${plain.outputSize}`);
    });

    await test('Stempel buatan versi lama aplikasi ikut dikenali dan dihapus', async () => {
      const legacy = [
        'q /PDFProGSWm gs 0.86 0.15 0.15 rg 0.7071 0.7071 -0.7071 0.7071 200 300 cm BT /PDFProWmF 54 Tf (WM-LAMA) Tj ET Q',
        'q /PDFProGSFull gs 0 0 0 rg BT /PDFProPnF 11 Tf 280 26 Td (HAL-LAMA) Tj ET Q',
        'q 0 0 0 rg BT /PDFHFF 10 Tf 36 800 Td (HEADER-LAMA) Tj ET Q',
        'q 0 0 0 rg BT /PDFBatesF 10 Tf 500 28 Td (BATES-LAMA) Tj ET Q',
      ].join('\n');
      const addNames = (doc) => {
        const resources = doc.findPage(0).get('Resources');
        for (const name of ['PDFProWmF', 'PDFProPnF', 'PDFHFF', 'PDFBatesF']) resources.get('Font').put(name, doc.addSimpleFont(new mupdf.Font('Helvetica-Bold')));
        const states = doc.newDictionary();
        for (const [name, opacity] of [['PDFProGSWm', 0.22], ['PDFProGSFull', 1]]) {
          const state = doc.newDictionary();
          state.put('ca', opacity);
          states.put(name, state);
        }
        resources.put('ExtGState', states);
      };
      const src = makePdf('lama.pdf', [{ text: 'Naskah asli', raw: `q 0 0 0.9 rg 300 500 40 40 re f Q\n${legacy}` }], { after: addNames });
      assert.deepEqual(ok(await stamp.listStamps({ filePath: src })).counts, { watermark: 1, pageNumber: 1, headerFooter: 1, bates: 1 });

      // Memilih stempel lama tidak boleh ikut mencabut stempel baru yang sejenis, dan sebaliknya.
      const mixed = ok(await stampText('lama-campur', { text: 'WM-BARU' }, { filePath: src }));
      const marks = ok(await stamp.listStamps({ filePath: mixed.outputPath })).stamps.filter((s) => s.kind === 'watermark');
      assert.deepEqual(marks.map((s) => s.legacy).sort(), [false, true]);
      for (const { id, legacy } of marks) {
        const left = textOf(ok(await stamp.removeStamps({ filePath: mixed.outputPath, outputPath: p('lama-pilih.pdf'), ids: [id] })).outputPath);
        assert.deepEqual([left.includes('WM-LAMA'), left.includes('WM-BARU'), left.includes('HAL-LAMA')], [!legacy, legacy, true]);
      }

      const r = ok(await stamp.removeStamps({ filePath: src, outputPath: p('lama-1.pdf') }));
      assert.equal(r.removedCount, 4);
      assert.equal(textOf(r.outputPath), 'Naskah asli');
      assert.ok(boxOf(shoot(r.outputPath), near(BLUE)), 'gambar asli tetap ada');
    });

    await test('Memasang ulang menumpuk dengan peringatan, atau mengganti bila diminta', async () => {
      const first = ok(await stampText('ulang', { text: 'PERTAMA' }));
      const stacked = ok(await stampText('ulang-tumpuk', { text: 'KEDUA' }, { filePath: first.outputPath }));
      assert.match(textOf(stacked.outputPath), /PERTAMA.*KEDUA/);
      assert.match(notesOf(stacked), /Sudah ada watermark dari aplikasi ini di halaman 1/);
      const replaced = ok(await stampText('ulang-ganti', { text: 'KEDUA' }, { filePath: first.outputPath, replaceExisting: true }));
      assert.equal(textOf(replaced.outputPath), 'KEDUA');
      assert.equal(replaced.warnings, undefined);
      const paperOnly = ok(await stampText('ulang-cetak', { text: 'CETAK', visibility: 'print' }));
      const everywhere = ok(await stampText('ulang-semua', { text: 'SEMUA' }, { filePath: paperOnly.outputPath, replaceExisting: true }));
      assert.match(rawOf(paperOnly.outputPath), /OCProperties/);
      assert.doesNotMatch(rawOf(everywhere.outputPath), /OCProperties|CETAK/, 'layer yang tidak dipakai lagi ikut hilang');
    });

    // ================================================================
    // Pratinjau
    // ================================================================
    await test('Pratinjau setiap fungsi sama dengan hasil akhirnya dan tidak menulis file', async () => {
      const src = makePdf('pratinjau.pdf', [{ text: 'Satu' }, { text: 'Dua', rotate: 90 }, { text: 'Tiga' }]);
      const prepared = ok(await stampText('pratinjau-siap', { text: 'CABUT' }, { filePath: src })).outputPath;
      fs.mkdirSync(p('pratinjau'));
      const image = { imageDataUrl: solid(GREEN), xNorm: 0.2, yNorm: 0.6, wNorm: 0.3, hNorm: 0.1, caption: 'Keterangan' };
      const calls = [
        [stamp.applyWatermarkAndPageNumbers, { filePath: src, watermark: { enabled: true, text: 'CONTOH', visibility: 'print' }, background: { enabled: true, color: '#e6f0ff' }, pageNumbers: { enabled: true } }],
        [stamp.applyHeaderFooter, { filePath: src, header: { left: 'Kiri {n}' }, footer: { right: 'Kanan' } }],
        [stamp.signPdf, { filePath: src, placements: [{ ...image, pageRange: '2-3' }] }],
        [stamp.cropPdfPages, { filePath: src, cropNorm: { left: 0.1, top: 0.05, right: 0.8, bottom: 0.9 } }],
        [stamp.removeStamps, { filePath: prepared }],
        [stamp.applyBatesNumbering, { filePaths: [src], prefix: 'PR-', outputDir: p('pratinjau') }],
      ];
      for (const [fn, payload] of calls) {
        const before = JSON.stringify([fs.readdirSync(tmp), fs.readdirSync(p('pratinjau'))]);
        const preview = ok(await fn({ ...payload, previewOnly: true, previewPageIndex: 1, previewMaxEdge: 700 }));
        assert.equal(JSON.stringify([fs.readdirSync(tmp), fs.readdirSync(p('pratinjau'))]), before, `${fn.name} tidak menulis file`);
        assert.ok(preview.previewDataUrl.startsWith('data:image/png;base64,'));
        assert.equal(preview.previewPageIndex, 1);
        assert.equal(preview.outputPath, undefined);

        const final = ok(await fn({ ...payload, outputPath: p('pratinjau-hasil.pdf') }));
        const pixmap = new mupdf.Image(Buffer.from(preview.previewDataUrl.split(',')[1], 'base64')).toPixmap();
        const shown = { data: pixmap.getPixels().slice(), w: pixmap.getWidth(), h: pixmap.getHeight(), scale: 1 };
        const real = withDoc(final.files?.[0].outputPath || final.outputPath, (doc) => {
          const b = doc.loadPage(1).getBounds();
          return snapshot(doc, 1, { scale: 700 / Math.max(b[2] - b[0], b[3] - b[1]), usage: preview.previewUsage || 'View' });
        });
        assert.equal(diffCount(shown, real), 0, `${fn.name}: pratinjau sama dengan hasil`);
        if (fn !== stamp.removeStamps) assert.ok(boxOf(shown), 'pratinjau tidak kosong');
      }
      const outside = ok(await stamp.applyHeaderFooter({ filePath: src, header: { left: 'A' }, pageRange: '3', previewOnly: true, previewPageIndex: 0 }));
      assert.match(notesOf(outside), /Halaman 1 tidak termasuk rentang/);
    });

    // ================================================================
    // Potong halaman
    // ================================================================
    const CORNERS = '0.9 0 0 rg 60 80 90 60 re f 0 0.6 0 rg 380 90 120 50 re f 0 0 0.9 rg 70 600 80 120 re f';

    await test('Hasil potong sama persis dengan area yang dipilih pada semua rotasi', async () => {
      const src = makePdf('area.pdf', [0, 90, 180, 270].map((rotate) => ({ rotate, crop: [40, 60, 540, 760], raw: CORNERS, lines: [['Potong di sini', 200, 400, 30]] })), { inherit: true });
      const chosen = { left: 0.1, top: 0.2, right: 0.8, bottom: 0.9 };
      const asBox = { xNorm: 0.1, yNorm: 0.2, wNorm: 0.7, hNorm: 0.7 };
      for (const cropNorm of [chosen, asBox]) {
        const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('area-1.pdf'), cropNorm }));
        assert.equal(r.croppedPages, 4);
        for (let i = 0; i < 4; i++) {
          const whole = shoot(src, i);
          const cut = shoot(r.outputPath, i);
          closeTo([cut.width, cut.height, r.pages[i].widthPt, r.pages[i].heightPt], [0.7 * whole.width, 0.7 * whole.height, 0.7 * whole.width, 0.7 * whole.height], 0.02, `rotasi ${i * 90}`);
          const [left, top] = [Math.round(0.1 * whole.width), Math.round(0.2 * whole.height)];
          const expected = { w: cut.w, h: cut.h, data: Buffer.concat(Array.from({ length: cut.h }, (_, y) => Buffer.from(whole.data.subarray(((y + top) * whole.w + left) * 3, ((y + top) * whole.w + left + cut.w) * 3)))) };
          assert.ok(diffCount(cut, expected, 40) < 30, `isi rotasi ${i * 90} sama dengan area aslinya`);
        }
      }
    });

    await test('Pilihan halaman, margin per sisi, dan satuan pada pemotongan', async () => {
      const src = blank('lingkup.pdf', 4);
      const widths = async (options) => {
        const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('lingkup-1.pdf'), cropNorm: { left: 0, top: 0, right: 0.5, bottom: 1 }, ...options }));
        return Array.from({ length: 4 }, (_, i) => Math.round(shoot(r.outputPath, i).width));
      };
      assert.deepEqual(await widths({}), [298, 298, 298, 298]);
      assert.deepEqual(await widths({ pageScope: 'odd' }), [298, 595, 298, 595]);
      assert.deepEqual(await widths({ pageScope: 'even' }), [595, 298, 595, 298]);
      assert.deepEqual(await widths({ pageScope: 'current', currentPageIndex: 2 }), [595, 595, 298, 595]);
      assert.deepEqual(await widths({ pageScope: 'custom', pageRange: '2-3' }), [595, 298, 298, 595]);

      const sides = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('lingkup-2.pdf'), margins: { left: 10, right: '20', top: '5,5' }, units: 'mm' }));
      closeTo([sides.pages[0].widthPt, sides.pages[0].heightPt], [595 - mm(30), 842 - mm(5.5)], 0.05, 'margin mm');
      const equal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('lingkup-3.pdf'), margins: 36 }));
      closeTo([equal.pages[0].widthPt, equal.pages[0].heightPt], [523, 770], 0.05, 'margin sama rata');
      closeTo([stamp.toPoints('12,5 mm'), stamp.toPoints(1, 'in'), stamp.toPoints('', 'mm', 7)], [35.433, 72, 7], 0.001, 'toPoints');

      refused(await stamp.cropPdfPages({ filePath: src, margins: { left: 300, right: 300 } }), 'BAD_CROP', /Margin yang diisi lebih besar daripada halaman 1/);
      refused(await stamp.cropPdfPages({ filePath: src, margins: -5 }), 'BAD_VALUE', /Margin tidak boleh negatif/);
      refused(await stamp.cropPdfPages({ filePath: src, margins: 'lebar' }), 'BAD_VALUE', /Ukuran "lebar" tidak dikenali/);
      refused(await stamp.cropPdfPages({ filePath: src, cropNorm: { left: 0.8, right: 0.2, top: 0, bottom: 1 } }), 'BAD_CROP', /Area potong tidak valid/);
      refused(await stamp.cropPdfPages({ filePath: blank('satu.pdf'), pageScope: 'even' }), 'BAD_RANGE', /tidak ada halaman genap/);
    });

    await test('Margin putih terukur tepat dan dibuang per halaman atau seragam', async () => {
      const block = (x, top, w, h) => ({ raw: `0 g ${x} ${842 - top - h} ${w} ${h} re f` });
      const src = makePdf('margin.pdf', [block(100, 150, 300, 450), block(50, 200, 400, 300), {}]);
      const found = ok(await stamp.detectContentMargins({ filePath: src }));
      closeTo(['left', 'top', 'right', 'bottom'].map((side) => found.pages[0].marginsPt[side]), [100, 150, 195, 242], 1, 'halaman 1');
      closeTo(['left', 'top', 'right', 'bottom'].map((side) => found.uniform.marginsPt[side]), [50, 150, 145, 242], 1, 'seragam');
      closeTo([found.pages[0].marginsMm.left], [(100 * 25.4) / 72], 0.4, 'dalam mm');
      assert.equal(found.pages[2].empty, true);
      assert.match(notesOf(found), /Tidak ada isi yang terdeteksi di halaman 3/);

      const perPage = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('margin-1.pdf'), autoMargins: 'page', padding: 10 }));
      closeTo(perPage.pages.flatMap((pg) => [pg.widthPt, pg.heightPt]), [320, 470, 420, 320], 2, 'per halaman');
      closeTo([shoot(perPage.outputPath, 2).width], [595], 0, 'halaman kosong utuh');
      assert.match(notesOf(perPage), /Tidak ada isi di halaman 3/);
      const uniform = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('margin-2.pdf'), autoMargins: 'uniform' }));
      closeTo(uniform.pages.flatMap((pg) => [pg.widthPt, pg.heightPt]), [400, 450, 400, 450, 400, 450], 2, 'seragam');
    });

    await test('Debu dan kertas kusam pada hasil scan tidak dihitung sebagai isi', async () => {
      let seed = 7;
      const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const specks = [[0.02, 0.03], [0.97, 0.5], [0.3, 0.985]];
      const scan = makeImage(595, 842, (x, y) => {
        if (x > 0.2 && x < 0.7 && y > 0.25 && y < 0.6) return [40, 40, 40];
        if (specks.some(([sx, sy]) => Math.abs(x - sx) < 0.00085 && Math.abs(y - sy) < 0.0006)) return [60, 60, 60];
        return new Array(3).fill(Math.round(232 + random() * 14));
      });
      const src = makePdf('scan.pdf', [{}], {
        after: (doc) => {
          const page = doc.findPage(0);
          const xobjects = doc.newDictionary();
          xobjects.put('Im', doc.addImage(new mupdf.Image(scan)));
          page.get('Resources').put('XObject', xobjects);
          page.put('Contents', doc.addStream('q 595 0 0 842 0 0 cm /Im Do Q', {}));
        },
      });
      const { marginsPt } = ok(await stamp.detectContentMargins({ filePath: src })).pages[0];
      closeTo([marginsPt.left, marginsPt.top, marginsPt.right, marginsPt.bottom], [119, 210.5, 178.5, 336.8], 2.5, 'margin hasil scan');
    });

    /** Buka lagi area yang dipotong untuk melihat apa yang masih tersimpan di luarnya. */
    const reopened = (file, box) =>
      withDoc(file, (doc) => {
        ['MediaBox', 'CropBox'].forEach((key) => doc.findPage(0).put(key, box));
        return snapshot(doc, 0);
      });
    const addImage = (doc, bytes, name = 'Im') => {
      const resources = doc.findPage(0).get('Resources');
      if (resources.get('XObject').isNull()) resources.put('XObject', doc.newDictionary());
      resources.get('XObject').put(name, doc.addImage(new mupdf.Image(bytes)));
    };

    await test('Potong permanen membuang teks, piksel, dan tautan di luar area tanpa mengubah yang terlihat', async () => {
      // Scan yang miring 0,6°: kiri merah, kanan biru. Baris "Panjang" melintasi tepi kanan potongan di x = 238.
      const photo = makeImage(400, 560, (x, y) => (x < 0.5 ? [230, Math.round(y * 60), 0] : [0, Math.round(y * 60), 230]), 'jpeg');
      const written = [['TERLIHAT JELAS', 60, 500], ['RAHASIA LUAR', 400, 500], ['DI BAWAH', 60, 40], ['Panjang sampai lewat tepi SEBELAH', 60, 450]];
      const letters = written.map(([text, x, y]) => `BT /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`).join(' ');
      const src = makePdf(
        'permanen.pdf',
        [{ raw: `q 560 5.86 -8.2 780 20 30 cm /Im Do Q 1 g ${letters}` }],
        {
          after: (doc) => {
            addImage(doc, photo);
            const page = doc.loadPage(0);
            page.createLink([60, 300, 160, 320], 'https://contoh.id/dalam');
            page.createLink([450, 300, 550, 320], 'https://contoh.id/luar');
          },
        }
      );
      const cropNorm = { left: 0.05, top: 0.1, right: 0.4, bottom: 0.9 };
      const normal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-1.pdf'), cropNorm }));
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-2.pdf'), cropNorm, permanent: true }));
      assert.equal(r.contentOutsideKept, false);
      assert.match(notesOf(r), /dikompres ulang/);
      assert.match(notesOf(r), /tautan di luar area potong ikut dihapus di halaman 1/);
      const result = shoot(r.outputPath, 0, { scale: 2 });
      assert.ok(boxOf(result, (red, green, blue) => red > 230 && green > 200 && blue > 200), 'tulisan putih di atas foto terlihat');
      assert.ok(diffCount(result, shoot(normal.outputPath, 0, { scale: 2 }), 60) < 20, 'yang terlihat tidak berubah');
      assert.match(textOf(r.outputPath), /^TERLIHAT JELAS Panjang sampai lewat/);

      const raw = rawOf(r.outputPath);
      assert.match(raw, /TERLIHAT/);
      assert.match(raw, /contoh\.id\/dalam/);
      assert.doesNotMatch(raw, /RAHASIA|DI BAWAH|SEBELAH|contoh\.id\/luar/);
      const opened = reopened(r.outputPath, [0, 0, 595, 842]);
      const left = boxOf(opened);
      assert.ok(left[0] >= 0.05 * 595 - 6 && left[2] <= 0.4 * 595 + 6 && left[1] >= 84 - 6 && left[3] <= 758 + 6, `tidak ada piksel di luar area: ${left}`);
      assert.equal(boxOf(opened, near(BLUE)), null, 'sisi kanan foto tidak tersimpan lagi');
      refused(await stamp.cropPdfPages({ filePath: r.outputPath, reset: true }), 'NOTHING_TO_CROP', /Potongan permanen memang tidak bisa dikembalikan/);
    });

    await test('Potong permanen: form tanpa Resources utuh, halaman lain tidak ikut berubah, sisa diperingatkan', async () => {
      const photo = makeImage(300, 300, (x, y) => [x * 255, y * 255, 60]);
      const src = makePdf('permanen-form.pdf', [{}, {}], {
        after: (doc) => {
          addImage(doc, photo);
          // Form lama boleh meminjam font dan gambar dari halaman yang memanggilnya.
          const form = doc.addStream('q 400 0 0 400 100 200 cm /Im Do Q BT /F1 20 Tf 120 620 Td (Dalam form) Tj ET', {});
          form.put('Type', doc.newName('XObject'));
          form.put('Subtype', doc.newName('Form'));
          form.put('BBox', [0, 0, 595, 842]);
          const resources = doc.findPage(0).get('Resources');
          resources.get('XObject').put('Fm', form);
          for (const i of [0, 1]) {
            doc.findPage(i).put('Resources', resources);
            doc.findPage(i).put('Contents', doc.addStream('/Fm Do 0 0 0 RG 3 w 50 150 m 550 150 l S', {}));
          }
        },
      });
      const cropNorm = { left: 0.1, top: 0.1, right: 0.6, bottom: 0.95 };
      const normal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-form1.pdf'), cropNorm, pageRange: '1' }));
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-form2.pdf'), cropNorm, pageRange: '1', permanent: true }));
      assert.ok(diffCount(shoot(r.outputPath), shoot(normal.outputPath), 40) < 20, 'gambar dan teks di dalam form tetap tampil');
      assert.match(textOf(r.outputPath), /Dalam form/);
      assert.equal(diffCount(shoot(r.outputPath, 1), shoot(src, 1)), 0, 'halaman 2 memakai objek yang sama dan tidak berubah');
      assert.equal(r.contentOutsideKept, true, 'garis yang melintasi tepi tidak bisa dipenggal');
      assert.match(notesOf(r), /melintasi tepi potongan/);
      const opened = reopened(r.outputPath, [0, 0, 595, 842]);
      assert.equal(boxOf(opened, (red, green, blue) => red > 235 && green < 235 && blue < 120), null, 'sisi kanan gambar tidak tersimpan');
    });

    /** Penanda DALAM-…, LUAR-…, dan DUA-… yang masih tertulis di mana pun di dalam file. */
    const marksIn = (file) => [...new Set(rawOf(file).match(/\b(DALAM|LUAR|DUA)-[A-Z]+/g))].sort();
    const say = (text, x, y, before = '') => `BT ${before} /F1 14 Tf ${x} ${y} Td (${text}) Tj ET`;
    const LEFT_HALF = { left: 0, top: 0, right: 0.5, bottom: 1 };

    await test('Potong permanen ikut membuang isian formulir, komentar, dan popup di luar area', async () => {
      const src = makePdf('permanen-anotasi.pdf', [{ text: 'DALAM-TEKS' }, { text: 'Halaman dua' }], {
        after: (doc) => {
          const annot = (Subtype, x, more) => doc.addObject({ Type: 'Annot', Subtype, Rect: [x, 500, x + 100, 520], F: 4, ...more });
          const inside = annot('Widget', 40, { FT: 'Tx', T: '(dalam)', V: '(DALAM-ISIAN)' });
          const outside = annot('Widget', 400, { FT: 'Tx', T: '(luar)', V: '(LUAR-ISIAN)' });
          const both = doc.addObject({ FT: 'Tx', T: '(dua)', V: '(DUA-TEMPAT)' });
          const pair = [40, 400].map((x) => annot('Widget', x, { Parent: both }));
          both.put('Kids', pair);
          const group = doc.addObject({ T: '(LUAR-GRUP)' });
          const child = annot('Widget', 400, { FT: 'Tx', T: '(anak)', V: '(LUAR-ANAK)', Parent: group });
          group.put('Kids', [child]);
          const comment = annot('Text', 400, { Contents: '(LUAR-KOMENTAR)', T: '(LUAR-PENULIS)' });
          const popup = annot('Popup', 150, { Contents: '(LUAR-POPUP)', Parent: comment });
          comment.put('Popup', popup);
          const reply = annot('Text', 40, { Contents: '(DALAM-BALASAN)', IRT: comment });
          // Halaman hasil duplikasi sering berbagi objek komentar yang sama.
          const shared = annot('Text', 450, { Contents: '(LUAR-BERSAMA)' });
          doc.findPage(0).put('Annots', [inside, outside, ...pair, child, comment, popup, reply, shared]);
          doc.findPage(1).put('Annots', [shared]);
          doc.getTrailer().get('Root').put('AcroForm', doc.addObject({ Fields: [inside, outside, both, group], CO: [outside, inside] }));
        },
      });
      const first = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-anotasi1.pdf'), cropNorm: LEFT_HALF, pageRange: '1', permanent: true }));
      assert.equal(first.contentOutsideKept, false);
      assert.match(notesOf(first), /Komentar, kolom formulir, atau tautan di luar area potong ikut dihapus di halaman 1/);
      assert.deepEqual(marksIn(first.outputPath), ['DALAM-BALASAN', 'DALAM-ISIAN', 'DALAM-TEKS', 'DUA-TEMPAT', 'LUAR-BERSAMA']);
      withDoc(first.outputPath, (doc) => {
        const form = doc.getTrailer().get('Root', 'AcroForm');
        assert.deepEqual([form.get('Fields').length, form.get('CO').length], [2, 1]);
        assert.deepEqual(doc.loadPage(0).getWidgets().map((w) => [w.getName(), w.getValue()]), [['dalam', 'DALAM-ISIAN'], ['dua', 'DUA-TEMPAT']]);
        assert.equal(doc.loadPage(1).getAnnotations().length, 1, 'komentar yang sama di halaman 2 tetap ada');
      });
      const everywhere = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-anotasi2.pdf'), cropNorm: LEFT_HALF, permanent: true }));
      assert.deepEqual(marksIn(everywhere.outputPath), ['DALAM-BALASAN', 'DALAM-ISIAN', 'DALAM-TEKS', 'DUA-TEMPAT']);

      // Kolom yang melintasi tepi tidak bisa dibelah, jadi harus dikatakan terus terang.
      const crossing = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-anotasi3.pdf'), cropNorm: { ...LEFT_HALF, right: 0.15 }, pageRange: '1', permanent: true }));
      assert.equal(crossing.contentOutsideKept, true);
      assert.match(notesOf(crossing), /Komentar atau kolom formulir yang melintasi tepi potongan di halaman 1 dibiarkan utuh/);
    });

    await test('Potong permanen ikut membuang teks pengganti dan teks OCR milik bagian yang dibuang', async () => {
      const lines = [
        `/P <</MCID 0>> BDC ${say('DALAM-TEKS', 40, 700)} EMC`,
        `/P <</MCID 1>> BDC ${say('LUAR-TEKS', 400, 700)} EMC`,
        '/Figure <</MCID 2>> BDC q 100 0 0 50 400 600 cm /Im Do Q EMC',
        `/Span <</ActualText (DALAM-SEBARIS)>> BDC ${say('abc', 40, 560)} EMC`,
        `/Span <</ActualText (LUAR-SEBARIS)>> BDC ${say('abc', 400, 560)} EMC`,
        `/Span /Nama BDC ${say('abc', 400, 540)} EMC`,
        `/Span <</ActualText (LUAR-TERBELAH)>> BDC ${say('abcde fghij klmno', 250, 520)} EMC`,
        `${say('DALAM-OCR', 40, 480, '3 Tr')} ${say('LUAR-OCR', 400, 480, '3 Tr')}`,
      ];
      const src = makePdf('permanen-alt.pdf', [{ raw: lines.join('\n') }], {
        after: (doc) => {
          addImage(doc, makeImage(40, 20, () => RED));
          const page = doc.findPage(0);
          page.get('Resources').put('Properties', { Nama: doc.addObject({ ActualText: '(LUAR-BERNAMA)' }) });
          const root = doc.addObject({ Type: 'StructTreeRoot' });
          const elements = ['DALAM-ALT', 'LUAR-ALT', 'LUAR-FOTO'].map((alt, MCID) => doc.addObject({ Type: 'StructElem', S: MCID === 2 ? 'Figure' : 'P', P: root, Pg: page, K: MCID, Alt: `(${alt})` }));
          root.put('K', elements);
          root.put('ParentTree', { Nums: [0, elements] });
          page.put('StructParents', 0);
          doc.getTrailer().get('Root').put('StructTreeRoot', root);
        },
      });
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-alt1.pdf'), cropNorm: LEFT_HALF, permanent: true }));
      assert.equal(r.contentOutsideKept, false);
      assert.deepEqual(marksIn(r.outputPath), ['DALAM-ALT', 'DALAM-OCR', 'DALAM-SEBARIS', 'DALAM-TEKS']);
      assert.match(notesOf(r), /Teks alternatif, judul, atau metadata milik bagian yang terpotong di halaman 1 ikut dihapus/);
      assert.match(textOf(r.outputPath), /abcde/, 'huruf yang terlihat dari baris terbelah tetap ada');

      const untouched = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-alt2.pdf'), cropNorm: { left: 0, top: 0, right: 1, bottom: 0.9 }, permanent: true }));
      assert.equal(untouched.warnings, undefined, 'tidak ada yang terpotong, jadi tidak ada yang dihapus');
      assert.deepEqual(marksIn(untouched.outputPath), marksIn(src));
    });

    await test('Potong permanen tidak meninggalkan salinan isi di catatan aplikasi, metadata, pola, dan struktur dokumen', async () => {
      const lines = [
        '/Kop Do /Isi Do /Foto Do',
        `/P <</MCID 0 /Catatan (LUAR-SEBARIS)>> BDC ${say('LUAR-TEKS', 400, 700)} EMC`,
        `/P /Nama BDC ${say('abc', 400, 680)} EMC`,
        `/P <</MCID 1 /Catatan (DALAM-SEBARIS)>> BDC ${say('DALAM-TEKS', 40, 700)} EMC`,
        'q /Pattern cs /Pola scn 400 300 100 60 re f Q',
        'q /Topeng gs 0.5 g 400 200 100 60 re f Q',
      ];
      const src = makePdf('permanen-salinan.pdf', [{ raw: lines.join('\n') }], {
        after: (doc) => {
          const page = doc.findPage(0);
          const resources = page.get('Resources');
          const Font = resources.get('Font');
          const form = (body, more) => doc.addStream(body, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842], Resources: { Font }, ...more });
          const xmp = (text) => doc.addStream(`<x:xmpmeta>${text}</x:xmpmeta>`, { Type: 'Metadata', Subtype: 'XML' });
          const file = (text) => doc.addObject({ Type: 'Filespec', F: '(sumber.xml)', EF: { F: doc.addStream(text, { Type: 'EmbeddedFile' }) } });
          const photo = (text, color) => {
            const ref = doc.addImage(new mupdf.Image(makeImage(200, 100, () => color)));
            ref.put('Metadata', xmp(text));
            return ref;
          };
          const split = photo('LUAR-XMPFOTO', RED); // separuh fotonya terpotong
          split.put('Alternates', [{ Image: photo('LUAR-FOTOLAIN', BLUE), DefaultForPrinting: false }]);
          resources.put('XObject', {
            // Seperti header buatan Acrobat: teksnya tersimpan sekali lagi di DocSettings.
            Kop: form(say('LUAR-KOP', 400, 800), {
              PieceInfo: { ADBE_CompoundType: { Private: 'Header', DocSettings: doc.addStream('<Left>LUAR-SETELAN</Left>', {}) } },
              Metadata: xmp('LUAR-XMPFORM'),
              AF: [file('LUAR-BERKAS')],
            }),
            Isi: form(say('DALAM-FORM', 40, 640), { PieceInfo: { Lain: { Private: '(DALAM-CATATAN)' } } }),
            Foto: form('q 200 0 0 100 200 500 cm /Im Do Q', { Resources: { XObject: { Im: split } }, PieceInfo: { Lain: { Private: '(LUAR-FOTOASLI)' } } }),
          });
          resources.put('Properties', { Nama: doc.addObject({ Judul: '(LUAR-BERNAMA)' }) });
          resources.put('Pattern', { Pola: form(say('LUAR-POLA', 2, 5), { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 90, 20], XStep: 90, YStep: 20 }) });
          const mask = form(say('LUAR-TOPENG', 400, 220), { Group: { S: 'Transparency', CS: 'DeviceGray' } });
          resources.put('ExtGState', { Topeng: { Type: 'ExtGState', SMask: { Type: 'Mask', S: 'Luminosity', G: mask } } });
          page.put('Metadata', xmp('LUAR-XMPHALAMAN'));
          const root = doc.addObject({ Type: 'StructTreeRoot' });
          const chapter = doc.addObject({ Type: 'StructElem', S: 'Sect', P: root, T: '(LUAR-BAB)' });
          const element = (K, more) => doc.addObject({ Type: 'StructElem', S: 'P', P: chapter, Pg: page, K, ...more });
          const elements = [
            element(0, { AF: [file('LUAR-RUMUS')], A: [{ O: 'Table', Summary: '(LUAR-RINGKASAN)' }, { O: 'UserProperties', P: [{ N: '(Harga)', V: '(LUAR-HARGA)' }] }] }),
            element(1, { T: '(DALAM-JUDUL)' }),
          ];
          chapter.put('K', elements);
          root.put('K', chapter);
          root.put('ParentTree', { Nums: [0, elements] });
          page.put('StructParents', 0);
          doc.getTrailer().get('Root').put('StructTreeRoot', root);
        },
      });
      const normal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-salinan1.pdf'), cropNorm: LEFT_HALF }));
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-salinan2.pdf'), cropNorm: LEFT_HALF, permanent: true }));
      assert.equal(r.contentOutsideKept, false, notesOf(r));
      assert.deepEqual(marksIn(r.outputPath), ['DALAM-CATATAN', 'DALAM-FORM', 'DALAM-JUDUL', 'DALAM-SEBARIS', 'DALAM-TEKS']);
      assert.equal(diffCount(shoot(r.outputPath), shoot(normal.outputPath)), 0);

      const untouched = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-salinan3.pdf'), cropNorm: { left: 0, top: 0, right: 1, bottom: 0.95 }, permanent: true }));
      const expected = marksIn(src).filter((mark) => mark !== 'LUAR-XMPHALAMAN'); // metadata halaman mewakili halaman utuh
      assert.deepEqual(marksIn(untouched.outputPath), expected, 'tidak ada isi yang terpotong, jadi catatannya tetap');
      assert.equal(diffCount(shoot(untouched.outputPath), shoot(ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-salinan4.pdf'), cropNorm: { left: 0, top: 0, right: 1, bottom: 0.95 } })).outputPath)), 0);
      assert.equal(untouched.contentOutsideKept, true, 'pola berisi teks yang masih tampak tidak bisa dipenggal');
      assert.match(notesOf(untouched), /^Motif latar \(pola\) berisi teks yang masih tampak di halaman 1 dibiarkan utuh[^|]*$/);
    });

    await test('Potong permanen membuang indeks pencarian dan berkas sumber halaman, serta mengingatkan soal daftar isi dan lampiran', async () => {
      const src = makePdf('permanen-dokumen.pdf', [{ text: 'DALAM-TEKS', lines: [['LUAR-TEKS', 80, 60]] }], {
        after: (doc) => {
          const root = doc.getTrailer().get('Root');
          const page = doc.findPage(0);
          const file = (text) => ({ Type: 'Filespec', F: '(a.txt)', EF: { F: doc.addStream(text, { Type: 'EmbeddedFile' }) } });
          root.put('PieceInfo', { SearchIndex: { Private: { Index: doc.addStream('LUAR-INDEKS', {}) } }, Lain: { Private: '(DALAM-LAIN)' } });
          page.put('AF', [file('LUAR-SUMBER')]);
          const outlines = doc.addObject({ Type: 'Outlines', Count: 1 });
          const chapter = doc.addObject({ Title: '(DALAM-BAB)', Parent: outlines, Dest: [page, 'Fit'] });
          ['First', 'Last'].forEach((key) => outlines.put(key, chapter));
          root.put('Outlines', outlines);
          root.put('Names', { EmbeddedFiles: { Names: ['(a.txt)', file('DALAM-LAMPIRAN')] } });
        },
      });
      const cropNorm = { left: 0, top: 0, right: 1, bottom: 0.5 };
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-dokumen1.pdf'), cropNorm, permanent: true }));
      assert.deepEqual(marksIn(r.outputPath), ['DALAM-BAB', 'DALAM-LAIN', 'DALAM-LAMPIRAN', 'DALAM-TEKS']);
      for (const note of [/Berkas sumber yang ditempelkan pada halaman 1 ikut dihapus/, /Indeks pencarian yang tertanam di dokumen ikut dihapus/, /Daftar isi \(bookmark\) dan lampiran dokumen dibiarkan utuh/]) {
        assert.match(notesOf(r), note);
      }
      const normal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-dokumen2.pdf'), cropNorm }));
      assert.equal(normal.warnings, undefined);
      assert.deepEqual(marksIn(normal.outputPath), marksIn(src), 'potongan biasa tidak membuang apa pun');
    });

    await test('Stempel yang isinya sudah terbuang tidak lagi didaftar, dihitung, atau diperingatkan', async () => {
      const header = ok(await stamp.applyHeaderFooter({ filePath: makePdf('kosong.pdf', [{ text: 'Satu' }, { text: 'Dua' }]), outputPath: p('kosong-1.pdf'), header: { left: 'LUAR-KEPALA' } }));
      const both = ok(
        await stamp.applyWatermarkAndPageNumbers({ filePath: header.outputPath, outputPath: p('kosong-2.pdf'), watermark: { enabled: true, text: 'DALAM-TANDA', angle: 0, fontSize: 30 } })
      );
      const cut = async (name, cropNorm, more = {}) => ok(await stamp.cropPdfPages({ filePath: both.outputPath, outputPath: p(name), cropNorm, permanent: true, ...more })).outputPath;
      const listed = async (file) => ok(await stamp.listStamps({ filePath: file })).stamps.map((s) => [s.kind, s.label, s.pages]);
      const middle = { left: 0.02, top: 0.2, right: 0.98, bottom: 0.8 };

      // Di halaman 1 kepalanya sudah terpotong; nama stempelnya masih terbaca dari halaman 2.
      assert.deepEqual(await listed(await cut('kosong-3.pdf', middle, { pageRange: '1' })), [['watermark', 'DALAM-TANDA', [0, 1]], ['headerFooter', 'LUAR-KEPALA', [1]]]);

      const headless = await cut('kosong-4.pdf', middle);
      assert.deepEqual(marksIn(headless), ['DALAM-TANDA'], 'nama stempel yang terpotong ikut hilang dari file');
      assert.deepEqual(await listed(headless), [['watermark', 'DALAM-TANDA', [0, 1]]]);
      refused(await stamp.removeStamps({ filePath: headless, kinds: ['headerFooter'] }), 'NOTHING_TO_REMOVE');
      const again = ok(await stamp.applyHeaderFooter({ filePath: headless, outputPath: p('kosong-5.pdf'), header: { left: 'Baru' } }));
      assert.equal(again.warnings, undefined, 'penanda kosong bukan header lama');
      const removed = ok(await stamp.removeStamps({ filePath: headless, outputPath: p('kosong-6.pdf') }));
      assert.deepEqual(removed.removedByKind, { watermark: 2 });
      assert.doesNotMatch(rawOf(removed.outputPath), /PSPKind/, 'penanda kosongnya ikut dibersihkan');

      const corner = await cut('kosong-7.pdf', { left: 0.8, top: 0.85, right: 0.98, bottom: 0.98 });
      assert.deepEqual(await listed(corner), [], 'watermark yang teksnya berada di form bertingkat juga dikenali kosong');
    });

    await test('Potong permanen menjangkau layer tersembunyi, dan garis yang menjorok ke dua sisi ikut hilang', async () => {
      const layered = (name, raw) =>
        makePdf(name, [{ raw }], {
          after: (doc) => {
            const hidden = doc.addObject({ Type: 'OCG', Name: '(Catatan)' });
            const paper = doc.addObject({ Type: 'OCG', Name: '(Cetak)', Usage: { View: { ViewState: 'OFF' }, Print: { PrintState: 'ON' } } });
            doc.findPage(0).get('Resources').put('Properties', { Mati: hidden, Cetak: paper });
            doc.getTrailer().get('Root').put('OCProperties', { OCGs: [hidden, paper], D: { OFF: [hidden], AS: [{ Event: 'Print', Category: ['Print'], OCGs: [paper] }] } });
          },
        });
      const cropNorm = { left: 0.2, top: 0.05, right: 0.9, bottom: 0.5 }; // x 119–535,5 dan y 421–800
      const src = layered(
        'permanen-layer.pdf',
        [
          say('DALAM-TEKS', 150, 740),
          `/OC /Mati BDC ${say('DALAM-MATI', 150, 700)} ${say('LUAR-MATI', 150, 80)} 20 20 160 40 re f EMC`,
          `/OC /Cetak BDC ${say('SEPARUH DALAM-CETAK', 94, 660)} ${say('LUAR-CETAK', 150, 60)} EMC`,
          '0 0 0 RG 1 w 40 110 m 560 110 l S', // garis kaki surat: di bawah area, lebih lebar daripada area
        ].join('\n')
      );
      const normal = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-layer1.pdf'), cropNorm }));
      const r = ok(await stamp.cropPdfPages({ filePath: src, outputPath: p('permanen-layer2.pdf'), cropNorm, permanent: true }));
      assert.equal(r.contentOutsideKept, false, notesOf(r));
      assert.deepEqual(marksIn(r.outputPath), ['DALAM-CETAK', 'DALAM-MATI', 'DALAM-TEKS']);
      assert.doesNotMatch(rawOf(r.outputPath), /160 40 re|560 110 l/, 'kotak dan garis di luar area hilang');
      assert.equal(textOf(r.outputPath), 'DALAM-TEKS', 'layer yang mati tetap mati');
      for (const usage of ['View', 'Print']) {
        const [was, now] = [normal, r].map((x) => shoot(x.outputPath, 0, { scale: 2, usage }));
        assert.ok(diffCount(now, was, 60) < 6, `${usage}: huruf yang terpotong tepi tetap utuh`);
      }

      const wide = layered('permanen-layer3.pdf', `${say('DALAM-TEKS', 150, 740)} /OC /Mati BDC 60 600 400 20 re f EMC`);
      const kept = ok(await stamp.cropPdfPages({ filePath: wide, outputPath: p('permanen-layer4.pdf'), cropNorm, permanent: true }));
      assert.equal(kept.contentOutsideKept, true, 'sisa di layer yang tidak tampak tetap dilaporkan');
      assert.match(notesOf(kept), /melintasi tepi potongan tidak bisa dipenggal seluruhnya/);
    });

    // ================================================================
    // Tanda tangan gambar
    // ================================================================
    await test('Tanda tangan menjaga perbandingan sisi, transparansi, dan halaman tujuannya', async () => {
      const src = blank('ttd.pdf', 4);
      const r = ok(
        await stamp.signPdf({
          filePath: src,
          outputPath: p('ttd-1.pdf'),
          placements: [
            { allPages: true, imageDataUrl: solid(RED, 200, 100), xNorm: 0.1, yNorm: 0.1, wNorm: 100 / 595, hNorm: 100 / 842 },
            { pageRange: '2-3', imageDataUrl: solid(BLUE, 100, 100), xNorm: 0.5, yNorm: 0.5, wNorm: 0.2 },
            { pageIndex: 3, imageDataUrl: solid([0, 0, 0]), xNorm: 0.5, yNorm: 0.5, wNorm: 0.2, hNorm: 0.1, opacity: 0.4 },
          ],
        })
      );
      assert.deepEqual([r.placementCount, r.stampCount, r.pagesModified, r.pageCount], [3, 7, 4, 4]);
      assert.ok(r.previewDataUrl.startsWith('data:image/png;base64,'));
      for (let i = 0; i < 4; i++) {
        const shot = shoot(r.outputPath, i);
        closeTo(boxOf(shot, near(RED)), [59.5, 84.2 + 25, 159.5, 84.2 + 75], 1.5, `halaman ${i + 1}: 2:1 di tengah kotak persegi`);
        const blue = boxOf(shot, near(BLUE));
        if (i === 1 || i === 2) closeTo(blue, [297.5, 421, 416.5, 540], 1.5, 'tinggi mengikuti lebar');
        else assert.equal(blue, null);
      }
      closeTo(colorAt(shoot(r.outputPath, 3), 350, 460), [153, 153, 153], 3, 'transparansi 40%');
    });

    await test('Keterangan tanda tangan berada di bawah gambar, atau di atasnya bila tidak ada ruang', async () => {
      const image = { imageDataUrl: solid(RED), wNorm: 0.2, hNorm: 0.1, caption: 'Budi {n}/{total}\nDirektur' };
      const r = ok(await stamp.signPdf({ filePath: blank('ket.pdf', 2), outputPath: p('ket-1.pdf'), placements: [{ ...image, pageIndex: 1, xNorm: 0.1, yNorm: 0.3 }, { ...image, pageIndex: 0, xNorm: 0.1, yNorm: 0.89 }] }));
      const below = find(r.outputPath, 1, 'Budi 2/2');
      assert.ok(below.y0 > 0.4 * 842 - 2 && below.y1 < 0.4 * 842 + 18, `di bawah kotak: ${below.y0}`);
      closeTo([below.x0], [59.5], 1, 'rata kiri dengan kotak');
      assert.ok(find(r.outputPath, 1, 'Direktur').y0 > below.y0 + 8);
      const above = find(r.outputPath, 0, 'Direktur');
      assert.ok(above.y1 < 0.89 * 842 + 1, `di atas kotak: ${above.y1}`);
    });

    await test('Penempatan tanda tangan yang salah ditolak dengan alasan yang jelas', async () => {
      const src = blank('ttd-salah.pdf');
      const base = { pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1 };
      const attempt = (change) => stamp.signPdf({ filePath: src, placements: [{ ...base, ...change }] });
      refused(await stamp.signPdf({ filePath: src, placements: [] }), 'NO_PLACEMENTS', /minimal 1 posisi/);
      refused(await attempt({ imageDataUrl: '' }), 'NO_IMAGE', /Pilih gambar untuk tanda tangan ke-1/);
      refused(await attempt({ imageDataUrl: 'data:image/png;base64,AAAA' }), 'BAD_IMAGE', /rusak atau formatnya tidak didukung/);
      refused(await attempt({ imageDataUrl: '', imagePath: p('tidak-ada.png') }), 'BAD_IMAGE', /"tidak-ada\.png" tidak ditemukan/);
      refused(await attempt({ wNorm: 0.001 }), 'BAD_VALUE', /terlalu kecil/);
      refused(await attempt({ xNorm: 1.5 }), 'BAD_VALUE', /berada di luar halaman 1/);
      const edge = ok(await stamp.signPdf({ filePath: src, outputPath: p('ttd-tepi.pdf'), placements: [{ ...base, xNorm: 0.9 }] }));
      assert.match(notesOf(edge), /melewati tepi halaman 1/);
    });

    // ================================================================
    // Bates
    // ================================================================
    const parseCsv = (bytes) => bytes.toString('utf8').replace(/^﻿/, '').trimEnd().split('\r\n');

    await test('Bates berlanjut antarfile; indeks CSV terbaca benar di Excel', async () => {
      fs.mkdirSync(p('lanjut'));
      const files = [blank('Café; lampiran.pdf', 2), blank('=1+2.pdf', 1), blank('tiga.pdf', 3)];
      const r = ok(await stamp.applyBatesNumbering({ filePaths: files, outputDir: p('lanjut'), prefix: '', suffix: '', digits: 5, startNumber: 98, csvSeparator: ';', fontFamily: 'Arial', fontSize: 14, position: 'bottom-left', marginPt: 40 }));
      assert.deepEqual([r.fileCount, r.totalPagesNumbered, r.firstBates, r.lastBates], [3, 6, '00098', '00103']);
      assert.deepEqual(r.files.map((f) => [f.batesStart, f.batesEnd, f.pageCount]), [['00098', '00099', 2], ['00100', '00100', 1], ['00101', '00103', 3]]);
      r.files.forEach((f) => Array.from({ length: f.pageCount }, (_, i) => assert.equal(textOf(f.outputPath, i), String(Number(f.batesStart) + i).padStart(5, '0'))));
      closeTo([find(r.files[0].outputPath, 0, '00098').x0], [40], 1, 'margin kiri');

      const bytes = fs.readFileSync(r.indexPath);
      assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'BOM UTF-8');
      const rows = parseCsv(bytes);
      assert.equal(rows[0], 'No;Nama File Asal;Nama File Hasil;Jumlah Halaman;Bates Awal;Bates Akhir');
      // Tanpa ="…" Excel mengubah 00098 menjadi 98 dan menjalankan nama berawalan "=" sebagai rumus.
      assert.equal(rows[1], '1;"Café; lampiran.pdf";"Café; lampiran_bates.pdf";2;"=""00098""";"=""00099"""');
      assert.equal(rows[2], '2;"=""=1+2.pdf""";"=""=1+2_bates.pdf""";1;"=""00100""";"=""00100"""');
      assert.equal(rows.length, 4);

      const wide = ok(await stamp.applyBatesNumbering({ filePaths: [files[0]], outputDir: p('lanjut'), digits: 2, startNumber: 99, template: 'No. {bates} ({n}/{total})' }));
      assert.equal(textOf(wide.files[0].outputPath, 1), 'No. DOC-100 (2/2)');
      assert.match(notesOf(wide), /lebih panjang daripada 2 digit/);
    });

    await test('File bermasalah menghentikan Bates sebelum ada yang ditulis, atau dilewati bila diminta', async () => {
      fs.mkdirSync(p('lewati'));
      fs.writeFileSync(p('palsu.pdf'), 'ini bukan PDF');
      const filePaths = [blank('baik1.pdf', 2), p('palsu.pdf'), blank('baik2.pdf', 1)];
      const stopped = await stamp.applyBatesNumbering({ filePaths, outputDir: p('lewati') });
      refused(stopped, 'INVALID', /"palsu\.pdf": .*Tidak ada file yang ditulis supaya nomor Bates tidak terputus/);
      assert.equal(stopped.failedFiles.length, 1);
      assert.deepEqual(fs.readdirSync(p('lewati')), []);
      const r = ok(await stamp.applyBatesNumbering({ filePaths, outputDir: p('lewati'), skipInvalid: true, prefix: 'S' }));
      assert.deepEqual(r.files.map((f) => f.batesStart), ['S000001', 'S000003']);
      assert.match(notesOf(r), /"palsu\.pdf" dilewati/);
      refused(await stamp.applyBatesNumbering({ filePaths: [] }), 'NO_FILES', /minimal satu file/);
      refused(await stamp.applyBatesNumbering({ filePaths: [filePaths[0]], digits: 40 }), 'BAD_VALUE', /antara 1 dan 15/);
    });

    await test('Bates yang gagal di tengah jalan tidak meninggalkan file setengah jadi', async () => {
      fs.mkdirSync(p('gagal'));
      const write = core.writeFileAtomically;
      let count = 0;
      core.writeFileAtomically = (...args) => {
        if (++count === 2) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return write(...args);
      };
      try {
        const r = await stamp.applyBatesNumbering({ filePaths: [blank('g1.pdf'), blank('g2.pdf')], outputDir: p('gagal') });
        refused(r, 'WRITE_FAILED', /tidak bisa ditulis ke folder tujuan.*sudah dihapus/);
      } finally {
        core.writeFileAtomically = write;
      }
      assert.deepEqual(fs.readdirSync(p('gagal')), []);
    });

    await test('Pratinjau Bates menampilkan nomor lanjutan file yang dipilih', async () => {
      const filePaths = [blank('pr1.pdf', 3), blank('pr2.pdf', 2)];
      const r = ok(await stamp.applyBatesNumbering({ filePaths, prefix: 'Z', digits: 3, previewOnly: true, previewFileIndex: 1, previewPageIndex: 1 }));
      assert.deepEqual([r.previewBates, r.previewFileIndex, r.previewPageIndex, r.pageCount, r.lastBates], ['Z005', 1, 1, 2, 'Z005']);
      assert.ok(r.previewDataUrl.startsWith('data:image/png;base64,'));
    });

    // ================================================================
    // Ketahanan
    // ================================================================
    await test('File berpassword tetap terkunci setelah diproses oleh setiap fungsi', async () => {
      const src = makePdf('kunci.pdf', [{ text: 'Rahasia' }], { save: 'encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-1' });
      fs.mkdirSync(p('kunci'));
      const common = { filePath: src, password: 'buka' };
      const results = [
        await stamp.applyWatermarkAndPageNumbers({ ...common, outputPath: p('kunci-1.pdf'), watermark: { enabled: true, text: 'WM' } }),
        await stamp.applyHeaderFooter({ ...common, outputPath: p('kunci-2.pdf'), header: { left: 'A' } }),
        await stamp.signPdf({ ...common, outputPath: p('kunci-3.pdf'), placements: [{ pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.1, wNorm: 0.2 }] }),
        await stamp.cropPdfPages({ ...common, outputPath: p('kunci-4.pdf') }),
        await stamp.cropPdfPages({ ...common, outputPath: p('kunci-5.pdf'), permanent: true }),
        await stamp.applyBatesNumbering({ filePaths: [src], passwords: { [src]: 'buka' }, outputDir: p('kunci') }),
      ].map(ok);
      results.push(ok(await stamp.removeStamps({ ...common, filePath: results[0].outputPath, outputPath: p('kunci-6.pdf') })));
      for (const r of results) {
        const doc = mupdf.Document.openDocument(fs.readFileSync(r.outputPath), 'application/pdf');
        assert.equal(doc.needsPassword(), true, r.outputFileName);
        assert.equal(doc.authenticatePassword('salah'), 0);
        assert.ok(doc.authenticatePassword('pemilik') & 4, 'password pemilik tetap berlaku');
        doc.destroy();
        assert.match(textOf(r.outputPath, 0, 'buka'), /Rahasia/);
      }
      refused(await stamp.applyHeaderFooter({ filePath: src, header: { left: 'A' } }), 'PASSWORD_REQUIRED', /password/i);
      refused(await stamp.applyHeaderFooter({ filePath: src, password: 'salah', header: { left: 'A' } }), 'PASSWORD_WRONG', /password/i);
    });

    await test('Dokumen bertanda tangan digital disimpan sebagai revisi baru, kecuali potong permanen', async () => {
      const src = makePdf('digital.pdf', [{ text: 'Kontrak' }], { after: addSignatureField });
      const original = fs.readFileSync(src);
      const startsWithOriginal = (file) => fs.readFileSync(file).subarray(0, original.length).equals(original);
      const common = { filePath: src };
      const kept = [
        await stamp.applyWatermarkAndPageNumbers({ ...common, outputPath: p('digital-1.pdf'), watermark: { enabled: true, text: 'WM' }, pageNumbers: { enabled: true } }),
        await stamp.signPdf({ ...common, outputPath: p('digital-2.pdf'), placements: [{ pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0.1, yNorm: 0.1, wNorm: 0.2 }] }),
        await stamp.cropPdfPages({ ...common, outputPath: p('digital-3.pdf') }),
      ].map(ok);
      for (const r of kept) {
        assert.equal(startsWithOriginal(r.outputPath), true, `${r.outputFileName} menambah revisi`);
        assert.ok(r.warnings.includes(core.SIGNED_KEPT_WARNING));
      }
      assert.match(textOf(kept[0].outputPath), /Kontrak.*WM/);
      const cut = ok(await stamp.cropPdfPages({ ...common, outputPath: p('digital-4.pdf'), permanent: true }));
      assert.equal(startsWithOriginal(cut.outputPath), false, 'revisi lama masih memuat isi yang dibuang');
      assert.ok(cut.warnings.includes(core.SIGNED_BROKEN_WARNING));
    });

    await test('Halaman yang menunjuk objek sama mendapat nomornya sendiri', async () => {
      const src = makePdf('kembar.pdf', [{ text: 'Isi' }], {
        after: (doc) => {
          const pages = doc.getTrailer().get('Root', 'Pages');
          pages.get('Kids').push(pages.get('Kids').get(0));
          pages.get('Kids').push(pages.get('Kids').get(0));
          pages.put('Count', 3);
        },
      });
      const r = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('kembar-1.pdf'), pageNumbers: { enabled: true, format: 'No {n}' } }));
      assert.deepEqual([0, 1, 2].map((i) => textOf(r.outputPath, i)), ['Isi No 1', 'Isi No 2', 'Isi No 3']);
    });

    await test('Isi halaman yang tidak rapi (q/Q timpang, gambar sebaris) tidak menggeser stempel', async () => {
      const inline = 'q 40 0 0 40 300 600 cm BI /W 4 /H 2 /BPC 8 /CS /G ID EMC Q Q\nEI Q';
      const cases = {
        'q tanpa Q': 'q 2 0 0 2 50 50 cm 0 0 0.9 rg 20 20 30 30 re f',
        'Q tanpa q': 'Q 0.5 0 0 0.5 30 30 cm 0 0 0.9 rg 100 100 60 60 re f Q',
        'BT tanpa ET': '0 0 0.9 rg 100 100 60 60 re f BT /F1 12 Tf 80 500 Td (Terbuka) Tj',
        'gambar sebaris': `${inline} 0 0 0.9 rg 100 100 60 60 re f`,
      };
      for (const [name, raw] of Object.entries(cases)) {
        const src = makePdf('timpang.pdf', [{ raw }]);
        const r = ok(await stamp.signPdf({ filePath: src, outputPath: p('timpang-1.pdf'), placements: [{ pageIndex: 0, imageDataUrl: solid(RED), xNorm: 0.6, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1, keepAspect: false }] }));
        const shot = shoot(r.outputPath);
        closeTo(boxOf(shot, near(RED)), [357, 84.2, 476, 168.4], 1.5, name);
        closeTo(boxOf(shot, near(BLUE)), boxOf(shoot(src), near(BLUE)), 0.1, `${name}: isi asli tidak bergeser`);
        const clean = ok(await stamp.removeStamps({ filePath: r.outputPath, outputPath: p('timpang-2.pdf'), kinds: ['signature'] }));
        assert.equal(diffCount(shoot(clean.outputPath), shoot(src)), 0, `${name}: kembali seperti semula`);
      }
    });

    await test('Dokumen 300 halaman: font dan gambar disimpan sekali, progres dilaporkan per halaman', async () => {
      const src = blank('banyak.pdf', 300);
      const steps = [];
      const a = ok(
        await stamp.applyWatermarkAndPageNumbers(
          { filePath: src, outputPath: p('banyak-1.pdf'), watermark: { enabled: true, type: 'image', imageDataUrl: dataUrl(makeImage(200, 200, (x, y) => [x * 255, y * 255, 90])) }, pageNumbers: { enabled: true, fontFamily: 'Arial' } },
          (progress) => steps.push(progress)
        )
      );
      assert.equal(steps.length, 300);
      assert.deepEqual([steps[299].current, steps[299].total, steps[299].stage], [300, 300, 'halaman']);
      assert.match(steps[4].message, /halaman 5/);
      const b = ok(await stamp.applyHeaderFooter({ filePath: a.outputPath, outputPath: p('banyak-2.pdf'), header: { left: 'Laporan Žilina' } }));
      const last = textOf(b.outputPath, 299);
      assert.ok(last.includes('Halaman 300 dari 300') && last.includes('Laporan Žilina'), last);
      assert.ok(b.outputSize < fs.statSync(src).size + 600000, `font dan gambar tidak disalin per halaman: ${b.outputSize}`);
      const c = ok(await stamp.removeStamps({ filePath: b.outputPath, outputPath: p('banyak-3.pdf') }));
      assert.equal(c.removedCount, 900);
      assert.equal(textOf(c.outputPath, 299), '');
    });

    await test('Nama hasil otomatis tidak menimpa file yang sudah ada', async () => {
      const src = blank('nama.pdf');
      const payload = { filePath: src, header: { left: 'A' } };
      const names = [ok(await stamp.applyHeaderFooter(payload)), ok(await stamp.applyHeaderFooter(payload)), ok(await stampText('nama', { text: 'A' }, { filePath: src, outputPath: null }))].map((r) => r.outputFileName);
      assert.deepEqual(names, ['nama_headerfooter.pdf', 'nama_headerfooter (2).pdf', 'nama_stamped.pdf']);
    });

    await test('Masukan salah dijawab kalimat Indonesia, bukan pesan teknis', async () => {
      const src = blank('salah.pdf');
      fs.writeFileSync(p('teks.pdf'), 'halo');
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src, watermark: { enabled: true, text: '  ' } }), 'EMPTY_TEXT', /Teks watermark masih kosong/);
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src }), 'NOTHING_TO_APPLY', /Aktifkan watermark/);
      // Nilai yang tidak dikenali tidak boleh diam-diam diganti nilai lain.
      refused(await stamp.applyWatermarkAndPageNumbers({ filePath: src, watermark: { enabled: true, text: 'A', color: 'merah' } }), 'BAD_VALUE', /Warna "merah" untuk watermark tidak dikenali/);
      refused(await stamp.applyHeaderFooter({ filePath: src, header: { left: 'A' }, marginX: -5 }), 'BAD_VALUE', /tidak boleh negatif/);
      const strong = ok(await stamp.applyWatermarkAndPageNumbers({ filePath: src, outputPath: p('salah-1.pdf'), watermark: { enabled: true, text: 'A', opacity: 22 } }));
      assert.match(notesOf(strong), /Opasitas watermark 22 di luar batas 0–1, jadi dipakai 1/);
      refused(await stamp.applyHeaderFooter({ filePath: src }), 'EMPTY_TEXT', /Isi minimal satu teks/);
      refused(await stamp.applyHeaderFooter({ filePath: p('hilang.pdf'), header: { left: 'A' } }), 'NOT_FOUND');
      refused(await stamp.cropPdfPages({ filePath: p('teks.pdf') }), 'INVALID');
      refused(await stamp.applyHeaderFooter({ filePath: src, header: { left: 'A' }, outputPath: p('teks.pdf', 'di-dalam-file.pdf') }), 'WRITE_FAILED', /tidak bisa ditulis/);
      for (const fn of [stamp.applyWatermarkAndPageNumbers, stamp.applyHeaderFooter, stamp.applyBatesNumbering, stamp.signPdf, stamp.cropPdfPages, stamp.detectContentMargins, stamp.removeStamps, stamp.listStamps]) {
        for (const payload of [undefined, null, {}]) refused(await fn(payload));
      }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian mesin stempel lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
