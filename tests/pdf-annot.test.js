const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const session = require('../src/main/pdf-session-engine');
const model = require('../src/main/pdf-annot-model');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-annot-test-'));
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
      if (err?.cause) console.error('  sebab:', err.cause);
      process.exitCode = 1;
    }
  }

  // ---- alat bantu ----
  /** Objek PDF dari nilai JS: '/Nama' menjadi name, teks lain menjadi string. */
  function obj(doc, v) {
    if (v instanceof mupdf.PDFObject) return v;
    if (typeof v === 'string') return v.startsWith('/') ? doc.newName(v.slice(1)) : doc.newString(v);
    if (Array.isArray(v)) {
      const a = doc.newArray();
      v.forEach((x) => a.push(obj(doc, x)));
      return a;
    }
    if (v && typeof v === 'object') {
      const d = doc.newDictionary();
      for (const [k, x] of Object.entries(v)) d.put(k, obj(doc, x));
      return d;
    }
    return Number.isInteger(v) ? doc.newInteger(v) : doc.newReal(v);
  }
  function makePdf(name, pages = [{}], after = null, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    for (const pg of pages) {
      const page = doc.addPage(pg.box || [0, 0, 595, 842], pg.rotate || 0, obj(doc, { Font: { F1: font } }), pg.ops || '');
      if (pg.crop) page.put('CropBox', pg.crop);
      if (pg.unit) page.put('UserUnit', pg.unit);
      doc.insertPage(-1, page);
    }
    after?.(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const annots = (doc, list, page = 0) => {
    const refs = list.map((a) => doc.addObject(obj(doc, { Type: '/Annot', F: 4, ...a })));
    doc.findPage(page).put('Annots', obj(doc, refs));
    return refs;
  };
  const form = (doc, ops, bbox) => doc.addStream(ops, obj(doc, { Type: '/XObject', Subtype: '/Form', BBox: bbox }));
  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  async function open(file, password = '') {
    const info = ok(await session.sessionOpen({ filePath: file, password }));
    const { sessionId } = info;
    const s = {
      id: sessionId,
      info,
      act: (...actions) => session.sessionAnnotate({ sessionId, actions }),
      create: async (spec) => ok(await s.act({ action: 'create', spec: { pageIndex: 0, author: 'Budi', ...spec } })).ids[0],
      update: async (id, patch, pageIndex = 0) => ok(await s.act({ action: 'update', pageIndex, id, patch })),
      remove: async (id, pageIndex = 0) => ok(await s.act({ action: 'delete', pageIndex, id })),
      list: async (pageIndex = 0) => ok(await session.sessionPageObjects({ sessionId, pageIndex })).annotations,
      find: async (id, pageIndex = 0) => (await s.list(pageIndex)).find((a) => a.id === id),
      undo: async () => ok(await session.sessionUndo({ sessionId })),
      redo: async () => ok(await session.sessionRedo({ sessionId })),
      render: async (pageIndex = 0, scale = 1) => ok(await session.sessionRender({ sessionId, pageIndex, scale })),
      pixels: async (pageIndex = 0) => Buffer.from((await s.render(pageIndex)).data),
      save: async (name) => ok(await session.sessionSave({ sessionId, outputPath: p(name) })),
      page: (pageIndex = 0) => session.getSessionDocument(sessionId).doc.findPage(pageIndex),
      dict: (id) => {
        const list = s.page().get('Annots');
        return Array.from({ length: list.length }, (_, i) => list.get(i)).find((a) => a.get('NM').isString() && a.get('NM').asString() === id);
      },
      close: () => session.sessionClose({ sessionId }),
    };
    return s;
  }
  /** Kotak 0..1 semua piksel yang cocok. */
  function inkBox(img, match = (r, g, b) => r + g + b < 600) {
    let [x0, y0, x1, y1, count] = [1e9, 1e9, -1, -1, 0];
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const k = (y * img.width + x) * 4;
        if (!match(img.data[k], img.data[k + 1], img.data[k + 2])) continue;
        count++;
        [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
      }
    }
    return { x0: x0 / img.width, y0: y0 / img.height, x1: (x1 + 1) / img.width, y1: (y1 + 1) / img.height, count };
  }
  const colorAt = (img, x, y) => {
    const k = (Math.floor(y * img.height) * img.width + Math.floor(x * img.width)) * 4;
    return [...img.data.slice(k, k + 3)];
  };
  const near = (a, b, tol = 0.006, what = '') => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} seharusnya ${b}`);
  const sameBox = (a, b, tol = 1e-4) => ['xNorm', 'yNorm', 'wNorm', 'hNorm'].forEach((k) => near(a[k], b[k], tol, `${a.type} ${k}`));
  const box = (xNorm, yNorm, wNorm, hNorm) => ({ xNorm, yNorm, wNorm, hNorm });

  function picture(width, height, paint, alpha = false) {
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, width, height], alpha);
    const data = px.getPixels();
    const n = alpha ? 4 : 3;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) paint(x, y).slice(0, n).forEach((v, i) => (data[(y * width + x) * n + i] = v));
    const bytes = Buffer.from(alpha ? px.asPNG() : px.asJPEG(95));
    px.destroy();
    return bytes;
  }
  const dataUrl = (bytes, mime = 'image/png') => `data:${mime};base64,${bytes.toString('base64')}`;
  const attached = p('berkas asli.txt');
  fs.writeFileSync(attached, 'isi lampiran é');
  const circle = picture(40, 40, (x, y) => (Math.hypot(x - 20, y - 20) < 15 ? [200, 0, 0, 255] : [0, 0, 0, 0]), true);

  const LINE_QUAD = [0.1, 0.1, 0.5, 0.1, 0.1, 0.13, 0.5, 0.13];
  const SAMPLES = [
    { type: 'highlight', quads: [LINE_QUAD, [0.1, 0.14, 0.3, 0.14, 0.1, 0.17, 0.3, 0.17]], color: '#facc15', opacity: 0.5 },
    { type: 'underline', quads: [LINE_QUAD], color: '#059669' },
    { type: 'strikeout', quads: [LINE_QUAD], color: '#dc2626' },
    { type: 'squiggly', quads: [LINE_QUAD], color: '#dc2626' },
    { type: 'note', ...box(0, 0, 0.034, 0.024), contents: 'Catatan Андрей € é' },
    { type: 'freetext', ...box(0.1, 0.2, 0.4, 0.06), contents: 'Halo\nСправка é €', fontSize: 14, textColor: '#1d4ed8', color: '#dc2626', interiorColor: '#fef9c3', borderWidth: 2, align: 'right', borderStyle: 'dashed' },
    { type: 'callout', ...box(0.4, 0.2, 0.3, 0.05), contents: 'Periksa', calloutLine: [[0.1, 0.5], [0.4, 0.225]], color: '#dc2626', interiorColor: '#ffffff', textColor: '#111827', fontSize: 11, borderWidth: 1 },
    { type: 'ink', inkList: [[[0.1, 0.1], [0.2, 0.2], [0.3, 0.1]], [[0.4, 0.1], [0.45, 0.2]]], borderWidth: 3, opacity: 0.6 },
    { type: 'line', line: [0.5, 0.5, 0.1, 0.2], borderWidth: 2 },
    { type: 'arrow', line: [0.1, 0.1, 0.6, 0.3], borderWidth: 2, lineEndings: ['None', 'ClosedArrow'], interiorColor: '#fecaca' },
    { type: 'rectangle', ...box(0.1, 0.1, 0.3, 0.2), borderWidth: 4, interiorColor: '#bfdbfe', opacity: 0.5 },
    { type: 'ellipse', ...box(0.1, 0.1, 0.3, 0.2) },
    { type: 'cloud', ...box(0.1, 0.1, 0.5, 0.2), interiorColor: '#fef2f2' },
    { type: 'cloud', vertices: [[0.1, 0.1], [0.6, 0.1], [0.4, 0.4]] },
    { type: 'polygon', vertices: [[0.1, 0.1], [0.6, 0.1], [0.4, 0.4]], interiorColor: '#dcfce7' },
    { type: 'polyline', vertices: [[0.1, 0.1], [0.6, 0.1], [0.4, 0.4]] },
    { type: 'stamp', ...box(0.3, 0.4, 0.3, 0.06), stamp: { label: 'DISETUJUI', sublabel: 'Budi • 17 Des', color: '#059669' }, contents: 'DISETUJUI' },
    { type: 'image', ...box(0.3, 0.4, 0.2, 0.1), image: dataUrl(circle), opacity: 0.8 },
    { type: 'caret', ...box(0.3, 0.4, 0.02, 0.015) },
    { type: 'attachment', ...box(0.3, 0.4, 0.03, 0.03), filePath: attached, fileName: 'laporan é.txt', contents: 'Lampiran' },
    { type: 'measure-distance', line: [0.1, 0.5, 0.6, 0.5], measure: { ratio: 100, unit: 'm', precision: 2 } },
    { type: 'measure-perimeter', vertices: [[0.1, 0.1], [0.6, 0.1], [0.6, 0.4]], measure: { ratio: 1, unit: 'cm', precision: 1 } },
    { type: 'measure-area', vertices: [[0.1, 0.1], [0.6, 0.1], [0.6, 0.3], [0.1, 0.3]], interiorColor: '#bfdbfe', opacity: 0.6, measure: { ratio: 1, unit: 'km', precision: 4 } },
  ];
  const GEOMETRY = ['quads', 'vertices', 'line', 'inkList', 'calloutLine'];
  const sample = (type) => SAMPLES.find((s) => s.type === type);
  const ROTATED = [0, 90, 180, 270].map((rotate) => ({ box: [0, 0, 612, 792], crop: [36, 60, 600, 700], rotate }));

  console.log('\nMenjalankan pengujian model komentar (pdf-annot)...\n');
  try {
    await test('Semua jenis: kolom kembali utuh, undo/redo mengembalikan daftar dan gambar, sama setelah disimpan', async () => {
      const s = await open(makePdf('jenis.pdf', [{ ops: 'BT /F1 14 Tf 60 740 Td (Teks halaman) Tj ET' }]));
      for (const spec of SAMPLES) {
        const before = [JSON.stringify(await s.list()), await s.pixels()];
        const id = await s.create({ ...spec, createdAt: '2026-12-17T03:00:00.000Z', subject: 'Uji' });
        const a = await s.find(id);
        const after = [JSON.stringify(await s.list()), await s.pixels()];
        assert.ok(!after[1].equals(before[1]), `${spec.type} tidak terlihat`);
        for (const [k, v] of Object.entries(spec)) {
          if (['stamp', 'image', 'filePath'].includes(k)) continue;
          if (k === 'measure') assert.deepEqual({ ...a.measure, value: 0 }, { ...v, value: 0 });
          else if (GEOMETRY.includes(k)) v.flat(3).forEach((n, i) => near(a[k].flat(3)[i], n, 1e-5, `${spec.type} ${k}`));
          else if (k.endsWith('Norm')) near(a[k], v, 1e-5, `${spec.type} ${k}`);
          else assert.deepEqual(a[k], v, `${spec.type} ${k}`);
        }
        assert.deepEqual([a.author, a.subject, a.createdAt, a.modifiedAt, a.print], ['Budi', 'Uji', '2026-12-17T03:00:00.000Z', '2026-12-17T03:00:00.000Z', true]);
        await s.undo();
        assert.equal(JSON.stringify(await s.list()), before[0], `${spec.type}: daftar setelah undo`);
        assert.ok((await s.pixels()).equals(before[1]), `${spec.type}: gambar setelah undo`);
        await s.redo();
        assert.equal(JSON.stringify(await s.list()), after[0], `${spec.type}: daftar setelah redo`);
        assert.ok((await s.pixels()).equals(after[1]), `${spec.type}: gambar setelah redo`);
        // Mengubah lalu membatalkan juga harus kembali persis.
        await s.update(id, { ...box(0.2, 0.3, 0.3, 0.2), opacity: 0.3, author: 'Ani' });
        assert.ok(!(await s.pixels()).equals(after[1]), `${spec.type}: perubahan tidak terlihat`);
        await s.undo();
        assert.equal(JSON.stringify(await s.list()), after[0], `${spec.type}: daftar setelah perubahan dibatalkan`);
        assert.ok((await s.pixels()).equals(after[1]), `${spec.type}: gambar setelah perubahan dibatalkan`);
      }
      const [list, image] = [await s.list(), await s.pixels()];
      await s.save('jenis-simpan.pdf');
      assert.deepEqual(await s.list(), list);
      assert.ok((await s.pixels()).equals(image));
      await s.close();
    });

    await test('Teks Unicode dan gambar tetap terlihat setelah pembuatan pertama dibatalkan (ingatan huruf MuPDF)', async () => {
      const s = await open(makePdf('undo-huruf.pdf'));
      const text = { type: 'freetext', ...box(0.1, 0.1, 0.5, 0.05), contents: 'База данных', fontSize: 18, textColor: '#000000' };
      for (const spec of [text, { type: 'image', ...box(0.1, 0.4, 0.2, 0.1), image: dataUrl(circle) }]) {
        await s.create(spec);
        const first = await s.pixels();
        await s.undo();
        await s.create(spec);
        assert.ok(first.equals(await s.pixels()), spec.type);
        await s.undo();
      }
      await s.create(text);
      const saved = await s.save('undo-huruf-2.pdf');
      assert.ok(saved.outputSize < 60000, `huruf tidak dipangkas: ${saved.outputSize} byte`);
      assert.ok(inkBox(await s.render()).count > 200);
      await s.close();
    });

    await test('Halaman berotasi, CropBox bergeser, UserUnit: letak di layar dan di daftar sama dengan yang diminta', async () => {
      const pages = [...ROTATED, { box: [0, 0, 300, 400], unit: 2 }, { box: [0, 0, 300, 400], unit: 2, rotate: 90 }];
      const s = await open(makePdf('rotasi.pdf', pages));
      for (let i = 0; i < pages.length; i++) {
        const want = box(0.6, 0.15, 0.2, 0.05);
        const dark = { pageIndex: i, ...want, color: '#111111', interiorColor: '#111111', borderWidth: 2 };
        for (const spec of [
          { type: 'rectangle' },
          { type: 'note' },
          { type: 'attachment', filePath: attached },
          { type: 'stamp', stamp: { label: 'LUNAS', color: '#111111' } },
          { type: 'freetext', contents: 'Tegak' },
          { type: 'ink', inkList: [[[0.6, 0.15], [0.8, 0.2]]], interiorColor: undefined },
        ]) {
          const { type } = spec;
          const id = await s.create({ ...dark, ...spec });
          const a = await s.find(id, i);
          if (type !== 'ink') sameBox(a, want, 1e-5);
          assert.equal(a.borderWidth, ['rectangle', 'freetext', 'ink'].includes(type) ? 2 : 0);
          const seen = inkBox(await s.render(i));
          assert.ok(seen.count > 20, `${type} halaman ${i + 1} tidak terlihat`);
          if (type === 'note' || type === 'attachment') assert.ok(seen.x0 > 0.595 && seen.x1 < 0.805 && seen.y0 > 0.145 && seen.y1 < 0.205, `${type} halaman ${i + 1} di ${JSON.stringify(seen)}`);
          else [[seen.x0, 0.6], [seen.x1, 0.8], [seen.y0, 0.15], [seen.y1, 0.2]].forEach(([got, w]) => near(got, w, 0.006, `${type} halaman ${i + 1}`));
          await s.undo();
        }
        // Tulisan melebar ke samping, bukan ke bawah: teks tegak di halaman berputar.
        const id = await s.create({ type: 'freetext', pageIndex: i, ...box(0.2, 0.2, 0.6, 0.1), contents: 'Tulisan mendatar', fontSize: 14, textColor: '#000000', color: null, borderWidth: 0 });
        const seen = inkBox(await s.render(i));
        const size = s.info.pages[i];
        assert.ok((seen.x1 - seen.x0) * size.width > 5 * (seen.y1 - seen.y0) * size.height, `halaman ${i + 1}: teks tidak tegak`);
        assert.equal((await s.find(id, i)).fontSize, 14);
        await s.undo();
      }
      await s.close();
    });

    await test('Pengukuran: nilai benar di halaman berotasi dan UserUnit, dihitung ulang saat bentuk berubah, catatan pengguna tidak hilang', async () => {
      const s = await open(makePdf('ukur.pdf', [{ box: [0, 0, 283.4646, 283.4646], rotate: 90 }, { box: [0, 0, 141.7323, 141.7323], unit: 2 }]));
      for (const pageIndex of [0, 1]) {
        const id = await s.create({ type: 'measure-distance', pageIndex, line: [0.1, 0.2, 0.6, 0.2], measure: { ratio: 100, unit: 'm', precision: 2 } });
        const text = async () => (await s.find(id, pageIndex)).contents;
        assert.equal(await text(), '5,00 m');
        near((await s.find(id, pageIndex)).measure.value, 5, 1e-4);
        await s.update(id, { line: [0.1, 0.2, 0.9, 0.2] }, pageIndex);
        assert.equal(await text(), '8,00 m');
        await s.update(id, { contents: '8,00 m\nsisi utara' }, pageIndex);
        await s.update(id, { line: [0.1, 0.2, 0.5, 0.2] }, pageIndex);
        assert.equal(await text(), '4,00 m\nsisi utara');
        await s.update(id, { contents: 'Dinding utara' }, pageIndex);
        await s.update(id, { line: [0.1, 0.2, 0.3, 0.2] }, pageIndex);
        assert.equal(await text(), '2,00 m\nDinding utara');
        const b = await s.find(id, pageIndex);
        await s.update(id, box(b.xNorm + 0.1, b.yNorm + 0.1, b.wNorm, b.hNorm), pageIndex); // hanya dipindah
        assert.equal(await text(), '2,00 m\nDinding utara');
        const area = await s.create({ type: 'measure-area', pageIndex, vertices: [[0.1, 0.5], [0.3, 0.5], [0.3, 0.8], [0.1, 0.8]], measure: { ratio: 1, unit: 'cm', precision: 1 } });
        assert.equal((await s.find(area, pageIndex)).contents, '6,0 cm²');
      }
      const dict = s.dict((await s.list())[0].id);
      assert.equal(dict.get('IT').asName(), 'LineDimension');
      near(dict.get('Measure', 'X', 0, 'C').asNumber(), (100 * 25.4) / 72 / 1000, 1e-5);
      assert.match((await s.act({ action: 'create', spec: { type: 'measure-distance', pageIndex: 0, line: [0, 0, 1, 1], measure: { ratio: 0, unit: 'm' } } })).error, /lebih besar dari nol/);
      await s.close();
    });

    await test('Teks kotak: terlipat seperti kotak ketik dan kotaknya memanjang bila isinya tidak muat', async () => {
      const s = await open(makePdf('teks.pdf'));
      const id = await s.create({ type: 'freetext', ...box(0.1, 0.1, 0.2, 0.02), contents: 'Satu dua tiga empat lima enam tujuh delapan sembilan sepuluh sebelas', fontSize: 12, textColor: '#000000', color: null, borderWidth: 0 });
      let a = await s.find(id);
      const lines = (a.hNorm * 842 - 4) / 14.4;
      near(lines, Math.round(lines), 0.01);
      assert.ok(Math.round(lines) >= 4, `${lines} baris`);
      const seen = inkBox(await s.render(0, 2));
      assert.ok(seen.y1 > a.yNorm + a.hNorm - 14.4 / 842 && seen.x1 <= 0.3, JSON.stringify(seen));
      assert.equal(a.color, null);
      await s.update(id, { fontSize: 24 });
      assert.ok((await s.find(id)).hNorm > a.hNorm * 1.8);
      await s.update(id, { color: '#00ff00' });
      a = await s.find(id);
      assert.deepEqual([a.color, a.borderWidth, a.fontSize, a.textColor], ['#00ff00', 1, 24, '#000000']);
      await s.close();
    });

    await test('Ubah ukuran: bentuk tepat di kotak baru dengan tebal garis tetap, ujung panah penunjuk tidak ikut bergeser', async () => {
      const s = await open(makePdf('ukuran.pdf'));
      for (const type of ['ink', 'polygon', 'rectangle', 'cloud', 'ellipse', 'highlight', 'stamp', 'image', 'note', 'freetext']) {
        const spec = sample(type);
        const id = await s.create(spec);
        const want = box(0.35, 0.55, 0.4, 0.3);
        await s.update(id, want);
        const a = await s.find(id);
        sameBox(a, want);
        if (spec.borderWidth) assert.equal(a.borderWidth, spec.borderWidth);
        if (type === 'image') {
          const seen = inkBox(await s.render(), (r, g, b) => r > 150 && g < 120 && b < 120);
          near(seen.x0, 0.35 + (0.4 * 5) / 40, 0.012);
          near(seen.y1, 0.55 + (0.3 * 35) / 40, 0.012);
        }
        await s.undo();
        await s.undo();
      }
      const id = await s.create(sample('callout'));
      await s.update(id, box(0.5, 0.6, 0.3, 0.05));
      const a = await s.find(id);
      a.calloutLine.flat().forEach((v, i) => near(v, [0.1, 0.5, 0.5, 0.625][i], 1e-5, 'garis penunjuk'));
      sameBox(a, box(0.5, 0.6, 0.3, 0.05));
      await s.close();
    });

    await test('Komentar buatan aplikasi lain: kunci tak dikenal dan tampilan asli tetap utuh saat dipindah, kepekatan stempel bisa diubah', async () => {
      const file = makePdf('asing.pdf', [{}], (doc) => {
        const look = form(doc, '1 0 0 rg 0 0 50 20 re f 0 0 1 rg 50 0 50 20 re f', [0, 0, 100, 20]);
        annots(doc, [
          { Subtype: '/Stamp', Rect: [100, 600, 300, 640], NM: 'cap', AP: { N: look }, CustomKey: { A: [1, 2] } },
          { Subtype: '/Ink', Rect: [98, 498, 302, 542], NM: 'pena', InkList: [[100, 500, 300, 540]], C: [1, 0, 0], BS: { W: 2 }, AP: { N: look }, AAPL: { X: 1 } },
          { Subtype: '/Square', Rect: [50, 50, 90, 90], Contents: 'tanpa tampilan', C: [0, 0.5, 0], Border: [0, 0, 5], Unknown: 'ya' },
        ]);
      });
      const s = await open(file);
      const before = s.dict('pena').get('AP', 'N').asIndirect();
      const a = await s.find('pena');
      await s.update('pena', box(a.xNorm + 0.1, a.yNorm + 0.05, a.wNorm, a.hNorm));
      const dict = s.dict('pena');
      assert.equal(dict.get('AP', 'N').asIndirect(), before);
      assert.equal(dict.get('AAPL', 'X').asNumber(), 1);
      near(dict.get('InkList', 0, 0).asNumber(), 159.5, 0.01);
      near(dict.get('InkList', 0, 1).asNumber(), 500 - 42.1, 0.01);
      await s.update('cap', { opacity: 0.5, ...box(0.2, 0.2, 0.2, 0.1) });
      let img = await s.render();
      const rounded = (x, y) => colorAt(img, x, y).map((v) => Math.round(v / 127.5));
      assert.deepEqual([rounded(0.25, 0.25), rounded(0.35, 0.25)], [[2, 1, 1], [1, 1, 2]]);
      await s.update('cap', { opacity: 1 });
      img = await s.render();
      assert.deepEqual([rounded(0.25, 0.25), rounded(0.35, 0.25)], [[2, 0, 0], [0, 0, 2]]);
      assert.equal(s.dict('cap').get('CustomKey', 'A').length, 2);
      const square = (await s.list())[2];
      assert.equal(square.borderWidth, 5);
      await s.update(square.id, { color: '#0000ff' });
      const recolored = await s.find(square.id);
      assert.deepEqual([recolored.color, recolored.borderWidth, recolored.contents], ['#0000ff', 5, 'tanpa tampilan']);
      assert.equal(s.dict(square.id).get('Unknown').asString(), 'ya');
      await s.close();
    });

    await test('Jenis dikenali dari file Acrobat/Foxit: panah, penunjuk, awan, ukuran, urutan quad, dan /RD', async () => {
      const measure = { Type: '/Measure', Subtype: '/RL', R: '1 in = 1 in', X: [{ U: 'in', C: 1 / 72 }], D: [{ U: 'in', C: 1, D: 1000 }], A: [{ U: 'sq in', C: 1, D: 100 }] };
      const file = makePdf('jenis-asing.pdf', [{ box: [0, 0, 400, 400] }], (doc) =>
        annots(doc, [
          { Subtype: '/Line', Rect: [0, 0, 100, 100], L: [0, 0, 100, 100], LE: ['/None', '/OpenArrow'] },
          { Subtype: '/Line', Rect: [0, 0, 100, 100], L: [0, 0, 100, 100] },
          { Subtype: '/FreeText', Rect: [100, 100, 300, 200], RD: [100, 0, 0, 50], CL: [100, 100, 180, 175, 200, 175], IT: '/FreeTextCallout', LE: '/OpenArrow', DA: '0.9 0.1 0.2 rg /Helv 10 Tf', DS: 'font: Helvetica,sans-serif 12.0pt; text-align:left; color:#0000FF', Contents: 'x' },
          { Subtype: '/Polygon', Rect: [0, 0, 100, 100], Vertices: [0, 0, 100, 0, 50, 100], BE: { S: '/C', I: 2 }, IT: '/PolygonCloud' },
          { Subtype: '/Line', Rect: [0, 0, 144, 10], L: [0, 5, 144, 5], IT: '/LineDimension', Measure: measure, Contents: '2 in' },
          { Subtype: '/PolyLine', Rect: [0, 0, 144, 144], Vertices: [0, 0, 144, 0, 144, 72], IT: '/PolyLineDimension', Measure: measure },
          { Subtype: '/Polygon', Rect: [0, 0, 144, 144], Vertices: [0, 0, 144, 0, 144, 144, 0, 144], IT: '/PolygonDimension', Measure: measure },
          { Subtype: '/Highlight', Rect: [100, 300, 200, 320], QuadPoints: [100, 300, 200, 300, 200, 320, 100, 320], C: [1, 1, 0] },
          { Subtype: '/Redact', Rect: [0, 0, 10, 10] },
          { Subtype: '/Link', Rect: [0, 0, 10, 10] },
        ])
      );
      const doc = core.openAuthenticatedPdf(mupdf, file);
      const list = model.listAnnotations(mupdf, doc, 0);
      assert.deepEqual(list.map((a) => a.type), ['arrow', 'line', 'callout', 'cloud', 'measure-distance', 'measure-perimeter', 'measure-area', 'highlight', 'unknown']);
      sameBox(list[2], box(0.5, 0.5, 0.25, 0.125));
      assert.deepEqual([list[2].textColor, list[2].fontSize, list[2].color, list[2].calloutLine[0]], ['#0000ff', 12, '#e61a33', [0.25, 0.75]]);
      assert.equal(list[3].borderStyle, 'cloudy');
      assert.deepEqual({ ...list[4].measure, value: 0 }, { ratio: 1, unit: 'in', precision: 3, value: 0 });
      near(list[4].measure.value, 2, 1e-4);
      near(list[5].measure.value, 3, 1e-4);
      near(list[6].measure.value, 4, 1e-4);
      list[7].quads[0].forEach((v, i) => near(v, [0.25, 0.2, 0.5, 0.2, 0.25, 0.25, 0.5, 0.25][i], 1e-5, 'quad'));
      doc.destroy();
    });

    await test('Balasan dan status: terlipat ke induknya, tidak menambah gambar, status terakhir yang berlaku', async () => {
      const s = await open(makePdf('balasan.pdf', [{ rotate: 90 }]));
      const id = await s.create({ type: 'rectangle', ...box(0.1, 0.1, 0.2, 0.1), contents: 'Utama' });
      const image = await s.pixels();
      const r1 = await s.create({ type: 'note', replyTo: id, contents: 'Setuju', author: 'Ani', createdAt: '2026-12-17T01:00:00Z' });
      const r2 = await s.create({ type: 'note', replyTo: r1, contents: 'Terima kasih', createdAt: '2026-12-17T02:00:00Z' });
      await s.create({ type: 'note', replyTo: id, status: 'accepted', createdAt: '2026-12-17T03:00:00Z' });
      await s.create({ type: 'note', replyTo: id, status: 'completed', createdAt: '2026-12-17T04:00:00Z' });
      assert.ok(image.equals(await s.pixels()), 'balasan ikut tergambar');
      let list = await s.list();
      assert.equal(list.length, 1);
      assert.equal(list[0].status, 'completed');
      assert.deepEqual(list[0].replies.map((r) => [r.id, r.author, r.contents]), [[r1, 'Ani', 'Setuju'], [r2, 'Budi', 'Terima kasih']]);
      const raw = s.page().get('Annots');
      const states = Array.from({ length: raw.length }, (_, i) => raw.get(i)).filter((a) => a.get('State').isString());
      assert.equal(states[1].get('IRT').asIndirect(), states[0].asIndirect());
      assert.equal(states[0].get('StateModel').asString(), 'Review');

      await s.remove(r1); // hanya balasan itu; balasan orang lain atasnya tetap ada
      list = await s.list();
      assert.deepEqual(list[0].replies.map((r) => r.id), [r2]);
      await s.undo();
      await s.save('balasan-2.pdf');
      assert.deepEqual((await s.list())[0].replies.map((r) => r.id), [r1, r2]);
      await s.remove(id);
      assert.equal((await s.list()).length, 0);
      assert.equal(s.page().get('Annots').length, 0);
      await s.close();
    });

    await test('Hapus: popup ikut terhapus, komentar gabungan dan popup milik komentar lain tidak', async () => {
      const file = makePdf('popup.pdf', [{}], (doc) => {
        const refs = annots(doc, [
          { Subtype: '/Text', Rect: [10, 10, 30, 30], NM: 'a', Contents: 'A' },
          { Subtype: '/Popup', Rect: [40, 10, 90, 60] },
          { Subtype: '/StrikeOut', Rect: [10, 100, 60, 112], QuadPoints: [10, 112, 60, 112, 10, 100, 60, 100], NM: 'grup', RT: '/Group' },
          { Subtype: '/Text', Rect: [10, 200, 30, 220], NM: 'b' },
          { Subtype: '/Popup', Rect: [40, 200, 90, 260] },
          { Subtype: '/Popup', Rect: [0, 0, 5, 5] },
        ]);
        refs[0].put('Popup', refs[1]);
        refs[1].put('Parent', refs[0]);
        refs[2].put('IRT', refs[0]);
        refs[4].put('Parent', refs[3]);
      });
      const s = await open(file);
      assert.deepEqual((await s.list()).map((a) => a.id), ['a', 'grup', 'b']);
      await s.remove('a');
      assert.deepEqual((await s.list()).map((a) => a.id), ['grup', 'b']);
      assert.equal(s.page().get('Annots').length, 4);
      assert.equal((await s.act({ action: 'delete', pageIndex: 0, id: 'a' })).error, 'Komentar itu sudah tidak ada di halaman ini.');
      await s.close();
    });

    await test('Id tanpa /NM atau /NM kembar: tetap sama setelah disimpan, dan komentar yang persis sama bisa dihapus sekaligus', async () => {
      const same = { Subtype: '/Square', Rect: [10, 10, 50, 50], C: [1, 0, 0] };
      const file = makePdf('id.pdf', [{}], (doc) => annots(doc, [same, same, same, { ...same, NM: 'kembar' }, { ...same, Rect: [60, 60, 90, 90], NM: 'kembar' }, { ...same, Rect: [100, 100, 150, 150] }]));
      const s = await open(file);
      const ids = (await s.list()).map((a) => a.id);
      assert.equal(new Set(ids).size, 6);
      ok(await s.act({ action: 'delete', pageIndex: 0, id: ids[0] }, { action: 'delete', pageIndex: 0, id: ids[2] }, { action: 'update', pageIndex: 0, id: ids[4], patch: { color: '#00ff00' } }));
      const list = await s.list();
      assert.deepEqual(list.map((a) => a.id), [ids[1], ids[3], ids[4], ids[5]]);
      assert.deepEqual(list.map((a) => a.color), ['#ff0000', '#ff0000', '#00ff00', '#ff0000']);
      await s.save('id-2.pdf');
      assert.deepEqual((await s.list()).map((a) => a.id), [ids[1], ids[3], ids[4], ids[5]]);
      await s.close();
    });

    await test('Komentar rusak: daftar tetap terbaca, komentar baru tetap bisa dibuat, yang rusak bisa diubah dan dihapus', async () => {
      const file = makePdf('rusak.pdf', [{}, {}], (doc) => {
        annots(doc, [
          { Subtype: '/Square' },
          { Subtype: '/Line', Rect: [1, 2], L: 'bukan larik' },
          { Subtype: '/Highlight', Rect: ['/A', 1, 2, 3], QuadPoints: [1, 2, 3] },
          { Subtype: '/Ink', Rect: [0, 0, 9, 9], InkList: [5, '/x', []] },
          { Subtype: '/FreeText', Rect: [0, 0, 9, 9], DA: 5, CL: [1], Q: 'x', BS: 4, C: ['/a'] },
          { Subtype: '/Polygon', Rect: [0, 0, 9, 9], Vertices: [1], BE: 3, Measure: 3 },
          { Subtype: '/FileAttachment', Rect: [0, 0, 9, 9], FS: 7 },
          { Subtype: 5, Rect: [0, 0, 9, 9] },
          { Subtype: '/Popup', Rect: [0, 0, 9, 9], Parent: 5 },
          { Subtype: '/Text', Rect: [0, 0, 9, 9], IRT: 5, M: 'kemarin', F: 'x' },
        ]);
        doc.findPage(0).get('Annots').push(5);
        doc.findPage(1).put('Annots', 7);
      });
      const s = await open(file);
      const list = await s.list();
      assert.equal(list.length, 9);
      assert.ok(list.every((a) => [a.xNorm, a.yNorm, a.wNorm, a.hNorm].every(Number.isFinite)));
      for (const a of list) await s.update(a.id, { author: 'Ani', color: '#ff0000', opacity: 0.5 });
      for (const a of await s.list()) await s.update(a.id, box(0.2, 0.2, 0.1, 0.1));
      const none = await session.sessionAttachment({ sessionId: s.id, pageIndex: 0, id: list[6].id, outputPath: p('x') });
      assert.equal(none.error, 'Komentar ini tidak punya file lampiran di dalam dokumen.');
      for (const a of list) await s.remove(a.id);
      assert.equal((await s.list()).length, 0);
      assert.deepEqual(await s.list(1), []);
      await s.create({ type: 'note', pageIndex: 1, ...box(0.1, 0.1, 0.03, 0.03) });
      assert.equal((await s.list(1)).length, 1);
      await s.close();
    });

    await test('Masukan salah ditolak dengan pesan jelas dan halaman tidak berubah', async () => {
      const s = await open(makePdf('salah.pdf'));
      const some = box(0.1, 0.1, 0.1, 0.1);
      for (const [spec, message] of [
        [{ type: 'rectangle' }, /ukuran komentar tidak lengkap/],
        [{ type: 'rectangle', ...some, wNorm: 0 }, /lebih besar dari nol/],
        [{ type: 'line', line: [0.1, NaN, 0.2, 0.3] }, /tidak lengkap/],
        [{ type: 'polygon', vertices: [[0, 0], [1, 1]] }, /paling sedikit 3 titik/],
        [{ type: 'highlight', quads: [] }, /Pilih teks/],
        [{ type: 'image', ...some, image: 'data:image/png;base64,AAAA' }, /Gambar ini rusak/],
        [{ type: 'attachment', ...some, filePath: p('tidak-ada.txt') }, /"tidak-ada.txt" tidak ditemukan/],
        [{ type: 'entah' }, /Jenis komentar/],
        [{ type: 'note', replyTo: 'tidak-ada', contents: 'x' }, /sudah tidak ada/],
        [{ type: 'note', ...some, pageIndex: 9 }, /Halaman tidak ada/],
      ]) {
        const res = await s.act({ action: 'create', spec: { pageIndex: 0, ...spec } });
        assert.equal(res.ok, false, spec.type);
        assert.match(res.error, message);
      }
      assert.equal((await s.list()).length, 0);
      await s.close();
    });

    await test('Salin komentar: tampilan sama persis, id baru, tanpa balasan, tetap tegak di halaman berputar', async () => {
      const s = await open(makePdf('salin.pdf', [{}, {}, { rotate: 90, box: [0, 0, 842, 595] }]));
      for (const spec of SAMPLES) {
        const id = await s.create(spec);
        if (spec.type === 'rectangle') await s.create({ type: 'note', replyTo: id, contents: 'balas' });
        const a = await s.find(id);
        const base = await s.render(0);
        for (const pageIndex of [1, 2]) {
          const copy = await s.create({ type: spec.type, pageIndex, ...box(a.xNorm, a.yNorm, a.wNorm, a.hNorm), color: '#123456', copyFrom: { pageIndex: 0, id } });
          const b = await s.find(copy, pageIndex);
          assert.notEqual(copy, id);
          sameBox(b, a, 1e-3);
          const plain = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => !/Norm$/.test(k) && ![...GEOMETRY, 'id', 'pageIndex', 'annotIndex', 'replies', 'createdAt', 'modifiedAt', 'measure'].includes(k)));
          assert.deepEqual(plain(b), plain(a), spec.type);
          assert.deepEqual(b.replies, []);
          if (a.measure) near(b.measure.value, a.measure.value, a.measure.value * 1e-3);
          const other = await s.render(pageIndex);
          assert.deepEqual([other.width, other.height], [base.width, base.height]);
          let diff = 0;
          for (let k = 0; k < base.data.length; k++) if (Math.abs(base.data[k] - other.data[k]) > 90) diff++;
          assert.ok(diff < base.data.length * 0.0006, `${spec.type} halaman ${pageIndex + 1}: ${diff} nilai piksel berbeda`);
          await s.undo();
        }
        while ((await s.list()).length) await s.undo();
      }
      const id = await s.create(sample('ink'));
      const a = await s.find(id);
      const copy = await s.create({ type: 'ink', ...box(0.4, 0.5, a.wNorm, a.hNorm), copyFrom: { pageIndex: 0, id } });
      await s.update(copy, { color: '#00ff00' });
      assert.equal((await s.find(id)).color, a.color);
      await s.close();
    });

    await test('Lampiran di halaman: isi file tersimpan di dokumen dan bisa dikeluarkan lagi', async () => {
      const s = await open(makePdf('lampiran.pdf'));
      const id = await s.create({ type: 'attachment', ...box(0.1, 0.1, 0.03, 0.03), filePath: attached, fileName: 'laporan é.txt' });
      await s.save('lampiran-2.pdf');
      const a = await s.find(id);
      assert.deepEqual([a.fileName, a.contents], ['laporan é.txt', 'laporan é.txt']);
      ok(await session.sessionAttachment({ sessionId: s.id, pageIndex: 0, id, outputPath: p('keluar.txt') }));
      assert.equal(fs.readFileSync(p('keluar.txt'), 'utf8'), 'isi lampiran é');
      await s.close();
    });

    await test('Gambar: bagian transparan tetap tembus pandang dan foto ponsel ditegakkan menurut EXIF', async () => {
      const s = await open(makePdf('gambar.pdf', [{ ops: '0 0.6 0 rg 0 0 595 842 re f' }]));
      await s.create({ type: 'image', ...box(0.2, 0.2, 0.4, 0.2), image: dataUrl(circle) });
      const img = await s.render();
      assert.deepEqual(colorAt(img, 0.21, 0.21), [0, 153, 0]);
      assert.ok(colorAt(img, 0.4, 0.3)[0] > 190);
      await s.undo();
      // Foto 60×30 bertanda orientasi 6 (putar 90° searah jarum jam): sisi kiri yang merah harus tampil di atas.
      const jpg = picture(60, 30, (x) => (x < 30 ? [220, 0, 0] : [0, 0, 220]));
      const exif = Buffer.from('45786966000049492a0008000000010012010300010000000600000000000000', 'hex');
      const size = Buffer.alloc(2);
      size.writeUInt16BE(exif.length + 2);
      const photo = Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xe1]), size, exif, jpg.subarray(2)]);
      await s.create({ type: 'image', ...box(0.2, 0.2, 0.2, 0.3), image: dataUrl(photo, 'image/jpeg') });
      const turned = await s.render();
      assert.ok(colorAt(turned, 0.3, 0.25)[0] > 180 && colorAt(turned, 0.3, 0.45)[2] > 180, `${colorAt(turned, 0.3, 0.25)} ${colorAt(turned, 0.3, 0.45)}`);
      await s.close();
    });

    await test('Dokumen berpassword: tetap terkunci, komentar terbaca lagi dengan password yang sama', async () => {
      const file = makePdf('kunci.pdf', [{}], null, 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
      const s = await open(file, 'buka');
      const id = await s.create({ type: 'freetext', ...box(0.1, 0.1, 0.4, 0.05), contents: 'Rahasia Андрей' });
      const reply = await s.create({ type: 'note', replyTo: id, contents: 'Balasan' });
      await s.save('kunci-2.pdf');
      await s.close();
      assert.equal((await session.sessionOpen({ filePath: p('kunci-2.pdf') })).code, 'PASSWORD_REQUIRED');
      const again = await open(p('kunci-2.pdf'), 'buka');
      const a = await again.find(id);
      assert.equal(a.contents, 'Rahasia Андрей');
      assert.equal(a.replies[0].id, reply);
      await again.close();
    });

    await test('Dokumen bertanda tangan: disimpan sebagai tambahan, byte yang ditandatangani tidak berubah', async () => {
      const file = makePdf('ttd.pdf', [{}], (doc) => {
        const value = doc.addObject(obj(doc, { Type: '/Sig', Filter: '/Adobe.PPKLite', SubFilter: '/adbe.pkcs7.detached', ByteRange: [0, 10, 20, 10], Contents: 'palsu' }));
        const field = doc.addObject(obj(doc, { Type: '/Annot', Subtype: '/Widget', FT: '/Sig', T: 'ttd', Rect: [0, 0, 0, 0], F: 4, V: value }));
        doc.findPage(0).put('Annots', obj(doc, [field]));
        core.getCatalog(doc).put('AcroForm', obj(doc, { Fields: [field], SigFlags: 3 }));
      });
      const s = await open(file);
      const id = await s.create({ type: 'note', ...box(0.1, 0.1, 0.03, 0.03), contents: 'Komentar' });
      await s.save('ttd-2.pdf');
      const [before, after] = [fs.readFileSync(file), fs.readFileSync(p('ttd-2.pdf'))];
      assert.ok(after.length > before.length && after.subarray(0, before.length).equals(before));
      assert.equal((await s.find(id)).contents, 'Komentar');
      assert.equal(s.page().get('Annots').length, 2);
      await s.close();
    });

    await test('Deterministik: perubahan yang diputar ulang setelah aplikasi tertutup menghasilkan dokumen yang sama', async () => {
      const file = makePdf('ulang.pdf', ROTATED);
      const build = () => {
        const doc = core.openAuthenticatedPdf(mupdf, file);
        doc.enableJournal();
        doc.beginOperation('uji');
        SAMPLES.forEach((spec, i) => {
          const pageIndex = i % 4;
          const { id } = model.createAnnotation(mupdf, doc, { ...JSON.parse(JSON.stringify(spec)), pageIndex, id: `id-${i}`, createdAt: '2026-12-17T03:00:00.000Z' });
          assert.deepEqual(model.updateAnnotation(mupdf, doc, { pageIndex, id, patch: { locked: true, hidden: false } }), { id: `id-${i}`, affectedPages: [pageIndex] });
        });
        doc.endOperation();
        const list = [0, 1, 2, 3].flatMap((i) => model.listAnnotations(mupdf, doc, i));
        const bytes = Buffer.from(doc.saveToBuffer('garbage=2').asUint8Array()).toString('latin1').replace(/\/ID\s*\[[^\]]*\]/g, '');
        doc.destroy();
        return { list, bytes };
      };
      const [a, b] = [build(), build()];
      assert.equal(a.list.length, SAMPLES.length);
      assert.ok(a.list.every((x) => x.locked));
      assert.deepEqual(a.list, b.list);
      assert.ok(a.bytes === b.bytes, 'isi file berbeda');
    });

    await test('Daftar 2000 komentar di satu halaman selesai di bawah satu detik', async () => {
      const date = "D:20261217100000+07'00'";
      const common = { T: 'Budi', M: date, CreationDate: date, C: [1, 1, 0], BS: { W: 1 } };
      const kinds = [
        { Subtype: '/Highlight', QuadPoints: [10, 30, 60, 30, 10, 10, 60, 10] },
        { Subtype: '/Text', Name: '/Comment' },
        { Subtype: '/Ink', InkList: [[10, 10, 20, 30, 60, 10]] },
        { Subtype: '/FreeText', DA: '0 g /Helv 12 Tf' },
      ];
      const file = makePdf('banyak.pdf', [{}], (doc) => annots(doc, Array.from({ length: 2000 }, (_, i) => ({ ...common, ...kinds[i % 4], Rect: [10, 10, 60 + (i % 7), 30], NM: `n${i}`, Contents: `Komentar ${i}` }))));
      const doc = core.openAuthenticatedPdf(mupdf, file);
      const times = [];
      for (let i = 0; i < 4; i++) {
        const start = performance.now();
        assert.equal(model.listAnnotations(mupdf, doc, 0).length, 2000);
        times.push(performance.now() - start);
      }
      doc.destroy();
      assert.ok(Math.min(...times) < 1000, `${times.map((t) => t.toFixed(0)).join(', ')} ms`);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian model komentar lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
