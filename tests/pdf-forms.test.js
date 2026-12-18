const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const forms = require('../src/main/pdf-forms-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const { Matrix, ColorSpace } = mupdf;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-forms-test-'));
  const p = (name) => path.join(tmp, name);
  let total = 0;
  let passed = 0;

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

  // ===== bantuan =====================================================================================
  const open = (file, pw = '') => core.openAuthenticatedPdf(mupdf, file, pw);

  /** PDF uji: [{ text, rotate, crop, ops }]. `inherit` = Resources dan MediaBox hanya ada di induk halaman. */
  function makePdf(name, pages, { inherit = false, after = null, save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const resources = () => {
      const fonts = doc.newDictionary();
      fonts.put('F1', font);
      const res = doc.newDictionary();
      res.put('Font', fonts);
      return res;
    };
    for (const pg of pages) {
      const obj = doc.addPage([0, 0, 595, 842], pg.rotate || 0, resources(), `BT /F1 14 Tf 80 600 Td (${pg.text || ''}) Tj ET\n${pg.ops || ''}`);
      if (pg.crop) obj.put('CropBox', pg.crop);
      if (inherit) {
        obj.delete('Resources');
        obj.delete('MediaBox');
      }
      doc.insertPage(-1, obj);
    }
    if (inherit) {
      const parent = doc.getTrailer().get('Root', 'Pages');
      parent.put('Resources', resources());
      parent.put('MediaBox', [0, 0, 595, 842]);
    }
    if (after) after(doc);
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(save).asUint8Array()));
    doc.destroy();
    return p(name);
  }

  /** Ubah objek mentah sebuah PDF lalu simpan sebagai file baru. */
  function rewrite(from, name, change) {
    const doc = open(from);
    change(doc, doc.getTrailer().get('Root'));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer('').asUint8Array()));
    doc.destroy();
    return p(name);
  }
  function dictOf(doc, entries) {
    const dict = doc.newDictionary();
    for (const [key, value] of Object.entries(entries)) dict.put(key, value);
    return dict;
  }
  function arrayOf(doc, values) {
    const arr = doc.newArray();
    values.forEach((v) => arr.push(v));
    return arr;
  }

  const nameOf = (o) => (o.isName() ? o.asName() : '');

  function must(result) {
    assert.ok(result.ok, result.error);
    if (result.outputPath && fs.statSync(result.outputPath).isFile()) assert.equal(fs.statSync(result.outputPath).size, result.outputSize, 'ukuran file dilaporkan benar');
    return result;
  }
  const save = async (filePath, name, payload) => must(await forms.fillAndCreateFormFields({ filePath, outputPath: p(name), ...payload })).outputPath;
  const inspect = async (filePath, password) => must(await forms.inspectFormFields({ filePath, password })).fields;
  const named = (list, name) => list.filter((f) => f.name === name);
  const one = (list, name) => {
    const found = named(list, name);
    assert.equal(found.length, 1, `kolom ${name}: ${found.length} kotak`);
    return found[0];
  };
  const at = (pageIndex, xNorm, yNorm, wNorm = 0.3, hNorm = 0.03) => ({ pageIndex, xNorm, yNorm, wNorm, hNorm });
  const boxOf = (f) => [f.xNorm, f.yNorm, f.xNorm + f.wNorm, f.yNorm + f.hNorm];
  function near(actual, expected, tolerance, message) {
    assert.ok(actual && actual.length === expected.length && actual.every((v, i) => Math.abs(v - expected[i]) <= tolerance), `${message}: ${actual?.map((v) => v.toFixed(4))} ≠ ${expected}`);
  }

  function render(file, pageIndex = 0, scale = 1, password = '') {
    const doc = open(file, password);
    const px = doc.loadPage(pageIndex).toPixmap(Matrix.scale(scale, scale), ColorSpace.DeviceRGB, false, true);
    const image = { w: px.getWidth(), h: px.getHeight(), data: px.getPixels().slice() };
    doc.destroy();
    return image;
  }
  /** Jumlah piksel yang jelas berbeda; selisih kecil di tepi huruf (anti-alias) tidak dihitung. */
  function difference(a, b, threshold = 40) {
    assert.deepEqual([a.w, a.h], [b.w, b.h]);
    let n = 0;
    for (let i = 0; i < a.data.length; i += 3) {
      if (Math.max(Math.abs(a.data[i] - b.data[i]), Math.abs(a.data[i + 1] - b.data[i + 1]), Math.abs(a.data[i + 2] - b.data[i + 2])) > threshold) n++;
    }
    return n;
  }
  /** Kotak pembungkus piksel berwarna tertentu, ternormalisasi 0..1 (null bila tidak ada). */
  function colorBox(image, matches) {
    let [x0, y0, x1, y1] = [1e9, 1e9, -1, -1];
    for (let i = 0; i < image.data.length; i += 3) {
      if (!matches(image.data[i], image.data[i + 1], image.data[i + 2])) continue;
      const x = (i / 3) % image.w;
      const y = Math.floor(i / 3 / image.w);
      [x0, y0, x1, y1] = [Math.min(x0, x), Math.min(y0, y), Math.max(x1, x), Math.max(y1, y)];
    }
    return x1 < 0 ? null : [x0 / image.w, y0 / image.h, (x1 + 1) / image.w, (y1 + 1) / image.h];
  }
  const isRed = (r, g, b) => r > 200 && g < 70 && b < 70;
  const darkIn = (image, f) => {
    let n = 0;
    for (let y = Math.round(f.yNorm * image.h); y < (f.yNorm + f.hNorm) * image.h; y++)
      for (let x = Math.round(f.xNorm * image.w); x < (f.xNorm + f.wNorm) * image.w; x++) if (image.data[(y * image.w + x) * 3] < 110) n++;
    return n;
  };
  /** Baris teks halaman: isi, arah tulisan, dan kotaknya (0..1). */
  function textLines(file, pageIndex = 0, password = '') {
    const doc = open(file, password);
    const page = doc.loadPage(pageIndex);
    const [bx, by, ex, ey] = page.getBounds();
    const lines = [];
    page.toStructuredText('preserve-whitespace').walk({
      beginLine(b, _wmode, dir) {
        lines.push({ text: '', dir: dir.slice(), box: [(b[0] - bx) / (ex - bx), (b[1] - by) / (ey - by), (b[2] - bx) / (ex - bx), (b[3] - by) / (ey - by)] });
      },
      onChar(c) {
        lines[lines.length - 1].text += c;
      },
    });
    doc.destroy();
    return lines;
  }
  const pageText = (file, pageIndex = 0, password = '') => textLines(file, pageIndex, password).map((l) => l.text).join('\n');

  /** Jenis anotasi yang tersisa di sebuah halaman. */
  function annotKinds(file, pageIndex = 0) {
    const doc = open(file);
    const annots = doc.findPage(pageIndex).get('Annots');
    const kinds = [];
    for (let i = 0; !annots.isNull() && i < annots.length; i++) kinds.push(annots.get(i).get('Subtype').asName());
    doc.destroy();
    return kinds;
  }

  /** Isi sebuah objek beserta turunannya, tanpa nomor objek. Rujukan ke halaman dan ke induk tidak diikuti. */
  function objectText(ref) {
    const obj = ref.resolve();
    const parts = [];
    if (obj.isArray()) {
      for (let i = 0; i < obj.length; i++) parts.push(objectText(obj.get(i)));
      return `[${parts.join(' ')}]`;
    }
    if (!obj.isDictionary()) return String(obj);
    if (nameOf(obj.get('Type')) === 'Page') return 'halaman';
    obj.forEach((value, key) => ['AP', 'P', 'Parent', 'Kids'].includes(key) || parts.push(`/${key} ${objectText(value)}`));
    return `<<${parts.sort().join(' ')}>>`;
  }
  /** Kamus semua kotak formulir beserta kolom induknya, berurut seperti di halaman. */
  function widgetTexts(file) {
    const doc = open(file);
    const out = [];
    for (let i = 0; i < doc.countPages(); i++) {
      const annots = doc.findPage(i).get('Annots');
      for (let k = 0; !annots.isNull() && k < annots.length; k++) {
        const parent = annots.get(k).get('Parent');
        out.push(objectText(annots.get(k)) + (parent.isNull() ? '' : ` ← ${objectText(parent)}`));
      }
    }
    doc.destroy();
    return out;
  }

  /**
   * Periksa struktur formulir: setiap kotak di halaman tercapai dari Fields, induk–anak cocok, nama kolom
   * tidak kembar, dan setiap kotak punya penampilan serta status yang sah.
   */
  function checkTree(file, password = '', { twins = false } = {}) {
    const doc = open(file, password);
    const root = doc.getTrailer().get('Root');
    const onPages = new Map();
    for (let i = 0; i < doc.countPages(); i++) {
      const pageRef = doc.findPage(i);
      const annots = pageRef.get('Annots');
      for (let k = 0; !annots.isNull() && k < annots.length; k++) {
        const a = annots.get(k);
        if (a.get('Subtype').asName() !== 'Widget') continue;
        assert.ok(a.isIndirect() && !onPages.has(a.asIndirect()), 'kotak tercatat sekali di halaman');
        assert.equal(a.get('P').asIndirect(), pageRef.asIndirect(), 'kotak menunjuk halamannya');
        onPages.set(a.asIndirect(), a);
      }
    }
    const loose = new Set(onPages.keys());
    const names = [];
    const seen = new Set();
    const visit = (node, parent, prefix) => {
      const id = node.asIndirect();
      assert.ok(!seen.has(id), 'kolom tercatat sekali');
      seen.add(id);
      if (parent) assert.equal(node.get('Parent').asIndirect(), parent.asIndirect(), 'Parent cocok dengan Kids');
      else assert.ok(node.get('Parent').isNull(), 'kolom teratas tanpa Parent');
      const own = node.get('T').isString() ? node.get('T').asString() : '';
      const name = own && prefix ? `${prefix}.${own}` : own || prefix;
      const kids = node.get('Kids');
      const list = [];
      for (let i = 0; !kids.isNull() && i < kids.length; i++) list.push(kids.get(i));
      if (own && !list.some((k) => k.get('T').isString())) names.push(name);
      loose.delete(id);
      list.forEach((k) => visit(k, node, name));
    };
    const fields = root.get('AcroForm', 'Fields');
    for (let i = 0; !fields.isNull() && i < fields.length; i++) visit(fields.get(i), null, '');
    if (!twins) assert.equal(new Set(names).size, names.length, `nama kolom tidak kembar: ${names}`);
    assert.equal(loose.size, 0, 'semua kotak terdaftar di Fields');
    for (const widget of onPages.values()) {
      const normal = widget.get('AP', 'N');
      if (normal.isStream()) continue;
      assert.ok(normal.isDictionary(), 'kotak punya penampilan');
      const states = ['Off'];
      normal.forEach((_value, key) => states.push(key));
      assert.ok(states.includes(nameOf(widget.get('AS'))), `status ${widget.get('AS')} ada di penampilannya`);
    }
    assert.ok(!root.get('AcroForm', 'NeedAppearances').isBoolean() || !root.get('AcroForm', 'NeedAppearances').asBoolean(), 'tidak meminta pembaca PDF menggambar ulang');
    doc.destroy();
    return names;
  }

  console.log('\nMenjalankan pengujian formulir (pdf-forms-engine)...\n');
  try {
    // ===== letak, struktur, jenis ====================================================================
    await test('Kolom baru jatuh tepat di tempatnya dan teksnya tegak di halaman 0/90/180/270 dengan CropBox geser', async () => {
      const src = makePdf('putar.pdf', [0, 90, 180, 270].map((rotate) => ({ text: 'Isi', rotate, crop: [40, 60, 540, 760] })), { inherit: true });
      const rect = { xNorm: 0.2, yNorm: 0.3, wNorm: 0.4, hNorm: 0.05 };
      const file = await save(src, 'putar-isi.pdf', { newFields: [0, 1, 2, 3].map((pageIndex) => ({ kind: 'text', name: `kolom${pageIndex}`, pageIndex, ...rect, value: 'Tegak', backgroundColor: '#ff0000', textColor: '#0000ff' })) });
      const list = await inspect(file);
      const flat = must(await forms.flattenPdf({ filePath: file, outputPath: p('putar-rata.pdf') })).outputPath;
      for (let i = 0; i < 4; i++) near(boxOf(one(list, `kolom${i}`)), [0.2, 0.3, 0.6, 0.35], 0.001, `letak yang dibaca, rotasi ${i * 90}`);
      for (let i = 0; i < 4; i++) {
        near(colorBox(render(file, i, 2), isRed), [0.2, 0.3, 0.6, 0.35], 0.006, `letak di gambar, rotasi ${i * 90}`);
        const line = textLines(flat, i).find((l) => l.text.trim() === 'Tegak');
        assert.ok(line && line.dir[0] > 0.99, `teks mendatar, rotasi ${i * 90}: ${line?.dir}`);
        assert.ok(line.box[0] >= 0.2 && line.box[1] >= 0.29 && line.box[2] <= 0.6 && line.box[3] <= 0.36, `teks di dalam kotaknya: ${line.box}`);
        assert.match(pageText(flat, i), /Isi/, 'isi halaman tetap ada');
      }
      checkTree(file);
    });

    await test('Dua kolom bernama sama menjadi satu kolom dengan beberapa kotak, bukan formulir rusak', async () => {
      const src = makePdf('kembar.pdf', [{ text: 'Satu' }, { text: 'Dua' }]);
      const file = await save(src, 'kembar-isi.pdf', { newFields: [{ kind: 'text', name: 'nama', value: 'Siti', ...at(0, 0.1, 0.1) }, { kind: 'text', name: 'nama', ...at(1, 0.1, 0.1) }, { kind: 'text', name: 'kota', ...at(0, 0.1, 0.2) }] });
      assert.deepEqual(checkTree(file), ['nama', 'kota']);
      assert.deepEqual(named(await inspect(file), 'nama').map((f) => [f.pageIndex, f.value, f.boxCount]), [[0, 'Siti', 2], [1, 'Siti', 2]]);
      // Menyusul di penyimpanan berikutnya, juga pada kolom bertingkat.
      const more = await save(file, 'kembar-lagi.pdf', { newFields: [{ kind: 'text', name: 'nama', ...at(1, 0.5, 0.5) }, { kind: 'text', name: 'alamat.kota', ...at(0, 0.1, 0.3) }, { kind: 'text', name: 'alamat.jalan', ...at(0, 0.1, 0.4) }] });
      assert.deepEqual(checkTree(more), ['nama', 'kota', 'alamat.kota', 'alamat.jalan']);
      const filled = await save(more, 'kembar-terisi.pdf', { updates: [{ uid: named(await inspect(more), 'nama')[2].uid, value: 'Budi' }] });
      assert.deepEqual(named(await inspect(filled), 'nama').map((f) => f.value), ['Budi', 'Budi', 'Budi']);
      const flat = must(await forms.flattenPdf({ filePath: filled, outputPath: p('kembar-rata.pdf') })).outputPath;
      assert.equal(pageText(flat, 0).match(/Budi/g).length, 1);
      assert.equal(pageText(flat, 1).match(/Budi/g).length, 2, 'semua kotak menampilkan nilai baru');
    });

    await test('Tombol radio dikenali sebagai radio: satu pilihan menyala, yang lain padam', async () => {
      const src = makePdf('radio.pdf', [{ text: 'Pilih' }, { text: 'Lanjutan', rotate: 90 }]);
      const file = await save(src, 'radio-isi.pdf', {
        newFields: [
          { kind: 'radio', name: 'jk', value: 'L', items: [{ ...at(0, 0.1, 0.2, 0.03, 0.02), exportValue: 'L' }, { ...at(0, 0.2, 0.2, 0.03, 0.02), exportValue: 'P' }] },
          { kind: 'radio', name: 'bayar', exportValue: 'Tunai', ...at(0, 0.1, 0.3, 0.03, 0.02) },
          { kind: 'radio', name: 'bayar', exportValue: 'Transfer Bank', value: true, ...at(1, 0.1, 0.3, 0.03, 0.02) },
          { kind: 'checkbox', name: 'setuju', ...at(0, 0.1, 0.4, 0.03, 0.02) },
        ],
      });
      let list = await inspect(file);
      const state = (name) => named(list, name).map((f) => [f.kind, f.exportValue, f.checked, f.value]);
      assert.deepEqual(state('jk'), [['radio', 'L', true, true], ['radio', 'P', false, false]]);
      assert.deepEqual(checkTree(file), ['jk', 'bayar', 'setuju']);
      assert.deepEqual(state('bayar'), [['radio', 'Tunai', false, false], ['radio', 'Transfer Bank', true, true]]);
      assert.deepEqual(state('setuju'), [['checkbox', 'Yes', false, false]]);

      const next = await save(file, 'radio-ganti.pdf', { updates: [{ uid: named(list, 'jk')[1].uid, value: true }, { fieldName: 'bayar', value: 'Tunai' }, { fieldName: 'setuju', value: true }] });
      checkTree(next);
      list = await inspect(next);
      assert.deepEqual(named(list, 'jk').map((f) => f.checked), [false, true]);
      assert.deepEqual(named(list, 'bayar').map((f) => f.checked), [true, false]);
      const [page0, page1] = [render(next, 0, 3), render(next, 1, 3)];
      assert.ok(darkIn(page0, named(list, 'jk')[1]) > darkIn(page0, named(list, 'jk')[0]) * 1.5, 'titik pilihan tampak di "P"');
      assert.ok(darkIn(page0, named(list, 'bayar')[0]) > darkIn(page1, named(list, 'bayar')[1]) * 1.5, 'radio di halaman lain ikut padam');
    });

    await test('Semua jenis kolom beserta sifatnya tersimpan dan terbaca kembali', async () => {
      const src = makePdf('jenis.pdf', [{ text: 'Formulir' }]);
      const result = must(
        await forms.fillAndCreateFormFields({
          filePath: src,
          outputPath: p('jenis-isi.pdf'),
          newFields: [
            { kind: 'text', name: 'nama', tooltip: 'Nama sesuai KTP', value: 'Ani', required: true, maxLength: 30, align: 'center', fontSize: 14, fontFamily: 'Times New Roman', bold: true, textColor: '#1d4ed8', borderColor: '#dc2626', borderWidth: 2, borderStyle: 'dashed', backgroundColor: '#fef9c3', defaultValue: 'Tanpa nama', ...at(0, 0.1, 0.1) },
            { kind: 'multiline', name: 'alamat', value: 'Jl. Merdeka 1\nBandung', readOnly: true, ...at(0, 0.1, 0.15, 0.3, 0.08) },
            { kind: 'comb', name: 'npwp', maxLength: 5, value: '12345', ...at(0, 0.1, 0.25) },
            { kind: 'password', name: 'pin', ...at(0, 0.1, 0.3) },
            { kind: 'date', name: 'tanggal', value: '2026-12-31', ...at(0, 0.1, 0.35) },
            { kind: 'number', name: 'gaji', value: 1234.5, format: { type: 'number', decimals: 2, currency: 'Rp ' }, ...at(0, 0.1, 0.4) },
            { kind: 'checkbox', name: 'setuju', exportValue: 'Ya', value: true, checkStyle: 'cross', ...at(0, 0.1, 0.45, 0.03, 0.02) },
            { kind: 'dropdown', name: 'kota', editable: true, options: [{ label: 'Bandung', value: 'BDG' }, 'Jakarta'], value: 'Bandung', ...at(0, 0.1, 0.5) },
            { kind: 'listbox', name: 'hobi', multiSelect: true, options: ['Membaca', 'Menulis', 'Musik'], value: ['Musik', 'Membaca'], ...at(0, 0.1, 0.55, 0.3, 0.08) },
            { kind: 'button', name: 'hapus', caption: 'Kosongkan', action: { type: 'reset' }, ...at(0, 0.6, 0.1) },
            { kind: 'button', name: 'situs', caption: 'Buka', action: { type: 'url', uri: 'contoh.co.id/a b' }, ...at(0, 0.6, 0.15) },
            { kind: 'button', name: 'cetak', caption: 'Cetak', action: { type: 'print' }, ...at(0, 0.6, 0.2) },
            { kind: 'signature', name: 'ttd', tooltip: 'Tanda tangan', ...at(0, 0.6, 0.3, 0.3, 0.08) },
          ],
        })
      );
      assert.deepEqual([result.createdCount, result.updatedCount, result.flattened], [13, 0, false]);
      checkTree(result.outputPath);
      const list = await inspect(result.outputPath);
      const pick = (name, ...keys) => keys.map((k) => one(list, name)[k]);
      assert.deepEqual(list.map((f) => f.kind), ['text', 'text', 'text', 'text', 'text', 'text', 'checkbox', 'dropdown', 'listbox', 'button', 'button', 'button', 'signature']);
      assert.deepEqual(pick('nama', 'value', 'tooltip', 'required', 'maxLength', 'align', 'fontSize', 'fontFamily', 'bold', 'textColor', 'borderColor', 'borderWidth', 'borderStyle', 'backgroundColor', 'defaultValue'), ['Ani', 'Nama sesuai KTP', true, 30, 1, 14, 'Times New Roman', true, '#1d4ed8', '#dc2626', 2, 'dashed', '#fef9c3', 'Tanpa nama']);
      assert.deepEqual(pick('alamat', 'value', 'multiline', 'readOnly'), ['Jl. Merdeka 1\nBandung', true, true]);
      assert.deepEqual(pick('npwp', 'value', 'comb', 'maxLength'), ['12345', true, 5]);
      assert.deepEqual(pick('pin', 'password', 'value'), [true, '']);
      assert.deepEqual(pick('tanggal', 'value', 'format'), ['31/12/2026', { type: 'date', pattern: 'dd/mm/yyyy' }]);
      assert.deepEqual(pick('gaji', 'rawValue', 'displayValue'), ['1234.5', 'Rp 1.234,50']);
      assert.deepEqual(pick('setuju', 'checked', 'exportValue', 'checkStyle'), [true, 'Ya', 'cross']);
      assert.deepEqual(pick('kota', 'value', 'rawValue', 'options', 'editable'), ['Bandung', 'BDG', ['Bandung', 'Jakarta'], true]);
      assert.deepEqual(pick('hobi', 'value', 'multiSelect', 'optionItems'), [['Membaca', 'Musik'], true, ['Membaca', 'Menulis', 'Musik'].map((v) => ({ label: v, value: v }))]);
      assert.deepEqual(['hapus', 'situs', 'cetak'].map((n) => one(list, n).action), [{ type: 'reset' }, { type: 'url', uri: 'https://contoh.co.id/a%20b' }, { type: 'print' }]);
      assert.deepEqual(pick('ttd', 'signed', 'tooltip'), [false, 'Tanda tangan']);
      assert.deepEqual(list.map((f) => f.tabIndex), list.map((_f, i) => i));
      // Kunci yang dipakai tampilan lama tetap ada.
      assert.deepEqual(pick('nama', 'uid', 'pageIndex', 'widgetIndex', 'label'), ['p0-w0', 0, 0, 'Nama sesuai KTP']);
      assert.match(result.previewDataUrl, /^data:image\/png;base64,/);
    });

    await test('Huruf beraksen, aksara asing, dan simbol tampil dari penampilan yang tersimpan', async () => {
      const samples = { latin: 'Žofia Çelik – “Ñandú”', sirilik: 'Договор № 5', cina: '東京 合同', kurung: 'PT A (Persero) \\ 100%' };
      const src = makePdf('unicode.pdf', [{ text: '' }, { text: '', rotate: 270 }]);
      const file = await save(src, 'unicode-isi.pdf', { newFields: Object.entries(samples).map(([name, value], i) => ({ kind: 'text', name, value, fontSize: 12, ...at(i % 2, 0.1, 0.1 + i * 0.05, 0.6) })) });
      const list = await inspect(file);
      for (const [name, value] of Object.entries(samples)) assert.equal(one(list, name).value, value);
      const flat = must(await forms.flattenPdf({ filePath: file, outputPath: p('unicode-rata.pdf') })).outputPath;
      const text = [0, 1].map((i) => pageText(flat, i)).join('\n');
      Object.values(samples).forEach((value) => assert.ok(text.includes(value), `${value} ∉ ${text}`));
      assert.ok(fs.statSync(file).size < 60000, `font yang ditanam hanya huruf yang dipakai: ${fs.statSync(file).size}`);
      // Huruf yang tidak ada di font mana pun harus dilaporkan, bukan diam-diam hilang.
      const odd = must(await forms.fillAndCreateFormFields({ filePath: src, outputPath: p('unicode-aneh.pdf'), newFields: [{ kind: 'text', name: 'aneh', value: 'abc \u{10ABCD}', ...at(0, 0.1, 0.1) }] }));
      assert.match(odd.warnings.join(' '), /\u{10ABCD}.*tidak tersedia/u);
      assert.equal(one(await inspect(odd.outputPath), 'aneh').value, 'abc \u{10ABCD}', 'nilainya tetap tersimpan');
    });

    // ===== format, rumus, batas ======================================================================
    const invoiceFields = [
      { kind: 'number', name: 'harga', value: '1.500', format: { type: 'number', decimals: 0, currency: 'Rp ' }, defaultValue: 1000, ...at(0, 0.1, 0.1) },
      { kind: 'number', name: 'jumlah', value: 3, format: { type: 'number', decimals: 0, min: 1, max: 100 }, ...at(0, 0.1, 0.14) },
      { kind: 'number', name: 'subtotal', readOnly: true, calculation: { type: 'product', fields: ['harga', 'jumlah'] }, ...at(0, 0.1, 0.18) },
      { kind: 'number', name: 'diskon', value: '10%', format: { type: 'percent', decimals: 1 }, ...at(0, 0.1, 0.22) },
      { kind: 'number', name: 'total', readOnly: true, calculation: { expression: 'subtotal - subtotal * diskon' }, format: { type: 'number', decimals: 2, currency: 'Rp ' }, ...at(0, 0.1, 0.26) },
      { kind: 'date', name: 'tanggal', value: '31 Des 2026', format: { type: 'date', pattern: 'd mmmm yyyy' }, ...at(0, 0.1, 0.3) },
      { kind: 'text', name: 'kode', value: 'AB12', maxLength: 5, defaultValue: 'XX', ...at(0, 0.1, 0.38) },
      { kind: 'checkbox', name: 'lunas', exportValue: 'Ya', defaultValue: true, ...at(0, 0.1, 0.42, 0.03, 0.02) },
      { kind: 'radio', name: 'bayar', value: 'Transfer', defaultValue: 'Tunai', items: [{ ...at(0, 0.1, 0.46, 0.03, 0.02), exportValue: 'Tunai' }, { ...at(0, 0.2, 0.46, 0.03, 0.02), exportValue: 'Transfer' }] },
      { kind: 'dropdown', name: 'kota', options: ['Bandung', 'Jakarta'], defaultValue: 'Jakarta', value: 'Bandung', ...at(0, 0.1, 0.5) },
      { kind: 'listbox', name: 'hobi', multiSelect: true, options: ['Membaca', 'Musik'], value: ['Musik'], ...at(0, 0.1, 0.55, 0.3, 0.06) },
    ];
    const invoice = await save(makePdf('faktur.pdf', [{ text: 'Faktur' }]), 'faktur-isi.pdf', { newFields: invoiceFields });

    await test('Format angka, persen, tanggal, dan rumus dihitung serta ditampilkan benar', async () => {
      let list = await inspect(invoice);
      const shown = (...names) => names.map((n) => one(list, n).displayValue);
      assert.deepEqual(shown('harga', 'subtotal', 'diskon', 'total', 'tanggal'), ['Rp 1.500', '4.500,00', '10,0%', 'Rp 4.050,00', '31 Desember 2026']);
      assert.deepEqual([one(list, 'total').calculated, one(list, 'harga').calculated], [true, false]);
      const result = must(await forms.fillAndCreateFormFields({ filePath: invoice, outputPath: p('faktur-2.pdf'), updates: [{ fieldName: 'harga', value: '2.000,50' }, { fieldName: 'jumlah', value: '2' }, { fieldName: 'tanggal', value: '1/2/2027' }] }));
      list = await inspect(result.outputPath);
      assert.equal(one(list, 'harga').rawValue, '2000.5');
      assert.deepEqual(shown('subtotal', 'total', 'tanggal'), ['4.001,00', 'Rp 3.600,90', '1 Februari 2027']);
      const flat = must(await forms.flattenPdf({ filePath: result.outputPath, outputPath: p('faktur-rata.pdf') })).outputPath;
      assert.match(pageText(flat), /Rp 3\.600,90/, 'hasil hitungan tampil di halaman');
    });

    await test('Angka panjang, gaya pemisah campur, tanggal, dan jam tidak berubah arti diam-diam', async () => {
      const kinds = {
        nip: { kind: 'number', format: { type: 'number', decimals: 0, separator: 'en-plain' } },
        harga: { kind: 'number', format: { type: 'number', decimals: 2, separator: 'id' } },
        dolar: { kind: 'number', format: { type: 'number', decimals: 2, separator: 'en' } },
        pajak: { kind: 'percent', format: { type: 'percent', decimals: 2 } },
        tgl: { kind: 'date' },
        jam: { kind: 'time' },
        sore: { kind: 'time', format: { type: 'time', pattern: 'h:MM tt' } },
      };
      const blank = await save(makePdf('ketat.pdf', [{ text: 'Data' }]), 'ketat-0.pdf', { newFields: Object.entries(kinds).map(([name, spec], i) => ({ name, ...spec, ...at(0, 0.1, 0.1 + i * 0.05) })) });
      const fill = (fieldName, value) => forms.fillAndCreateFormFields({ filePath: blank, outputPath: p('ketat-1.pdf'), updates: [{ fieldName, value }] });
      const local = new Date('2026-12-31T17:00:00Z');
      const two = (n) => String(n).padStart(2, '0');
      const cases = [
        ['nip', '198501012010011001', '198501012010011001'],
        ['harga', '12345678901234567,89', '12.345.678.901.234.567,89'],
        ['harga', '1,005', '1,01'],
        ['harga', '1,234.56', '1.234,56'],
        ['dolar', '1.234,56', '1,234.56'],
        ['dolar', '(1,500)', '-1,500.00'],
        ['pajak', '7,005%', '7,01%'],
        ['tgl', 'Kamis, 31 Desember 2026', '31/12/2026'],
        ['tgl', '2026-12-31T00:00:00.000Z', '31/12/2026'],
        ['tgl', '2026-12-31T17:00:00.000Z', `${two(local.getDate())}/${two(local.getMonth() + 1)}/${local.getFullYear()}`],
        ['jam', '2.30 pm', '14:30'],
        ['sore', '14:30', '2:30 pm'],
      ];
      for (const [name, typed, shown] of cases) {
        const result = must(await fill(name, typed));
        assert.equal(one(await inspect(result.outputPath), name).displayValue, shown, `${name}: ${typed}`);
        const flat = must(await forms.flattenPdf({ filePath: result.outputPath, outputPath: p('ketat-rata.pdf') })).outputPath;
        assert.ok(pageText(flat).split('\n').includes(shown), `${shown} tampil di halaman`);
      }
      for (const [name, typed] of [['harga', '1.234.56'], ['harga', '1.234,567.89'], ['tgl', '2026-12-315'], ['tgl', '31/12/2026 abc'], ['tgl', '31/12/20265'], ['tgl', '31 Marah 2026'], ['jam', '25:00']]) {
        const result = await fill(name, typed);
        assert.ok(!result.ok && result.error.includes(typed), `${name}: "${typed}" harus ditolak, bukan ditebak`);
      }
      // Isian yang sah tetapi meragukan tetap diberitahukan.
      assert.match(must(await fill('nip', '08123456789')).warnings.join(' '), /nol di depan/);
      assert.match(must(await fill('dolar', '1.500')).warnings.join(' '), /titik berarti desimal/);
      assert.equal(must(await fill('harga', '1.500')).warnings, undefined);
    });

    await test('Isian yang tidak sah dan permintaan yang keliru ditolak dengan pesan jelas', async () => {
      const cases = [
        [{ updates: [{ fieldName: 'jumlah', value: 101 }] }, /jumlah.*100/],
        [{ updates: [{ fieldName: 'harga', value: 'abc' }] }, /harga.*angka/],
        [{ updates: [{ fieldName: 'tanggal', value: '31/02/2026' }] }, /tanggal/],
        [{ updates: [{ fieldName: 'kode', value: 'ABCDEF' }] }, /kode.*5/],
        [{ updates: [{ fieldName: 'bayar', value: 'Kredit' }] }, /bayar.*Tunai/],
        [{ updates: [{ fieldName: 'kota', value: 'Mars' }] }, /kota.*Bandung/],
        [{ updates: [{ fieldName: 'tidak ada', value: 'x' }] }, /tidak ada/],
        [{ updates: [{ uid: 'p0-w99', value: 'x' }] }, /sudah tidak ada/],
        [{ newFields: [{ kind: 'checkbox', name: 'harga', ...at(0, 0.5, 0.5) }] }, /harga/],
        [{ newFields: [{ kind: 'text', name: 'harga.satuan', ...at(0, 0.5, 0.5) }] }, /harga/],
        [{ newFields: [{ kind: 'text', name: 'baru', ...at(7, 0.5, 0.5) }] }, /[Hh]alaman 8/],
        [{ newFields: [{ kind: 'hologram', name: 'baru', ...at(0, 0.5, 0.5) }] }, /hologram/],
        [{ newFields: [{ kind: 'dropdown', name: 'baru', ...at(0, 0.5, 0.5) }] }, /pilihan/],
        [{ edits: [{ fieldName: 'kota', name: 'x' }], deletions: [{ fieldName: 'kota' }] }, /kota/],
      ];
      for (const [payload, expected] of cases) {
        const result = await forms.fillAndCreateFormFields({ filePath: invoice, outputPath: p('ditolak.pdf'), ...payload });
        assert.equal(result.ok, false, JSON.stringify(payload));
        assert.match(result.error, expected);
        assert.ok(!fs.existsSync(p('ditolak.pdf')), 'tidak ada file setengah jadi');
      }
    });

    // ===== ubah, hapus, urutan =======================================================================
    await test('Kolom yang ada bisa dipindah, diubah ukuran dan sifatnya tanpa kehilangan nilai', async () => {
      const src = makePdf('ubah.pdf', [{ text: 'Satu' }, { text: 'Dua', rotate: 90 }]);
      const before = await save(src, 'ubah-0.pdf', { newFields: [{ kind: 'text', name: 'nama', value: 'Budi', ...at(0, 0.1, 0.1) }, { kind: 'text', name: 'nama', ...at(1, 0.1, 0.1) }, { kind: 'dropdown', name: 'kota', options: ['A', 'B'], value: 'A', ...at(0, 0.1, 0.2) }] });
      const after = await save(before, 'ubah-1.pdf', {
        edits: [
          { uid: 'p0-w0', xNorm: 0.5, yNorm: 0.7, wNorm: 0.4, hNorm: 0.06, fontSize: 20, align: 'right', required: true, maxLength: 40, tooltip: 'Nama ✓' },
          { uid: 'p1-w0', xNorm: 0.6, yNorm: 0.6, wNorm: 0.3, hNorm: 0.08, backgroundColor: '#ff0000' },
          { fieldName: 'kota', options: ['B', 'C', 'A'], name: 'kota asal' },
        ],
      });
      checkTree(after);
      const list = await inspect(after);
      const [first, second] = named(list, 'nama');
      near(boxOf(first), [0.5, 0.7, 0.9, 0.76], 0.001, 'letak baru');
      assert.deepEqual([first.value, first.fontSize, first.align, first.required, first.maxLength, first.tooltip], ['Budi', 20, 2, true, 40, 'Nama ✓']);
      near(colorBox(render(after, 1, 2), isRed), [0.6, 0.6, 0.9, 0.68], 0.006, 'letak baru di halaman yang diputar');
      assert.deepEqual([second.value, second.backgroundColor, first.backgroundColor], ['Budi', '#ff0000', null]);
      assert.deepEqual([one(list, 'kota asal').value, one(list, 'kota asal').options], ['A', ['B', 'C', 'A']]);
    });

    await test('Panel sifat boleh mengirim balik semua yang dibacanya: yang tidak diubah tetap utuh', async () => {
      const button = (name, y, action) => ({ kind: 'button', name, caption: name, action, ...at(0, 0.6, y) });
      const own = await save(makePdf('panel.pdf', [{ text: 'Satu' }, { text: 'Dua', rotate: 90 }, { text: 'Tiga' }]), 'panel-0.pdf', {
        newFields: [
          { kind: 'text', name: 'nama', value: 'Budi', ...at(0, 0.1, 0.1) },
          { kind: 'text', name: 'nama', fontSize: 8, ...at(1, 0.1, 0.2) },
          { kind: 'dropdown', name: 'kota', options: [{ label: 'Jakarta', value: 'JKT' }, { label: 'Surabaya', value: 'SBY' }], value: 'JKT', ...at(0, 0.1, 0.15) },
          { kind: 'listbox', name: 'hobi', multiSelect: true, options: [{ label: 'Musik', value: '1' }, { label: 'Catur', value: '2' }, { label: 'Lari', value: '3' }], value: ['1', '3'], defaultValue: ['Catur', 'Lari'], ...at(0, 0.1, 0.2, 0.3, 0.08) },
          { kind: 'radio', name: 'jk', value: 'L', items: [{ ...at(0, 0.1, 0.3, 0.03, 0.02), exportValue: 'L' }, { ...at(0, 0.2, 0.3, 0.03, 0.02), exportValue: 'P' }] },
          { kind: 'number', name: 'harga satuan', value: 1500, ...at(0, 0.1, 0.35) },
          { kind: 'number', name: 'jumlah', value: 3, format: { type: 'number', decimals: 0 }, ...at(0, 0.1, 0.4) },
          { kind: 'number', name: 'total', calculation: { expression: '[harga satuan] * jumlah' }, ...at(0, 0.1, 0.45) },
          { kind: 'dropdown', name: 'paket', editable: true, options: ['3', '6'], calculation: { expression: 'jumlah * 2' }, ...at(0, 0.5, 0.45) },
          { kind: 'text', name: 'kode', value: 'abc', ...at(0, 0.1, 0.5) },
          { kind: 'comb', name: 'nik', maxLength: 4, value: '3171', ...at(0, 0.1, 0.55) },
          button('lompat', 0.1, { type: 'page', pageIndex: 2 }),
          button('rantai', 0.15, { type: 'nextPage' }),
          button('kirim', 0.2),
          button('skrip', 0.25),
        ],
      });
      // Yang lazim ada di formulir buatan Acrobat tetapi tidak bisa dibuat dari sini.
      const src = rewrite(own, 'panel-asing.pdf', (doc) => {
        const annots = doc.findPage(0).get('Annots');
        const script = (js) => dictOf(doc, { S: doc.newName('JavaScript'), JS: doc.newString(js) });
        for (let i = 0; i < annots.length; i++) {
          const w = annots.get(i);
          const name = w.getInheritable('T').asString();
          if (name === 'kode') w.put('AA', dictOf(doc, { F: script('event.value = "[" + event.value + "]";'), V: script('event.rc = event.value != "x";') }));
          if (name === 'lompat') w.get('A').put('D', arrayOf(doc, [doc.findPage(2), doc.newName('XYZ'), 0, 500, 2]));
          if (name === 'rantai') w.get('A').put('Next', dictOf(doc, { S: doc.newName('Named'), N: doc.newName('Print') }));
          if (name === 'kirim') w.put('A', dictOf(doc, { S: doc.newName('SubmitForm'), F: doc.newString('https://contoh.co.id/kirim'), Flags: 4 }));
          if (name === 'skrip') w.put('AA', dictOf(doc, { U: script('app.alert("halo");'), E: script('app.beep();') }));
        }
      });
      const list = await inspect(src);
      const uid = (name, i = 0) => named(list, name)[i].uid;
      assert.deepEqual(one(list, 'lompat').action, { type: 'page', pageIndex: 2 });
      assert.deepEqual(one(list, 'total').calculation, { expression: '[harga satuan] * jumlah' });
      assert.deepEqual([one(list, 'paket').value, one(list, 'paket').calculation], ['6', { expression: 'jumlah * 2' }]);
      assert.deepEqual([one(list, 'hobi').defaultValue, one(list, 'kode').format, one(list, 'kirim').action.type, one(list, 'skrip').action.type], [['Catur', 'Lari'], { type: 'custom' }, 'submit', 'script']);

      // Kontrol HTML mengirim angka dan "tanpa warna" sebagai teks; itu pun bukan perubahan.
      const asHtml = list.map((f) => ({ ...f, fontSize: String(f.fontSize), borderWidth: String(f.borderWidth), align: ['left', 'center', 'right'][f.align], backgroundColor: f.backgroundColor ?? 'none', format: f.format ?? 'none' }));
      for (const edits of [list, asHtml]) {
        const echo = must(await forms.fillAndCreateFormFields({ filePath: src, outputPath: p('panel-1.pdf'), edits }));
        assert.deepEqual([echo.editedCount, echo.warnings], [0, undefined]);
        assert.deepEqual(widgetTexts(echo.outputPath), widgetTexts(src));
        for (const i of [0, 1]) assert.equal(difference(render(echo.outputPath, i), render(src, i), 0), 0, `halaman ${i + 1} tidak berubah`);
      }

      // Satu sifat diubah per kolom; sisanya, termasuk kotak lain milik kolom yang sama, masih berisi keadaan lama.
      const changes = {
        [uid('nama')]: { value: 'Citra', tooltip: 'Nama lengkap' },
        [uid('kota')]: { options: ['Jakarta', 'Surabaya', 'Medan'] },
        [uid('jk', 1)]: { value: true },
        [uid('total')]: { calculation: { expression: '[harga satuan] + jumlah' } },
        [uid('kode')]: { required: true },
        [uid('rantai')]: { caption: 'Berikutnya' },
        [uid('skrip')]: { action: { type: 'print' } },
      };
      const result = must(await forms.fillAndCreateFormFields({ filePath: src, outputPath: p('panel-2.pdf'), edits: list.map((f) => ({ ...f, ...changes[f.uid] })).reverse() }));
      assert.deepEqual([result.editedCount, result.warnings], [7, undefined]);
      checkTree(result.outputPath);
      const after = await inspect(result.outputPath);
      assert.deepEqual(named(after, 'nama').map((f) => [f.value, f.tooltip, f.fontSize]), [['Citra', 'Nama lengkap', 11], ['Citra', 'Nama lengkap', 8]]);
      assert.deepEqual([one(after, 'kota').value, one(after, 'kota').optionItems.map((o) => o.value)], ['Jakarta', ['JKT', 'SBY', 'Medan']]);
      assert.deepEqual(named(after, 'jk').map((f) => f.checked), [false, true]);
      assert.equal(one(after, 'total').displayValue, '1.503,00');
      assert.deepEqual([one(after, 'kode').required, one(after, 'skrip').action], [true, { type: 'print' }]);
      const texts = widgetTexts(result.outputPath).join('\n');
      for (const kept of ['event.value + "]"', 'event.rc', '/XYZ', '/Next', 'SubmitForm', 'app.beep']) assert.ok(texts.includes(kept), `${kept} masih ada`);
      assert.ok(!texts.includes('app.alert'), 'aksi lama tombol tidak ikut berjalan');

      // Isian lama yang ikut terkirim lewat `updates` tidak membatalkan `edits`, dan null berarti dikosongkan.
      const mixed = must(
        await forms.fillAndCreateFormFields({
          filePath: src,
          outputPath: p('panel-3.pdf'),
          edits: [{ uid: uid('nama'), value: 'Dewi' }, { fieldName: 'jumlah', value: null }, { fieldName: 'kota', options: ['Surabaya'] }, { fieldName: 'kode', format: { type: 'number' }, value: '12' }],
          updates: named(list, 'nama').map((f) => ({ uid: f.uid, value: f.value })),
        })
      );
      const mixedList = await inspect(mixed.outputPath);
      assert.deepEqual(['nama', 'jumlah', 'kota', 'kode'].map((name) => named(mixedList, name)[0].displayValue), ['Dewi', '', '', '12,00']);
      assert.match(mixed.warnings.join('\n'), /"Jakarta" di kolom "kota" dikosongkan/, 'peringatan menyebut pilihan seperti yang dilihat pengguna');
      assert.ok(widgetTexts(mixed.outputPath).join('\n').includes('event.rc'), 'skrip pemeriksaan isi bukan bagian dari format');
      for (const [edit, expected] of [[{ fieldName: 'nama', yNorm: 0.5 }, /2 kotak/], [{ ...one(list, 'nik'), maxLength: 0 }, /karakter maksimal/]]) {
        const refused = await forms.fillAndCreateFormFields({ filePath: src, outputPath: p('panel-x.pdf'), edits: [edit] });
        assert.ok(!refused.ok && expected.test(refused.error), refused.error);
      }

      // Butir yang sama bisa dipakai untuk menyalin kolom.
      const copied = await save(own, 'panel-salin.pdf', { newFields: (await inspect(own)).map((f) => ({ ...f, name: `${f.name} 2`, pageIndex: 2 })) });
      const traits = (f) => Object.fromEntries(Object.entries(f).filter(([k]) => !/^(uid|pageIndex|widgetIndex|tabIndex|name|label|[xywh]Norm)$/.test(k)));
      const all = await inspect(copied);
      for (const name of new Set(list.map((f) => f.name))) assert.deepEqual(named(all, `${name} 2`).map(traits), named(all, name).map(traits), `salinan ${name}`);
    });

    await test('Mengganti nama memisah, menggabung, dan memindahkan kelompok kolom dengan benar', async () => {
      const src = makePdf('nama.pdf', [{ text: 'Satu' }]);
      const before = await save(src, 'nama-0.pdf', { newFields: [{ kind: 'text', name: 'nama', value: 'Budi', ...at(0, 0.1, 0.1) }, { kind: 'text', name: 'nama', ...at(0, 0.5, 0.1) }, { kind: 'text', name: 'alamat.kota', value: 'Bandung', ...at(0, 0.1, 0.2) }, { kind: 'text', name: 'alamat.jalan', value: 'Merdeka', ...at(0, 0.1, 0.3) }] });
      const split = await save(before, 'nama-pisah.pdf', { edits: [{ uid: 'p0-w1', name: 'panggilan', value: 'Bud' }] });
      assert.deepEqual(checkTree(split), ['nama', 'alamat.kota', 'alamat.jalan', 'panggilan']);
      assert.deepEqual((await inspect(split)).map((f) => [f.name, f.value]), [['nama', 'Budi'], ['panggilan', 'Bud'], ['alamat.kota', 'Bandung'], ['alamat.jalan', 'Merdeka']]);
      const moved = await save(before, 'nama-pindah.pdf', { edits: [{ fieldName: 'nama', name: 'orang.nama' }, { fieldName: 'alamat.kota', name: 'kotaAsal' }] });
      assert.deepEqual(checkTree(moved).sort(), ['alamat.jalan', 'kotaAsal', 'orang.nama']);
      assert.deepEqual(named(await inspect(moved), 'orang.nama').map((f) => f.value), ['Budi', 'Budi']);
      const joined = must(await forms.fillAndCreateFormFields({ filePath: before, outputPath: p('nama-gabung.pdf'), edits: [{ fieldName: 'alamat.kota', name: 'alamat.jalan' }] }));
      checkTree(joined.outputPath);
      assert.deepEqual(named(await inspect(joined.outputPath), 'alamat.jalan').map((f) => [f.value, f.boxCount]), [['Merdeka', 2], ['Merdeka', 2]]);
      assert.match(joined.warnings.join(' '), /Bandung|digabung|alamat/, 'nilai yang tergantikan dilaporkan');
    });

    await test('Penghapusan membersihkan struktur formulir dan urutan Tab bisa diatur', async () => {
      const src = makePdf('hapus.pdf', [{ text: 'Satu' }]);
      const before = await save(src, 'hapus-0.pdf', {
        newFields: [
          { kind: 'text', name: 'a', ...at(0, 0.5, 0.1) },
          { kind: 'text', name: 'b', ...at(0, 0.1, 0.1) },
          { kind: 'radio', name: 'r', value: 'Y', items: [{ ...at(0, 0.1, 0.2, 0.03, 0.02), exportValue: 'X' }, { ...at(0, 0.2, 0.2, 0.03, 0.02), exportValue: 'Y' }] },
          { kind: 'text', name: 'grup.c', value: 'tetap', ...at(0, 0.1, 0.3) },
        ],
      });
      const order = (list) => [...list].sort((x, y) => x.tabIndex - y.tabIndex).map((f) => f.exportValue || f.name);
      const rows = await save(before, 'hapus-baris.pdf', { tabOrder: 'row' });
      assert.deepEqual(order(await inspect(rows)), ['b', 'a', 'X', 'Y', 'grup.c']);
      const manual = await save(rows, 'hapus-manual.pdf', { tabOrder: [{ pageIndex: 0, order: [4, 1] }] });
      checkTree(manual);
      assert.deepEqual(order(await inspect(manual)), ['grup.c', 'b', 'a', 'X', 'Y']);
      assert.deepEqual(must(await forms.inspectFormFields({ filePath: manual })).tabOrder, [{ pageIndex: 0, mode: 'annotation' }]);

      // Nomor kotak selalu menurut dokumen asal, walau ada yang dihapus dan dibuat dalam permintaan yang sama.
      const mixed = await save(before, 'hapus-urut.pdf', { deletions: [{ uid: 'p0-w0' }], newFields: [{ kind: 'text', name: 'baru', ...at(0, 0.1, 0.5) }], tabOrder: [{ pageIndex: 0, order: [5, 4, 0, 1] }] });
      assert.deepEqual(order(await inspect(mixed)), ['baru', 'grup.c', 'b', 'X', 'Y']);
      const modes = async (file) => must(await forms.inspectFormFields({ filePath: file })).tabOrder;
      const column = await save(before, 'hapus-kolom.pdf', { tabOrder: 'column' });
      assert.deepEqual(await modes(column), [{ pageIndex: 0, mode: 'column' }]);
      assert.deepEqual(await modes(await save(column, 'hapus-kolom-2.pdf', { tabOrder: await modes(column) })), [{ pageIndex: 0, mode: 'column' }], 'urutan yang dikirim balik apa adanya tidak berubah');
      for (const [entry, expected] of [[{ pageIndex: 0, order: [9] }, /halaman 1.*tidak ada/], [{ pageIndex: 0, mode: 'acak' }, /"acak" tidak dikenal/], [{ pageIndex: 4, mode: 'row' }, /halaman yang tidak ada/]]) {
        const wrong = await forms.fillAndCreateFormFields({ filePath: before, outputPath: p('hapus-salah.pdf'), tabOrder: [entry] });
        assert.ok(!wrong.ok && expected.test(wrong.error), wrong.error);
      }

      const some = await save(before, 'hapus-1.pdf', { deletions: [{ uid: 'p0-w0' }, { uid: 'p0-w3' }], updates: [{ fieldName: 'b', value: 'isi' }] });
      assert.deepEqual(checkTree(some), ['b', 'r', 'grup.c']);
      assert.deepEqual((await inspect(some)).map((f) => [f.name, f.value]), [['b', 'isi'], ['r', false], ['grup.c', 'tetap']]);
      const none = await save(some, 'hapus-2.pdf', { deletions: ['b', 'r', 'grup.c'].map((fieldName) => ({ fieldName })) });
      assert.equal((await inspect(none)).length, 0);
      const doc = open(none);
      assert.ok(doc.getTrailer().get('Root', 'AcroForm').isNull(), 'AcroForm kosong ikut dilepas');
      assert.match(pageText(none), /Satu/);
    });

    await test('resetForm mengembalikan nilai bawaan, sebagian atau seluruhnya', async () => {
      const all = must(await forms.resetForm({ filePath: invoice, outputPath: p('reset-1.pdf') }));
      let list = await inspect(all.outputPath);
      assert.deepEqual(['harga', 'jumlah', 'total', 'tanggal', 'kode', 'lunas', 'kota', 'hobi'].map((n) => one(list, n).value), ['1000', '', '0', '', 'XX', true, 'Jakarta', []]);
      assert.deepEqual(named(list, 'bayar').map((f) => f.checked), [true, false]);
      checkTree(all.outputPath);
      const some = must(await forms.resetForm({ filePath: invoice, outputPath: p('reset-2.pdf'), fieldNames: ['kode'] }));
      list = await inspect(some.outputPath);
      assert.deepEqual([some.resetCount, one(list, 'kode').value, one(list, 'harga').value], [1, 'XX', '1500']);
      const missing = await forms.resetForm({ filePath: invoice, outputPath: p('reset-3.pdf'), fieldNames: ['tidakada'] });
      assert.deepEqual([missing.ok, /tidakada/.test(missing.error)], [false, true]);
    });

    // ===== tukar data ================================================================================
    const dataFields = [
      { kind: 'text', name: 'nama', value: 'Žofia 東京 (PT "A&B" <x>) \\ =1+1', ...at(0, 0.1, 0.1) },
      { kind: 'multiline', name: 'alamat.lengkap', value: 'Jl. Merdeka 1\nBandung; Jawa Barat, 40132', ...at(0, 0.1, 0.15, 0.3, 0.06) },
      { kind: 'text', name: 'alamat.kode pos', value: '00123', ...at(0, 0.1, 0.23) },
      { kind: 'number', name: 'harga', value: 1234.5, format: { type: 'number', decimals: 2, currency: 'Rp ' }, ...at(0, 0.1, 0.27) },
      { kind: 'date', name: 'tgl', value: '2026-12-31', ...at(0, 0.1, 0.31) },
      { kind: 'checkbox', name: 'setuju', value: true, exportValue: 'Ya', ...at(0, 0.1, 0.35, 0.03, 0.02) },
      { kind: 'radio', name: 'kelas', value: 'VIP Émas', items: [{ ...at(0, 0.1, 0.39, 0.03, 0.02), exportValue: 'Biasa' }, { ...at(0, 0.2, 0.39, 0.03, 0.02), exportValue: 'VIP Émas' }] },
      { kind: 'dropdown', name: 'kota', options: [{ label: 'Bandung', value: 'BDG' }, { label: 'Jakarta', value: 'JKT' }], value: 'Jakarta', ...at(0, 0.1, 0.47) },
      { kind: 'listbox', name: 'hobi', multiSelect: true, options: ['Membaca', 'Musik, Seni', 'Olahraga'], value: ['Membaca', 'Musik, Seni'], ...at(0, 0.1, 0.52, 0.3, 0.08) },
      { kind: 'text', name: 'kosong', ...at(0, 0.1, 0.62) },
      { kind: 'text', name: 'rumus', value: '=HYPERLINK("http://x")', ...at(0, 0.1, 0.66) },
    ];
    const dataBlank = makePdf('data.pdf', [{ text: 'Data' }]);
    const dataFull = await save(dataBlank, 'data-penuh.pdf', { newFields: dataFields });
    const dataEmpty = await save(dataBlank, 'data-kosong.pdf', { newFields: dataFields.map(({ value, ...f }) => f) });

    await test('Data formulir pulang-pergi utuh lewat FDF, XFDF, CSV, dan JSON', async () => {
      const state = (list) => list.map((f) => [f.name, f.exportValue, f.rawValue, f.checked]);
      const expected = state(await inspect(dataFull));
      for (const format of ['fdf', 'xfdf', 'csv', 'json']) {
        const exported = must(await forms.exportFormData({ filePath: dataFull, outputPath: p(`data.${format}`), format }));
        assert.deepEqual([exported.format, exported.fieldCount], [format, 11]);
        const imported = must(await forms.importFormData({ filePath: dataEmpty, dataPath: exported.outputPath, outputPath: p(`data-${format}.pdf`) }));
        assert.deepEqual([imported.unmatchedNames, imported.skipped], [[], []], format);
        assert.deepEqual(state(await inspect(imported.outputPath)), expected, format);
        checkTree(imported.outputPath);
      }
      // Isi yang diawali "=" tidak boleh berubah menjadi rumus ketika CSV dibuka di Excel.
      assert.ok(!/(^|[;,"])=HYPERLINK/m.test(fs.readFileSync(p('data.csv'), 'utf8')));
      const named = must(await forms.exportFormData({ filePath: dataFull, format: 'csv', fieldNames: ['nama'] }));
      assert.deepEqual([path.dirname(named.outputPath), named.fieldCount, path.extname(named.outputPath)], [tmp, 1, '.csv']);
    });

    await test('Dua pilihan berlabel sama tetap terbedakan lewat CSV, dan label yang mendua diberitahukan', async () => {
      const twins = (names) => names.map(([label, value]) => ({ label, value }));
      const newFields = [
        { kind: 'dropdown', name: 'cabang', options: twins([['Jakarta', '001'], ['Bandung', '002'], ['Jakarta', '003']]), ...at(0, 0.1, 0.1) },
        { kind: 'listbox', name: 'bidang', multiSelect: true, options: twins([['Umum', 'U1'], ['Umum', 'U2'], ['Lain', 'L1']]), ...at(0, 0.1, 0.2, 0.3, 0.08) },
      ];
      const blank = makePdf('kembar.pdf', [{ text: 'Kembar' }]);
      const empty = await save(blank, 'kembar-kosong.pdf', { newFields });
      const full = await save(blank, 'kembar-isi.pdf', { newFields: newFields.map((f, i) => ({ ...f, value: [['003'], ['U2', 'L1']][i] })) });
      const values = async (file) => (await inspect(file)).map((f) => f.rawValue);
      assert.deepEqual(await values(full), ['003', ['U2', 'L1']]);
      const { outputPath: csv } = must(await forms.exportFormData({ filePath: full, outputPath: p('kembar.csv'), format: 'csv' }));
      const imported = must(await forms.importFormData({ filePath: empty, dataPath: csv, outputPath: p('kembar-impor.pdf') }));
      assert.deepEqual([await values(imported.outputPath), imported.warnings], [['003', ['U2', 'L1']], undefined]);

      const typed = fs.readFileSync(csv, 'utf8').replace('003', 'Jakarta');
      fs.writeFileSync(p('kembar-ketik.csv'), typed);
      const guessed = must(await forms.importFormData({ filePath: empty, dataPath: p('kembar-ketik.csv'), outputPath: p('kembar-ketik.pdf') }));
      assert.equal((await values(guessed.outputPath))[0], '001');
      assert.ok(guessed.warnings.some((w) => /Pilihan "Jakarta" di kolom "cabang" ada lebih dari satu/.test(w)), JSON.stringify(guessed.warnings));
      const same = must(await forms.importFormData({ filePath: full, dataPath: p('kembar-ketik.csv'), outputPath: p('kembar-tetap.pdf') }));
      assert.deepEqual([(await values(same.outputPath))[0], same.warnings], ['003', undefined], 'pilihan yang sedang berlaku dipertahankan');
    });

    await test('FDF dan XFDF buatan aplikasi lain (Kids, UTF-16, baris CR) terbaca', async () => {
      const fdf = Buffer.concat([
        Buffer.from('%FDF-1.2\r%\xe2\xe3\xcf\xd3\r\n1 0 obj\r<</FDF<</F(lain.pdf)/Fields[<</T(alamat)/Kids[<</T(kode pos)/V(40111)>><</T(lengkap)/V(Jl. \\(A\\) \\053 B\\\r satu)>>]>>', 'latin1'),
        Buffer.from('<</T(nama)/V<FEFF017D006F0066006900E1>>><</T(setuju)/V/Ya>><</T(kelas)/V/Biasa>><</T(hobi)/V[(Membaca)(Olahraga)]>><</T(kantor)/Kids[<</T(kota)/V(Depok)>>]>><</T(asing)/V(x)>>]/ID[<00><01>]>>>>\rendobj\rtrailer\r\n<</Root 1 0 R>>\r\n%%EOF\r\n', 'latin1'),
      ]);
      fs.writeFileSync(p('lain.fdf'), fdf);
      let result = must(await forms.importFormData({ filePath: dataEmpty, dataPath: p('lain.fdf'), outputPath: p('lain-fdf.pdf') }));
      let list = await inspect(result.outputPath);
      assert.deepEqual(['nama', 'alamat.kode pos', 'alamat.lengkap', 'setuju', 'hobi'].map((n) => one(list, n).value), ['Žofiá', '40111', 'Jl. (A) + B satu', true, ['Membaca', 'Olahraga']]);
      assert.deepEqual(named(list, 'kelas').map((f) => f.checked), [true, false]);
      assert.deepEqual(result.unmatchedNames, ['kantor.kota', 'asing'], 'kolom yang tidak ada dilaporkan dengan nama lengkapnya');

      fs.writeFileSync(
        p('lain.xfdf'),
        '<?xml version="1.0" encoding="UTF-8"?>\n<xfdf xmlns="http://ns.adobe.com/xfdf/" xml:space="preserve"><f href="a.pdf"/><fields><field name="alamat"><field name="kode pos"><value>40222</value></field></field><field name="nama"><value>A &amp; B &#x2713;</value></field><field name="hobi"><value>Olahraga</value><value>Membaca</value></field><field name="harga"><value>99.5</value></field></fields></xfdf>'
      );
      result = must(await forms.importFormData({ filePath: dataEmpty, dataPath: p('lain.xfdf'), outputPath: p('lain-xfdf.pdf'), flatten: true }));
      assert.equal((await inspect(result.outputPath)).length, 0);
      const text = pageText(result.outputPath);
      ['40222', 'A & B ✓', 'Rp 99,50'].forEach((s) => assert.ok(text.includes(s), `${s} ∉ ${text}`));

      fs.writeFileSync(p('rusak.fdf'), 'bukan fdf');
      result = await forms.importFormData({ filePath: dataEmpty, dataPath: p('rusak.fdf'), outputPath: p('rusak.pdf') });
      assert.deepEqual([result.ok, fs.existsSync(p('rusak.pdf'))], [false, false]);
    });

    await test('fillFromTable membuat satu PDF per baris dari Excel dan CSV, baris gagal dilaporkan', async () => {
      const ExcelJS = require('exceljs');
      const book = new ExcelJS.Workbook();
      const sheet = book.addWorksheet('Data');
      sheet.addRow(['Nama', 'Alamat Lengkap', 'Harga', 'Tgl', 'Setuju', 'Kelas', 'Kota', 'Kode Pos', 'Departemen']);
      sheet.addRow(['Budi/Santoso', 'Jl. A\nBandung', 1234.5, new Date(Date.UTC(2026, 11, 31)), 'Ya', 'Biasa', 'Bandung', 123, 'IT']);
      sheet.addRow(['Gagal', 'Jl. C', 'mahal', '2027-01-02', true, 'Biasa', 'Jakarta', 1, 'HR']);
      sheet.addRow(['Sari', 'Jl. B', { formula: '500*2', result: 1000 }, '1 Januari 2027', 'Tidak', 'VIP Émas', 'JKT', 40132, 'HR']);
      sheet.addRow(['Sari', 'Jl. D', 5, null, null, null, null, null, 'HR']);
      sheet.getColumn(8).numFmt = '00000';
      await book.xlsx.writeFile(p('tabel.xlsx'));
      const steps = [];
      const result = await forms.fillFromTable({ filePath: dataEmpty, tablePath: p('tabel.xlsx'), nameColumn: 'Nama', outputDir: p('massal') }, (s) => steps.push(`${s.current}/${s.total}`));
      assert.ok(result.ok, result.error);
      assert.deepEqual([result.createdCount, result.failedCount, result.totalRows, result.unmatchedColumns], [3, 1, 4, ['Departemen']]);
      assert.deepEqual(fs.readdirSync(p('massal')).sort(), ['Budi_Santoso.pdf', 'Sari (2).pdf', 'Sari.pdf']);
      assert.match(result.files.find((f) => !f.ok).error, /harga/);
      assert.deepEqual(steps[steps.length - 1], '4/4');
      let list = await inspect(result.files[0].outputPath);
      assert.deepEqual(['nama', 'alamat.lengkap', 'harga', 'tgl', 'kota', 'alamat.kode pos'].map((n) => one(list, n).displayValue), ['Budi/Santoso', 'Jl. A\nBandung', 'Rp 1.234,50', '31/12/2026', 'Bandung', '00123']);
      assert.deepEqual([one(list, 'setuju').checked, named(list, 'kelas').map((f) => f.checked)], [true, [true, false]]);
      list = await inspect(result.files[2].outputPath);
      assert.deepEqual([one(list, 'harga').displayValue, one(list, 'tgl').displayValue, one(list, 'setuju').checked, named(list, 'kelas').map((f) => f.checked)], ['Rp 1.000,00', '01/01/2027', false, [false, true]]);

      fs.writeFileSync(p('tabel.csv'), '\ufeffPegawai;Harga\r\n"Ani; ""A""";1.500,75\r\nBudi;2000\r\n');
      const flat = await forms.fillFromTable({ filePath: dataEmpty, tablePath: p('tabel.csv'), outputDir: p('massal2'), mapping: { Pegawai: 'nama' }, flatten: true });
      assert.ok(flat.ok, flat.error);
      assert.equal(flat.createdCount, 2);
      assert.match(pageText(flat.files[0].outputPath), /Ani; "A"[\s\S]*Rp 1\.500,75/);
      assert.equal((await inspect(flat.files[0].outputPath)).length, 0);

      fs.writeFileSync(p('asing.csv'), 'a,b\n1,2\n');
      const none = await forms.fillFromTable({ filePath: dataEmpty, tablePath: p('asing.csv'), outputDir: p('massal3') });
      assert.deepEqual([none.ok, fs.existsSync(p('massal3'))], [false, false]);
      fs.writeFileSync(p('salah.csv'), 'nama;harga\nAni;mahal\n');
      const failed = await forms.fillFromTable({ filePath: dataEmpty, tablePath: p('salah.csv'), outputDir: p('massal4') });
      assert.deepEqual([failed.ok, failed.code, failed.files.length, fs.existsSync(p('massal4'))], [false, 'ALL_FAILED', 1, false], 'tidak meninggalkan folder kosong');
      assert.match(failed.error, /Baris 2.*harga/);
    });

    // ===== dokumen terbuka (pembaca) =================================================================
    await test('Sesi pembaca: kotak kembar, radio lintas halaman, dan rumus ikut berubah serta bisa diurungkan', async () => {
      const src = makePdf('sesi.pdf', [{ text: 'Satu' }, { text: 'Dua', rotate: 90 }]);
      const file = await save(src, 'sesi-isi.pdf', {
        newFields: [
          { kind: 'text', name: 'nama', ...at(0, 0.1, 0.1) },
          { kind: 'text', name: 'nama', ...at(1, 0.1, 0.1) },
          { kind: 'radio', name: 'pilih', items: [{ ...at(0, 0.1, 0.2, 0.03, 0.02), exportValue: 'A' }, { ...at(1, 0.1, 0.2, 0.03, 0.02), exportValue: 'B' }] },
          { kind: 'number', name: 'x', format: { type: 'number', decimals: 0 }, ...at(0, 0.1, 0.3) },
          { kind: 'number', name: 'dua kali', readOnly: true, calculation: { expression: 'x * 2' }, format: { type: 'number', decimals: 0 }, ...at(1, 0.1, 0.3) },
          { kind: 'dropdown', name: 'kota', options: [{ label: 'Bandung', value: 'BDG' }, { label: 'Jakarta', value: 'JKT' }], ...at(0, 0.1, 0.4) },
          { kind: 'checkbox', name: 'cek', defaultValue: true, ...at(0, 0.1, 0.5, 0.03, 0.02) },
          { kind: 'text', name: 'terkunci', value: 'tetap', readOnly: true, ...at(0, 0.1, 0.6) },
        ],
      });
      const doc = open(file);
      doc.enableJournal();
      const widget = (page, name) => forms.listWidgets(mupdf, doc, page).find((w) => w.name === name);
      const set = (page, name, value) => {
        doc.beginOperation(name);
        try {
          const result = forms.setWidgetValue(mupdf, doc, { pageIndex: page, widgetIndex: widget(page, name).widgetIndex, value });
          doc.endOperation();
          return result.affectedPages;
        } catch (err) {
          doc.abandonOperation();
          throw err;
        }
      };
      const shape = widget(0, 'kota');
      for (const key of ['widgetIndex', 'name', 'type', 'value', 'options', 'checked', 'readOnly', 'required', 'multiline', 'maxLength', 'tooltip', 'fontSize', 'xNorm', 'yNorm', 'wNorm', 'hNorm', 'exportValue']) assert.ok(key in shape, `listWidgets memuat ${key}`);
      assert.deepEqual([shape.type, shape.options], ['dropdown', [{ label: 'Bandung', value: 'BDG' }, { label: 'Jakarta', value: 'JKT' }]]);
      const snapshot = (pageIndex) => Buffer.from(doc.loadPage(pageIndex).toPixmap(Matrix.identity, ColorSpace.DeviceRGB, false, true).getPixels());
      const blank = snapshot(1);

      assert.deepEqual(set(0, 'nama', 'Žofia'), [0, 1]);
      assert.equal(widget(1, 'nama').value, 'Žofia');
      assert.ok(!snapshot(1).equals(blank), 'halaman lain menampilkan nilai baru');
      set(1, 'pilih', 'B');
      assert.deepEqual(set(0, 'pilih', 'A'), [0, 1]);
      assert.deepEqual([widget(0, 'pilih').checked, widget(1, 'pilih').checked], [true, false]);
      assert.deepEqual(set(0, 'x', '1.500'), [0, 1]);
      assert.equal(widget(1, 'dua kali').displayValue, '3.000');
      set(0, 'kota', 'JKT');
      assert.equal(widget(0, 'kota').value, 'Jakarta');
      assert.throws(() => set(0, 'terkunci', 'x'), /terkunci/);
      assert.throws(() => set(0, 'kota', 'Mars'), /kota/);

      for (let i = 0; i < 5; i++) doc.undo();
      assert.deepEqual([widget(1, 'nama').value, widget(0, 'pilih').checked, widget(0, 'x').value, widget(0, 'kota').value], ['', false, '', '']);
      assert.ok(snapshot(1).equals(blank), 'gambar kembali seperti semula');
      for (let i = 0; i < 5; i++) doc.redo();
      assert.deepEqual([widget(1, 'nama').value, widget(1, 'dua kali').displayValue, widget(0, 'kota').value], ['Žofia', '3.000', 'Jakarta']);

      doc.beginOperation('Kosongkan');
      assert.deepEqual(forms.resetWidgets(mupdf, doc, {}).affectedPages, [0, 1]);
      doc.endOperation();
      assert.deepEqual([widget(0, 'nama').value, widget(0, 'pilih').checked, widget(0, 'cek').checked, widget(0, 'terkunci').value], ['', false, true, '']);
      doc.undo();
      assert.deepEqual([widget(0, 'nama').value, widget(0, 'pilih').checked, widget(0, 'terkunci').value], ['Žofia', true, 'tetap'], 'pengosongan diurungkan sekaligus');
      doc.destroy();

      // Isian yang ditolak tidak boleh meninggalkan perubahan setengah jadi atau langkah urungkan kosong.
      const strict = open(rewrite(file, 'sesi-ketat.pdf', (d, root) => root.get('AcroForm').put('NeedAppearances', d.newBoolean(true))));
      strict.enableJournal();
      const target = forms.listWidgets(mupdf, strict, 0).find((w) => w.name === 'kota').widgetIndex;
      assert.throws(() => forms.setWidgetValue(mupdf, strict, { pageIndex: 0, widgetIndex: target, value: 'Mars' }), /kota/);
      assert.deepEqual([strict.getJournal().steps.length, strict.getTrailer().get('Root', 'AcroForm', 'NeedAppearances').asBoolean()], [0, true]);
      assert.deepEqual(forms.setWidgetValue(mupdf, strict, { pageIndex: 0, widgetIndex: target, value: 'BDG' }).affectedPages.includes(0), true);
      assert.ok(strict.getTrailer().get('Root', 'AcroForm', 'NeedAppearances').isNull());
      strict.destroy();
    });

    // ===== ratakan ===================================================================================
    await test('Formulir dan komentar yang diratakan tampak sama persis di semua rotasi, tautan tetap hidup', async () => {
      const src = makePdf('rata.pdf', [0, 90, 180, 270].map((rotate) => ({ text: 'Isi halaman', rotate, crop: [20, 30, 560, 800] })), { inherit: true });
      const form = await save(src, 'rata-form.pdf', {
        newFields: [0, 1, 2, 3].flatMap((i) => [
          { kind: 'text', name: `teks${i}`, value: 'Žofia 123', borderColor: '#dc2626', backgroundColor: '#e0f2fe', ...at(i, 0.6, 0.5) },
          { kind: 'checkbox', name: `cek${i}`, value: true, ...at(i, 0.6, 0.6, 0.04, 0.03) },
          { kind: 'listbox', name: `daftar${i}`, options: ['Satu', 'Dua'], value: 'Dua', ...at(i, 0.6, 0.65, 0.3, 0.08) },
          { kind: 'button', name: `tombol${i}`, caption: 'Kirim', ...at(i, 0.6, 0.4) },
        ]),
      });
      const mixed = rewrite(form, 'rata-campur.pdf', (doc) => {
        for (let i = 0; i < 4; i++) {
          const page = doc.loadPage(i);
          const add = (type, change) => {
            const annot = page.createAnnotation(type);
            change(annot);
            annot.update();
          };
          add('Text', (a) => (a.setRect([60, 60, 80, 80]), a.setContents('Catatan tempel')));
          add('FreeText', (a) => (a.setRect([100, 60, 260, 100]), a.setContents('Teks bebas'), a.setDefaultAppearance('Helv', 14, [0.8, 0, 0])));
          add('Square', (a) => (a.setRect([60, 120, 160, 180]), a.setColor([0, 0, 1]), a.setInteriorColor([0.8, 0.9, 1]), a.setOpacity(0.5)));
          add('Highlight', (a) => (a.setQuadPoints([[60, 250, 200, 250, 60, 270, 200, 270]]), a.setColor([1, 1, 0])));
          add('Ink', (a) => (a.setInkList([[[60, 290], [100, 310], [140, 285]]]), a.setColor([0.5, 0, 0.5])));
          // Di halaman pertama coretannya menimpa kolom: kolom tetap harus tampak di atas, seperti di pembaca PDF.
          if (!i) add('Ink', (a) => (a.setInkList([[[330, 380], [480, 420], [350, 440]]]), a.setColor([1, 0, 0]), a.setBorderWidth(6)));
          page.createLink([60, 320, 200, 340], 'https://contoh.co.id');
          const popup = doc.addObject(dictOf(doc, { Type: doc.newName('Annot'), Subtype: doc.newName('Popup'), Rect: arrayOf(doc, [300, 300, 400, 400]), Open: doc.newBoolean(true) }));
          doc.findPage(i).get('Annots').push(popup);
        }
      });
      const result = must(await forms.flattenPdf({ filePath: mixed, outputPath: p('rata-hasil.pdf') }));
      assert.deepEqual([result.beforeWidgets, result.afterWidgets, result.flattenedWidgets, result.flattenedAnnots], [16, 0, 16, 21]);
      for (let i = 0; i < 4; i++) {
        assert.equal(difference(render(mixed, i, 2), render(result.outputPath, i, 2)), 0, `halaman ${i + 1} tampak sama`);
        assert.deepEqual(annotKinds(result.outputPath, i), ['Link'], 'popup hilang, tautan tetap');
        assert.match(pageText(result.outputPath, i), /Žofia 123/);
      }
      assert.equal(must(await forms.inspectFormFields({ filePath: result.outputPath })).fieldCount, 0);

      const formsOnly = must(await forms.flattenPdf({ filePath: mixed, outputPath: p('rata-formulir.pdf'), flattenAnnots: false, pageRange: '2' }));
      assert.deepEqual([...new Set((await inspect(formsOnly.outputPath)).map((f) => f.pageIndex))], [0, 2, 3]);
      assert.ok(annotKinds(formsOnly.outputPath, 1).includes('Highlight') && !annotKinds(formsOnly.outputPath, 1).includes('Widget'));
      assert.equal(difference(render(mixed, 1, 2), render(formsOnly.outputPath, 1, 2)), 0);
      checkTree(formsOnly.outputPath);
    });

    await test('Perataan tahan halaman dengan status grafis tidak seimbang, dan lampiran tidak ikut hilang', async () => {
      const src = makePdf('kusut.pdf', [{ text: 'A', ops: 'q 0.5 0 0 0.5 100 100 cm 1 0 0 rg 0 0 100 100 re f q 2 0 0 2 0 0 cm' }, { text: 'B', ops: '0 0 1 rg 20 20 50 50 re f Q Q 1 0 0 rg 80 20 50 50 re f' }], {
        after(doc) {
          for (let i = 0; i < 2; i++) {
            const form = doc.addStream('0 0.5 0 rg 0 0 100 50 re f', dictOf(doc, { Type: doc.newName('XObject'), Subtype: doc.newName('Form'), BBox: arrayOf(doc, [0, 0, 100, 50]) }));
            const stamp = { Type: doc.newName('Annot'), Subtype: doc.newName('Stamp'), Rect: arrayOf(doc, [200, 200, 300, 250]), F: 4, AP: dictOf(doc, { N: form }) };
            const annots = [doc.addObject(dictOf(doc, stamp))];
            if (i) {
              const spec = doc.addEmbeddedFile('data.csv', 'text/csv', new mupdf.Buffer('a;b\n'), new Date(0), new Date(0));
              annots.push(doc.addObject(dictOf(doc, { ...stamp, Subtype: doc.newName('FileAttachment'), Rect: arrayOf(doc, [400, 200, 420, 220]), FS: spec })));
            }
            doc.findPage(i).put('Annots', arrayOf(doc, annots));
          }
        },
      });
      const result = must(await forms.flattenPdf({ filePath: src, outputPath: p('kusut-rata.pdf') }));
      for (let i = 0; i < 2; i++) assert.equal(difference(render(src, i, 2), render(result.outputPath, i, 2)), 0, `halaman ${i + 1}`);
      const doc = open(result.outputPath);
      assert.deepEqual(Object.keys(doc.getEmbeddedFiles()), ['data.csv'], 'lampiran pindah ke dokumen');
      doc.destroy();
      assert.match(result.warnings.join(' '), /[Ll]ampiran/);

      const hidden = must(await forms.fillAndCreateFormFields({ filePath: dataBlank, outputPath: p('sembunyi.pdf'), newFields: [{ kind: 'text', name: 'rahasia', value: 'tidak tampak', visibility: 'hidden', ...at(0, 0.1, 0.1) }] }));
      const flat = must(await forms.flattenPdf({ filePath: hidden.outputPath, outputPath: p('sembunyi-rata.pdf') }));
      assert.ok(!/tidak tampak/.test(pageText(flat.outputPath)));
      assert.match(flat.warnings.join(' '), /tersembunyi/, 'isi tersembunyi yang dibuang dilaporkan');
    });

    // ===== deteksi ===================================================================================
    const label = (x, y, s) => `BT /F1 10 Tf ${x} ${y} Td (${s.replace(/[\\()]/g, '\\$&')}) Tj ET`;
    const stroke = (x0, y0, x1, y1) => `0.7 w ${x0} ${y0} m ${x1} ${y1} l S`;
    const frame = (x, y, w, h) => `0.7 w ${x} ${y} ${w} ${h} re S`;
    const paperForm = [
      'BT /F1 16 Tf 200 800 Td (FORMULIR DATA BARANG) Tj ET',
      label(40, 765, 'Nama Lengkap'), label(150, 765, ':'), stroke(160, 763, 400, 763),
      label(40, 740, 'Tanggal Masuk'), label(150, 740, ':'), label(160, 740, '____________________'),
      label(40, 715, 'NIK'), label(150, 715, ':'), ...Array.from({ length: 16 }, (_v, i) => frame(160 + i * 15, 710, 15, 15)),
      label(40, 685, 'Jenis Kelamin'), frame(160, 684, 9, 9), label(174, 685, 'Laki-laki'), frame(240, 684, 9, 9), label(254, 685, 'Perempuan'),
      label(40, 655, 'Alamat'), stroke(160, 652, 540, 652), stroke(160, 632, 540, 632),
      ...[560, 540, 520].map((y) => stroke(40, y, 540, y)), ...[40, 300, 540].map((x) => stroke(x, 560, x, 520)),
      label(45, 547, 'Nama Barang'), label(305, 547, 'Jumlah'),
      label(40, 480, 'Catatan:'), frame(40, 400, 500, 70),
      label(40, 340, 'Tanda Tangan'), stroke(40, 280, 180, 280),
      stroke(40, 60, 555, 60), label(40, 48, 'Halaman 1 dari 1'),
    ].join('\n');
    const expectedFields = [['text', 'Nama Lengkap'], ['date', 'Tanggal Masuk'], ['text', 'NIK'], ['checkbox', 'Laki-laki'], ['checkbox', 'Perempuan'], ['text', 'Alamat'], ['text', 'Alamat_2'], ['text', 'Nama Barang 1'], ['text', 'Jumlah 1'], ['text', 'Catatan'], ['signature', 'Tanda Tangan']];

    await test('Deteksi menemukan garis, kotak, sel tabel, dan kotak centang beserta namanya, juga di halaman berputar', async () => {
      const file = makePdf('deteksi.pdf', [{ ops: paperForm }, { ops: paperForm, rotate: 90, crop: [10, 20, 590, 830] }]);
      const result = must(await forms.detectFormFields({ filePath: file }));
      for (const pageIndex of [0, 1]) {
        const found = result.suggestions.filter((s) => s.pageIndex === pageIndex);
        assert.deepEqual(found.map((s) => [s.kind, s.tooltip]).slice(0, 3), [['text', 'Nama Lengkap'], ['date', 'Tanggal Masuk'], ['text', 'NIK']]);
        assert.equal(found.length, expectedFields.length, `halaman ${pageIndex + 1}: ${found.map((s) => s.name)}`);
      }
      const first = result.suggestions.filter((s) => s.pageIndex === 0);
      assert.deepEqual(first.map((s) => [s.kind, s.name]), expectedFields);
      const nik = first.find((s) => s.name === 'NIK');
      assert.deepEqual([nik.comb, nik.maxLength], [true, 16]);
      near(boxOf(nik), [160 / 595, 117 / 842, 400 / 595, 132 / 842], 0.003, 'letak kotak NIK');
      const line = first.find((s) => s.name === 'Nama Lengkap');
      near([line.xNorm, line.yNorm + line.hNorm], [160 / 595, 79 / 842], 0.003, 'isian duduk di atas garisnya');
      assert.equal(first.find((s) => s.name === 'Catatan').multiline, true);

      const made = await save(file, 'deteksi-isi.pdf', { newFields: result.suggestions.map((s) => ({ ...s, value: s.kind === 'text' && !s.comb ? 'Isi' : undefined })) });
      checkTree(made);
      const flat = must(await forms.flattenPdf({ filePath: made, outputPath: p('deteksi-rata.pdf') })).outputPath;
      const sideways = textLines(flat, 1);
      const value = sideways.find((l) => l.text.trim() === 'Isi');
      const title = sideways.find((l) => /Nama Lengkap/.test(l.text));
      near(value.dir, title.dir, 0.01, 'isian searah dengan tulisan halamannya');
      const again = must(await forms.detectFormFields({ filePath: made }));
      assert.equal(again.suggestionCount, 0, 'tempat yang sudah berkolom tidak diusulkan lagi');
    });

    await test('Deteksi memisahkan tiap pertanyaan pilihan, menamai kotak di tabel, dan melewati kertas kotak-kotak', async () => {
      const k = 0.5523 * 4.5;
      const ring = (x, y) =>
        `${x + 4.5} ${y} m ${x + 4.5} ${y + k} ${x + k} ${y + 4.5} ${x} ${y + 4.5} c ${x - k} ${y + 4.5} ${x - 4.5} ${y + k} ${x - 4.5} ${y} c ${x - 4.5} ${y - k} ${x - k} ${y - 4.5} ${x} ${y - 4.5} c ${x + k} ${y - 4.5} ${x + 4.5} ${y - k} ${x + 4.5} ${y} c s`;
      const square = (x, y) => `${x - 5} ${y - 5} 10 10 re S`;
      const word = (x, y, s) => `BT /F1 10 Tf ${x} ${y} Td (${s}) Tj ET`;
      const line = (...c) => `${c[0]} ${c[1]} m ${c[2]} ${c[3]} l S`;
      const pair = (y, a, b) => [ring(205, y + 3), word(214, y, a), ring(265, y + 3), word(274, y, b)];
      const ops = [
        word(50, 780, 'Pelayanan cepat'), ...pair(780, 'Ya', 'Tidak'), word(50, 760, 'Petugas ramah'), ...pair(760, 'Selalu', 'Jarang'),
        word(50, 720, 'Status'), word(150, 720, 'Aktif'), ring(185, 723), word(205, 720, 'Cuti'), ring(235, 723),
        ...[680, 656, 632, 608].map((y) => line(50, y, 410, y)), ...[50, 250, 330, 410].map((x) => line(x, 608, x, 680)),
        word(56, 664, 'Aspek'), word(262, 664, 'Baik'), word(342, 664, 'Kurang'),
        word(56, 640, 'Kebersihan'), ring(290, 644), ring(370, 644), word(56, 616, 'Kerapian'), square(290, 620), square(370, 620),
        // dua skala berdampingan di bawah judul yang membentang
        ...[580, 536, 512].map((y) => line(50, y, 360, y)), line(200, 558, 360, 558), ...[50, 200, 280, 360].map((x) => line(x, 512, x, 580)), line(240, 512, 240, 558), line(320, 512, 320, 558),
        word(56, 552, 'Aspek'), word(226, 564, 'Mutu'), word(306, 564, 'Biaya'), ...[217, 257, 297, 337].map((x, i) => word(x, 543, '12AB'[i])), word(56, 520, 'Harga'), ...[220, 260, 300, 340].map((x) => ring(x, 524)),
        // pilihan berulang tanpa teks pertanyaan
        ...pair(470, 'Ada', 'Belum'), ...pair(452, 'Ada', 'Belum'),
      ].join('\n');
      const grid = [word(50, 780, 'Nama'), line(100, 778, 400, 778)];
      for (let x = 30; x <= 560; x += 5.67) grid.push(line(x.toFixed(2), 30, x.toFixed(2), 700));
      for (let y = 30; y <= 700; y += 5.67) grid.push(line(30, y.toFixed(2), 560, y.toFixed(2)));
      const file = makePdf('pilihan.pdf', [{ ops }, { ops: grid.join('\n') }]);
      const started = Date.now();
      const result = must(await forms.detectFormFields({ filePath: file }));
      assert.ok(Date.now() - started < 10000, `kertas kotak-kotak tidak membuat macet: ${Date.now() - started} ms`);
      assert.deepEqual(
        result.suggestions.map((s) => [s.pageIndex, s.kind, s.name, (s.items || []).map((i) => i.exportValue).join('/')]),
        [
          [0, 'radio', 'Pelayanan cepat', 'Ya/Tidak'],
          [0, 'radio', 'Petugas ramah', 'Selalu/Jarang'],
          [0, 'radio', 'Status', 'Aktif/Cuti'],
          [0, 'radio', 'Kebersihan', 'Baik/Kurang'],
          [0, 'checkbox', 'Kerapian Baik', ''],
          [0, 'checkbox', 'Kerapian Kurang', ''],
          [0, 'radio', 'Harga Mutu', '1/2'],
          [0, 'radio', 'Harga Biaya', 'A/B'],
          [0, 'radio', 'Pilihan 9', 'Ada/Belum'],
          [0, 'radio', 'Pilihan 10', 'Ada/Belum'],
          [1, 'text', 'Nama', ''],
        ]
      );
      assert.match(result.warnings.join(' '), /Halaman 2 .*kertas kotak-kotak/);
      // Jawaban satu pertanyaan tidak boleh ikut mengisi pertanyaan lain.
      const answered = await save(file, 'pilihan-isi.pdf', { newFields: result.suggestions.map((s) => ({ ...s, value: { 'Pelayanan cepat': 'Ya', 'Petugas ramah': 'Jarang' }[s.name] })) });
      const answers = (await inspect(answered)).filter((f) => f.checked).map((f) => [f.name, f.exportValue]);
      assert.deepEqual(answers, [['Pelayanan cepat', 'Ya'], ['Petugas ramah', 'Jarang']]);

      // Nama usulan tidak bentrok dengan kelompok nama yang sudah ada.
      const grouped = await save(makePdf('kelompok.pdf', [{ ops: [word(50, 780, 'Alamat'), line(100, 778, 400, 778)].join('\n') }]), 'kelompok-1.pdf', { newFields: [{ kind: 'text', name: 'Alamat.Kota', ...at(0, 0.1, 0.5) }] });
      const { suggestions } = must(await forms.detectFormFields({ filePath: grouped }));
      assert.deepEqual(suggestions.map((s) => s.name), ['Alamat_2']);
      checkTree(await save(grouped, 'kelompok-2.pdf', { newFields: suggestions }));
    });

    await test('Deteksi bekerja pada hasil pindai yang miring dan tidak mengarang kolom di dokumen biasa', async () => {
      const source = open(makePdf('pindai-asal.pdf', [{ ops: paperForm }]));
      const tilt = (1.2 * Math.PI) / 180;
      const [c, s] = [Math.cos(tilt), Math.sin(tilt)];
      const turn = Matrix.concat(Matrix.concat([1, 0, 0, 1, -297.5, -421], [c, s, -s, c, 0, 0]), [1, 0, 0, 1, 297.5, 421]);
      const px = new mupdf.Pixmap(ColorSpace.DeviceGray, [0, 0, 1240, 1754], false);
      px.clear(236);
      const device = new mupdf.DrawDevice(Matrix.concat(turn, Matrix.scale(1240 / 595, 1754 / 842)), px);
      source.loadPage(0).run(device, Matrix.identity);
      device.close();
      const words = [];
      source.loadPage(0).toStructuredText().walk({
        beginLine: () => words.push({ text: '' }),
        onChar(ch, origin) {
          const word = words[words.length - 1];
          if (!word.text) word.origin = [turn[0] * origin[0] + turn[2] * origin[1] + turn[4], turn[1] * origin[0] + turn[3] * origin[1] + turn[5]];
          word.text += ch;
        },
      });
      source.destroy();
      const ocr = words.filter((w) => /\p{L}/u.test(w.text)).map((w) => `BT 3 Tr /F1 10 Tf ${c} ${-s} ${s} ${c} ${w.origin[0]} ${842 - w.origin[1]} Tm (${w.text.replace(/[\\()]/g, '\\$&')}) Tj ET`).join('\n');
      const scan = (name, ops) =>
        makePdf(name, [{ ops: `q 595 0 0 842 0 0 cm /Im Do Q\n${ops}` }], {
          after(doc) {
            doc.findPage(0).get('Resources').put('XObject', dictOf(doc, { Im: doc.addImage(new mupdf.Image(px.asJPEG(70))) }));
          },
        });
      const read = must(await forms.detectFormFields({ filePath: scan('pindai-ocr.pdf', ocr) }));
      assert.deepEqual(read.suggestions.map((x) => x.kind).sort(), expectedFields.map(([kind]) => kind).sort());
      for (const name of ['Nama Lengkap', 'NIK', 'Perempuan', 'Alamat_2', 'Jumlah 1', 'Catatan', 'Tanda Tangan']) assert.ok(read.suggestions.some((x) => x.name === name), `${name} ∉ ${read.suggestions.map((x) => x.name)}`);
      assert.match(read.warnings.join(' '), /hasil pindai/);
      const raw = must(await forms.detectFormFields({ filePath: scan('pindai-mentah.pdf', '') }));
      assert.ok(raw.suggestionCount >= 9, `kotak dan garis tetap dikenali: ${raw.suggestionCount}`);
      assert.ok(raw.suggestions.every((x) => x.yNorm > 0.06), 'huruf besar pada judul tidak dikira kotak');
      assert.match(raw.warnings.join(' '), /OCR/);

      const letter = makePdf('surat.pdf', [{ text: 'Surat biasa tanpa isian', ops: `${stroke(40, 780, 555, 780)}\n${label(40, 500, 'Daftar isi')}\n${label(40, 480, '1. Pendahuluan ................................ 3')}` }]);
      assert.equal(must(await forms.detectFormFields({ filePath: letter })).suggestionCount, 0);
    });

    // ===== perlindungan dokumen ======================================================================
    await test('Dokumen berpassword tetap terkunci dengan kedua password setelah diisi', async () => {
      const plain = open(invoice);
      fs.writeFileSync(p('kunci.pdf'), Buffer.from(plain.saveToBuffer('encrypt=aes-256,user-password=buka,owner-password=pemilik,permissions=-3904').asUint8Array()));
      plain.destroy();
      assert.deepEqual([(await forms.inspectFormFields({ filePath: p('kunci.pdf') })).code, (await forms.inspectFormFields({ filePath: p('kunci.pdf'), password: 'salah' })).code], ['PASSWORD_REQUIRED', 'PASSWORD_WRONG']);
      must(await forms.fillAndCreateFormFields({ filePath: p('kunci.pdf'), password: 'buka', outputPath: p('kunci-isi.pdf'), updates: [{ fieldName: 'kode', value: 'Ž✓1' }] }));
      assert.equal((await forms.inspectFormFields({ filePath: p('kunci-isi.pdf') })).code, 'PASSWORD_REQUIRED');
      for (const password of ['buka', 'pemilik']) assert.equal(one(await inspect(p('kunci-isi.pdf'), password), 'kode').value, 'Ž✓1');
      checkTree(p('kunci-isi.pdf'), 'buka');
    });

    await test('Dokumen bertanda tangan disimpan sebagai revisi baru dan kolom tanda tangannya dilindungi', async () => {
      const signed = rewrite(invoice, 'ttd.pdf', (doc, root) => {
        const value = dictOf(doc, { Type: doc.newName('Sig'), Filter: doc.newName('Adobe.PPKLite'), SubFilter: doc.newName('adbe.pkcs7.detached'), ByteRange: arrayOf(doc, [0, 10, 20, 10]), Contents: doc.newByteString(new Uint8Array(16)) });
        const widget = doc.addObject(dictOf(doc, { Type: doc.newName('Annot'), Subtype: doc.newName('Widget'), FT: doc.newName('Sig'), T: doc.newString('TandaTangan1'), V: doc.addObject(value), Rect: arrayOf(doc, [0, 0, 0, 0]), F: 132, P: doc.findPage(0) }));
        doc.findPage(0).get('Annots').push(widget);
        root.get('AcroForm', 'Fields').push(widget);
        root.get('AcroForm').put('SigFlags', 3);
      });
      const before = fs.readFileSync(signed);
      const result = must(await forms.fillAndCreateFormFields({ filePath: signed, outputPath: p('ttd-isi.pdf'), updates: [{ fieldName: 'kode', value: 'BARU' }] }));
      assert.equal(result.incremental, true);
      assert.ok(fs.readFileSync(result.outputPath).subarray(0, before.length).equals(before), 'byte yang ditandatangani tidak berubah');
      assert.match(result.warnings.join(' '), /tanda tangan/i);
      const list = await inspect(result.outputPath);
      assert.deepEqual([one(list, 'kode').value, one(list, 'TandaTangan1').signed], ['BARU', true]);
      const refused = await forms.fillAndCreateFormFields({ filePath: signed, outputPath: p('ttd-hapus.pdf'), deletions: [{ fieldName: 'TandaTangan1' }] });
      assert.deepEqual([refused.ok, /tanda tangan/i.test(refused.error)], [false, true]);
      const flat = must(await forms.flattenPdf({ filePath: signed, outputPath: p('ttd-rata.pdf') }));
      assert.match(flat.warnings.join(' '), /tanda tangan/i, 'meratakan dokumen bertanda tangan diberi peringatan');
    });

    await test('Formulir buatan aplikasi lain diperbaiki: NeedAppearances, nama kembar, tanpa nama, tanpa penampilan', async () => {
      const foreign = makePdf('asing.pdf', [{ text: 'Lain' }], {
        after(doc) {
          const page = doc.findPage(0);
          const field = (entries) => doc.addObject(dictOf(doc, { Type: doc.newName('Annot'), Subtype: doc.newName('Widget'), F: 4, P: page, ...entries }));
          const da = doc.newString('/Helv 11 Tf 0 g');
          const text = (name, value, x, y) => field({ FT: doc.newName('Tx'), ...(name ? { T: doc.newString(name) } : {}), V: doc.newString(value), DA: da, Rect: arrayOf(doc, [x, y, x + 200, y + 20]) });
          const list = [text('dobel', 'satu', 50, 500), text('dobel', 'dua', 300, 500), text('', 'tanpa nama', 50, 450), field({ FT: doc.newName('Btn'), T: doc.newString('cek'), Rect: arrayOf(doc, [50, 400, 66, 416]) })];
          page.put('Annots', arrayOf(doc, list));
          const helv = doc.addSimpleFont(new mupdf.Font('Helvetica'));
          doc.getTrailer().get('Root').put('AcroForm', doc.addObject(dictOf(doc, { Fields: arrayOf(doc, list), NeedAppearances: doc.newBoolean(true), DA: da, DR: dictOf(doc, { Font: dictOf(doc, { Helv: helv }) }) })));
        },
      });
      const result = must(await forms.fillAndCreateFormFields({ filePath: foreign, outputPath: p('asing-isi.pdf'), updates: [{ uid: 'p0-w0', value: 'SATU' }, { uid: 'p0-w2', value: 'bernama' }, { uid: 'p0-w3', value: true }] }));
      checkTree(result.outputPath, '', { twins: true });
      let list = await inspect(result.outputPath);
      assert.deepEqual(named(list, 'dobel').map((f) => f.value), ['SATU', 'SATU'], 'kolom yang tercatat dua kali diisi bersama');
      assert.equal(list.find((f) => f.uid === 'p0-w2').value, 'bernama');
      assert.ok(list.every((f) => f.name), 'semua kolom kini bernama');
      assert.equal(one(list, 'cek').checked, true);
      const flat = must(await forms.flattenPdf({ filePath: result.outputPath, outputPath: p('asing-rata.pdf') })).outputPath;
      assert.match(pageText(flat), /SATU/);
      assert.match(pageText(flat), /bernama/, 'kolom tanpa nama kini tampil');
      // Kolom yang tercatat dua kali bisa dipisah tanpa kehilangan isi masing-masing.
      assert.match(must(await forms.inspectFormFields({ filePath: foreign })).warnings.join(' '), /dobel/);
      const split = await save(foreign, 'asing-pisah.pdf', { edits: [{ uid: 'p0-w1', name: 'kedua' }] });
      checkTree(split);
      list = await inspect(split);
      assert.deepEqual([one(list, 'dobel').value, one(list, 'kedua').value], ['satu', 'dua']);

      // Program yang menghapus objek sembarangan meninggalkan null di daftar kotak dan daftar kolom.
      const gappy = rewrite(invoice, 'bolong.pdf', (doc, root) => {
        const pad = (holder, key) => {
          const old = holder.get(key);
          holder.put(key, arrayOf(doc, [null, ...Array.from({ length: old.length }, (_, i) => old.get(i)), null]));
        };
        pad(doc.findPage(0), 'Annots');
        pad(root.get('AcroForm'), 'Fields');
        for (let i = 0; i < root.get('AcroForm', 'Fields').length; i++) if (root.get('AcroForm', 'Fields').get(i, 'Kids').isArray()) pad(root.get('AcroForm', 'Fields').get(i), 'Kids');
      });
      const shape = (items) => items.map((f) => [f.name, f.displayValue, f.checked, f.exportValue]);
      assert.deepEqual(shape(await inspect(gappy)), shape(await inspect(invoice)));
      const filled = await save(gappy, 'bolong-isi.pdf', { updates: [{ fieldName: 'harga', value: '7.000' }, { fieldName: 'bayar', value: 'Tunai' }], edits: [{ fieldName: 'kode', name: 'grup.kode' }], deletions: [{ fieldName: 'hobi' }] });
      assert.deepEqual(named(await inspect(filled), 'bayar').map((f) => f.checked), [true, false]);
      must(await forms.resetForm({ filePath: gappy, outputPath: p('bolong-kosong.pdf') }));
      must(await forms.exportFormData({ filePath: gappy, format: 'json', outputPath: p('bolong.json') }));
      const gappyFlat = must(await forms.flattenPdf({ filePath: filled, outputPath: p('bolong-rata.pdf') }));
      assert.deepEqual([gappyFlat.afterWidgets, annotKinds(gappyFlat.outputPath)], [0, []]);
      assert.match(pageText(gappyFlat.outputPath), /Rp 7\.000/);

      const dynamic = rewrite(invoice, 'xfa.pdf', (doc, root) => {
        root.get('AcroForm').put('XFA', doc.addStream('<xdp/>', doc.newDictionary()));
        root.put('NeedsRendering', doc.newBoolean(true));
      });
      for (const fn of ['inspectFormFields', 'fillAndCreateFormFields', 'resetForm', 'flattenPdf', 'detectFormFields']) {
        const refused = await forms[fn]({ filePath: dynamic, outputPath: p('xfa-hasil.pdf') });
        assert.deepEqual([refused.ok, refused.code], [false, 'XFA_DYNAMIC'], fn);
      }
    });

    /** Formulir yang meminta gambar ulang; `rows` = kamus kolomnya, `look` di dalamnya = teks tampilan tersimpannya. */
    const askingForm = (name, rows) =>
      makePdf(name, [{ text: 'Formulir' }], {
        after: (doc) => {
          const page = doc.findPage(0);
          const Font = { Helv: page.get('Resources', 'Font', 'F1') };
          const refs = rows.map(({ look, ...row }, i) => {
            const ref = doc.addObject({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', F: 4, DA: '(/Helv 12 Tf 0 g)', Rect: [60, 500 - i * 30, 260, 520 - i * 30], ...row });
            if (look) ref.put('AP', { N: doc.addStream(`/Tx BMC BT /Helv 12 Tf 2 5 Td (${look}) Tj ET EMC`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 20], Resources: { Font } }) });
            return ref;
          });
          page.put('Annots', refs);
          doc.getTrailer().get('Root').put('AcroForm', { Fields: refs, NeedAppearances: true, DA: '(/Helv 12 Tf 0 g)', DR: { Font } });
        },
      });
    const formOf = (doc) => doc.getTrailer().get('Root', 'AcroForm');
    const looksOf = (doc) => Array.from({ length: formOf(doc).get('Fields').length }, (_, i) => formOf(doc).get('Fields').get(i).get('AP', 'N').toString());

    await test('Tampilan tersimpan mengikuti isi kolom, lalu permintaan gambar ulang dipadamkan', async () => {
      const script = (code) => ({ F: { S: 'JavaScript', JS: `(${code})` } });
      const city = { FT: 'Ch', Ff: 1 << 17, Opt: [['(JKT)', '(Jakarta)'], ['(MDN)', '(Medan)']], V: '(MDN)' };
      const doc = open(
        askingForm('tampilan.pdf', [
          { T: '(kode)', ...city, look: 'MDN' },
          { T: '(label)', ...city, look: 'Medan' },
          { T: '(harga)', V: '(1500000)', AA: script('AFNumber_Format(2, 2, 0, 0, "Rp ", true);') },
          { T: '(skrip)', V: '(1500)', AA: script('event.value = "Rp " + ribuan(event.value) + ",-";'), look: 'Rp 1.500,-' },
          { T: '(lama)', V: '(Baru)', look: 'Lama' },
        ])
      );
      const before = looksOf(doc);
      assert.deepEqual(forms.settleAppearances(mupdf, doc), []);
      assert.equal(formOf(doc).get('NeedAppearances').isNull(), true);
      assert.deepEqual([1, 3].map((i) => looksOf(doc)[i]), [1, 3].map((i) => before[i]), 'tampilan yang sudah benar dibiarkan');
      const shown = doc.loadPage(0).getWidgets().map((w) => w.toDisplayList().toStructuredText('preserve-whitespace').asText().trim());
      assert.deepEqual(shown, ['Medan', 'Medan', 'Rp 1.500.000,00', 'Rp 1.500,-', 'Baru']);
      doc.destroy();
    });

    await test('Tampilan tersimpan dinilai dari gambarnya, bukan dari lapisan hurufnya', async () => {
      const script = (code) => ({ F: { S: 'JavaScript', JS: `(${code})` } });
      const doc = open(
        askingForm('tampilan-samar.pdf', [
          { T: '(samaran)', V: '(Rp 100 juta)', look: 'Rp 900 juta' },
          { T: '(lukisan)', look: 'x' },
          { T: '(turun)', V: '(500)', AA: script('event.value = "Rp " + event.value;'), look: 'Rp 1.500' },
          { T: '(tetap)', V: '(1500)', AA: script('event.value = "Rp " + event.value;'), look: 'Rp 1.500' },
        ])
      );
      const field = (i) => formOf(doc).get('Fields').get(i);
      // Huruf 9 yang lapisan hurufnya mengaku angka 1, dan angka yang dilukis dari kotak-kotak tanpa satu huruf pun.
      const fonts = field(0).get('AP', 'N').get('Resources', 'Font');
      const disguised = doc.addObject({});
      fonts.get('Helv').forEach((value, key) => disguised.put(key, value));
      const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfrange <20> <38> <0020> <3A> <7E> <003A> endbfrange 1 beginbfchar <39> <0031> endbfchar endcmap end end';
      disguised.put('ToUnicode', doc.addStream(cmap, {}));
      fonts.put('Helv', disguised);
      field(1).get('AP', 'N').writeStream('0 g 20 5 10 3 re f 20 13 10 3 re f 27 5 3 12 re f 36 5 10 3 re f 36 13 10 3 re f 36 5 3 8 re f 43 5 3 8 re f');
      const before = looksOf(doc);
      const warnings = forms.settleAppearances(mupdf, doc);
      assert.deepEqual(looksOf(doc).map((look, i) => look === before[i]), [false, false, false, true]);
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.match(warnings[0], /turun/);
      const shown = doc.loadPage(0).getWidgets().map((w) => w.toDisplayList().toStructuredText('preserve-whitespace').asText().trim());
      assert.deepEqual(shown, ['Rp 100 juta', '', '500', 'Rp 1.500']);
      doc.destroy();
    });

    await test('Huruf Type3 di tampilan tersimpan tidak dipercaya walau lapisan hurufnya sama dengan isinya', async () => {
      const doc = open(
        askingForm('tampilan-type3.pdf', [
          { T: '(jumlah)', V: '(Rp 100 juta)', look: 'Rp 100 juta' },
          { T: '(biasa)', V: '(Rp 100 juta)', look: 'Rp 100 juta' },
        ])
      );
      const look = formOf(doc).get('Fields').get(0).get('AP', 'N');
      // Kode "1" menggambar angka 9 dari kotak-kotak; lapisan hurufnya tetap "1".
      const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <31> <0031> endbfchar endcmap end end';
      const nine = doc.addStream('600 0 0 0 600 1000 d1 100 0 400 100 re f 400 0 100 1000 re f 100 900 400 100 re f 100 450 100 550 re f 100 450 300 100 re f', {});
      const type3 = doc.addObject({ Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 600, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], CharProcs: { one: nine }, Encoding: { Type: 'Encoding', Differences: [49, 'one'] }, FirstChar: 49, LastChar: 49, Widths: [600], Resources: {}, ToUnicode: doc.addStream(cmap, {}) });
      look.get('Resources', 'Font').put('T', type3);
      look.writeStream('/Tx BMC BT /Helv 12 Tf 2 5 Td (Rp ) Tj /T 12 Tf (1) Tj /Helv 12 Tf (00 juta) Tj ET EMC');
      const before = looksOf(doc);
      const warnings = forms.settleAppearances(mupdf, doc);
      assert.deepEqual(looksOf(doc).map((l, i) => l === before[i]), [false, true]);
      assert.equal(warnings.length, 1, JSON.stringify(warnings));
      assert.match(warnings[0], /"?jumlah"?.*digambar ulang dari isinya/);
      assert.equal(formOf(doc).get('Fields').get(0).get('AP', 'N').get('Resources', 'Font').get('T').isNull(), true);
      const shown = doc.loadPage(0).getWidgets().map((w) => w.toDisplayList().toStructuredText('preserve-whitespace').asText().trim());
      assert.deepEqual(shown, ['Rp 100 juta', 'Rp 100 juta']);
      doc.destroy();
    });

    await test('Tulisan pemotong di tampilan tersimpan tidak dipercaya walau lapisan hurufnya sama dengan isinya', async () => {
      const doc = open(
        askingForm('tampilan-klip.pdf', [
          { T: '(jumlah)', V: '(Rp 100 juta)', look: 'Rp 100 juta' },
          { T: '(biasa)', V: '(Rp 100 juta)', look: 'Rp 100 juta' },
        ])
      );
      const look = formOf(doc).get('Fields').get(0).get('AP', 'N');
      // Huruf 9 yang lapisan hurufnya mengaku angka 1, dipakai hanya sebagai pemotong (mode 7), lalu seluruh kotak diisi hitam.
      const fonts = look.get('Resources', 'Font');
      const disguised = doc.addObject({});
      fonts.get('Helv').forEach((value, key) => disguised.put(key, value));
      const cmap = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap /CMapName /X def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfrange <20> <38> <0020> <3A> <7E> <003A> endbfrange 1 beginbfchar <39> <0031> endbfchar endcmap end end';
      disguised.put('ToUnicode', doc.addStream(cmap, {}));
      fonts.put('K', disguised);
      look.writeStream('/Tx BMC q BT 7 Tr /K 12 Tf 2 5 Td (Rp 900 juta) Tj ET 0 g 0 0 200 20 re f Q EMC');
      const before = looksOf(doc);
      forms.settleAppearances(mupdf, doc);
      assert.deepEqual(looksOf(doc).map((l, i) => l === before[i]), [false, true]);
      const shown = doc.loadPage(0).getWidgets().map((w) => w.toDisplayList().toStructuredText('preserve-whitespace').asText().trim());
      assert.deepEqual(shown, ['Rp 100 juta', 'Rp 100 juta']);
      doc.destroy();
    });

    await test('Penyiapan tampilan tidak menyentuh kolom terkunci, dokumen tersegel, dan formulir yang tidak memintanya', async () => {
      const signedForm = (name, Reference) => open(askingForm(name, [{ T: '(a)', V: '(Baru)', look: 'Lama' }, { T: '(b)', V: '(Baru)', look: 'Lama' }, { T: '(ttd)', FT: 'Sig', V: { Type: 'Sig', Filter: 'Adobe.PPKLite', Reference } }]));
      const lockA = [{ Type: 'SigRef', TransformMethod: 'FieldMDP', TransformParams: { Type: 'TransformParams', Action: 'Include', Fields: ['(a)'] } }];
      const locked = signedForm('tampilan-kunci.pdf', lockA);
      const before = looksOf(locked);
      assert.deepEqual(forms.settleAppearances(mupdf, locked).map((w) => /Kolom "?a"? dikunci oleh tanda tangan digital/.test(w)), [true]);
      const after = looksOf(locked);
      assert.deepEqual(before.map((look, i) => look === after[i]), [true, false, true]);
      assert.equal(formOf(locked).get('NeedAppearances').isNull(), true);

      const sealed = signedForm('tampilan-segel.pdf', [{ Type: 'SigRef', TransformMethod: 'DocMDP', TransformParams: { Type: 'TransformParams', P: 1 } }]);
      const calm = signedForm('tampilan-tenang.pdf', lockA);
      formOf(calm).delete('NeedAppearances');
      for (const [doc, asking] of [[sealed, true], [calm, false]]) {
        const [looks, size] = [looksOf(doc), doc.countObjects()];
        assert.deepEqual(forms.settleAppearances(mupdf, doc), []);
        assert.deepEqual([looksOf(doc), doc.countObjects(), formOf(doc).get('NeedAppearances').isBoolean()], [looks, size, asking]);
      }
      const bare = open(makePdf('tampilan-tanpa.pdf', [{ text: 'Tanpa formulir' }]));
      assert.deepEqual(forms.settleAppearances(mupdf, bare), []);
      for (const doc of [locked, sealed, calm, bare]) doc.destroy();
    });

    await test('Masukan rusak, hilang, atau terkunci selalu dijawab kalimat Indonesia tanpa melempar galat', async () => {
      fs.writeFileSync(p('bukan.pdf'), 'bukan pdf');
      const calls = {
        inspectFormFields: {},
        fillAndCreateFormFields: { updates: [{ fieldName: 'a', value: 'b' }] },
        detectFormFields: {},
        resetForm: {},
        exportFormData: { format: 'fdf' },
        importFormData: { dataPath: p('data.fdf') },
        fillFromTable: { tablePath: p('tabel.csv'), outputDir: p('galat') },
        flattenPdf: {},
      };
      for (const [fn, payload] of Object.entries(calls)) {
        for (const filePath of [p('tidak-ada.pdf'), p('bukan.pdf'), p('kunci.pdf'), undefined]) {
          const result = await forms[fn]({ ...payload, filePath, outputPath: p('galat.pdf') });
          assert.equal(result.ok, false, `${fn} ${filePath}`);
          assert.match(result.error, /\b(tidak|bukan|dokumen|file|belum|pilih)\b/i);
          assert.doesNotMatch(result.error, /cannot|undefined|ENOENT|error:|null/i, `${fn}: ${result.error}`);
        }
      }
      assert.ok(!fs.existsSync(p('galat.pdf')) && !fs.existsSync(p('galat')));
      const noForm = await forms.exportFormData({ filePath: dataBlank, format: 'json' });
      assert.deepEqual([noForm.ok, noForm.code], [false, 'NO_FORM']);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian formulir lolos.\n`);
  if (passed !== total) process.exitCode = 1;
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
