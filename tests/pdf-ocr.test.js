const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const ocr = require('../src/main/pdf-ocr-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-ocr-test-'));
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
  const must = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  const save = (doc, name, options = 'compress') => {
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  };

  /** Halaman bertulisan yang dijadikan gambar. tilt: derajat searah jarum jam di layar. */
  function scanImage(lines, { tilt = 0, width = 595, height = 842, shadow = false } = {}) {
    const doc = new mupdf.PDFDocument();
    const obj = doc.insertPage(-1, doc.addPage([0, 0, width, height], 0, doc.newDictionary(), '')) || doc.findPage(0);
    const painter = core.createTextPainter(mupdf, doc);
    const ops = lines.map((l) => painter.ops(obj, painter.layout(l.t, { family: 'Arial', size: l.s || 16 }), { x: l.x ?? 70, y: height - l.y, color: '#000000' }));
    core.appendOverlayStream(doc, obj, ops.join('\n'));
    const page = doc.loadPage(0);
    const k = 200 / 72;
    const px = new mupdf.Pixmap(ColorSpace.DeviceGray, [0, 0, Math.round(width * k), Math.round(height * k)], false);
    px.clear(255);
    const m = Matrix.concat(Matrix.concat(Matrix.translate(-width / 2, -height / 2), Matrix.rotate(tilt)), Matrix.concat(Matrix.translate(width / 2, height / 2), Matrix.scale(k, k)));
    const dev = new mupdf.DrawDevice(m, px);
    page.run(dev, Matrix.identity);
    dev.close();
    if (shadow) {
      // Foto ponsel: kertas kelabu yang makin gelap ke kanan, berbintik.
      const a = px.getPixels();
      const w = px.getWidth();
      for (let i = 0; i < a.length; i++) a[i] = Math.max(0, a[i] * (0.92 - ((i % w) / w) * 0.35) - ((i * 7919) % 61));
    }
    return Buffer.from(px.asPNG());
  }

  /** pages: [{ scan:[baris], tilt, text:[baris asli], hidden:[baris tak tampak], raw, rotate, crop, media }] */
  function makePdf(name, pages, { after = null, options = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    for (const pg of pages) {
      const media = pg.media || [0, 0, 595, 842];
      const res = doc.newDictionary();
      const fonts = doc.newDictionary();
      fonts.put(pg.fontKey || 'F1', font);
      res.put('Font', fonts);
      const ops = [];
      if (pg.scan) {
        const box = pg.crop || media;
        const size = [box[2] - box[0], box[3] - box[1]];
        const turned = (pg.rotate || 0) % 180 !== 0;
        const image = doc.addImage(new mupdf.Image(scanImage(pg.scan, { tilt: pg.tilt || 0, shadow: pg.shadow, width: turned ? size[1] : size[0], height: turned ? size[0] : size[1] })));
        const xo = doc.newDictionary();
        xo.put('Im0', image);
        res.put('XObject', xo);
        // Gambar ditegakkan terhadap halaman yang TAMPIL, seperti hasil pemindai yang memakai /Rotate.
        const place = {
          0: [size[0], 0, 0, size[1], box[0], box[1]],
          90: [0, size[1], -size[0], 0, box[2], box[1]],
          180: [-size[0], 0, 0, -size[1], box[2], box[3]],
          270: [0, -size[1], size[0], 0, box[0], box[3]],
        }[pg.rotate || 0];
        ops.push(`q ${place.join(' ')} cm /Im0 Do Q`);
      }
      for (const l of pg.text || []) ops.push(`BT /F1 ${l.s || 16} Tf ${l.x ?? 70} ${842 - l.y} Td (${l.t}) Tj ET`);
      for (const l of pg.hidden || []) ops.push(`q BT 3 Tr /${pg.fontKey || 'F1'} ${l.s || 16} Tf 1 0 0 1 ${l.x ?? 70} ${842 - l.y} Tm (${l.t}) Tj ET Q`);
      if (pg.raw) ops.push(pg.raw);
      const obj = doc.addPage(media, pg.rotate || 0, res, ops.join('\n'));
      if (pg.crop) obj.put('CropBox', pg.crop);
      doc.insertPage(-1, obj);
    }
    if (after) after(doc);
    return save(doc, name, options);
  }

  const open = (file, pw = '') => core.openAuthenticatedPdf(mupdf, file, pw);
  function withPage(file, i, fn, pw = '') {
    const doc = open(file, pw);
    try {
      return fn(doc.loadPage(i), doc);
    } finally {
      doc.destroy();
    }
  }
  const textOf = (file, i = 0, pw = '') => withPage(file, i, (page) => page.toStructuredText('preserve-whitespace').asText().replace(/\s+/g, ' ').trim(), pw);
  const count = (text, word) => text.split(word).length - 1;
  const grayOf = (file, i = 0, k = 1, pw = '') =>
    withPage(file, i, (page) => {
      const px = page.toPixmap(Matrix.scale(k, k), ColorSpace.DeviceGray, false, true);
      return { w: px.getWidth(), h: px.getHeight(), a: Buffer.from(px.getPixels()) };
    }, pw);
  /** Kotak hasil pencarian, norm. */
  const find = (file, word, i = 0) =>
    withPage(file, i, (page) => {
      const b = page.getBounds();
      return page.search(word).map((hit) => {
        const xs = hit.flatMap((q) => [q[0], q[2], q[4], q[6]]);
        const ys = hit.flatMap((q) => [q[1], q[3], q[5], q[7]]);
        const [x0, y0, x1, y1] = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
        return { x0: (x0 - b[0]) / (b[2] - b[0]), y0: (y0 - b[1]) / (b[3] - b[1]), x1: (x1 - b[0]) / (b[2] - b[0]), y1: (y1 - b[1]) / (b[3] - b[1]) };
      });
    });
  /** Kotak tinta di dalam area norm yang diperbesar `grow`, untuk membandingkan teks dengan gambarnya. */
  function inkBox(file, box, i, growX, growY) {
    const { w, h, a } = grayOf(file, i, 2);
    const out = [1, 1, 0, 0];
    for (let y = Math.max(0, Math.floor((box.y0 - growY) * h)); y < Math.min(h, (box.y1 + growY) * h); y++)
      for (let x = Math.max(0, Math.floor((box.x0 - growX) * w)); x < Math.min(w, (box.x1 + growX) * w); x++)
        if (a[y * w + x] < 110) {
          out[0] = Math.min(out[0], x / w);
          out[1] = Math.min(out[1], y / h);
          out[2] = Math.max(out[2], (x + 1) / w);
          out[3] = Math.max(out[3], (y + 1) / h);
        }
    return { x0: out[0], y0: out[1], x1: out[2], y1: out[3] };
  }
  /** Toleransi lebih kecil dari pelebaran area, jadi teks yang meleset pasti ketahuan. */
  function assertOnInk(file, word, i = 0) {
    const grow = { x: 0.006, y: 0.009 };
    const hits = find(file, word, i);
    assert.equal(hits.length, 1, `"${word}" ditemukan ${hits.length} kali`);
    const ink = inkBox(file, hits[0], i, grow.x, grow.y);
    for (const side of ['x0', 'y0', 'x1', 'y1']) assert.ok(Math.abs(hits[0][side] - ink[side]) < grow[side[0]] * 0.9, `${word} ${side}: teks ${hits[0][side].toFixed(4)} gambar ${ink[side].toFixed(4)}`);
  }

  const LETTER = [
    { t: 'SURAT KETERANGAN KERJA', y: 110, s: 22 },
    { t: 'Karyawan tersebut bekerja di kebun sejak tahun 2019', y: 170 },
    { t: 'dengan jabatan mandor panen dan hasil sangat baik.', y: 195 },
    { t: 'Pekanbaru, 17 Desember 2026', y: 260, x: 300 },
  ];

  console.log('\nMenjalankan pengujian OCR (pdf-ocr-engine)...\n');
  try {
    await test('Jenis halaman: teks, pindaian, campuran, kosong, dan penanda lapisan OCR', async () => {
      const photo = '0.4 g 0 0 1 1 re f';
      const file = makePdf('jenis.pdf', [
        { text: [{ t: 'Teks asli', y: 100 }] },
        { scan: LETTER },
        { scan: LETTER, text: [{ t: 'Hal 3', y: 820 }] },
        { raw: '1 1 1 rg 0 0 595 842 re f' },
        { raw: photo },
      ]);
      const res = must(await ocr.inspectOcrPages({ filePath: file }));
      assert.equal(res.pageCount, 5);
      assert.deepEqual(res.pages.map((x) => x.kind), ['text', 'scan', 'mixed', 'blank', 'scan']);
      assert.ok(res.pages.every((x) => x.ocr === false));
      assert.deepEqual(res.pages.map((x) => x.needed), [false, true, true, false, true], 'pindaian yang hanya ditempeli nomor tetap perlu dikenali');
    });

    const scan = makePdf('pindai.pdf', [{ scan: LETTER }]);
    let done = null;
    await test('Pindaian menjadi bisa dicari; kotak teks tepat di atas tulisannya dan tampilan tidak berubah', async () => {
      const progress = [];
      done = must(await ocr.runOcrPdf({ filePath: scan, language: 'ind', outputPath: p('pindai-ocr.pdf') }, (x) => progress.push(x)));
      const text = textOf(done.outputPath);
      for (const l of LETTER) assert.ok(text.includes(l.t), `"${l.t}" tidak ada di: ${text}`);
      for (const w of ['KETERANGAN', 'Karyawan', 'mandor', 'Desember']) assertOnInk(done.outputPath, w);
      assert.equal(find(done.outputPath, 'bekerja di kebun').length, 1);
      assert.ok(Buffer.compare(grayOf(scan).a, grayOf(done.outputPath).a) === 0, 'lapisan teks harus tak terlihat');
      assert.equal(done.recognizedCount, 1);
      assert.equal(done.pages[0].status, 'recognized');
      assert.equal(done.pages[0].words, done.totalWords);
      assert.ok(done.averageConfidence > 80 && done.averageConfidence <= 100);
      assert.ok(done.text.includes('SURAT KETERANGAN KERJA') && done.extractedText.includes('--- Halaman 1 ---'));
      assert.equal(progress.at(-1).percent, 100);
      assert.equal(must(await ocr.inspectOcrPages({ filePath: done.outputPath })).pages[0].ocr, true);
    });

    await test('Karakter di luar Latin-1 tidak hilang (kutip, tanda pisah, euro)', async () => {
      const file = makePdf('unicode.pdf', [{ scan: [{ t: 'Harga “kopi” naik — menjadi €25 per karung', y: 120, s: 18 }] }]);
      const res = must(await ocr.runOcrPdf({ filePath: file, outputPath: p('unicode-ocr.pdf') }));
      const text = textOf(res.outputPath);
      for (const w of ['“kopi”', '—', '€25']) assert.ok(text.includes(w), `${w} hilang: ${text}`);
    });

    await test('Auto: halaman yang sudah punya teks dilewati dan dilaporkan; file tanpa perubahan disalin persis', async () => {
      const file = makePdf('campur.pdf', [{ text: [{ t: 'Paragraf asli halaman satu', y: 100 }] }, { scan: LETTER }, { raw: '' }]);
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('campur-ocr.pdf') }));
      assert.deepEqual(res.pages.map((x) => x.status), ['skipped', 'recognized', 'blank']);
      assert.equal(res.skippedCount, 1);
      assert.equal(textOf(res.outputPath, 0), 'Paragraf asli halaman satu');
      const again = must(await ocr.runOcrPdf({ filePath: res.outputPath, language: 'ind', outputPath: p('campur-ocr2.pdf') }));
      assert.equal(again.recognizedCount, 0);
      assert.match(again.warnings.join(' '), /sudah punya teks/);
      assert.ok(fs.readFileSync(again.outputPath).equals(fs.readFileSync(res.outputPath)));
    });

    await test('Paksa: lapisan OCR lama diganti, bukan ditumpuk', async () => {
      let file = done.outputPath;
      for (let n = 0; n < 2; n++) {
        const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', mode: 'force', outputPath: p(`paksa${n}.pdf`) }));
        assert.equal(count(textOf(res.outputPath), 'KETERANGAN'), 1);
        assert.equal(res.recognizedCount, 1);
        file = res.outputPath;
      }
      assertOnInk(file, 'mandor');
    });

    await test('Paksa: lapisan OCR versi lama dan teks tersembunyi bawaan ikut diganti', async () => {
      const layer = LETTER.map((l) => ({ ...l, t: l.t.replace('KERJA', 'KERIA') }));
      for (const [name, fontKey] of [['lama', 'PDFOcrF'], ['asing', 'F1']]) {
        const file = makePdf(`${name}.pdf`, [{ scan: LETTER, hidden: layer, fontKey }]);
        const before = must(await ocr.inspectOcrPages({ filePath: file })).pages[0];
        assert.deepEqual([before.kind, before.ocr], name === 'lama' ? ['scan', true] : ['text', false]);
        const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', mode: 'force', outputPath: p(`${name}-ocr.pdf`) }));
        const text = textOf(res.outputPath);
        assert.equal(count(text, 'KERIA'), 0);
        assert.equal(count(text, 'SURAT KETERANGAN KERJA'), 1);
        assert.equal(/tersembunyi/.test((res.warnings || []).join(' ')), name === 'asing');
      }
    });

    await test('Teks asli yang tampak tidak pernah dicatat dua kali', async () => {
      const file = makePdf('bernomor.pdf', [{ scan: LETTER, text: [{ t: 'LAMPIRAN 00042', y: 800 }] }]);
      for (const mode of ['auto', 'force']) {
        const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', mode, outputPath: p(`bernomor-${mode}.pdf`) }));
        const text = textOf(res.outputPath);
        assert.equal(count(text, '00042'), 1, text);
        assert.equal(count(text, 'KETERANGAN'), 1);
        assert.ok(res.text.includes('00042') && res.text.includes('mandor'));
      }
      const only = makePdf('asli.pdf', [{ text: [{ t: 'Hanya teks asli di sini', y: 100 }] }]);
      const res = must(await ocr.runOcrPdf({ filePath: only, language: 'ind', mode: 'force', outputPath: p('asli-ocr.pdf') }));
      assert.equal(res.pages[0].status, 'skipped');
      assert.equal(textOf(res.outputPath), 'Hanya teks asli di sini');
    });

    await test('Halaman berotasi dengan CropBox bergeser: teks jatuh tepat di tulisannya', async () => {
      const file = makePdf('rotasi.pdf', [0, 90, 180, 270].map((rotate) => ({ scan: LETTER, rotate, media: [-20, -30, 700, 900], crop: [40, 25, 660, 870] })));
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('rotasi-ocr.pdf') }));
      assert.equal(res.recognizedCount, 4);
      for (let i = 0; i < 4; i++) {
        assertOnInk(res.outputPath, 'KETERANGAN', i);
        assertOnInk(res.outputPath, 'mandor', i);
      }
    });

    await test('Pindaian miring: halaman diluruskan, atau teksnya ikut miring bila pelurusan dimatikan', async () => {
      const file = makePdf('miring.pdf', [{ scan: LETTER, tilt: 2 }]);
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('miring-ocr.pdf') }));
      assert.equal(res.straightenedCount, 1);
      assert.ok(Math.abs(res.pages[0].straightened - 2) < 0.2, String(res.pages[0].straightened));
      for (const w of ['KETERANGAN', 'Karyawan', 'Desember']) assertOnInk(res.outputPath, w);
      const raw = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', deskew: false, outputPath: p('miring-asli.pdf') }));
      assert.equal(raw.straightenedCount, 0);
      assert.ok(Buffer.compare(grayOf(file).a, grayOf(raw.outputPath).a) === 0);
    });

    await test('Foto dokumen dengan latar kelabu dan bayangan tidak dianggap kosong', async () => {
      const file = makePdf('bayangan.pdf', [{ scan: LETTER, shadow: true, tilt: -1.5 }]);
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('bayangan-ocr.pdf') }));
      const text = textOf(res.outputPath);
      for (const l of LETTER) assert.ok(text.includes(l.t), `"${l.t}" tidak ada di: ${text}`);
    });

    await test('Lembar yang dipindai rebah tetap terbaca dan pengguna diberi tahu', async () => {
      const side = scanImage(LETTER);
      const file = makePdf('rebah.pdf', [{ raw: '' }], {
        after(doc) {
          const obj = doc.findPage(0);
          obj.put('MediaBox', [0, 0, 842, 595]);
          const name = core.addPageResource(doc, obj, 'XObject', doc.addImage(new mupdf.Image(side)));
          core.appendOverlayStream(doc, obj, `q 0 -595 842 0 0 595 cm /${name} Do Q`);
        },
      });
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('rebah-ocr.pdf') }));
      assert.ok(textOf(res.outputPath).includes('Karyawan'), textOf(res.outputPath));
      assertOnInk(res.outputPath, 'KETERANGAN');
      assert.match(res.warnings.join(' '), /rebah/);
    });

    await test('Rentang halaman salah ditolak, tidak berubah menjadi semua halaman', async () => {
      const res = await ocr.runOcrPdf({ filePath: scan, pageRange: '5-9', outputPath: p('salah.pdf') });
      assert.equal(res.ok, false);
      assert.match(res.error, /Halaman 5 tidak ada/);
      assert.equal(fs.existsSync(p('salah.pdf')), false);
      for (const bad of [{ language: 'jpn' }, { outputType: 'exe' }, { mode: 'cepat' }]) assert.equal((await ocr.runOcrPdf({ filePath: scan, ...bad })).ok, false);
    });

    await test('Dokumen berpassword tetap terkunci setelah OCR dan koreksi', async () => {
      const file = makePdf('kunci.pdf', [{ scan: LETTER }], { options: 'compress,encrypt=aes-256,user-password=buka,owner-password=pemilik' });
      assert.equal((await ocr.runOcrPdf({ filePath: file })).code, 'PASSWORD_REQUIRED');
      assert.equal((await ocr.inspectOcrPages({ filePath: file, password: 'x' })).code, 'PASSWORD_WRONG');
      const res = must(await ocr.runOcrPdf({ filePath: file, password: 'buka', language: 'ind', outputPath: p('kunci-ocr.pdf') }));
      assert.throws(() => open(res.outputPath), /password/i);
      assert.ok(textOf(res.outputPath, 0, 'buka').includes('mandor'));
      const word = { pageIndex: 0, xNorm: 0, yNorm: 0.1, wNorm: 1, hNorm: 0.04, text: '' };
      const fixed = must(await ocr.correctOcrText({ filePath: res.outputPath, password: 'buka', corrections: [word], outputPath: p('kunci-koreksi.pdf') }));
      assert.throws(() => open(fixed.outputPath), /password/i);
      const txt = must(await ocr.runOcrPdf({ filePath: file, password: 'buka', outputType: 'txt', language: 'ind', outputPath: p('kunci.txt') }));
      assert.match(txt.warnings.join(' '), /tidak terlindungi/);
    });

    await test('Dokumen bertanda tangan: revisi lama tetap utuh dan halaman tidak diluruskan', async () => {
      const file = makePdf('ttd.pdf', [{ scan: LETTER, tilt: 2 }], {
        after(doc) {
          const sig = doc.newDictionary();
          sig.put('FT', doc.newName('Sig'));
          sig.put('T', doc.newString('ttd'));
          const v = doc.newDictionary();
          v.put('Type', doc.newName('Sig'));
          sig.put('V', v);
          const fields = doc.newArray();
          fields.push(doc.addObject(sig));
          const form = doc.newDictionary();
          form.put('Fields', fields);
          core.getCatalog(doc).put('AcroForm', form);
        },
      });
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('ttd-ocr.pdf') }));
      const before = fs.readFileSync(file);
      assert.ok(fs.readFileSync(res.outputPath).subarray(0, before.length).equals(before));
      assert.equal(res.straightenedCount, 0);
      assert.ok(textOf(res.outputPath).includes('mandor'));
      assert.ok(Buffer.compare(grayOf(file).a, grayOf(res.outputPath).a) === 0);
      assert.ok(res.warnings.includes(core.SIGNED_KEPT_WARNING));
    });

    await test('Koreksi: ganti, gabung, hapus kata; kata lain dan gambar tidak berubah', async () => {
      const rec = await withPageAsync(done.outputPath, 0, (page) => ocr.recognizePage(mupdf, page, { language: 'ind' }));
      const words = rec.lines.flatMap((l) => l.words);
      const boxOf = (t) => {
        const { xNorm, yNorm, wNorm, hNorm } = words.find((w) => w.text === t);
        return { pageIndex: 0, xNorm, yNorm, wNorm, hNorm };
      };
      const [a, b] = [boxOf('mandor'), boxOf('panen')];
      const both = { pageIndex: 0, xNorm: a.xNorm, yNorm: a.yNorm, wNorm: b.xNorm + b.wNorm - a.xNorm, hNorm: a.hNorm };
      const res = must(
        await ocr.correctOcrText({
          filePath: done.outputPath,
          corrections: [
            { ...boxOf('KETERANGAN'), text: 'KETERANGAN–Łódź' },
            { ...both, text: 'mandor kepala panen' },
            { ...boxOf('sejak'), text: '' },
            { pageIndex: 0, xNorm: 0.1, yNorm: 0.9, wNorm: 0.1, hNorm: 0.02, text: 'hantu' },
          ],
          outputPath: p('koreksi.pdf'),
        })
      );
      const text = textOf(res.outputPath);
      assert.ok(text.includes('SURAT KETERANGAN–Łódź KERJA'), text);
      assert.ok(text.includes('jabatan mandor kepala panen dan'), text);
      assert.ok(text.includes('kebun tahun 2019') && !text.includes('hantu'), text);
      assert.deepEqual([res.correctedCount, res.removedCount, res.skipped.length], [2, 1, 1]);
      assert.match(res.warnings.join(' '), /Tidak ada kata OCR/);
      const hit = find(res.outputPath, 'KETERANGAN–Łódź')[0];
      const was = boxOf('KETERANGAN');
      assert.ok(Math.abs(hit.x0 - was.xNorm) < 0.01 && Math.abs(hit.x1 - was.xNorm - was.wNorm) < 0.01);
      assertOnInk(res.outputPath, 'Karyawan');
      assert.ok(Buffer.compare(grayOf(scan).a, grayOf(res.outputPath).a) === 0);
      const forced = must(await ocr.runOcrPdf({ filePath: res.outputPath, language: 'ind', mode: 'force', outputPath: p('koreksi-paksa.pdf') }));
      assert.match(forced.warnings.join(' '), /Koreksi OCR manual/);
      assert.equal((await ocr.correctOcrText({ filePath: scan, corrections: [{ ...was, text: 'x' }] })).ok, false);
      assert.equal((await ocr.correctOcrText({ filePath: scan, corrections: [] })).ok, false);
    });

    await test('Hasil OCR yang disunting di Editor: kata baru menggantikan yang lama, koreksi dan OCR ulang tetap benar', async () => {
      const editor = require('../src/main/pdf-editor-engine');
      const { paragraphs } = must(await editor.extractEditableTextLines({ filePath: done.outputPath, pageIndex: 0 }));
      const para = paragraphs.find((x) => x.runs.some((r) => r.text.includes('mandor')));
      assert.deepEqual([para.scan, para.runs[0].fontFamily, para.runs[0].fontSize, para.runs[0].bold], [true, 'Arial', 16, false]);
      const edits = [{ type: 'text-edit', pageIndex: 0, paragraphId: para.id, runs: para.runs.map((r) => ({ ...r, text: r.text.replace('mandor', 'kepala') })) }];
      const edited = must(await editor.applyCanvasEdits({ filePath: done.outputPath, outputPath: p('sunting.pdf'), edits }));
      const text = textOf(edited.outputPath);
      assert.ok(text.includes('dengan jabatan kepala panen dan hasil') && !text.includes('mandor'), text);
      assertOnInk(edited.outputPath, 'kepala');
      assertOnInk(edited.outputPath, 'panen');

      const rec = await withPageAsync(edited.outputPath, 0, (page) => ocr.recognizePage(mupdf, page, { language: 'ind' }));
      const { xNorm, yNorm, wNorm, hNorm } = rec.lines.flatMap((l) => l.words).find((w) => w.text === 'Karyawan');
      const fixed = must(await ocr.correctOcrText({ filePath: edited.outputPath, corrections: [{ pageIndex: 0, xNorm, yNorm, wNorm, hNorm, text: 'Pegawai' }], outputPath: p('sunting-koreksi.pdf') }));
      assert.ok(textOf(fixed.outputPath).includes('Pegawai tersebut bekerja'), textOf(fixed.outputPath));

      const again = must(await ocr.runOcrPdf({ filePath: edited.outputPath, language: 'ind', mode: 'force', outputPath: p('sunting-ulang.pdf') }));
      const twice = textOf(again.outputPath);
      for (const word of ['kepala', 'jabatan', 'Karyawan', 'Pekanbaru']) assert.equal(count(twice, word), 1, `${word}: ${twice}`);
      assert.ok(Buffer.compare(grayOf(edited.outputPath).a, grayOf(again.outputPath).a) === 0, 'tampilannya tidak berubah');
    });

    await test('Kata meragukan dilaporkan terburuk dulu, dan kotaknya menunjuk kata yang bisa dikoreksi', async () => {
      const file = makePdf('ragu.pdf', [{ scan: [{ t: 'Nomor rekening 8811 O0l1I|5S dan xq7zvv~kj##w', y: 120, s: 9 }, { t: 'Baris kedua ini mudah dibaca', y: 160 }], tilt: 1 }]);
      const res = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputPath: p('ragu-ocr.pdf') }));
      assert.ok(res.lowConfidence.length > 0);
      const conf = res.lowConfidence.map((w) => w.confidence);
      assert.deepEqual(conf, [...conf].sort((x, y) => x - y));
      const fixed = must(await ocr.correctOcrText({ filePath: res.outputPath, corrections: [{ ...res.lowConfidence[0], text: 'DIPERBAIKI' }], outputPath: p('ragu-koreksi.pdf') }));
      assert.equal(count(textOf(fixed.outputPath), 'DIPERBAIKI'), 1);
      assert.equal(fixed.correctedCount, 1);
    });

    await test('Keluaran teks dan Word memuat hasil OCR sekaligus teks halaman yang dilewati', async () => {
      const file = makePdf('gabung.pdf', [{ text: [{ t: 'Paragraf asli halaman satu', y: 100 }] }, { scan: LETTER }]);
      const txt = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputType: 'txt', outputPath: p('gabung.txt') }));
      const body = fs.readFileSync(txt.outputPath, 'utf8');
      assert.ok(body.includes('Paragraf asli halaman satu') && body.includes('mandor panen'));
      const docx = must(await ocr.runOcrPdf({ filePath: file, language: 'ind', outputType: 'docx', outputPath: p('gabung.docx') }));
      const raw = (await require('mammoth').extractRawText({ path: docx.outputPath })).value;
      assert.ok(raw.includes('Paragraf asli halaman satu') && raw.includes('SURAT KETERANGAN KERJA') && raw.includes('Desember 2026'), raw);
      // Lapisan OCR yang sudah ada tidak boleh membuat teksnya ganda.
      const twice = must(await ocr.runOcrPdf({ filePath: done.outputPath, language: 'ind', mode: 'force', outputType: 'txt', outputPath: p('ulang.txt') }));
      assert.equal(count(fs.readFileSync(twice.outputPath, 'utf8'), 'KETERANGAN'), 1);
    });

    await test('OCR area terpilih di halaman berotasi', async () => {
      const file = makePdf('area.pdf', [{ scan: LETTER, rotate: 90 }]);
      const res = must(await ocr.ocrRegion({ filePath: file, pageIndex: 0, xNorm: 0.05, yNorm: 0.14, wNorm: 0.9, hNorm: 0.2 }));
      assert.ok(res.text.includes('SURAT KETERANGAN KERJA'), res.text);
      assert.ok(!res.text.includes('Pekanbaru'));
      assert.ok(res.confidence > 70);
      const empty = must(await ocr.ocrRegion({ filePath: file, pageIndex: 0, xNorm: 0.1, yNorm: 0.8, wNorm: 0.3, hNorm: 0.1 }));
      assert.deepEqual([empty.text, empty.confidence], ['', 0]);
      assert.equal((await ocr.ocrRegion({ filePath: file, pageIndex: 7 })).ok, false);
    });

    await test('File rusak: pesan jelas, tanpa berkas keluaran', async () => {
      fs.writeFileSync(p('bukan.pdf'), 'bukan pdf');
      for (const fn of ['inspectOcrPages', 'runOcrPdf', 'ocrRegion']) {
        const res = await ocr[fn]({ filePath: p('bukan.pdf'), outputPath: p('rusak-ocr.pdf') });
        assert.equal(res.ok, false);
        assert.equal(res.code, 'INVALID');
      }
      assert.equal(fs.existsSync(p('rusak-ocr.pdf')), false);
    });

    await test('Pekerja OCR dilepas setelah selesai; pengenalan berikutnya tetap jalan', async () => {
      const workers = () => process.getActiveResourcesInfo().filter((r) => r === 'MessagePort' || r === 'Worker').length;
      await withPageAsync(scan, 0, (page) => ocr.recognizePage(mupdf, page, { language: 'ind' }));
      await ocr.releaseOcrWorkers();
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(workers(), 0);
      const rec = await withPageAsync(scan, 0, (page) => ocr.recognizePage(mupdf, page, { language: 'eng', dpi: 200 }));
      assert.equal(rec.lines[0].text, 'SURAT KETERANGAN KERJA');
      assert.ok(Math.abs(rec.lines[0].yNorm + rec.lines[0].hNorm - 110 / 842) < 0.01);
      await ocr.releaseOcrWorkers();
    });
  } finally {
    await ocr.releaseOcrWorkers();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian lulus.\n`);

  async function withPageAsync(file, i, fn) {
    const doc = open(file);
    try {
      return await fn(doc.loadPage(i));
    } finally {
      doc.destroy();
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
