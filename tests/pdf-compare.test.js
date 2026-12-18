const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { comparePdfs } = require('../src/main/pdf-compare-engine');

const KEEP = process.env.PDF_COMPARE_KEEP; // folder untuk memeriksa hasilnya dengan mata

async function runTests() {
  const mupdf = await core.getMuPDF();
  const tmp = KEEP || fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-compare-test-'));
  fs.mkdirSync(tmp, { recursive: true });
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

  // -------------------------------------------------------------------------
  // Dokumen contoh
  // -------------------------------------------------------------------------
  const widths = new mupdf.Font('Helvetica');
  const measure = (text, size) => [...text].reduce((w, c) => w + widths.advanceGlyph(widths.encodeCharacter(c.codePointAt(0))) * size, 0);

  /** pages: [{ ops:[string], rotate, box, crop }] dengan font F1, F2 dan gambar Im0. */
  function save(name, pages, { options = 'compress', image = null, after = null } = {}) {
    const doc = new mupdf.PDFDocument();
    const resources = doc.newDictionary();
    const fonts = doc.newDictionary();
    fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')));
    fonts.put('F2', doc.addSimpleFont(new mupdf.Font('Helvetica-Bold')));
    resources.put('Font', fonts);
    if (image) {
      const images = doc.newDictionary();
      images.put('Im0', doc.addImage(new mupdf.Image(image)));
      resources.put('XObject', images);
    }
    const shared = doc.addObject(resources);
    for (const page of pages) {
      const obj = doc.addPage(page.box || [0, 0, 595, 842], page.rotate || 0, shared, page.ops.join('\n'));
      if (page.crop) obj.put('CropBox', page.crop);
      doc.insertPage(-1, obj);
    }
    after?.(doc);
    const target = p(name);
    fs.writeFileSync(target, Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return target;
  }
  const show = (text, x, y, size = 11, font = 'F1') => `BT /${font} ${size} Tf ${x} ${y} Td (${text.replace(/[\\()]/g, '\\$&')}) Tj ET`;

  /** Dokumen mengalir seperti dari pengolah kata: paragraf dibungkus, meluap ke halaman berikutnya, kop & kaki berulang. */
  function flow(name, blocks, { width = 451, footer = true, ...rest } = {}) {
    const pages = [];
    let y = 0;
    const newPage = () => {
      pages.push({ ops: [] });
      y = 742;
    };
    const room = (h) => (!pages.length || y - h < 90) && newPage();
    for (const block of blocks) {
      if (block.box) {
        room(block.box + 10);
        pages[pages.length - 1].ops.push(`q 0.2 0.4 0.8 rg 72 ${y - block.box} 160 ${block.box} re f 0 0 0 RG 0.7 w 72 ${y - block.box - 4} m 523 ${y - block.box - 4} l S Q`);
        y -= block.box + 24;
        continue;
      }
      let line = '';
      const put = () => {
        room(15);
        pages[pages.length - 1].ops.push(show(line, 72, y));
        y -= 15;
        line = '';
      };
      for (const word of block.split(' ')) {
        if (line && measure(`${line} ${word}`, 11) > width) put();
        line += (line ? ' ' : '') + word;
      }
      put();
      y -= 8;
    }
    if (footer) {
      pages.forEach((page, i) => {
        page.ops.push(show('PT Maju Bersama, Laporan Tahunan', 72, 800, 9), show(`Halaman ${i + 1} dari ${pages.length}`, 260, 40, 9));
      });
    }
    return save(name, pages, rest);
  }

  const VOCAB = 'anggaran belanja karyawan gudang pengiriman laporan bulan triwulan penjualan wilayah cabang target realisasi biaya operasional pemasaran produksi mutu pelanggan kontrak pemasok jadwal rapat direksi evaluasi kinerja rencana investasi mesin bahan baku persediaan pajak keuangan audit risiko proyek'.split(' ');
  const paragraph = (seed, words = 60) =>
    Array.from({ length: words }, (_, i) => (i % 13 === 5 ? String(1000 + ((seed * 7919 + i * 104729) % 9000)) : VOCAB[(seed * 31 + i * i * 7 + i * seed) % VOCAB.length])).join(' ');
  const PARAS = Array.from({ length: 30 }, (_, i) => paragraph(i + 1));
  const texts = (res) => res.pairs.flatMap((q) => q.changes.filter((c) => c.kind !== 'visual').map((c) => [c.kind, c.textA, c.textB]));
  const visuals = (res) => res.pairs.flatMap((q) => q.changes.filter((c) => c.kind === 'visual'));
  const statuses = (res) => res.pairs.map((q) => `${q.indexA ?? '-'}:${q.indexB ?? '-'} ${q.status}`);

  /** Teks yang benar-benar ada di bawah kotak norm sebuah halaman. */
  function textUnder(file, index, rect, password = '') {
    const doc = core.openAuthenticatedPdf(mupdf, file, password);
    const page = doc.loadPage(index);
    const [x0, y0, x1, y1] = core.getPageFrame(mupdf, page).fitzRectFromNorm(rect);
    const text = page.toStructuredText().copy([x0 + 1, (y0 + y1) / 2], [x1 - 1, (y0 + y1) / 2]);
    doc.destroy();
    return text.replace(/\s+/g, ' ').trim();
  }
  const noise = (seed) => {
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 120, 120], false);
    const data = px.getPixels();
    for (let i = 0; i < data.length; i++) data[i] = 60 + ((Math.floor(i / 36) * 7919 * seed) % 160);
    return Buffer.from(px.asPNG());
  };

  console.log('Menguji perbandingan dokumen di:', tmp);
  const base = flow('lama.pdf', PARAS);

  // -------------------------------------------------------------------------
  await test('dokumen yang sama dinyatakan identik, juga bila strukturnya disimpan ulang', async () => {
    const again = p('simpan-ulang.pdf');
    const doc = core.openAuthenticatedPdf(mupdf, base);
    fs.writeFileSync(again, Buffer.from(doc.saveToBuffer('garbage=4,decompress').asUint8Array()));
    doc.destroy();
    const res = must(await comparePdfs({ filePathA: base, filePathB: again, options: {} }));
    assert.equal(res.identical, true);
    assert.equal(res.summary.same, res.pageCountA);
    assert.equal(res.warnings, undefined);
  });

  await test('satu kata diganti: teks, kedua kotak, dan halaman lain tetap sama', async () => {
    const edited = [...PARAS];
    edited[2] = edited[2].replace(/\d{4}/, '1.234.567');
    const old = PARAS[2].match(/\d{4}/)[0];
    const file = flow('satu-kata.pdf', edited);
    const res = must(await comparePdfs({ filePathA: base, filePathB: file, options: {} }));
    assert.deepEqual(texts(res), [['replaced', old, '1.234.567']]);
    assert.deepEqual([res.identical, res.summary.changed, res.summary.same], [false, 1, res.pageCountA - 1]);
    assert.equal(visuals(res).length, 0, 'baris yang bergeser bukan perubahan gambar');
    const pair = res.pairs.find((q) => q.status === 'changed');
    assert.equal(textUnder(base, pair.indexA, pair.changes[0].rectsA[0]), old);
    assert.equal(textUnder(file, pair.indexB, pair.changes[0].rectsB[0]), '1.234.567');
  });

  await test('halaman disisipkan: hanya halaman itu yang dilaporkan, nomor halaman yang bergeser tidak', async () => {
    const page = (n, count, seed) => ({ ops: [show(`Bab ${seed}`, 72, 740, 16), ...paragraph(seed, 40).match(/(\S+ ?){1,8}/g).map((l, i) => show(l.trim(), 72, 700 - i * 18)), show(`Halaman ${n} dari ${count}`, 260, 40, 9)] });
    const a = save('bab-a.pdf', [1, 2, 3, 4, 5].map((s, i) => page(i + 1, 5, s)));
    const b = save('bab-b.pdf', [1, 2, 9, 3, 4, 5].map((s, i) => page(i + 1, 6, s)));
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.deepEqual(statuses(res), ['0:0 same', '1:1 same', '-:2 added', '2:3 same', '3:4 same', '4:5 same']);
    assert.match(res.warnings.join(' '), /Nomor halaman yang bergeser/);
    const back = must(await comparePdfs({ filePathA: b, filePathB: a, options: {} }));
    assert.deepEqual(statuses(back), ['0:0 same', '1:1 same', '2:- removed', '3:2 same', '4:3 same', '5:4 same']);
  });

  await test('halaman dipindah dikenali, termasuk bila isinya juga sedikit berubah', async () => {
    const page = (seed, extra = '') => ({ ops: [...`${paragraph(seed, 48)} ${extra}`.trim().match(/(\S+ ?){1,8}/g).map((l, i) => show(l.trim(), 72, 700 - i * 18))] });
    const a = save('pindah-a.pdf', [1, 2, 3, 4, 5].map((s) => page(s)));
    const b = save('pindah-b.pdf', [1, 3, 4, 2, 5].map((s) => page(s, s === 2 ? 'direvisi' : '')));
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.deepEqual(statuses(res), ['0:0 same', '2:1 same', '3:2 same', '1:3 moved', '4:4 same']);
    assert.deepEqual(texts(res), [['added', '', 'direvisi']]);
    assert.equal(res.summary.moved, 1);
  });

  await test('templat yang sama dengan data berbeda tidak salah dipasangkan (slip gaji)', async () => {
    const slip = (n) => ({ ops: ['SLIP GAJI KARYAWAN BULAN MEI', 'Gaji pokok dibayarkan melalui transfer bank', 'Tunjangan makan dan transportasi', 'Potongan pajak dan iuran wajib', `Nama: Karyawan${n}`, `Nomor induk: ${70000 + n * 37}`, `Diterima: Rp ${n * 1234567}`].map((l, i) => show(l, 72, 700 - i * 20)) });
    const a = save('slip-a.pdf', [1, 2, 3, 4, 5, 6].map(slip));
    const b = save('slip-b.pdf', [1, 3, 4, 5, 8, 6].map(slip));
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.deepEqual(statuses(res), ['0:0 same', '1:- removed', '2:1 same', '3:2 same', '4:3 same', '-:4 added', '5:5 same']);
  });

  await test('paragraf disisipkan: isi yang terdorong ke halaman berikutnya bukan perubahan', async () => {
    const added = 'Direksi menyetujui pembelian dua unit truk baru untuk cabang Surabaya mulai semester depan dengan pembayaran bertahap selama dua belas bulan.';
    const blocks = [...PARAS.slice(0, 6), { box: 60 }, ...PARAS.slice(6)];
    const a = flow('alir-a.pdf', blocks);
    const b = flow('alir-b.pdf', [blocks[0], added, ...blocks.slice(1)]);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {}, exportReportPath: p('alir.html'), exportAnnotatedPath: p('alir-tanda.pdf') }));
    assert.deepEqual(texts(res), [['added', '', added]]);
    assert.equal(visuals(res).length, 0, 'gambar dan garis ikut bergeser bersama teksnya');
    const narrow = must(await comparePdfs({ filePathA: a, filePathB: flow('alir-c.pdf', blocks, { width: 380 }), options: { visual: false } }));
    assert.deepEqual(texts(narrow), [], 'paragraf yang dibungkus ulang');
  });

  await test('pemenggalan kata dan ligatur bukan perubahan; angka dan pangkat tetap perubahan', async () => {
    const page = (lines) => [{ ops: lines.map((l, i) => show(l, 72, 700 - i * 20)) }];
    const a = save('penggal-a.pdf', page(['Kinerja perusahaan membaik tahun ini', 'Luas 10\xb2 meter dan suhu -5 derajat', 'Harga 1.000 rupiah, lunas']));
    const b = save('penggal-b.pdf', page(['Kinerja perusa-', 'haan membaik tahun ini', 'Luas 102 meter dan suhu 5 derajat', 'Harga 1000 rupiah lunas']));
    const strict = texts(must(await comparePdfs({ filePathA: a, filePathB: b, options: { visual: false } })));
    assert.deepEqual(strict.map((c) => c[2]), ['102', '5', '1000 rupiah']);
    const loose = texts(must(await comparePdfs({ filePathA: a, filePathB: b, options: { visual: false, ignorePunctuation: true } })));
    assert.deepEqual(loose.map((c) => c[2]), ['102', '5', '1000'], 'tanda baca yang mengubah nilai tidak boleh diabaikan');
  });

  await test('abaikan huruf besar-kecil', async () => {
    const a = save('huruf-a.pdf', [{ ops: [show('Syarat Dan Ketentuan berlaku', 72, 700)] }]);
    const b = save('huruf-b.pdf', [{ ops: [show('syarat dan ketentuan BERLAKU penuh', 72, 700)] }]);
    assert.deepEqual(texts(must(await comparePdfs({ filePathA: a, filePathB: b, options: { ignoreCase: true, visual: false } }))), [['added', '', 'penuh']]);
    assert.equal(texts(must(await comparePdfs({ filePathA: a, filePathB: b, options: { visual: false } })))[0][1], 'Syarat Dan Ketentuan berlaku');
  });

  await test('gambar, garis, dan arsiran tipis yang berubah ditunjuk tepat di tempatnya', async () => {
    const page = (extra) => [{ ops: [show('Denah lantai dua', 72, 760, 14), 'q 1 0 0 RG 1 w 72 500 m 300 500 l S Q', 'q 100 0 0 100 400 600 cm /Im0 Do Q', ...extra] }];
    const a = save('gambar-a.pdf', page(['q 0 0 0 RG 0.5 w 72 300 m 400 300 l S Q']), { image: noise(3) });
    const same = save('gambar-a2.pdf', page(['q 0 0 0 RG 0.5 w 72 300.3 m 400 300.3 l S Q']), { image: noise(3) });
    assert.equal(must(await comparePdfs({ filePathA: a, filePathB: same, options: {} })).identical, true, 'geseran di bawah satu piksel');
    const b = save('gambar-b.pdf', page(['q 0.96 0.96 0.9 rg 72 100 200 60 re f Q']), { image: noise(5) });
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.equal(texts(res).length, 0);
    const near = (r, [x0, y0, x1, y1]) => [r.xNorm * 595 - x0, (1 - r.yNorm) * 842 - y1, (r.xNorm + r.wNorm) * 595 - x1, (1 - r.yNorm - r.hNorm) * 842 - y0].every((d) => Math.abs(d) < 10);
    const boxes = visuals(res).map((c) => c.rectsB[0]);
    assert.equal(boxes.length, 3, JSON.stringify(boxes));
    for (const want of [[400, 600, 500, 700], [72, 300, 400, 300], [72, 100, 272, 160]]) assert.ok(boxes.some((r) => near(r, want)), `${want} tidak ada di ${JSON.stringify(boxes)}`);
    const off = must(await comparePdfs({ filePathA: a, filePathB: b, options: { visual: false } }));
    assert.match(off.warnings.join(' '), /tidak dibandingkan karena pilihan itu dimatikan/);
  });

  await test('warna tulisan yang berubah tidak luput', async () => {
    const a = save('warna-a.pdf', [{ ops: [show('Nilai akhir: LULUS semua', 72, 700)] }]);
    const b = save('warna-b.pdf', [{ ops: [`q 1 0 0 rg ${show('Nilai akhir: LULUS semua', 72, 700)} Q`] }]);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.deepEqual([res.identical, texts(res).length, visuals(res).length], [false, 0, 1]);
  });

  await test('halaman pindaian: dipasangkan dari gambarnya, satu angka yang berubah ketemu', async () => {
    const scan = (lines) => {
      const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 1240, 1754], false);
      px.clear(255);
      const device = new mupdf.DrawDevice(mupdf.Matrix.scale(1240 / 595, 1240 / 595), px);
      const text = new mupdf.Text();
      lines.forEach((l, i) => text.showString(widths, [13, 0, 0, -13, 72, 100 + i * 24], l));
      device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1);
      device.close();
      return Buffer.from(px.asJPEG(70));
    };
    const book = (name, list) => {
      const doc = new mupdf.PDFDocument();
      for (const bytes of list) {
        const res = doc.newDictionary();
        const x = doc.newDictionary();
        x.put('Im0', doc.addImage(new mupdf.Image(bytes)));
        res.put('XObject', x);
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'q 595 0 0 842 0 0 cm /Im0 Do Q'));
      }
      fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('compress').asUint8Array()));
      doc.destroy();
      return p(name);
    };
    const letter = (seed, amount) => [...paragraph(seed, 70 + seed * 20).match(/(\S+ ?){1,6}/g).map((l) => l.trim()), `Jumlah Rp ${amount}`];
    const a = book('pindai-a.pdf', [scan(letter(1, '4.100.000')), scan(letter(2, '250.000'))]);
    const b = book('pindai-b.pdf', [scan(letter(5, '7.000')), scan(letter(1, '4.700.000')), scan(letter(2, '250.000'))]);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.deepEqual(statuses(res), ['-:0 added', '0:1 changed', '1:2 same']);
    assert.equal(visuals(res).length, 1);
    const r = visuals(res)[0].rectsB[0];
    assert.ok(r.wNorm < 0.06 && r.hNorm < 0.04, JSON.stringify(r));
    assert.match(res.warnings.join(' '), /pindaian tanpa teks/);
  });

  await test('halaman berotasi dengan CropBox bergeser: kotak dan tanda jatuh di kata yang benar', async () => {
    for (const rotate of [90, 180, 270]) {
      const page = (amount) => [{ rotate, box: [0, 0, 700, 900], crop: [50, 30, 645, 872], ops: [show('Nilai kontrak sebesar', 120, 500, 14), show(amount, 270, 500, 14), show('rupiah sesuai perjanjian', 360, 500, 14)] }];
      const a = save(`putar-a${rotate}.pdf`, page('5.000.000'));
      const b = save(`putar-b${rotate}.pdf`, page('6.500.000'));
      const out = p(`putar-tanda${rotate}.pdf`);
      const res = must(await comparePdfs({ filePathA: a, filePathB: b, exportAnnotatedPath: out, options: {} }));
      assert.deepEqual(texts(res), [['replaced', '5.000.000', '6.500.000']]);
      const doc = core.openAuthenticatedPdf(mupdf, b);
      const pg = doc.loadPage(0);
      const hit = pg.search('6.500.000')[0][0];
      const want = [Math.min(hit[0], hit[2], hit[4], hit[6]), Math.min(hit[1], hit[3], hit[5], hit[7])];
      const [x0, y0] = core.getPageFrame(mupdf, pg).fitzRectFromNorm(res.pairs[0].changes[0].rectsB[0]);
      assert.ok(Math.hypot(x0 - want[0], y0 - want[1]) < 4, `${rotate}: ${[x0, y0]} vs ${want}`);
      doc.destroy();
      const marked = core.openAuthenticatedPdf(mupdf, out);
      const annot = marked.loadPage(0).getAnnotations().find((x) => x.getType() === 'Highlight');
      const bounds = annot.getBounds();
      assert.ok(Math.abs(bounds[0] - want[0]) < 8 && Math.abs(bounds[1] - want[1]) < 8, `${rotate}: ${bounds} vs ${want}`);
      marked.destroy();
    }
  });

  await test('ukuran halaman yang berubah dilaporkan walau isinya sama', async () => {
    const ops = [show('Isi yang sama', 72, 600)];
    const a = save('a4.pdf', [{ ops }]);
    const b = save('letter.pdf', [{ ops, box: [0, 0, 612, 842] }]);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, options: {} }));
    assert.equal(res.identical, false);
    assert.deepEqual([res.pairs[0].changes.length, res.pairs[0].changes[0].textA, res.pairs[0].changes[0].textB], [1, '210 × 297 mm', '216 × 297 mm']);
  });

  await test('PDF bertanda: sorotan di kata yang berubah, catatan untuk teks dan halaman yang dihapus, password tetap', async () => {
    const page = (lines) => ({ ops: lines.map((l, i) => show(l, 72, 700 - i * 20)) });
    const a = save('tanda-a.pdf', [page(['Pasal satu tentang upah', 'Denda keterlambatan sebesar dua persen', 'Berlaku sejak tanda tangan']), page(paragraph(3, 24).match(/(\S+ ?){1,6}/g))]);
    const options = 'compress,encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-1';
    const b = save('tanda-b.pdf', [page(['Pasal satu tentang gaji pokok', 'Berlaku sejak tanda tangan'])], { options });
    const out = p('tanda-hasil.pdf');
    const before = fs.readFileSync(b);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, passwordB: 'buka', exportAnnotatedPath: out, options: {} }));
    assert.deepEqual(statuses(res), ['0:0 changed', '1:- removed']);
    assert.deepEqual([res.annotatedPath, res.outputPath, res.outputSize], [out, out, fs.statSync(out).size]);
    assert.deepEqual(fs.readFileSync(b), before, 'dokumen asli tidak disentuh');
    assert.throws(() => core.openAuthenticatedPdf(mupdf, out), { code: 'PASSWORD_REQUIRED' });
    const doc = core.openAuthenticatedPdf(mupdf, out, 'buka');
    const annots = doc.loadPage(0).getAnnotations().map((x) => [x.getType(), x.getContents()]);
    assert.ok(annots.some(([t, c]) => t === 'Highlight' && c === 'Diganti. Sebelumnya: upah'), JSON.stringify(annots));
    assert.ok(annots.some(([t, c]) => t === 'Text' && c === 'Dihapus: Denda keterlambatan sebesar dua persen\n(di dokumen lama sesudah "Pasal satu tentang upah")'), JSON.stringify(annots));
    assert.ok(annots.some(([t, c]) => t === 'Text' && c.startsWith('Halaman 2 dokumen lama dihapus. Isinya:')), JSON.stringify(annots));
    doc.destroy();
  });

  await test('dokumen baru bertanda tangan digital: tanda disimpan sebagai revisi tambahan', async () => {
    const signed = save('ttd.pdf', [{ ops: [show('Perjanjian kerja versi dua', 72, 700)] }], {
      after(doc) {
        const sig = doc.newDictionary();
        sig.put('Type', doc.newName('Sig'));
        sig.put('Filter', doc.newName('Adobe.PPKLite'));
        const field = doc.newDictionary();
        field.put('FT', doc.newName('Sig'));
        field.put('T', doc.newString('Tanda1'));
        field.put('V', doc.addObject(sig));
        const form = doc.newDictionary();
        const fields = doc.newArray();
        fields.push(doc.addObject(field));
        form.put('Fields', fields);
        core.getCatalog(doc).put('AcroForm', form);
      },
    });
    const a = save('ttd-lama.pdf', [{ ops: [show('Perjanjian kerja versi satu', 72, 700)] }]);
    const out = p('ttd-tanda.pdf');
    const res = must(await comparePdfs({ filePathA: a, filePathB: signed, exportAnnotatedPath: out, options: {} }));
    const original = fs.readFileSync(signed);
    assert.ok(fs.readFileSync(out).subarray(0, original.length).equals(original), 'byte yang ditandatangani harus utuh');
    assert.match(res.warnings.join(' '), /tanda tangan digital/i);
  });

  await test('laporan HTML mandiri, berisi kedua sisi, dan nama file tidak bisa menyisipkan skrip', async () => {
    const a = save("a & 'b'.pdf", [{ ops: [show('Biaya <script>alert(1)</script> lama', 72, 700)] }]);
    const b = save('baru.pdf', [{ ops: [show('Biaya <img src=x> baru', 72, 700)] }]);
    const out = p('laporan.html');
    const res = must(await comparePdfs({ filePathA: a, filePathB: b, exportReportPath: out, options: {} }));
    const html = fs.readFileSync(out, 'utf8');
    assert.equal(res.reportPath, out);
    assert.equal((html.match(/src="data:image\/jpeg;base64,/g) || []).length, 2);
    assert.ok(!/<script|<img src=x|https?:/.test(html));
    assert.ok(html.includes('&#60;img src=x&#62;') && html.includes('a &#38; &#39;b&#39;.pdf') && html.includes('class="m '));
  });

  await test('isi komentar: catatan yang diubah, ditambah, dihapus, dan dibalas dilaporkan satu kali; bisa diabaikan', async () => {
    const commented = (name, notes, ops = [show('Pasal 1 tentang sewa gedung kantor pusat', 72, 700), show('Pasal 2 tentang cara pembayaran sewa', 72, 660)]) =>
      save(name, [{ ops }], {
        after(doc) {
          const page = doc.loadPage(0);
          for (const { type = 'Text', at, text, reply } of notes) {
            const annot = page.createAnnotation(type);
            if (type === 'Highlight') annot.setQuadPoints([[at[0], at[1], at[2], at[1], at[0], at[3], at[2], at[3]]]);
            else annot.setRect(type === 'Text' ? [at[0], at[1], at[0] + 20, at[1] + 20] : at);
            annot.setContents(text);
            annot.setAuthor('Sari');
            annot.update();
            if (!reply) continue;
            const answer = page.createAnnotation('Text');
            answer.setRect([at[0], at[1], at[0] + 20, at[1] + 20]);
            answer.setContents(reply);
            answer.setAuthor('Budi');
            answer.getObject().put('IRT', annot.getObject());
            answer.setFlags(2);
            answer.update();
          }
          page.destroy();
        },
      });
    const run = async (a, b, options = {}, more = {}) => must(await comparePdfs({ filePathA: a, filePathB: b, options, ...more }));
    const kinds = (res) => res.pairs[0].changes.map((c) => [c.kind, c.textA, c.textB]);
    const note = (text, extra) => ({ at: [400, 100], text, ...extra });

    const first = commented('catatan-a.pdf', [note('Harga belum cocok')]);
    const edited = commented('catatan-b.pdf', [note('Harga sudah cocok')]);
    const changed = await run(first, edited);
    assert.deepEqual(kinds(changed), [['comment', 'Harga belum cocok', 'Harga sudah cocok']]);
    assert.deepEqual([changed.identical, changed.summary.commentChanges, changed.summary.visualChanges, changed.summary.textChanges, changed.summary.changed], [false, 1, 0, 0, 1]);
    assert.equal((await run(first, commented('catatan-c.pdf', [note('harga BELUM cocok')]), { ignoreCase: true })).identical, true);
    assert.equal((await run(first, commented('catatan-d.pdf', [note('Harga belum cocok')]))).identical, true);
    assert.deepEqual(kinds(await run(first, commented('catatan-e.pdf', [note('Harga belum cocok', { reply: 'Sudah saya perbaiki' })]))), [['comment', 'Harga belum cocok', 'Harga belum cocok\nBudi: Sudah saya perbaiki']]);

    // Ikon dan sorotan milik komentar yang dilaporkan tidak muncul lagi sebagai perubahan gambar.
    const clean = commented('catatan-bersih.pdf', []);
    const marked = commented('catatan-sorot.pdf', [note('Tambahkan denda'), { type: 'Highlight', at: [72, 130, 200, 145], text: 'Sebutkan alamatnya' }]);
    assert.deepEqual(kinds(await run(clean, marked)).map(([kind, , b]) => [kind, b]).sort(), [['comment', 'Sebutkan alamatnya'], ['comment', 'Tambahkan denda']]);
    assert.deepEqual(kinds(await run(marked, clean)).map(([kind, a]) => [kind, a]).sort(), [['comment', 'Sebutkan alamatnya'], ['comment', 'Tambahkan denda']]);

    // Perubahan gambar di bawah komentar baru tidak boleh ikut hilang.
    const box = ['q 0.9 0.2 0.2 rg 300 300 80 80 re f Q'];
    const under = await run(commented('gambar-a.pdf', [], box), commented('gambar-b.pdf', [{ type: 'Square', at: [290, 450, 400, 560], text: 'Cek gambar ini' }], ['q 0.2 0.3 0.9 rg 300 300 80 80 re f Q']));
    assert.deepEqual([under.summary.commentChanges, under.summary.visualChanges], [1, 1]);

    const without = await run(clean, marked, { comments: false });
    assert.deepEqual([without.identical, without.pairs[0].status], [true, 'same']);
    const words = await run(commented('kata-a.pdf', [note('x')], [show('Harga sewa 100', 72, 700)]), commented('kata-b.pdf', [], [show('Harga sewa 200', 72, 700)]), { comments: false });
    assert.deepEqual(kinds(words), [['replaced', '100', '200']]);

    const out = [p('catatan-laporan.html'), p('catatan-bertanda.pdf')];
    await run(first, edited, {}, { exportReportPath: out[0], exportAnnotatedPath: out[1] });
    const html = fs.readFileSync(out[0], 'utf8');
    assert.ok(html.includes('1 perubahan komentar') && html.includes('<del>Harga belum cocok</del> <ins>Harga sudah cocok</ins>'));
    const doc = new mupdf.PDFDocument(fs.readFileSync(out[1]));
    const texts = doc.loadPage(0).getAnnotations().map((a) => a.getContents());
    doc.destroy();
    assert.ok(texts.includes('Isi komentar diubah. Sebelumnya: Harga belum cocok') && texts.includes('Harga sudah cocok'), texts.join(' | '));
  });

  await test('bentuk hasil lama tetap ada untuk pemanggil tanpa options', async () => {
    const a = save('bentuk-a.pdf', [{ ops: [show('Versi satu', 72, 700)] }, { ops: [show('Tetap', 72, 700)] }]);
    const b = save('bentuk-b.pdf', [{ ops: [show('Versi dua', 72, 700), show('Baris tambahan', 72, 670)] }, { ops: [show('Tetap', 72, 700)] }]);
    const res = must(await comparePdfs({ filePathA: a, filePathB: b }));
    assert.deepEqual([res.pagesA, res.pagesB, res.totalAdded, res.totalRemoved, res.visualChangedPages, res.fileNameB], [2, 2, 2, 1, 1, 'bentuk-b.pdf']);
    assert.deepEqual([res.pages[0].hasChanges, res.pages[1].hasChanges, res.pages[0].pageNumber], [true, false, 1]);
    for (const key of ['imgADataUrl', 'imgBDataUrl', 'diffDataUrl']) assert.ok(res.pages[0][key].startsWith('data:image/png;base64,'), key);
    assert.ok(res.pages[0].textDiff.some((d) => d.type === 'added' && d.text.includes('dua')));
  });

  await test('masukan yang salah menghasilkan pesan jelas dan sisi yang dimaksud', async () => {
    fs.writeFileSync(p('rusak.pdf'), 'ini bukan pdf');
    const bad = await comparePdfs({ filePathA: base, filePathB: p('rusak.pdf'), options: {} });
    assert.deepEqual([bad.ok, bad.code, bad.side], [false, 'INVALID', 'B']);
    assert.match(bad.error, /^Dokumen baru \(rusak\.pdf\)/);
    const locked = await comparePdfs({ filePathA: p('tanda-b.pdf'), filePathB: base, options: {} });
    assert.deepEqual([locked.ok, locked.code, locked.side], [false, 'PASSWORD_REQUIRED', 'A']);
    const self = await comparePdfs({ filePathA: base, filePathB: p('satu-kata.pdf'), exportAnnotatedPath: p('satu-kata.pdf'), options: {} });
    assert.equal(self.ok, false);
    assert.match(self.error, /tidak boleh menimpa/);
    assert.equal((await comparePdfs()).ok, false);
  });

  await test('300 halaman yang semuanya sedikit berubah selesai dalam waktu wajar', async () => {
    const book = (name, year) => save(name, Array.from({ length: 300 }, (_, i) => ({ ops: [show(`Laporan ${year}`, 72, 800, 9), ...paragraph(i + 1, 200).match(/(\S+ ?){1,8}/g).map((l, k) => show(l.trim(), 72, 740 - k * 16))] })));
    const steps = [];
    const started = Date.now();
    const res = must(await comparePdfs({ filePathA: book('tebal-a.pdf', 2024), filePathB: book('tebal-b.pdf', 2025), options: {} }, (s) => steps.push(s)));
    const seconds = (Date.now() - started) / 1000;
    console.log(`         300 halaman: ${seconds.toFixed(1)} detik`);
    assert.equal(res.summary.changed, 300);
    assert.equal(res.summary.textChanges, 300);
    assert.equal(res.summary.visualChanges, 0);
    assert.ok(seconds < 120, `${seconds} detik`);
    assert.ok(steps.every((s, i) => !i || s.current >= steps[i - 1].current), 'kemajuan tidak boleh mundur');
    assert.equal(steps.at(-1).current, steps.at(-1).total);
  });

  if (!KEEP) fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${passed}/${total} tes perbandingan lulus.`);
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
