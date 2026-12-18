const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const production = require('../src/main/pdf-production-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-production-test-'));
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
  /** Kamus dari objek JS; '/Nama' menjadi nama PDF, Buffer menjadi string biner. */
  function make(doc, value) {
    if (typeof value === 'string') return value[0] === '/' ? doc.newName(value.slice(1)) : doc.newString(value);
    if (Buffer.isBuffer(value)) return doc.newByteString(value);
    if (Array.isArray(value)) {
      const arr = doc.newArray();
      value.forEach((v) => arr.push(make(doc, v)));
      return arr;
    }
    if (value && typeof value === 'object' && value.constructor === Object) {
      const dict = doc.newDictionary();
      for (const [k, v] of Object.entries(value)) dict.put(k, make(doc, v));
      return dict;
    }
    return value;
  }
  const stream = (doc, bytes, dict = {}) => doc.addStream(typeof bytes === 'string' ? bytes : Buffer.from(bytes), make(doc, dict));
  const image = (doc, width, height, space, bytes, extra = {}) =>
    stream(doc, bytes, { Type: '/XObject', Subtype: '/Image', Width: width, Height: height, BitsPerComponent: 8, ColorSpace: space, ...extra });

  /** `build(doc)` mengembalikan daftar halaman { raw, res, box, rotate, crop, set }. */
  function makePdf(name, build, { save = 'compress', inherit = false, after = null } = {}) {
    const doc = new mupdf.PDFDocument();
    for (const pg of build(doc)) {
      const obj = doc.addPage(pg.box || [0, 0, 400, 400], pg.rotate || 0, make(doc, pg.res || {}), pg.raw || '');
      for (const [k, v] of Object.entries(pg.set || {})) obj.put(k, make(doc, v));
      if (inherit) {
        const parent = doc.getTrailer().get('Root', 'Pages');
        ['Resources', 'MediaBox'].forEach((k) => {
          parent.put(k, obj.get(k));
          obj.delete(k);
        });
      }
      doc.insertPage(-1, obj);
    }
    after?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(save).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const helvetica = (doc) => ({ F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) });

  function withDoc(file, fn, password = '') {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    try {
      return fn(doc);
    } finally {
      doc.destroy();
    }
  }
  const textOf = (file, index = 0, password = '') => withDoc(file, (doc) => doc.loadPage(index).toStructuredText('preserve-whitespace').asText(), password);
  function shot(file, index = 0, { scale = 1, password = '' } = {}) {
    return withDoc(
      file,
      (doc) => {
        const pix = core.pagePixmap(mupdf, doc.loadPage(index), Matrix.scale(scale, scale), ColorSpace.DeviceRGB);
        const width = pix.getWidth();
        const px = Buffer.from(pix.getPixels());
        return { width, height: pix.getHeight(), at: (x, y) => [...px.subarray((Math.round(y) * width + Math.round(x)) * 3, (Math.round(y) * width + Math.round(x)) * 3 + 3)] };
      },
      password
    );
  }
  const near = (a, b, tolerance, label) => assert.ok(a.every((v, i) => Math.abs(v - b[i]) <= tolerance), `${label}: [${a}] seharusnya sekitar [${b}]`);
  const isGray = (c, label) => assert.ok(Math.max(...c) - Math.min(...c) <= 3, `${label} masih berwarna: [${c}]`);
  const contentOf = (doc, index = 0) => {
    const c = doc.findPage(index).get('Contents');
    const read = (s) => Buffer.from(s.readStream().asUint8Array()).toString('latin1');
    return c.isArray() ? Array.from({ length: c.length }, (_, i) => read(c.get(i))).join('\n') : read(c);
  };

  // ------------------------------------------------------------------
  // Konversi warna
  // ------------------------------------------------------------------
  const RED_PIXELS = Buffer.from(Array.from({ length: 16 }, () => [230, 20, 20]).flat());
  const colorful = makePdf('warna.pdf', (doc) => {
    const spot = make(doc, ['/Separation', '/Oranye#20Toko', '/DeviceCMYK', { FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0.6, 1, 0], N: 1 }]);
    const vertex = (x, y, c) => [0, x >> 8, x & 255, y >> 8, y & 255, ...c];
    const shade = (type, extra) => ({ ShadingType: type, ColorSpace: '/DeviceRGB', ...extra });
    const ramp = { FunctionType: 2, Domain: [0, 1], C0: [1, 0, 0], C1: [0, 0, 1], N: 1 };
    const form = stream(doc, '0 0 1 rg 0 0 40 40 re f', { Type: '/XObject', Subtype: '/Form', BBox: [0, 0, 40, 40] });
    return [
      {
        raw: [
          '% 1 0 0 rg komentar',
          'BT 1 0 0 rg /F1 20 Tf 20 360 Td (Teks \\(rg\\) merah) Tj ET',
          '0 g BT /F1 12 Tf 200 360 Td (Hitam) Tj ET',
          '/Cs1 cs 1 scn 20 300 40 40 re f',
          'q 1 0 0 1 80 300 cm /Fm Do Q',
          'q 40 0 0 40 140 300 cm /Im1 Do Q',
          'q 40 0 0 40 200 300 cm /Im2 Do Q',
          'q 40 0 0 40 260 300 cm /Im3 Do Q',
          'q 40 0 0 40 320 300 cm BI /W 2 /H 2 /BPC 8 /CS /RGB ID zAAzAAEI zAA EI Q',
          'q 20 240 100 40 re W n 1 0 0 1 20 240 cm /Sh2 sh Q',
          'q 140 240 40 40 re W n 1 0 0 1 140 240 cm /Sh4 sh Q',
          'q 200 240 40 40 re W n 40 0 0 40 200 240 cm /Sh1 sh Q',
          '/Pattern cs /P1 scn 260 240 40 40 re f',
          '/Cs2 cs 0 0.6 0 /P2 scn 320 240 40 40 re f',
          '3 w 0 0.6 0 RG 20 220 m 380 220 l S',
        ].join('\n'),
        res: {
          Font: helvetica(doc),
          ColorSpace: { Cs1: spot, Cs2: ['/Pattern', '/DeviceRGB'] },
          XObject: {
            Fm: form,
            Im1: image(doc, 4, 4, '/DeviceRGB', RED_PIXELS, { SMask: image(doc, 4, 4, '/DeviceGray', Buffer.from(Array.from({ length: 16 }, (_, i) => (i < 8 ? 255 : 0)))) }),
            Im2: image(doc, 2, 1, ['/Indexed', '/DeviceRGB', 1, Buffer.from([0, 0, 255, 255, 255, 0])], [0, 1]),
            Im3: image(doc, 2, 1, '/DeviceRGB', [230, 20, 20, 0, 0, 255], { Mask: [0, 10, 0, 10, 250, 255] }),
          },
          Shading: {
            Sh2: shade(2, { Coords: [0, 0, 100, 0], Function: ramp }),
            Sh4: stream(doc, [...vertex(0, 0, [255, 0, 0]), ...vertex(65535, 0, [255, 0, 0]), ...vertex(0, 65535, [0, 0, 255])], shade(4, { BitsPerCoordinate: 16, BitsPerComponent: 8, BitsPerFlag: 8, Decode: [0, 40, 0, 40, 0, 1, 0, 1, 0, 1] })),
            Sh1: shade(1, { Function: stream(doc, '{ 0 }', { FunctionType: 4, Domain: [0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1] }) }),
          },
          Pattern: {
            P1: stream(doc, '0 0 1 rg 0 0 10 10 re f', { PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }),
            P2: stream(doc, '0 0 10 10 re f', { PatternType: 1, PaintType: 2, TilingType: 1, BBox: [0, 0, 10, 10], XStep: 10, YStep: 10, Resources: {} }),
          },
        },
        set: {
          Annots: [
            { Type: '/Annot', Subtype: '/Link', Rect: [20, 350, 200, 380], A: { S: '/URI', URI: 'https://contoh.id/' } },
            { Type: '/Annot', Subtype: '/Square', Rect: [20, 20, 80, 80], C: [1, 0, 0], F: 4, AP: { N: stream(doc, '1 0 0 rg 0 0 60 60 re f', { Subtype: '/Form', BBox: [0, 0, 60, 60] }) } },
          ],
        },
      },
      { raw: '1 0 0 rg 10 10 100 100 re f BT /F1 12 Tf 20 200 Td (Halaman dua) Tj ET', res: { Font: helvetica(doc) } },
    ];
  });
  // Titik contoh (dari kiri atas) untuk tiap jenis isi.
  const SAMPLES = { spot: [40, 80], form: [100, 80], gambar: [160, 70], indexed: [210, 80], colorKey: [270, 80], inline: [340, 80], gradasi: [30, 140], mesh: [145, 155], fungsi: [220, 140], pola: [265, 140], polaTanpaWarna: [325, 140], garis: [200, 180], komentar: [50, 350] };

  await test('Grayscale: semua isi menjadi abu-abu, teks tetap teks, tautan dan komentar tetap ada', async () => {
    const before = shot(colorful);
    const res = await production.convertColorSpace({ filePath: colorful, mode: 'grayscale', outputPath: p('abu.pdf') });
    assert.equal(res.ok, true, res.error);
    const after = shot(p('abu.pdf'));
    for (const [label, [x, y]] of Object.entries(SAMPLES)) {
      if (label !== 'fungsi') assert.ok(Math.max(...before.at(x, y)) - Math.min(...before.at(x, y)) > 20, `${label} pada bahan uji harus berwarna: ${before.at(x, y)}`);
      isGray(after.at(x, y), label);
      assert.ok(Math.max(...after.at(x, y)) < 245, `${label} hilang: ${after.at(x, y)}`);
    }
    assert.equal(after.at(160, 95)[0], 255, 'bagian transparan gambar harus tetap transparan');
    assert.equal(after.at(290, 80)[0], 255, 'mask berbasis warna harus tetap berlaku');
    assert.match(textOf(p('abu.pdf')), /Teks \(rg\) merah/);
    withDoc(p('abu.pdf'), (doc) => {
      assert.equal(doc.findPage(0).get('Annots').length, 2);
      assert.equal(doc.loadPage(0).getLinks()[0].getURI(), 'https://contoh.id/');
      assert.match(contentOf(doc), /Tf 20 360 Td/);
      assert.doesNotMatch(contentOf(doc).replace(/%.*/g, '').replace(/\(.*?\) Tj/g, ''), /\brg\b|\bRG\b/);
    });
  });

  await test('CMYK: warna spot dipertahankan, hitam hanya tinta K, tampilan tidak bergeser jauh', async () => {
    const res = await production.convertColorSpace({ filePath: colorful, mode: 'cmyk', outputPath: p('cmyk.pdf') });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.keptSpotColors.length, 1);
    assert.equal(res.colorManaged, false);
    const [before, after] = [shot(colorful), shot(p('cmyk.pdf'))];
    near(after.at(...SAMPLES.spot), before.at(...SAMPLES.spot), 4, 'spot');
    near(after.at(...SAMPLES.gambar), before.at(...SAMPLES.gambar), 45, 'gambar');
    assert.deepEqual(after.at(390, 10), [255, 255, 255]);
    withDoc(p('cmyk.pdf'), (doc) => {
      const page = doc.findPage(0);
      assert.equal(page.get('Resources', 'ColorSpace', 'Cs1').get(0).asName(), 'Separation');
      assert.equal(page.get('Resources', 'XObject', 'Im1', 'ColorSpace').asName(), 'DeviceCMYK');
      assert.ok(page.get('Resources', 'XObject', 'Im1', 'SMask').isStream());
      assert.equal(page.get('Resources', 'Shading', 'Sh2', 'ColorSpace').asName(), 'DeviceCMYK');
    });
    const black = makePdf('hitam.pdf', (doc) => [{ raw: '0 0 0 rg BT /F1 20 Tf 20 360 Td (Hitam) Tj ET', res: { Font: helvetica(doc) } }]);
    assert.equal((await production.convertColorSpace({ filePath: black, mode: 'cmyk', outputPath: p('k.pdf') })).ok, true);
    withDoc(p('k.pdf'), (doc) => assert.match(contentOf(doc), /0 0 0 1 k/));
  });

  await test('Rentang halaman: halaman lain tidak ikut berubah; pratinjau tidak menulis file', async () => {
    const before = fs.readdirSync(tmp).length;
    const preview = await production.convertColorSpace({ filePath: colorful, mode: 'grayscale', previewOnly: true, previewPageIndex: 1, previewMaxEdge: 300 });
    assert.equal(preview.ok, true, preview.error);
    assert.equal(preview.previewPageIndex, 1);
    assert.match(preview.previewDataUrl, /^data:image\/png;base64,/);
    assert.equal(fs.readdirSync(tmp).length, before);
    const res = await production.convertColorSpace({ filePath: colorful, mode: 'grayscale', pageRange: '2', outputPath: p('abu2.pdf') });
    assert.equal(res.convertedPages, 1);
    near(shot(p('abu2.pdf'), 0).at(...SAMPLES.form), [0, 0, 255], 2, 'halaman 1');
    isGray(shot(p('abu2.pdf'), 1).at(50, 350), 'halaman 2');
  });

  await test('Konversi warna: enkripsi bertahan, Resources warisan terbaca, opsi dan file salah ditolak', async () => {
    const locked = makePdf('terkunci.pdf', (doc) => [{ raw: '/Cs cs 1 0 0 scn 10 10 100 100 re f', res: { ColorSpace: { Cs: '/DeviceRGB' } } }], { inherit: true, save: 'encrypt=aes-256,user-password=buka,owner-password=pemilik' });
    assert.equal((await production.convertColorSpace({ filePath: locked, mode: 'grayscale' })).code, 'PASSWORD_REQUIRED');
    const res = await production.convertColorSpace({ filePath: locked, password: 'buka', mode: 'grayscale', outputPath: p('terkunci-abu.pdf') });
    assert.equal(res.ok, true, res.error);
    withDoc(p('terkunci-abu.pdf'), (doc) => assert.ok(core.isEncrypted(doc)), 'buka');
    isGray(shot(p('terkunci-abu.pdf'), 0, { password: 'buka' }).at(50, 350), 'isi');
    assert.equal((await production.convertColorSpace({ filePath: colorful, mode: 'sepia' })).code, 'INVALID_OPTION');
    fs.writeFileSync(p('rusak.pdf'), 'bukan pdf');
    const broken = await production.convertColorSpace({ filePath: p('rusak.pdf'), mode: 'cmyk' });
    assert.equal(broken.ok, false);
    assert.match(broken.error, /PDF/);
  });

  // ------------------------------------------------------------------
  // Huruf
  // ------------------------------------------------------------------
  const fontsDoc = makePdf('huruf.pdf', (doc) => {
    const simple = (name) => {
      const ref = doc.addSimpleFont(new mupdf.Font(name), 'Latin');
      if (/Symbol|Zapf/.test(name)) ref.delete('Encoding');
      return ref;
    };
    const wide = doc.addObject(make(doc, { Type: '/Font', Subtype: '/TrueType', BaseFont: '/FontTakDikenal-Bold', FirstChar: 65, LastChar: 67, Widths: [900, 900, 900], Encoding: '/WinAnsiEncoding' }));
    return [
      {
        raw: 'BT /F0 18 Tf 20 360 Td (Laporan caf\\351 \\200 10) Tj 0 -40 Td /F3 18 Tf (abg) Tj 0 -40 Td /F4 18 Tf (4l) Tj 0 -40 Td /U 18 Tf (ABC) Tj 0 -40 Td /J 18 Tf <4e2d6587> Tj ET',
        res: { Font: { F0: simple('Helvetica'), F3: simple('Symbol'), F4: simple('ZapfDingbats'), U: wide, J: doc.addCJKFont(new mupdf.Font('zh-Hans'), 'Adobe-GB1') } },
      },
    ];
  });

  await test('Tanam huruf: semua huruf tertanam, posisi dan teks tidak berubah', async () => {
    const res = await production.embedMissingFonts({ filePath: fontsDoc, outputPath: p('huruf2.pdf') });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.embedded.length, 5);
    assert.deepEqual(res.missing, []);
    assert.equal(res.embedded.find((f) => f.name === 'Helvetica').replacement, 'ArialMT');
    assert.ok(res.outputSize < 400000, 'huruf harus disimpan sebagian saja (subset)');
    const { facts } = await production.runPreflightAudit({ filePath: p('huruf2.pdf') });
    assert.ok(facts.fonts.every((f) => f.embedded), JSON.stringify(facts.fonts));
    const text = textOf(p('huruf2.pdf'));
    ['Laporan café € 10', 'αβγ', '✔●', 'ABC', '中文'].forEach((t) => assert.ok(text.includes(t), `"${t}" hilang: ${text}`));
    const letters = (file) =>
      withDoc(file, (doc) => {
        const list = [];
        doc.loadPage(0).toStructuredText().walk({ onChar: (c, origin) => list.push([c, origin[0]]) });
        return list.filter(([c]) => /[A-FH-Za-z0-9]/.test(c)); // MuPDF membaca dingbat "l" yang belum tertanam sebagai "G"
      });
    const after = letters(p('huruf2.pdf'));
    letters(fontsDoc).forEach(([c, x], i) => assert.ok(after[i][0] === c && Math.abs(after[i][1] - x) <= 0.2, `${c} bergeser: ${x} → ${after[i]}`));
    const again = await production.embedMissingFonts({ filePath: p('huruf2.pdf'), outputPath: p('huruf3.pdf') });
    assert.equal(again.unchanged, true);
  });

  // ------------------------------------------------------------------
  // PDF/A
  // ------------------------------------------------------------------
  const messy = makePdf(
    'campur.pdf',
    (doc) => [
      {
        raw: '0 1 1 0 k 20 300 80 80 re f /Gs gs 0 0 1 rg 60 260 80 80 re f BT 0 g /F1 16 Tf 20 200 Td (Arsip penting) Tj ET q 40 0 0 40 300 300 cm /Im Do Q',
        res: {
          Font: helvetica(doc),
          ExtGState: { Gs: { ca: 0.5, TR: '/Identity' } },
          XObject: { Im: image(doc, 1, 1, '/DeviceRGB', [0, 160, 0], { Interpolate: true }) },
        },
        set: {
          AA: { O: { S: '/JavaScript', JS: 'app.alert(1)' } },
          Annots: [
            { Type: '/Annot', Subtype: '/Link', Rect: [20, 190, 200, 220], A: { S: '/URI', URI: 'https://contoh.id/' } },
            { Type: '/Annot', Subtype: '/Link', Rect: [20, 100, 60, 120], A: { S: '/Launch', F: 'calc.exe' } },
            { Type: '/Annot', Subtype: '/Square', Rect: [200, 20, 260, 80], F: 2, AP: { N: stream(doc, '1 0 0 rg 0 0 60 60 re f', { Subtype: '/Form', BBox: [0, 0, 60, 60] }) } },
            { Type: '/Annot', Subtype: '/Square', Rect: [20, 20, 80, 80], C: [1, 0, 0], CA: 0.5, AP: { N: stream(doc, '/G gs 1 0 0 rg 0 0 60 60 re f', { Subtype: '/Form', BBox: [0, 0, 60, 60], Resources: { ExtGState: { G: { ca: 0.5 } } } }) } },
          ],
        },
      },
      { raw: 'BT /F1 16 Tf 20 200 Td (Halaman vektor) Tj ET', res: { Font: helvetica(doc) } },
    ],
    {
      after: (doc) => {
        const root = doc.getTrailer().get('Root');
        root.put('OpenAction', make(doc, { S: '/JavaScript', JS: 'app.alert(2)' }));
        const names = doc.newDictionary();
        const files = doc.newDictionary();
        files.put('Names', [doc.newString('data.csv'), core.createFileSpec(doc, { name: 'data.csv', bytes: Buffer.from('a,b') })]);
        names.put('EmbeddedFiles', files);
        root.put('Names', names);
        doc.setMetaData('info:Title', 'Arsip & <uji>');
        doc.setMetaData('info:Author', 'Tim Arsip');
      },
      save: 'encrypt=aes-256,user-password=buka,owner-password=pemilik',
    }
  );

  await test('PDF/A-2b: hasil lolos pemeriksaan ulang, isi terlarang dilepas, tampilan dan tautan bertahan', async () => {
    const before = await production.validatePdfA({ filePath: messy, password: 'buka' });
    assert.equal(before.ok, true, before.error);
    assert.equal(before.compliant, false);
    assert.equal(before.declared, null);
    assert.ok(before.checked.length > 5);
    const rules = new Set(before.violations.map((v) => v.rule));
    ['encryption', 'metadata', 'color-device', 'font-embedded', 'image', 'graphics-state', 'action', 'annotation-flags', 'attachment'].forEach((r) => assert.ok(rules.has(r), `${r} tidak terdeteksi: ${[...rules]}`));

    const res = await production.convertToPdfA({ filePath: messy, password: 'buka', conformance: '2b', outputPath: p('a2b.pdf') });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.compliant, true, JSON.stringify(res.violations));
    assert.equal(res.standard, 'PDF/A-2b');
    const told = res.changes.join(' ');
    [/Password/, /JavaScript/, /Lampiran dihapus: data\.csv/, /CMYK/, /ArialMT/, /tersembunyi/].forEach((re) => assert.match(told, re));
    const check = await production.validatePdfA({ filePath: p('a2b.pdf') });
    assert.equal(check.declared, '2b');
    assert.equal(check.compliant, true, JSON.stringify(check.violations));
    assert.match(textOf(p('a2b.pdf')), /Arsip penting/);
    const [old, now] = [shot(messy, 0, { password: 'buka' }), shot(p('a2b.pdf'))];
    for (const [x, y] of [[30, 50], [90, 90], [120, 120], [320, 80], [50, 350], [390, 390]]) near(now.at(x, y), old.at(x, y), 25, `titik ${x},${y}`);
    withDoc(p('a2b.pdf'), (doc) => {
      assert.equal(doc.loadPage(0).getLinks().length, 1);
      assert.equal(doc.getMetaData('info:Title'), 'Arsip & <uji>');
      const profile = Buffer.from(core.getCatalog(doc).get('OutputIntents', 0, 'DestOutputProfile').readStream().asUint8Array());
      const pix = new mupdf.Pixmap(new mupdf.ColorSpace(profile, 'uji'), [0, 0, 1, 1], false);
      pix.getPixels().set([200, 100, 50]);
      near([...pix.convertToColorSpace(ColorSpace.DeviceRGB).getPixels().slice(0, 3)], [200, 100, 50], 2, 'profil sRGB');
    });
  });

  await test('PDF/A-1b: transparansi diratakan dan teksnya tetap bisa dicari; 3b mempertahankan lampiran; 2u lengkap', async () => {
    const one = await production.convertToPdfA({ filePath: messy, password: 'buka', conformance: '1b', outputPath: p('a1b.pdf') });
    assert.equal(one.compliant, true, one.error || JSON.stringify(one.violations));
    assert.match(one.changes.join(' '), /diratakan menjadi gambar/);
    assert.match(textOf(p('a1b.pdf')), /Arsip penting/);
    const [old, now] = [shot(messy, 0, { password: 'buka' }), shot(p('a1b.pdf'))];
    for (const [x, y] of [[30, 50], [90, 90], [120, 120], [50, 350]]) near(now.at(x, y), old.at(x, y), 25, `titik ${x},${y}`);
    withDoc(p('a1b.pdf'), (doc) => assert.match(contentOf(doc, 1), /\(Halaman vektor\) Tj/));
    const three = await production.convertToPdfA({ filePath: messy, password: 'buka', conformance: '3b', outputPath: p('a3b.pdf') });
    assert.equal(three.compliant, true, JSON.stringify(three.violations));
    withDoc(p('a3b.pdf'), (doc) => assert.equal(Object.keys(doc.getEmbeddedFiles()).length, 1));
    const two = await production.convertToPdfA({ filePath: fontsDoc, conformance: '2u', outputPath: p('a2u.pdf') });
    assert.equal(two.compliant, true, JSON.stringify(two.violations));
    assert.equal((await production.validatePdfA({ filePath: p('a2u.pdf') })).conformance, '2u');
  });

  await test('PDF/A: tidak mengaku patuh bila masih ada pelanggaran; tingkat tak didukung dan layer tersembunyi ditolak', async () => {
    const lost = makePdf('tanpa-peta.pdf', (doc) => {
      const descriptor = { Type: '/FontDescriptor', FontName: '/HurufHilang', Flags: 4, FontBBox: [0, 0, 1000, 1000], ItalicAngle: 0, Ascent: 800, Descent: -200, StemV: 80 };
      const inner = { Type: '/Font', Subtype: '/CIDFontType2', BaseFont: '/HurufHilang', CIDSystemInfo: { Registry: 'Adobe', Ordering: 'Identity', Supplement: 0 }, FontDescriptor: descriptor };
      const font = doc.addObject(make(doc, { Type: '/Font', Subtype: '/Type0', BaseFont: '/HurufHilang', Encoding: '/Identity-H', DescendantFonts: [inner] }));
      return [{ raw: 'BT /F1 16 Tf 20 200 Td <00410042> Tj ET', res: { Font: { F1: font } } }];
    });
    const res = await production.convertToPdfA({ filePath: lost, outputPath: p('gagal.pdf') });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.compliant, false);
    assert.equal(res.standard, null);
    assert.match(res.violations.map((v) => v.message).join(), /HurufHilang/);
    assert.match(res.warnings.join(), /BELUM memenuhi/);
    assert.equal((await production.validatePdfA({ filePath: p('gagal.pdf') })).declared, null);
    assert.match((await production.embedMissingFonts({ filePath: lost, outputPath: p('gagal2.pdf') })).missing[0].reason, /tidak terpasang/);
    assert.equal((await production.convertToPdfA({ filePath: lost, conformance: '2a' })).code, 'INVALID_OPTION');

    const layered = makePdf('layer.pdf', () => [{ raw: '0 g 1 1 5 5 re f' }], {
      after: (doc) => {
        const ocg = doc.addObject(make(doc, { Type: '/OCG', Name: 'Rahasia' }));
        doc.getTrailer().get('Root').put('OCProperties', make(doc, { OCGs: [ocg], D: { OFF: [ocg], Order: [] } }));
      },
    });
    assert.equal((await production.convertToPdfA({ filePath: layered, conformance: '1b' })).code, 'LAYERS');
    const two = await production.convertToPdfA({ filePath: layered, outputPath: p('layer2b.pdf') });
    assert.equal(two.compliant, true, JSON.stringify(two.violations));
    withDoc(p('layer2b.pdf'), (doc) => assert.equal(doc.isLayerVisible(0), false));
    fs.writeFileSync(p('rusak2.pdf'), 'bukan PDF');
    for (const fn of ['convertToPdfA', 'validatePdfA', 'embedMissingFonts', 'runPreflightAudit', 'exportPreflightReport', 'addPrinterMarks']) {
      const bad = await production[fn]({ filePath: p('rusak2.pdf') });
      assert.equal(bad.ok, false, fn);
      assert.match(bad.error, /bukan dokumen PDF/);
    }
  });

  // ------------------------------------------------------------------
  // Preflight
  // ------------------------------------------------------------------
  await test('Preflight: OpenAction biasa bukan JavaScript, Resources warisan terbaca, dpi dihitung dari ukuran tampil', async () => {
    const plain = makePdf('periksa.pdf', (doc) => [{ raw: 'BT /F1 12 Tf 20 200 Td (Uji) Tj ET q 200 0 0 200 20 20 cm /Im Do Q 0.1 w 1 0 0 RG 0 0 m 50 50 l S', res: { Font: helvetica(doc), XObject: { Im: image(doc, 8, 8, '/DeviceCMYK', Buffer.alloc(256, 40)) } }, box: [0, 0, 595.28, 841.89] }], {
      inherit: true,
      after: (doc) => doc.getTrailer().get('Root').put('OpenAction', make(doc, [doc.findPage(0), '/Fit'])),
    });
    const res = await production.runPreflightAudit({ filePath: plain });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.checks.length, 6);
    assert.equal(res.hasJavaScript, false, 'OpenAction ke halaman bukan JavaScript');
    assert.equal(res.unembeddedFontCount, 1, 'huruf di Resources warisan harus terhitung');
    assert.equal(res.lowDpiImages, 1);
    assert.equal(res.facts.images.lowestDpi, 3);
    assert.equal(res.facts.pageSizes[0].label, 'A4 tegak (210×297 mm)');
    ['DeviceGray', 'DeviceRGB', 'DeviceCMYK'].forEach((c) => assert.ok(res.colorSpaces.includes(c), `${c} tidak terdeteksi`));
    const rules = res.issues.map((i) => i.rule);
    ['font-embedded', 'image-resolution', 'hairline', 'color-rgb', 'trim-box'].forEach((r) => assert.ok(rules.includes(r), `${r}: ${rules}`));
    assert.deepEqual(res.issues.find((i) => i.rule === 'hairline').pages, [1]);
    const script = await production.runPreflightAudit({ filePath: messy, password: 'buka' });
    assert.equal(script.hasJavaScript, true);
    assert.equal(script.isEncrypted, true);
    ['javascript', 'launch', 'encryption', 'transparency', 'hidden-annotation'].forEach((r) => assert.ok(script.issues.some((i) => i.rule === r), r));
    for (const format of ['html', 'txt']) {
      const out = await production.exportPreflightReport({ filePath: plain, format });
      assert.equal(out.ok, true, out.error);
      const text = fs.readFileSync(out.outputPath, 'utf8');
      assert.match(text, /Helvetica/);
      assert.match(text, /Garis terlalu tipis/);
    }
  });

  await test('Pola arsir: yang diwarisi sel, form, dan huruf gambar tidak dianggap hilang; yang memang tidak ada tetap dilaporkan', async () => {
    const build = (doc, paint, cell) => ({
      Pattern: { Arsir: stream(doc, cell, { Type: '/Pattern', PatternType: 1, PaintType: paint, TilingType: 1, BBox: [0, 0, 16, 16], XStep: 16, YStep: 16, Resources: {} }) },
      ColorSpace: { PC: ['/Pattern', '/DeviceRGB'], PK: ['/Pattern', '/DeviceCMYK'] },
      XObject: { Fm: stream(doc, '50 50 300 300 re f', { Type: '/XObject', Subtype: '/Form', BBox: [0, 0, 400, 400], Resources: {} }) },
      Font: {
        T3: doc.addObject(
          make(doc, {
            Type: '/Font',
            Subtype: '/Type3',
            FontBBox: [0, 0, 1000, 1000],
            FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
            FirstChar: 97,
            LastChar: 97,
            Widths: [1000],
            Encoding: { Type: '/Encoding', Differences: [97, '/kotak'] },
            CharProcs: { kotak: stream(doc, '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
            Resources: {},
          })
        ),
      },
    });
    const box = '50 50 300 300 re f';
    const cell = '0 0 8 8 re B';
    const missing = (audit) => audit.issues.filter((i) => i.rule === 'missing-resource').map((i) => i.message);
    for (const [name, raw, paint, content] of [
      ['sel tanpa warna', `/PC cs 0 0.5 0.2 /Arsir scn ${box}`, 2, cell],
      ['garis dari sel tanpa warna', '/PC CS 0 0.5 0.2 /Arsir SCN 100 w 100 100 200 200 re S', 2, cell],
      ['sel berwarna yang tidak menyebut warnanya', `/Pattern cs /Arsir scn ${box}`, 1, cell],
      ['form mewarisi pola halaman', '/Pattern cs /Arsir scn /Fm Do', 1, `1 0 0 rg ${cell}`],
      ['huruf gambar mewarisi pola halaman', '/PC cs 0 0.5 0.2 /Arsir scn BT /T3 300 Tf 50 50 Td (a) Tj ET', 2, cell],
    ]) {
      const file = makePdf('pola.pdf', (doc) => [{ raw, res: build(doc, paint, content) }]);
      const drawn = shot(file).at(100, 300);
      assert.ok(Math.min(...drawn) < 100, `${name}: polanya harus tergambar, bukan [${drawn}]`);
      assert.deepEqual(missing(await production.runPreflightAudit({ filePath: file })), [], name);
      const archive = await production.convertToPdfA({ filePath: file, outputPath: p('pola-a.pdf') });
      assert.equal(archive.compliant, true, `${name}: ${archive.error || JSON.stringify(archive.violations)}`);
      near(shot(p('pola-a.pdf')).at(100, 300), drawn, 12, name);
    }

    const gone = makePdf('pola-hilang.pdf', (doc) => [{ raw: `/Pattern cs /Hilang scn ${box}`, res: build(doc, 1, cell) }]);
    const reasons = missing(await production.runPreflightAudit({ filePath: gone }));
    assert.equal(reasons.length, 1);
    assert.match(reasons[0], /Hilang/);
    assert.equal((await production.convertToPdfA({ filePath: gone, outputPath: p('pola-hilang-a.pdf') })).compliant, false);

    const inks = makePdf('pola-cmyk.pdf', (doc) => [{ raw: `/PC cs 0 0.5 0.2 /Arsir scn ${box} /PK cs 0 1 0 0 /Arsir scn ${box}`, res: build(doc, 2, cell) }]);
    const { colorSpaces } = await production.runPreflightAudit({ filePath: inks });
    ['DeviceRGB', 'DeviceCMYK'].forEach((c) => assert.ok(colorSpaces.includes(c), `${c} pada pola yang sama tidak terdeteksi: ${colorSpaces}`));
  });

  // ------------------------------------------------------------------
  // Tanda cetak
  // ------------------------------------------------------------------
  await test('Tanda cetak: lembar membesar, isi dan tautan tetap di tempatnya, juga di halaman berotasi dan CropBox bergeser', async () => {
    const link = { Type: '/Annot', Subtype: '/Link', Rect: [50, 60, 90, 80], A: { S: '/URI', URI: 'https://contoh.id/' } };
    const page = { raw: '1 0 0 rg 50 60 40 20 re f 0 0 1 rg 0 0 400 20 re f', box: [0, 0, 400, 300], set: { Annots: [link] } };
    const source = makePdf('cetak.pdf', () => [page, { ...page, rotate: 90 }, { ...page, set: { ...page.set, CropBox: [40, 40, 340, 240] } }]);
    const res = await production.addPrinterMarks({ filePath: source, colorBars: true, bleedMarks: true, outputPath: p('tanda.pdf') });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.markedPages, 3);
    assert.match(res.warnings.join(), /bleed/);
    const margin = 8.5 + 3 + 18 + 4;
    for (let i = 0; i < 3; i++) {
      const [old, now] = [shot(source, i), shot(p('tanda.pdf'), i)];
      assert.ok(Math.abs(now.width - old.width - 2 * margin) <= 2 && Math.abs(now.height - old.height - 2 * margin) <= 2, `ukuran lembar halaman ${i + 1}`);
      const boundsOf = (file) =>
        withDoc(file, (doc) => {
          const pg = doc.loadPage(i);
          const [b, r] = [pg.getBounds(), pg.getLinks()[0].getBounds()];
          return [r[0] - b[0], r[1] - b[1], r[2] - b[0], r[3] - b[1]];
        });
      const [a, b] = [boundsOf(source), boundsOf(p('tanda.pdf'))];
      a.forEach((v, k) => assert.ok(Math.abs(b[k] - v - margin) < 0.1, `tautan halaman ${i + 1} bergeser: ${a} → ${b}`));
      near(now.at((b[0] + b[2]) / 2, (b[1] + b[3]) / 2), [255, 0, 0], 3, `isi halaman ${i + 1}`);
      // Garis potong sudut kiri atas ada di luar area potong; warnanya terbaca pada skala besar.
      const big = shot(p('tanda.pdf'), i, { scale: 4 });
      const mark = Math.min(...[-1, 0, 1].map((d) => big.at(margin * 4 + d, 10 * 4)[0]));
      assert.ok(mark < 140, `garis potong halaman ${i + 1} tidak ada: ${mark}`);
      withDoc(p('tanda.pdf'), (doc) => {
        const box = (k) => JSON.parse(doc.findPage(i).get(k).toString(true).replace(/ /g, ','));
        assert.deepEqual(box('TrimBox'), i === 2 ? [40, 40, 340, 240] : [0, 0, 400, 300]);
        assert.ok(Math.abs(box('TrimBox')[0] - box('BleedBox')[0] - 8.5) < 0.01);
        assert.ok(Math.abs(box('TrimBox')[0] - box('MediaBox')[0] - margin) < 0.01);
      });
    }
    assert.match(textOf(p('tanda.pdf')), /cetak\.pdf {2}\| {2}Halaman 1 dari 3/);
    const preview = await production.addPrinterMarks({ filePath: source, previewOnly: true, previewPageIndex: 1 });
    assert.match(preview.previewDataUrl, /^data:image\/png/);
    // Ukuran lembar yang dijanjikan pratinjau sama dengan hasil sebenarnya, dan halaman berotasi ikut ditukar sisinya.
    assert.deepEqual(preview.sheets.map((s) => s.pageIndex), [0, 1, 2]);
    preview.sheets.forEach(({ pageIndex, width, height }) => {
      const b = withDoc(p('tanda.pdf'), (doc) => doc.loadPage(pageIndex).getBounds());
      near([width, height], [b[2] - b[0], b[3] - b[1]], 0.1, `lembar halaman ${pageIndex + 1}`);
    });
    assert.equal((await production.addPrinterMarks({ filePath: source, cropMarks: false, registration: false, pageInfo: false })).code, 'INVALID_OPTION');
  });

  // ------------------------------------------------------------------
  // Dokumen bertanda tangan & formulir
  // ------------------------------------------------------------------
  await test('Dokumen bertanda tangan: byte yang ditandatangani tidak diubah; PDF/A memberi tahu tanda tangan gugur', async () => {
    const signed = makePdf('ttd.pdf', (doc) => [{ raw: '1 0 0 rg 20 20 50 50 re f BT /F1 12 Tf 20 200 Td (Kontrak) Tj ET', res: { Font: helvetica(doc) } }], {
      after: (doc) => {
        const value = doc.addObject(make(doc, { Type: '/Sig', Filter: '/Adobe.PPKLite', ByteRange: [0, 1, 2, 3], Contents: Buffer.from('00', 'hex') }));
        const field = doc.addObject(make(doc, { Type: '/Annot', Subtype: '/Widget', FT: '/Sig', T: 'ttd', V: value, F: 132, Rect: [0, 0, 0, 0] }));
        doc.findPage(0).put('Annots', [field]);
        doc.getTrailer().get('Root').put('AcroForm', make(doc, { Fields: [field], SigFlags: 3 }));
      },
    });
    const original = fs.readFileSync(signed);
    for (const [fn, extra] of [['convertColorSpace', { mode: 'grayscale' }], ['embedMissingFonts', {}], ['addPrinterMarks', {}]]) {
      const out = p(`ttd-${fn}.pdf`);
      const res = await production[fn]({ filePath: signed, outputPath: out, ...extra });
      assert.equal(res.ok, true, res.error);
      assert.ok(fs.readFileSync(out).subarray(0, original.length).equals(original), `${fn} mengubah byte lama`);
      assert.ok(res.warnings.includes(core.SIGNED_KEPT_WARNING), fn);
      assert.match(textOf(out), /Kontrak/);
    }
    isGray(shot(p('ttd-convertColorSpace.pdf')).at(40, 350), 'isi dokumen bertanda tangan');
    const archive = await production.convertToPdfA({ filePath: signed, outputPath: p('ttd-a.pdf') });
    assert.equal(archive.compliant, true, archive.error || JSON.stringify(archive.violations));
    assert.ok(archive.warnings.includes(core.SIGNED_BROKEN_WARNING));
  });

  await test('Formulir: huruf isian ditanam lengkap sehingga bisa diketik ulang; PDF/A meratakan kolomnya', async () => {
    const form = makePdf('formulir.pdf', () => [{ raw: '' }], {
      after: (doc) => {
        const { F1 } = helvetica(doc);
        const look = stream(doc, '/Tx BMC q BT /Helv 12 Tf 0 g 2 5 Td (Budi) Tj ET Q EMC', { Subtype: '/Form', BBox: [0, 0, 200, 20], Resources: { Font: { Helv: F1 } } });
        const field = doc.addObject(make(doc, { Type: '/Annot', Subtype: '/Widget', FT: '/Tx', T: 'nama', V: 'Budi', F: 4, Rect: [60, 160, 260, 180], DA: Buffer.from('/Helv 12 Tf 0 0 1 rg'), AP: { N: look } }));
        doc.findPage(0).put('Annots', [field]);
        doc.getTrailer().get('Root').put('AcroForm', make(doc, { Fields: [field], DA: Buffer.from('/Helv 0 Tf 0 g'), DR: { Font: { Helv: F1 } } }));
      },
    });
    assert.equal((await production.embedMissingFonts({ filePath: form, outputPath: p('formulir2.pdf') })).embedded.length, 1);
    withDoc(p('formulir2.pdf'), (doc) => {
      const font = core.getCatalog(doc).get('AcroForm', 'DR', 'Font', 'Helv');
      assert.equal(font.get('Encoding').asName(), 'WinAnsiEncoding');
      assert.ok(font.get('Widths', 'Z'.charCodeAt(0) - font.get('FirstChar').asNumber()).asNumber() > 500, 'huruf yang belum dipakai ikut tersedia');
    });
    assert.equal((await production.convertColorSpace({ filePath: form, mode: 'grayscale', outputPath: p('formulir3.pdf') })).ok, true);
    withDoc(p('formulir3.pdf'), (doc) => assert.match(doc.loadPage(0).getWidgets()[0].getObject().get('DA').asString(), / g$/));
    const archive = await production.convertToPdfA({ filePath: form, outputPath: p('formulir4.pdf') });
    assert.equal(archive.compliant, true, archive.error || JSON.stringify(archive.violations));
    assert.match(archive.changes.join(), /kolom formulir diratakan/);
    assert.match(textOf(p('formulir4.pdf')), /Budi/);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} uji produksi lulus.`);
  if (passed !== total) process.exitCode = 1;
}

runTests();
