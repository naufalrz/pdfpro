const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-core-test-'));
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

  /** Buat PDF uji: [{ text, rotate, crop }] */
  function makePdf(name, pages, after = null, saveOptions = 'compress') {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    for (const pg of pages) {
      const res = doc.newDictionary();
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      res.put('Font', fonts);
      const obj = doc.addPage([0, 0, 595, 842], pg.rotate || 0, res, `BT /F1 14 Tf 80 600 Td (${pg.text || ''}) Tj ET`);
      if (pg.crop) obj.put('CropBox', pg.crop);
      doc.insertPage(-1, obj);
    }
    if (after) after(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(saveOptions).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const open = (file, pw = '') => core.openAuthenticatedPdf(mupdf, file, pw);
  const pageText = (doc, i = 0) => doc.loadPage(i).toStructuredText('preserve-whitespace').asText();
  /** Kotak piksel gelap pada halaman yang sudah dirender, ternormalisasi 0..1. */
  function darkBox(doc, i) {
    const px = doc.loadPage(i).toPixmap(Matrix.identity, ColorSpace.DeviceGray, false, true);
    const a = px.getPixels();
    const w = px.getWidth();
    const h = px.getHeight();
    let [x0, y0, x1, y1] = [w, h, -1, -1];
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++)
        if (a[y * w + x] < 60) {
          x0 = Math.min(x0, x);
          y0 = Math.min(y0, y);
          x1 = Math.max(x1, x);
          y1 = Math.max(y1, y);
        }
    return [x0 / w, y0 / h, (x1 + 1) / w, (y1 + 1) / h];
  }

  console.log('\nMenjalankan pengujian modul inti PDF (pdf-core)...\n');
  try {
    await test('Rentang halaman: valid, terbalik, kata kunci, dan masukan salah ditolak', () => {
      assert.deepEqual(core.parsePageRange('', 3), [0, 1, 2]);
      assert.deepEqual(core.parsePageRange('1-2, 4', 5), [0, 1, 3]);
      assert.deepEqual(core.parsePageRange('3-', 5), [2, 3, 4]);
      assert.deepEqual(core.parsePageRange('-2', 5), [0, 1]);
      assert.deepEqual(core.parsePageRange('3-1', 5), [2, 1, 0]);
      assert.deepEqual(core.parsePageRange('1 - 3', 5), [0, 1, 2]);
      assert.deepEqual(core.parsePageRange('ganjil', 5), [0, 2, 4]);
      assert.deepEqual(core.parsePageRange('akhir', 5), [4]);
      assert.deepEqual(core.parsePageRange('2,2,1-2', 5), [1, 0]);
      for (const bad of ['99', '0', '4-9', 'abc', '-', '1-x']) assert.throws(() => core.parsePageRange(bad, 5), Error, bad);
    });

    await test('Angka 0 dianggap nilai sah; warna pendek dan salah ditangani', () => {
      assert.equal(core.finiteOr(0, 5), 0);
      assert.equal(core.finiteOr('', 5), 5);
      assert.equal(core.finiteOr(null, 5), 5);
      assert.equal(core.normOr(0, 0.5), 0);
      assert.deepEqual(core.hexToRgb01('#f00'), [1, 0, 0]);
      assert.deepEqual(core.hexToRgb01('bukan warna', '#ffffff'), [1, 1, 1]);
      assert.equal(core.rgb01ToHex([1, 0, 0]), '#ff0000');
      assert.equal(core.rgb01ToHex([0, 0, 0, 1]), '#000000');
    });

    await test('Ribuan file yang bukan PDF tidak membuat PDF yang sehat ikut gagal dibaca', () => {
      const file = makePdf('sehat.pdf', [{ text: 'Tetap terbaca' }]);
      const junk = [Buffer.alloc(0), Buffer.alloc(4096), 'bukan pdf', '%PDF-1.7\nsampah saja\n%%EOF'].map((isi, i) => {
        fs.writeFileSync(p(`sampah-${i}.pdf`), isi);
        return p(`sampah-${i}.pdf`);
      });
      for (let i = 0; i < 2000; i++) {
        assert.throws(() => open(junk[i % junk.length]), (err) => err.code === 'INVALID' && /bukan dokumen PDF/.test(err.message));
      }
      const doc = open(file);
      assert.match(pageText(doc), /Tetap terbaca/);
      doc.destroy();
    });

    await test('Overlay jatuh di posisi yang sama untuk rotasi 0/90/180/270 dan CropBox', () => {
      const file = makePdf('rot.pdf', [0, 90, 180, 270].map((rotate) => ({ text: '', rotate, crop: [40, 60, 540, 760] })));
      const doc = open(file);
      for (let i = 0; i < 4; i++) {
        const page = doc.loadPage(i);
        const frame = core.getPageFrame(mupdf, page);
        const b = frame.boxFromNorm({ xNorm: 0.1, yNorm: 0.2, wNorm: 0.3, hNorm: 0.05 });
        core.appendOverlayStream(doc, doc.findPage(i), `0 g ${b.x} ${b.y} ${b.w} ${b.h} re f`, { frame });
        const user = frame.userRect(b);
        const back = frame.normFromUserRect(user);
        assert.ok(Math.abs(back.xNorm - 0.1) < 1e-6 && Math.abs(back.yNorm - 0.2) < 1e-6, `bolak-balik koordinat rotasi ${i * 90}`);
      }
      core.savePdfDocument(doc, { outputPath: p('rot2.pdf') });
      const out = open(p('rot2.pdf'));
      for (let i = 0; i < 4; i++) {
        const box = darkBox(out, i);
        [0.1, 0.2, 0.4, 0.25].forEach((v, k) => assert.ok(Math.abs(box[k] - v) < 0.01, `rotasi ${i * 90}: ${box}`));
      }
    });

    await test('Teks beraksen, Unicode, dan kurung tampil benar di halaman berotasi', () => {
      const file = makePdf('txt.pdf', [{ text: 'Asli' }, { text: 'Asli', rotate: 90 }]);
      const doc = open(file);
      const painter = core.createTextPainter(mupdf, doc);
      const samples = ['Café – “Disetujui” (100%) €5', 'Статус Ş ✓ 中文'];
      for (let i = 0; i < 2; i++) {
        const frame = core.getPageFrame(mupdf, doc.loadPage(i));
        const ops = samples.map((s, k) => painter.ops(doc.findPage(i), painter.layout(s, { size: 16 }), { x: 40, y: frame.height - 60 - k * 30 }));
        core.appendOverlayStream(doc, doc.findPage(i), ops.join('\n'), { frame });
      }
      assert.ok(painter.usedEmbeddedFonts());
      const saved = core.savePdfDocument(doc, { outputPath: p('txt2.pdf'), subsetFonts: true });
      painter.destroy();
      assert.ok(saved.outputSize < 400000, `font tersubset, ukuran ${saved.outputSize}`);
      const out = open(p('txt2.pdf'));
      for (let i = 0; i < 2; i++) {
        const text = pageText(out, i);
        assert.match(text, /Asli/);
        samples.forEach((s) => assert.ok(text.includes(s), `halaman ${i}: ${JSON.stringify(text)}`));
      }
    });

    await test('Pembungkusan baris menghormati lebar dan baris baru', () => {
      const doc = new mupdf.PDFDocument();
      const painter = core.createTextPainter(mupdf, doc);
      const style = { size: 12 };
      const lines = painter.wrap('satu dua tiga empat lima enam\nbaris baru KataPanjangSekaliTanpaSpasiSamaSekali', 90, style);
      lines.forEach((l) => assert.ok(painter.measure(l, style) <= 90.01, l));
      assert.equal(lines.join('').replace(/\s/g, ''), 'satuduatigaempatlimaenambarisbaruKataPanjangSekaliTanpaSpasiSamaSekali');
      painter.destroy();
    });

    await test('Nama resource tidak bentrok dan halaman dengan Resources warisan tetap utuh', () => {
      const file = makePdf('inh.pdf', [{ text: 'Teks warisan' }], (doc) => {
        const page = doc.findPage(0);
        doc.getTrailer().get('Root', 'Pages').put('Resources', page.get('Resources'));
        page.delete('Resources');
      });
      const doc = open(file);
      const page = doc.findPage(0);
      const a = core.addOpacityState(doc, page, 0.5);
      const b = core.addOpacityState(doc, page, 0.2);
      assert.notEqual(a, b);
      const ref = doc.addSimpleFont(new mupdf.Font('Courier'));
      assert.equal(core.addPageResource(doc, page, 'Font', ref, 'X'), core.addPageResource(doc, page, 'Font', ref, 'X'));
      core.appendOverlayStream(doc, page, '0 g 0 0 1 1 re f');
      core.savePdfDocument(doc, { outputPath: p('inh2.pdf') });
      assert.match(pageText(open(p('inh2.pdf'))), /Teks warisan/);
    });

    await test('Password dan izin dokumen tetap ada setelah disimpan', () => {
      const plain = makePdf('plain.pdf', [{ text: 'Rahasia' }]);
      const src = open(plain);
      fs.writeFileSync(p('enc.pdf'), Buffer.from(src.saveToBuffer('encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-3904').asUint8Array()));
      assert.throws(() => open(p('enc.pdf')), (e) => e.code === 'PASSWORD_REQUIRED');
      assert.throws(() => open(p('enc.pdf'), 'salah'), (e) => e.code === 'PASSWORD_WRONG');
      const doc = open(p('enc.pdf'), 'buka');
      core.appendOverlayStream(doc, doc.findPage(0), '0 g 10 10 20 20 re f');
      core.savePdfDocument(doc, { outputPath: p('enc2.pdf') });
      assert.throws(() => open(p('enc2.pdf')), (e) => e.code === 'PASSWORD_REQUIRED');
      assert.match(pageText(open(p('enc2.pdf'), 'buka')), /Rahasia/);
      assert.match(pageText(open(p('enc2.pdf'), 'pemilik')), /Rahasia/);
      core.savePdfDocument(open(p('enc.pdf'), 'buka'), { outputPath: p('dec.pdf'), encryption: 'none' });
      assert.equal(open(p('dec.pdf')).needsPassword(), false);
    });

    await test('Gabung dokumen mempertahankan komentar, tautan, formulir, daftar isi, label, dan lampiran', () => {
      const rich = (doc) => {
        const page = doc.loadPage(0);
        const note = page.createAnnotation('Text');
        note.setRect([50, 50, 70, 70]);
        note.setContents('Komentar penting');
        note.update();
        page.createLink([60, 200, 200, 220], '#page=3');
        page.createLink([60, 240, 200, 260], 'https://example.com');
        doc.outlineIterator().insert({ title: 'Bab Tiga', uri: '#page=3', open: true });
        const field = doc.newDictionary();
        field.put('Type', doc.newName('Annot'));
        field.put('Subtype', doc.newName('Widget'));
        field.put('FT', doc.newName('Tx'));
        field.put('T', doc.newString('nama'));
        field.put('V', doc.newString('Budi'));
        field.put('Rect', [60, 300, 260, 320]);
        const ref = doc.addObject(field);
        doc.findPage(1).put('Annots', [ref]);
        const form = doc.newDictionary();
        form.put('Fields', [ref]);
        doc.getTrailer().get('Root').put('AcroForm', doc.addObject(form));
        doc.insertEmbeddedFile('lampiran.txt', doc.addEmbeddedFile('lampiran.txt', 'text/plain', 'isi', new Date(0), new Date(0), false));
      };
      const pages = [{ text: 'Satu' }, { text: 'Dua' }, { text: 'Tiga' }];
      const dst = open(makePdf('m1.pdf', pages, rich));
      const src = open(makePdf('m2.pdf', pages, rich));
      core.writePageLabelRules(src, [{ start: 0, style: 'r', prefix: '', first: 1 }]);
      core.wrapOutlineUnderTitle(dst, 'm1');
      const info = core.appendDocument(dst, src, { bookmarkTitle: 'm2' });
      assert.deepEqual([info.firstPage, info.pageCount], [3, 3]);
      assert.equal(info.renamedFields.length, 1);
      core.savePdfDocument(dst, { outputPath: p('merged.pdf'), garbage: 3 });

      const out = open(p('merged.pdf'));
      assert.equal(out.countPages(), 6);
      assert.match(pageText(out, 5), /Tiga/);
      assert.equal(out.loadPage(3).getAnnotations()[0].getContents(), 'Komentar penting');
      const links = out.loadPage(3).getLinks();
      assert.equal(out.resolveLink(links[0]), 5, 'tautan internal menunjuk halaman yang digeser');
      assert.equal(links[1].getURI(), 'https://example.com');
      assert.deepEqual(out.loadPage(4).getWidgets().map((w) => [w.getName(), w.getValue()]), [['nama_2', 'Budi']]);
      assert.equal(out.loadPage(1).getWidgets()[0].getName(), 'nama');
      const outline = core.readOutline(out);
      assert.deepEqual(outline.map((o) => [o.title, o.pageIndex, o.children.map((c) => [c.title, c.pageIndex])]), [
        ['m1', 0, [['Bab Tiga', 2]]],
        ['m2', 3, [['Bab Tiga', 5]]],
      ]);
      assert.equal(out.loadPage(4).getLabel(), 'ii');
      assert.equal(out.loadPage(1).getLabel(), '2');
      assert.deepEqual(Object.keys(out.getEmbeddedFiles()).sort(), ['lampiran.txt', 'lampiran.txt (2)']);
    });

    await test('Tujuan bernama tetap berfungsi setelah digabung', () => {
      const named = (doc) => {
        const dest = doc.newArray();
        dest.push(doc.findPage(1));
        dest.push(doc.newName('Fit'));
        const names = doc.newDictionary();
        names.put('Names', [doc.newString('bab-dua'), dest]);
        const tree = doc.newDictionary();
        tree.put('Dests', names);
        doc.getTrailer().get('Root').put('Names', tree);
        const link = doc.newDictionary();
        link.put('Type', doc.newName('Annot'));
        link.put('Subtype', doc.newName('Link'));
        link.put('Rect', [60, 300, 260, 320]);
        link.put('Dest', doc.newString('bab-dua'));
        doc.findPage(0).put('Annots', [doc.addObject(link)]);
      };
      const dst = open(makePdf('n1.pdf', [{ text: 'A' }]));
      core.appendDocument(dst, open(makePdf('n2.pdf', [{ text: 'B' }, { text: 'C' }], named)));
      core.savePdfDocument(dst, { outputPath: p('named.pdf'), garbage: 3 });
      const out = open(p('named.pdf'));
      assert.equal(out.resolveLink(out.loadPage(1).getLinks()[0]), 2);
    });

    await test('Daftar isi bertingkat tersimpan lengkap dengan gaya dan posisi tujuan', () => {
      const doc = open(makePdf('ol.pdf', [{ text: '1' }, { text: '2' }, { text: '3', rotate: 90 }]));
      const n = core.writeOutline(mupdf, doc, [
        { title: 'Bab 1', pageIndex: 0, bold: true, children: [{ title: '1.1 – é', pageIndex: 1, y: 0.5, children: [{ title: '1.1.1', pageIndex: 2, y: 0.1 }] }] },
        { title: 'Situs', uri: 'https://example.com' },
      ]);
      assert.equal(n, 4);
      core.savePdfDocument(doc, { outputPath: p('ol2.pdf') });
      const tree = core.readOutline(open(p('ol2.pdf')));
      assert.equal(tree[0].children[0].title, '1.1 – é');
      assert.equal(tree[0].children[0].children[0].pageIndex, 2);
      assert.equal(tree[1].uri, 'https://example.com');
      const again = open(p('ol2.pdf'));
      core.writeOutline(mupdf, again, []);
      core.savePdfDocument(again, { outputPath: p('ol3.pdf') });
      assert.deepEqual(core.readOutline(open(p('ol3.pdf'))), []);
    });

    await test('Mengubah nama dan urutan daftar isi tidak merusak tujuan aslinya', () => {
      const doc = open(makePdf('ol-asli.pdf', [{ text: '1' }, { text: '2', rotate: 90 }, { text: '3' }]));
      core.writeOutline(mupdf, doc, [
        { title: 'Posisi', pageIndex: 1, y: 0.25, color: '#dc2626', italic: true },
        { title: 'Menu', pageIndex: 0 },
      ]);
      // Aksi yang tidak dikenal UI (tombol menu pembaca) harus ikut selamat.
      const menu = core.getCatalog(doc).get('Outlines', 'First', 'Next').resolve();
      const action = doc.newDictionary();
      action.put('S', doc.newName('Named'));
      action.put('N', doc.newName('NextPage'));
      menu.delete('Dest');
      menu.put('A', action);
      core.savePdfDocument(doc, { outputPath: p('ol-asli2.pdf') });

      const edited = open(p('ol-asli2.pdf'));
      const [posisi, named] = core.readOutline(edited);
      assert.ok(Math.abs(posisi.y - 0.25) < 0.002, `posisi terbaca ${posisi.y}`);
      assert.equal(posisi.color, '#dc2626');
      assert.equal(posisi.italic, true);
      assert.equal(named.broken, true);
      core.writeOutline(mupdf, edited, [{ ...named, title: 'Menu baru', children: [{ ...posisi, title: 'Posisi baru' }, { ...posisi, title: 'Dipindah', pageIndex: 2, y: 0.5, retarget: true }] }]);
      core.savePdfDocument(edited, { outputPath: p('ol-asli3.pdf') });

      const last = open(p('ol-asli3.pdf'));
      const [tree] = core.readOutline(last);
      assert.equal(tree.title, 'Menu baru');
      assert.equal(core.getCatalog(last).get('Outlines', 'First', 'A', 'N').asName(), 'NextPage');
      assert.equal(tree.children[0].title, 'Posisi baru');
      assert.equal(tree.children[0].pageIndex, 1);
      assert.ok(Math.abs(tree.children[0].y - 0.25) < 0.002);
      assert.equal(tree.children[1].pageIndex, 2);
      assert.ok(Math.abs(tree.children[1].y - 0.5) < 0.002);
    });

    await test('Kolom tanda tangan kosong digambar tanpa cap "SIGN" dan hanya kolom yang boleh dicetak yang tercetak', () => {
      const doc = open(makePdf('ttd.pdf', [{ text: 'Surat' }]));
      const pageObj = doc.findPage(0);
      const annots = doc.newArray();
      const widget = (rect, flags, look = {}) => {
        const w = doc.newDictionary();
        for (const [k, v] of Object.entries({ Type: 'Annot', Subtype: 'Widget', FT: 'Sig' })) w.put(k, doc.newName(v));
        w.put('T', doc.newString(`ttd${annots.length}`));
        w.put('Rect', rect);
        w.put('F', flags);
        w.put('MK', look);
        const ref = doc.addObject(w);
        annots.push(ref);
        return ref;
      };
      const shown = widget([100, 100, 300, 160], 4, { BC: [0, 0, 1] });
      widget([100, 300, 300, 360], 0, { BG: [0, 1, 0] });
      pageObj.put('Annots', annots);
      const form = doc.newDictionary();
      const fields = doc.newArray();
      fields.push(shown);
      form.put('Fields', fields);
      core.getCatalog(doc).put('AcroForm', form);
      core.savePdfDocument(doc, { outputPath: p('ttd2.pdf') });

      const page = open(p('ttd2.pdf')).loadPage(0);
      const [x0, y0, x1, y1] = page.getBounds();
      const count = (options) => {
        const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, Math.ceil(x1 - x0), Math.ceil(y1 - y0)], false);
        pix.clear(255);
        const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
        core.pageDisplayList(mupdf, page, options).run(dev, mupdf.Matrix.identity);
        dev.close();
        const px = pix.getPixels();
        const found = { red: 0, green: 0, blue: 0 };
        for (let i = 0; i < px.length; i += 3) {
          const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
          if (r > 180 && g < 120 && b < 120) found.red++;
          else if (g > 180 && r < 120 && b < 120) found.green++;
          else if (b > 180 && r < 120 && g < 120) found.blue++;
        }
        return found;
      };
      const screen = count();
      assert.equal(screen.red, 0, 'cap SIGN tidak boleh ada');
      assert.ok(screen.blue > 300, 'bingkai kolom tetap tampil');
      assert.ok(screen.green > 10000, 'latar kolom tetap tampil');
      const printed = count({ print: true });
      assert.equal(printed.red, 0);
      assert.ok(printed.blue > 300);
      assert.equal(printed.green, 0, 'kolom yang hanya untuk layar tidak tercetak');
      assert.deepEqual(count({ fields: false }), { red: 0, green: 0, blue: 0 });

      // Gambar halaman utuh: sama dengan daftar gambarnya, di layar maupun untuk cetak.
      const inks = (usage) => {
        const px = core.pagePixmap(mupdf, page, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, { usage }).getPixels();
        let [red, green] = [0, 0];
        for (let i = 0; i < px.length; i += 3) {
          if (px[i] > 180 && px[i + 1] < 120 && px[i + 2] < 120) red++;
          if (px[i] < 120 && px[i + 1] > 180 && px[i + 2] < 120) green++;
        }
        return [red, green > 10000];
      };
      assert.deepEqual(inks('View'), [0, true]);
      assert.deepEqual(inks('Print'), [0, false]);
    });

    await test('Gambar tidak hilang saat disimpan selagi kamusnya dipegang kode lain', () => {
      const made = new mupdf.PDFDocument();
      // Data di MuPDF hilang bila dokumennya dibuka dari file dan kamus gambarnya merujuk objek lain, di sini ColorSpace.
      const space = made.addObject(made.newName('DeviceRGB'));
      const image = made.addStream(Buffer.from([255, 0, 0]), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, BitsPerComponent: 8, ColorSpace: space });
      const resources = made.newDictionary();
      const images = made.newDictionary();
      images.put('Im', image);
      resources.put('XObject', images);
      made.insertPage(-1, made.addPage([0, 0, 100, 100], 0, resources, 'q 100 0 0 100 0 0 cm /Im Do Q'));
      core.savePdfDocument(made, { outputPath: p('gambar-asal.pdf') });

      const doc = open(p('gambar-asal.pdf'));
      const held = doc.findPage(0).get('Resources', 'XObject', 'Im').resolve();
      assert.equal(held.get('Width').asNumber(), 1);
      assert.equal(held.isDictionary(), true);
      core.savePdfDocument(doc, { outputPath: p('gambar.pdf') });
      assert.equal(held.get('Height').asNumber(), 1);
      const px = open(p('gambar.pdf')).loadPage(0).toPixmap(Matrix.identity, ColorSpace.DeviceRGB, false, true).getPixels();
      assert.deepEqual([...px.slice(0, 3)], [255, 0, 0]);
    });

    await test('Teks cap dengan font tertanam terbaca persis: spasi, tanda hubung, aksen', () => {
      for (const family of ['Arial', 'Calibri']) {
        for (const subsetFonts of [true, false]) {
          const doc = new mupdf.PDFDocument();
          doc.insertPage(-1, doc.addPage([0, 0, 500, 100], 0, doc.newDictionary(), 'q Q'));
          const page = doc.findPage(0);
          const painter = core.createTextPainter(mupdf, doc);
          const text = 'Surat A-1 resmi · Đặng';
          core.appendOverlayStream(doc, page, painter.ops(page, painter.layout(text, { family, size: 14 }), { x: 20, y: 50 }));
          core.savePdfDocument(doc, { outputPath: p('cap.pdf'), subsetFonts });
          painter.destroy();
          const shown = open(p('cap.pdf')).loadPage(0);
          assert.equal(shown.toStructuredText('preserve-whitespace').asText().trim(), text, `${family}, subset ${subsetFonts}`);
          assert.equal(shown.search('A-1 resmi').length, 1);
        }
      }
    });

    await test('File tujuan yang gagal ditulis tidak rusak; nama file aman untuk Windows', () => {
      const target = p('lama.txt');
      fs.writeFileSync(target, 'isi lama');
      core.writeFileAtomically(target, Buffer.from('isi baru'));
      assert.equal(fs.readFileSync(target, 'utf8'), 'isi baru');
      assert.equal(fs.readdirSync(tmp).some((f) => f.endsWith('.tmp')), false);
      assert.equal(core.safeFileName('lap/oran: "A"?.'), 'lap_oran_ _A__');
      assert.equal(core.safeFileName('  '), 'dokumen');
      assert.equal(core.safeFileName('CON'), '_CON');
      assert.equal(path.basename(core.buildUniquePath(target)), 'lama (2).txt');
    });

    await test('Susunan halaman yang salah dicatat pembuatnya dibangun ulang dari halaman yang ada', () => {
      /** Dua halaman; `change(doc, tree, pages)` merusak catatannya dengan cara yang dijumpai di file sungguhan. */
      const broken = (name, change) =>
        makePdf(`${name}.pdf`, [{ text: 'Satu' }, { text: 'Dua' }], (doc) => {
          const tree = core.getCatalog(doc).get('Pages');
          change(doc, tree, [0, 1].map((i) => doc.findPage(i)));
        });
      const kids = (doc, list) => list.reduce((a, k) => (a.push(k), a), doc.newArray());
      const cases = {
        kosong: (doc, tree, [a, b]) => tree.put('Kids', kids(doc, [a, null, b])),
        hilang: (doc, tree, [a, b]) => (tree.put('Kids', kids(doc, [a, doc.newIndirect(900), b])), tree.put('Count', 3)),
        lebih: (doc, tree) => tree.put('Count', 9),
        kurang: (doc, tree) => tree.put('Count', 1),
        induk: (doc, tree, pages) => {
          tree.put('Resources', pages[0].get('Resources'));
          tree.put('MediaBox', [0, 0, 500, 700]);
          for (const page of pages) ['Parent', 'Resources', 'MediaBox'].forEach((key) => page.delete(key));
        },
      };
      for (const [name, change] of Object.entries(cases)) {
        const doc = open(broken(name, change));
        assert.equal(doc.countPages(), 2, name);
        assert.match(pageText(doc, 0), /Satu/, name);
        assert.match(pageText(doc, 1), /Dua/, name);
        assert.equal(doc.wasRepaired(), true, name);
        assert.equal(core.lostPages(doc), name === 'hilang' ? 1 : 0, name);
        if (name === 'induk') assert.deepEqual(doc.loadPage(0).getBounds(), [0, 0, 500, 700]);
        fs.writeFileSync(p('sembuh.pdf'), core.serializePdf(doc, { allowIncremental: false }).bytes);
        const saved = open(p('sembuh.pdf'));
        assert.equal(saved.wasRepaired(), false, `${name}: hasil simpannya masih cacat`);
        assert.equal(saved.countPages(), 2, name);
        saved.destroy();
        doc.destroy();
      }
      const sound = open(makePdf('sehat.pdf', [{ text: 'Satu' }, { text: 'Dua' }]));
      assert.equal(core.healPageTree(sound), false);
      assert.equal(sound.wasRepaired(), false);
      sound.destroy();
    });

    await test('Entri kosong atau rusak di daftar kolom tidak menyembunyikan tanda tangan', () => {
      const file = makePdf('ttd-celah.pdf', [{ text: 'Satu' }], (doc) => {
        const field = doc.addObject({ FT: 'Sig', T: doc.newString('ttd'), V: doc.addObject({ Type: 'Sig' }) });
        const group = doc.addObject({ T: doc.newString('grup'), Kids: [] });
        for (const kid of [null, field]) group.get('Kids').push(kid);
        const fields = doc.newArray();
        for (const entry of [null, 7, group]) fields.push(entry);
        doc.getTrailer().get('Root').put('AcroForm', doc.addObject({ Fields: fields, SigFlags: 3 }));
      });
      const doc = open(file);
      assert.equal(core.hasDigitalSignatures(doc), true);
      // Dokumen bertanda tangan disimpan sebagai tambahan supaya tanda tangannya tetap utuh.
      const original = fs.readFileSync(file);
      const saved = Buffer.from(core.serializePdf(doc, { allowIncremental: true }).bytes);
      assert.equal(saved.subarray(0, original.length).equals(original), true, 'isi lama tetap utuh');
      doc.destroy();
    });

    await test('Susunan halaman dokumen bertanda tangan yang semua halamannya terbaca tidak dibangun ulang', () => {
      /** Seperti dokumen bertanda tangan: kolom tanda tangan yang sudah berisi. */
      const signed = (doc) => {
        const field = doc.addObject({ FT: 'Sig', T: doc.newString('ttd'), V: doc.addObject({ Type: 'Sig' }) });
        doc.getTrailer().get('Root').put('AcroForm', doc.addObject({ Fields: [field], SigFlags: 3 }));
      };
      const make = (name, count, sign) =>
        makePdf(`${name}.pdf`, [{ text: 'Satu' }, { text: 'Dua' }], (doc) => {
          if (sign) signed(doc);
          core.getCatalog(doc).get('Pages').put('Count', count);
        });
      // Tercatat satu halaman: terbaca, jadi susunannya dibiarkan agar tidak ikut tersimpan sebagai perubahan.
      const kept = open(make('ttd-kurang', 1, true));
      assert.equal(core.hasDigitalSignatures(kept), true);
      assert.equal(kept.countPages(), 1);
      assert.equal(kept.wasRepaired(), false);
      assert.equal(core.healPageTree(kept), false);
      const original = fs.readFileSync(p('ttd-kurang.pdf'));
      const saved = Buffer.from(core.serializePdf(kept, { allowIncremental: true }).bytes);
      assert.equal(saved.subarray(0, original.length).equals(original), true, 'isi lama tetap utuh');
      assert.doesNotMatch(saved.subarray(original.length).toString('latin1'), /\/Kids|\/Count|\/Parent/, 'susunan halaman tidak ikut tersimpan');
      kept.destroy();
      // Tercatat sembilan: halaman ketiga dan seterusnya tidak terbaca, jadi tetap dibangun ulang agar dokumennya bisa dipakai.
      const healed = open(make('ttd-lebih', 9, true));
      assert.equal(healed.countPages(), 2);
      assert.equal(healed.wasRepaired(), true);
      healed.destroy();
      // Tanpa tanda tangan, catatan yang kurang tetap dibetulkan.
      const plain = open(make('polos-kurang', 1, false));
      assert.equal(plain.countPages(), 2);
      assert.equal(plain.wasRepaired(), true);
      plain.destroy();
    });

    /** MuPDF tiruan yang gagal membuka dokumen dengan `message`; `held` = salinan isi file yang belum dilepas. */
    const opening = (message) => {
      const lib = { held: 0, Document: { openDocument: () => { throw new Error(message); } } };
      lib.Buffer = class {
        constructor() {
          lib.held++;
        }
        destroy() {
          lib.held--;
        }
      };
      return lib;
    };

    await test('Pesan teknis berbahasa Inggris tidak sampai ke pengguna; file yang terlalu besar tidak disebut rusak', () => {
      const { error } = console;
      console.error = () => {};
      try {
        const doc = new mupdf.PDFDocument();
        let technical = null;
        try {
          doc.findPage(5);
        } catch (err) {
          technical = err;
        }
        assert.ok(technical, 'MuPDF seharusnya menolak halaman yang tidak ada');
        assert.equal(core.failure(technical, 'Dokumen gagal dibuka.').error, 'Dokumen gagal dibuka.');
        assert.equal(core.failure(new TypeError('x is not a function'), 'Gagal.').error, 'Gagal.');
        assert.equal(core.failure(new Error('Pilih halaman dulu.'), 'Gagal.').error, 'Pilih halaman dulu.');
        assert.deepEqual(core.failure(new core.PdfOpenError('PASSWORD_WRONG', 'Password salah.'), 'Gagal.'), { ok: false, error: 'Password salah.', code: 'PASSWORD_WRONG' });
      } finally {
        console.error = error;
      }
      const full = opening('malloc (3072744 bytes) failed');
      const bytes = { length: 1.6e9, subarray: () => Buffer.from('%PDF-1.7\n') };
      assert.throws(() => core.openPdfBytes(full, bytes), (err) => err.code === 'TOO_LARGE' && /1,6 GB/.test(err.message));
      assert.throws(() => core.readPdfFile(tmp), (err) => /folder/.test(err.message));
    });

    await test('Memori habis tidak disebut file rusak, dan setiap mesin menjawabnya dengan kode yang sama', () => {
      const small = Buffer.from('%PDF-1.7');
      for (const message of ['malloc (3072744 bytes) failed', 'calloc (12 x 4096 bytes) failed', 'realloc (8388608 bytes) failed', 'Array buffer allocation failed']) {
        const full = opening(message);
        assert.throws(() => core.openPdfBytes(full, small), (err) => err.code === 'OUT_OF_MEMORY' && !/rusak/.test(err.message) && /Tutup dokumen lain/.test(err.message), message);
        assert.equal(full.held, 0, 'salinan isi file dilepas lagi');
      }
      // Ukuran mustahil diminta oleh file yang memang rusak.
      for (const message of ['calloc (1073741824 x 40 bytes) failed (overflow)', 'cannot recognize version marker']) {
        const broken = opening(message);
        assert.throws(() => core.openPdfBytes(broken, small), (err) => err.code === 'INVALID', message);
        assert.equal(broken.held, 0);
      }
      const { error } = console;
      console.error = () => {};
      try {
        assert.deepEqual(core.failure(new Error('malloc (65536 bytes) failed'), 'Dokumen gagal diproses. File mungkin rusak.'), {
          ok: false,
          code: 'OUT_OF_MEMORY',
          error: 'Dokumen gagal diproses. Memori tidak cukup. Tutup dokumen lain yang terbuka, lalu coba lagi.',
        });
        assert.match(core.failure(new Error('realloc (65536 bytes) failed')).error, /^Memori tidak cukup/);
        const told = core.failure(new core.PdfOpenError('OUT_OF_MEMORY', 'Memori tidak cukup untuk ini.'), 'Gagal.');
        assert.deepEqual(told, { ok: false, error: 'Memori tidak cukup untuk ini.', code: 'OUT_OF_MEMORY' });
      } finally {
        console.error = error;
      }
      assert.equal(core.isOutOfMemory(new Error('"malloc.pdf" tidak bisa ditulis karena sedang dibuka aplikasi lain.')), false);
      assert.equal(core.isOutOfMemory(null), false);
    });

    await test('Batas waktu tidak habis hanya karena komputernya tidur', async () => {
      const { now } = performance;
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let fired = 0;
      let asleep = 0;
      performance.now = () => now.call(performance) + asleep;
      try {
        core.awakeTimeout(() => fired++, 400);
        const cancel = core.awakeTimeout(() => (fired += 100), 400);
        await wait(80);
        asleep = 3600e3;
        await wait(120);
        assert.equal(fired, 0);
        cancel();
        await wait(500);
        assert.equal(fired, 1);
      } finally {
        delete performance.now;
        if (performance.now !== now) performance.now = now;
      }
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian modul inti lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
