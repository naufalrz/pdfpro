const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const ExcelJS = require('exceljs');
const { DOMParser } = require('@xmldom/xmldom');
const core = require('../src/main/pdf-core');
const engine = require('../src/main/pdf-to-office-engine');

async function runTests() {
  const mupdf = await core.getMuPDF();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-office-test-'));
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

  const FONTS = { R: 'Helvetica', B: 'Helvetica-Bold', I: 'Helvetica-Oblique', T: 'Times-Roman' };
  const T = (x, y, size, text, font = 'R', color = '0 g') => `${color} BT /${font} ${size} Tf ${x} ${y} Td (${text.replace(/[()\\]/g, '\\$&')}) Tj ET`;
  const line = (x0, y0, x1, y1) => `${x0} ${y0} m ${x1} ${y1} l S`;
  const widthOf = (() => {
    const f = new mupdf.Font('Times-Roman');
    return (text, size) => [...text].reduce((n, c) => n + f.advanceGlyph(f.encodeCharacter(c.codePointAt(0))) * size, 0);
  })();

  /** PDF uji: pages = [{ ops:[…], box, rotate, image, after(doc,page) }] */
  function makePdf(name, pages, { save = 'compress' } = {}) {
    const doc = new mupdf.PDFDocument();
    const fonts = doc.newDictionary();
    for (const [key, base] of Object.entries(FONTS)) fonts.put(key, doc.addSimpleFont(new mupdf.Font(base)));
    for (const pg of pages) {
      const res = doc.newDictionary();
      res.put('Font', fonts);
      if (pg.image) {
        const xo = doc.newDictionary();
        xo.put('Im', doc.addImage(new mupdf.Image(pg.image)));
        res.put('XObject', xo);
      }
      doc.insertPage(-1, doc.addPage(pg.box || [0, 0, 595, 842], pg.rotate || 0, res, pg.ops.join('\n')));
      if (pg.after) {
        const page = doc.loadPage(doc.countPages() - 1);
        pg.after(doc, page);
        page.destroy();
      }
    }
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(save).asUint8Array()));
    doc.destroy();
    return p(name);
  }

  /** Foto kecil: latar merah, kotak biru. */
  function redPng() {
    const px = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 60, 40], false);
    const a = px.getPixels();
    for (let i = 0; i < a.length; i += 3) a.set(i % 180 < 60 ? [0, 0, 255] : [255, 0, 0], i);
    return Buffer.from(px.asPNG());
  }

  /** Tabel bergaris sederhana dari larik baris. */
  function gridOps(rows, { x = 60, y = 700, w = 110, h = 20, font = 'R' } = {}) {
    const n = rows[0].length;
    const ops = ['0 G 0.5 w'];
    for (let r = 0; r <= rows.length; r++) ops.push(line(x, y - r * h, x + n * w, y - r * h));
    for (let c = 0; c <= n; c++) ops.push(line(x + c * w, y, x + c * w, y - rows.length * h));
    rows.forEach((row, r) => row.forEach((t, c) => t && ops.push(T(x + c * w + 4, y - r * h - 14, 10, t, r === 0 ? 'B' : font))));
    return ops;
  }

  async function readZip(file) {
    return JSZip.loadAsync(fs.readFileSync(file));
  }

  /** Word/PowerPoint/Excel menolak paket dengan XML cacat, relasi putus, atau bagian tanpa content type. */
  async function assertValidPackage(file) {
    const zip = await readZip(file);
    const parse = (name, xml) => {
      const errors = [];
      const dom = new DOMParser({ errorHandler: { warning() {}, error: (m) => errors.push(m), fatalError: (m) => errors.push(m) }, onError: (level, m) => level !== 'warning' && errors.push(m) }).parseFromString(xml, 'text/xml');
      assert.deepEqual(errors, [], `XML cacat: ${name}`);
      assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(xml), `karakter kendali di ${name}`);
      return dom;
    };
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
    const types = parse('[Content_Types].xml', await zip.file('[Content_Types].xml').async('string'));
    const ext = new Set(Array.from(types.getElementsByTagName('Default')).map((e) => e.getAttribute('Extension').toLowerCase()));
    const over = new Set(Array.from(types.getElementsByTagName('Override')).map((e) => e.getAttribute('PartName')));
    for (const part of over) assert.ok(zip.file(part.slice(1)), `content type menunjuk bagian yang tidak ada: ${part}`);
    for (const name of names) {
      if (name === '[Content_Types].xml') continue;
      assert.ok(over.has(`/${name}`) || ext.has(name.split('.').pop().toLowerCase()), `tanpa content type: ${name}`);
      if (!/\.(xml|rels)$/.test(name)) continue;
      const dom = parse(name, await zip.file(name).async('string'));
      if (!name.endsWith('.rels')) continue;
      const base = path.posix.dirname(path.posix.dirname(name));
      for (const rel of Array.from(dom.getElementsByTagName('Relationship'))) {
        if (rel.getAttribute('TargetMode') === 'External') continue;
        const target = rel.getAttribute('Target');
        const full = target.startsWith('/') ? target.slice(1) : path.posix.join(base, target);
        assert.ok(zip.file(full), `${name} menunjuk ${full} yang tidak ada`);
      }
    }
    return zip;
  }

  const ok = (res) => {
    assert.equal(res.ok, true, res.error);
    assert.ok(fs.statSync(res.outputPath).size === res.outputSize);
    return res;
  };
  async function excel(file, options = {}) {
    const res = ok(await engine.pdfToExcel({ filePath: file, outputPath: p(`x${total}.xlsx`), ...options }));
    await assertValidPackage(res.outputPath);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(res.outputPath);
    return { res, wb, ws: wb.worksheets[0] };
  }
  async function word(file, options = {}) {
    const res = ok(await engine.pdfToWord({ filePath: file, outputPath: p(`w${total}.docx`), ...options }));
    const zip = await assertValidPackage(res.outputPath);
    const xml = await zip.file('word/document.xml').async('string');
    const text = (s) => s.replace(/<w:tab\/>/g, '\t').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"');
    return { res, zip, xml, text: text(xml), textOf: text };
  }
  /** Kepala dan kaki setiap halaman seperti yang tampil di Word, isi badannya, dan tepi yang nomor halamannya hidup. */
  async function shownInWord(file, count) {
    const { zip, xml, text, textOf } = await word(file);
    const attr = (tag, name) => new RegExp(`[ :]${name}="([^"]*)"`).exec(tag)?.[1];
    const rels = await zip.file('word/_rels/document.xml.rels').async('string');
    const targets = new Map([...rels.matchAll(/<Relationship [^>]*>/g)].map(([tag]) => [attr(tag, 'Id'), attr(tag, 'Target')]));
    const sect = /<w:sectPr[\s\S]*?<\/w:sectPr>/.exec(xml)[0];
    const start = Number(attr(/<w:pgNumType[^>]*>/.exec(sect)?.[0] || '', 'start') ?? 1);
    const parts = [];
    for (const [tag, zone] of sect.matchAll(/<w:(header|footer)Reference[^>]*>/g)) parts.push({ zone, type: attr(tag, 'type'), xml: await zip.file(`word/${targets.get(attr(tag, 'id'))}`).async('string') });
    const pages = Array.from({ length: count }, (_, k) => {
      const type = k === 0 && sect.includes('<w:titlePg') ? 'first' : 'default';
      return parts.filter((q) => q.type === type).map((q) => textOf(q.xml.replace(/<w:instrText[^>]*>PAGE<\/w:instrText>/g, start + k))).join('\n');
    });
    return { pages, body: text, live: [...new Set(parts.filter((q) => />PAGE</.test(q.xml)).map((q) => q.zone))].join('+') };
  }

  /** Cari sel dengan isi tertentu. */
  function cellWith(ws, value) {
    let hit = null;
    ws.eachRow((row) => row.eachCell((c) => { if (!hit && (c.value === value || c.text === value)) hit = c; }));
    assert.ok(hit, `sel "${value}" tidak ada`);
    return hit;
  }

  const PARA = 'Perseroan menyampaikan laporan tahunan kepada seluruh pemegang saham sebagai bentuk tanggung jawab atas pengelolaan usaha selama satu tahun penuh, termasuk realisasi produksi, penjualan, dan rencana kerja tahun berikutnya yang telah disetujui rapat.';
  /** Paragraf rata kiri-kanan seperti keluaran Word. */
  function justified(x, y, width, size = 11, text = PARA) {
    const ops = [];
    let cur = [];
    const flush = (last) => {
      const s = cur.join(' ');
      ops.push(`0 g BT /T ${size} Tf ${last ? 0 : ((width - widthOf(s, size)) / (cur.length - 1)).toFixed(4)} Tw ${x} ${y} Td (${s}) Tj 0 Tw ET`);
      y -= size * 1.35;
      cur = [];
    };
    for (const w of text.split(' ')) {
      if (widthOf([...cur, w].join(' '), size) > width) flush(false);
      cur.push(w);
    }
    flush(true);
    return ops;
  }

  console.log('\nMenjalankan pengujian PDF -> Office...\n');

  // ------------------------------------------------------------------ Excel
  const indo = makePdf('indo.pdf', [{
    ops: gridOps([
      ['Kode', 'NIK', 'Harga', 'Porsi'],
      ['00123', '3201234567890123', '1.500', '12,5%'],
      ['00456', '3201234567890124', '1.234.567,89', '(2,5%)'],
      ['A-7', '081234567890', 'Rp 1.250.000', '12/03/2026'],
      ['9', '21 Agustus 2026', '-750', '31/02/2026'],
    ]),
  }]);

  await test('Excel: nol di depan, NIK, dan nomor telepon tetap teks utuh', async () => {
    const { ws } = await excel(indo);
    for (const v of ['00123', '00456', '3201234567890123', '3201234567890124', '081234567890']) assert.equal(cellWith(ws, v).value, v);
  });

  await test('Excel: angka, persen, rupiah, dan tanggal Indonesia menjadi nilai sungguhan dengan formatnya', async () => {
    const { ws, res } = await excel(indo);
    assert.equal(res.numberFormat, 'id');
    const row = (r) => [1, 2, 3, 4].map((c) => ws.getRow(r).getCell(c));
    assert.equal(row(2)[2].value, 1500);
    assert.equal(row(2)[2].numFmt, '#,##0');
    assert.equal(row(2)[3].value, 0.125);
    assert.equal(row(2)[3].numFmt, '0.0%');
    assert.equal(row(3)[2].value, 1234567.89);
    assert.equal(row(3)[2].numFmt, '#,##0.00');
    assert.equal(row(3)[3].value, -0.025);
    assert.equal(row(4)[2].value, 1250000);
    assert.match(row(4)[2].numFmt, /^"Rp "#,##0/);
    assert.equal(row(4)[3].value.toISOString().slice(0, 10), '2026-03-12');
    assert.equal(row(5)[1].value.toISOString().slice(0, 10), '2026-08-21');
    assert.equal(row(5)[2].value, -750);
    assert.equal(row(5)[3].value, '31/02/2026', 'tanggal mustahil tidak boleh diubah diam-diam');
  });

  const inggris = makePdf('inggris.pdf', [{ ops: gridOps([['Item', 'Price', 'Rate'], ['Pump', '1,234.56', '1.500'], ['Valve', '$2,500.00', '04/25/2026']]) }]);
  await test('Excel: "1.500" mengikuti format dokumennya, dan pilihan format pengguna dihormati', async () => {
    const auto = await excel(inggris);
    assert.equal(auto.res.numberFormat, 'en');
    assert.equal(auto.ws.getCell('B2').value, 1234.56);
    assert.equal(auto.ws.getCell('C2').value, 1.5);
    assert.equal(auto.ws.getCell('B3').value, 2500);
    assert.equal(auto.ws.getCell('C3').value.toISOString().slice(0, 10), '2026-04-25');
    const id = await excel(inggris, { numbers: 'id' });
    assert.equal(id.ws.getCell('C2').value, 1500);
    assert.equal(id.ws.getCell('B2').value, '1,234.56', 'angka yang tidak cocok format dibiarkan sebagai teks');
    const text = await excel(inggris, { numbers: 'text' });
    assert.equal(text.ws.getCell('C2').value, '1.500');
    const lone = await excel(makePdf('sendiri.pdf', [{ ops: gridOps([['Barang', 'Stok'], ['Semen', '1.500']]) }]));
    assert.equal(lone.ws.getCell('B2').value, 1500, 'tanpa petunjuk lain, Indonesia didahulukan');
  });

  /** Isi lembar pertama dari PDF berisi satu tabel (dan teks di atasnya). */
  async function values(name, rows, { above = [], ...options } = {}) {
    const ops = [...above.map((t, i) => T(60, 800 - i * 16, 10, t)), ...gridOps(rows)];
    const { res, ws } = await excel(makePdf(`${name}.pdf`, [{ ops }]), options);
    const out = [];
    ws.eachRow((row) => out.push(rows[0].map((_, c) => row.getCell(c + 1).value)));
    return { res, rows: out.slice(out.length - rows.length + 1) };
  }

  await test('Excel: harga di bawah sejuta tetap utuh walau ada nomor uraian, nomor bab, versi, dan jam bertitik', async () => {
    const budget = await values('rab', [['No', 'Uraian', 'Volume', 'Nilai'], ['1.1', 'Pasir urug', '25', '750.000'], ['1.2', 'Semen', '12', '68.500'], ['2.1', 'Cat tembok', '3', '(125.000)']], { above: ['1.1 Latar Belakang', '2.5 Rencana Anggaran'] });
    assert.deepEqual(budget.rows, [['1.1', 'Pasir urug', 25, 750000], ['1.2', 'Semen', 12, 68500], ['2.1', 'Cat tembok', 3, -125000]]);
    assert.deepEqual(budget.res.warnings, []);
    const agenda = await values('agenda', [['Jam', 'Acara', 'Versi', 'Nilai'], ['08.30', 'Pembukaan', '2.5', '750.000'], ['10.15', 'Istirahat', '1.10', '68.500']]);
    assert.deepEqual(agenda.rows, [['08.30', 'Pembukaan', '2.5', 750000], ['10.15', 'Istirahat', '1.10', 68500]]);
    const codes = await values('akun', [['Kode Akun', 'Nama', 'Saldo'], ['1.101', 'Kas', '750.000'], ['1.102', 'Bank', '68.500']]);
    assert.deepEqual(codes.rows, [['1.101', 'Kas', 750000], ['1.102', 'Bank', 68500]], 'kode akun bukan angka hitungan');
  });

  await test('Excel: ribuan Inggris dikenali tanpa angka jutaan, juga pada rupiah dan dolar', async () => {
    const invoice = await values('invoice', [['No', 'Description', 'Qty', 'Amount'], ['1', 'Laptop stand', '2', '1,500'], ['2', 'Keyboard', '5', '12,750'], ['3', 'Cable', '10', '950']]);
    assert.deepEqual(invoice.rows.map((r) => r[3]), [1500, 12750, 950]);
    assert.equal(invoice.res.numberFormat, 'en');
    assert.deepEqual((await values('rupiah', [['Uraian', 'Nilai'], ['Sewa', 'Rp 1,500'], ['Jasa', 'Rp 12,750']])).rows.map((r) => r[1]), [1500, 12750]);
    assert.deepEqual((await values('dolar', [['Uraian', 'Nilai'], ['Sewa', 'US$ 1.500'], ['Jasa', 'US$ 100']])).rows.map((r) => r[1]), [1500, 100]);
    // Kolom dolar di dokumen Indonesia memakai formatnya sendiri.
    const both = await values('dua-mata-uang', [['Uraian', 'USD', 'Rupiah'], ['Sewa', '1,500', '23.250.000'], ['Jasa', '950', '14.725.000']]);
    assert.deepEqual(both.rows.map((r) => r.slice(1)), [[1500, 23250000], [950, 14725000]]);
    assert.ok(both.res.warnings.some((w) => /mencampur format angka/.test(w)));
  });

  await test('Excel: tiga angka di belakang tanda tetap desimal bila kolom atau dokumennya membuktikan', async () => {
    assert.deepEqual((await values('berat-id', [['Barang', 'Berat', 'Nilai'], ['Pompa', '0,125', '750.000'], ['Katup', '1,250', '68.500']])).rows.map((r) => r.slice(1)), [[0.125, 750000], [1.25, 68500]]);
    assert.deepEqual((await values('berat-en', [['Item', 'Weight'], ['Pump', '0.750'], ['Valve', '1.250']])).rows.map((r) => r[1]), [0.75, 1.25]);
    assert.deepEqual((await values('volume', [['Uraian', 'Volume', 'Nilai'], ['Galian', '1,250', '1.062.500'], ['Urugan', '12,500', '187.500']])).rows.map((r) => r.slice(1)), [[1.25, 1062500], [12.5, 187500]]);
    assert.deepEqual((await values('bunga', [['Bank', 'Bunga'], ['Andalan', '5,125%'], ['Nasional', '4,250%']])).rows.map((r) => r[1]), [0.05125, 0.0425]);
    assert.deepEqual((await values('rate', [['Bank', 'Rate'], ['Andalan', '5.125%']])).rows.map((r) => r[1]), [0.05125]);
  });

  await test('Excel: angka yang artinya meragukan tetap teks dengan pemberitahuan, dan pilihan format menyelesaikannya', async () => {
    const rows = [['Barang', 'Volume', 'Nilai'], ['Semen', '2.5', '750.000'], ['Pasir', '3', '68.500']];
    const auto = await values('ragu', rows);
    assert.deepEqual(auto.rows.map((r) => r[2]), ['750.000', '68.500']);
    assert.ok(auto.res.warnings.some((w) => /^2 angka seperti "750\.000" dibiarkan sebagai teks/.test(w)), JSON.stringify(auto.res.warnings));
    const id = await values('ragu', rows, { numbers: 'id' });
    assert.deepEqual([id.rows.map((r) => r[2]), id.res.warnings], [[750000, 68500], []]);
    assert.deepEqual((await values('ragu', rows, { numbers: 'en' })).rows.map((r) => r.slice(1)), [[2.5, 750], [3, 68.5]]);
    // "0.125" bukan seratus dua puluh lima, format mana pun yang dipilih.
    const factor = [['Barang', 'Faktor', 'Harga'], ['Semen', '0.125', '1.250.000'], ['Pasir', '0.750', '2.500.000']];
    assert.deepEqual((await values('faktor', factor, { numbers: 'id' })).rows.map((r) => r.slice(1)), [['0.125', 1250000], ['0.750', 2500000]]);
    assert.deepEqual((await values('faktor', factor)).rows.map((r) => r.slice(1)), [[0.125, 1250000], [0.75, 2500000]]);
  });

  await test('Excel: "48,350" dan "250.000" tidak diam-diam menjadi seribu kali lipat atau seperseribunya', async () => {
    const doubt = /dibiarkan sebagai teks karena format angka dokumen ini tidak jelas/;
    // [nama, tabel, kolom yang diperiksa, isi yang benar, diberitahukan?]
    const cases = [
      ['timbang', [['Jenis Ikan', 'Ekor', 'Berat (kg)'], ['Tuna', '2', '48,350'], ['Kakap', '3', '9,125']], 2, ['48,350', '9,125'], true],
      ['miliar', [['Program', 'Anggaran (Rp)', 'Nilai (Rp miliar)'], ['Jalan', '1.250.000.000', '1,250'], ['Irigasi', '3.125.000.000', '3,125']], 2, [1.25, 3.125], false],
      ['lab', [['Pemeriksaan', 'Hasil', 'Satuan'], ['Hemoglobin', '13.5', 'g/dL'], ['Leukosit', '8.500', '/uL'], ['Trombosit', '250.000', '/uL']], 1, [13.5, '8.500', '250.000'], true],
      ['revisi', [['Uraian', 'Semula', 'Revisi'], ['Bahan', '12.500.000', '15.750.000'], ['Honor', '4.500.000', '600.000']], 2, [15750000, 600000], false],
      ['survei', [['Question', 'Yes', 'No'], ['Own a car', '1,021,380', '1,009,750'], ['Rent', '512,900', '480,215']], 2, [1009750, 480215], false],
      ['suara', [['Calon', 'Versi KPU'], ['Satu', '40.971.906'], ['Dua', '96.214.691']], 1, [40971906, 96214691], false],
      ['neraca', [['Akun Kas', 'Jumlah'], ['Saldo awal', '750.000'], ['Setoran', '1.250.000']], 1, [750000, 1250000], false],
      ['letak', [['Kota', 'Lintang', 'Bujur'], ['Jakarta', '-6.200', '106.816'], ['Surabaya', '-7.250', '112.750']], 2, [106.816, 112.75], false],
      ['rujukan', [['Pemeriksaan', 'Hasil', 'Rujukan'], ['Hemoglobin', '13.5', '12.0 - 16.0'], ['Kalium', '4.1', '3.5 - 5.1']], 2, ['12.0 - 16.0', '3.5 - 5.1'], false],
    ];
    for (const [name, table, col, expected, told] of cases) {
      const { rows, res } = await values(name, table);
      assert.deepEqual(rows.map((r) => r[col]), expected, name);
      assert.equal(res.warnings.some((w) => doubt.test(w)), told, `${name}: ${JSON.stringify(res.warnings)}`);
    }
    // Kolom di tabel tanpa garis juga dibaca bersama judulnya.
    const price = [['Uraian', 'Volume', 'Harga'], ['Semen', '2.5', '52.000'], ['Pasir', '3', '130.000'], ['Cat', '1.5', '95.500']];
    const { ws, res } = await excel(makePdf('harga-tanpa-garis.pdf', [{ ops: price.flatMap((r, i) => r.map((t, c) => T(60 + c * 150, 700 - i * 18, 11, t))) }]));
    assert.deepEqual([2, 3, 4].map((r) => [ws.getCell(r, 2).value, ws.getCell(r, 3).value]), [[2.5, 52000], [3, 130000], [1.5, 95500]]);
    assert.ok(res.warnings.length === 1 && /mencampur format angka.*\(1\.234,56\)\. Periksa kembali/.test(res.warnings[0]), JSON.stringify(res.warnings));
    const bill = await values('langganan', [['Uraian', 'Nilai'], ['1.1 Daya (kVA)', '2.2'], ['Iuran', 'Rp 1.750.000'], ['Denda', 'Rp 42.500']]);
    assert.deepEqual(bill.rows, [['1.1 Daya (kVA)', 2.2], ['Iuran', 1750000], ['Denda', 42500]]);
  });

  await test('Excel: nomor rekening dan angka panjang lain tampil dengan semua angkanya, bukan 1,37E+12 atau "####"', async () => {
    const long = ['1370012345678', '912345678901000', '628123456789', '-137001234567'];
    const rows = [['No', 'Rekening'], ...[...long, '62812345678', '3201234567890123'].map((v, i) => [String(i + 1), v])];
    const { wb, ws } = await excel(makePdf('rekening.pdf', [
      { ops: [T(60, 790, 14, '12 November 2026'), T(60, 750, 16, '628111222333'), ...gridOps(rows, { w: 95 }), T(60, 500, 10, '42')] },
      { ops: [T(60, 700, 12, 'Saldo'), T(300, 700, 16, '137001234567890'), T(60, 670, 12, 'Denda'), T(300, 670, 16, '1.500.000')] },
      // Kolom tengahnya hanya dilintasi sel gabungan.
      { ops: ['0.5 w', line(60, 700, 400, 700), line(60, 680, 400, 680), line(60, 660, 400, 660), line(60, 700, 60, 660), line(400, 700, 400, 660), line(90, 700, 90, 680), line(370, 680, 370, 660), T(94, 686, 10, '137001234567812'), T(64, 666, 10, '912345678901234')] },
    ]));
    /** Lebar tempat sel dalam poin, termasuk kolom yang digabung; satu satuan lebar kolom Excel = 5,25 poin. */
    const room = (sheet, cell) => {
      const [from, to = from] = (sheet.model.merges.find((m) => m.startsWith(`${cell.address}:`)) || cell.address).split(':').map((a) => sheet.getCell(a).col);
      let total = 0;
      for (let c = from; c <= to; c++) total += (sheet.getColumn(c).width || 8.43) * 5.25;
      return total;
    };
    const shown = (sheet, value, size) => {
      const cell = cellWith(sheet, value);
      assert.notEqual(typeof cell.value, 'string', String(value));
      const need = String(Math.abs(value)).length * 0.556 * size;
      assert.ok(room(sheet, cell) > need, `${value}: tersedia ${room(sheet, cell)} poin, perlu ${need}`);
      return cell;
    };
    for (const v of long) assert.equal(shown(ws, Number(v), 10).numFmt, '0', v);
    assert.equal(shown(ws, 62812345678, 10).numFmt || 'General', 'General');
    assert.equal(cellWith(ws, '3201234567890123').value, '3201234567890123');
    assert.equal(shown(ws, 628111222333, 16).numFmt, '0');
    const date = ws.getCell('A1');
    assert.equal(date.value.toISOString().slice(0, 10), '2026-11-12');
    assert.ok(room(ws, date) > 112, 'tanggal yang sendirian harus terlihat');
    assert.equal(ws.getColumn(1).width, 17.6, 'kolom tabel tidak ikut melebar');
    assert.equal(cellWith(ws, 42).isMerged, false);
    for (const [v, size] of [[137001234567890, 16], [1500000, 16]]) shown(wb.worksheets[1], v, size);
    for (const v of [137001234567812, 912345678901234]) assert.equal(shown(wb.worksheets[2], v, 10).numFmt, '0');
  });

  await test('Tabel: angka dan nama yang meluber melewati garis kolom tetap utuh di selnya; isi yang menempel di garis tetap terpisah', async () => {
    const check = async (name, xs, rows, left, want) => {
      const ops = ['0.5 w', ...xs.map((x) => line(x, 700, x, 700 - rows.length * 20)), ...[...rows, 0].map((_, r) => line(xs[0], 700 - r * 20, xs.at(-1), 700 - r * 20))];
      rows.forEach((row, r) => row.forEach((t, c) => ops.push(T(left(xs, c, t), 686 - r * 20, 10, t, 'T'))));
      const file = makePdf('meluber.pdf', [{ ops }]);
      const { ws } = await excel(file);
      assert.deepEqual(want.map((row, r) => row.map((_, c) => ws.getRow(r + 2).getCell(c + 1).value)), want, name);
      const { text } = await word(file);
      for (const t of rows.flat()) assert.ok(text.includes(t), `${name}: "${t}" terbelah di Word`);
    };
    const right = (xs, c, t) => (c ? xs[c + 1] - 3 - widthOf(t, 10) : xs[c] + 3);
    await check('ke kiri', [60, 150, 195, 260], [['Uraian', 'Nilai', 'Unit'], ['Beton', '1.250.000.000', '4'], ['Pasir', '2.350.000.000', '5']], right, [['Beton', 1250000000, 4], ['Pasir', 2350000000, 5]]);
    const mixed = (xs, c, t) => (c === 2 ? right(xs, c, t) : xs[c] + 3);
    await check('ke kanan', [60, 120, 180, 260], [['Nama', 'Rekening', 'Nilai'], ['Budi', '1370012345678', '75'], ['Darmawansyah', '137001', '80']], mixed, [['Budi', 1370012345678, 75], ['Darmawansyah', 137001, 80]]);
    await check('menempel', [60, 120, 170, 260], [['Nama', 'Nomor', 'Nilai'], ['Budi', '1234567890', '75'], ['Ani', '2234567890', '80']], (xs, c) => xs[c], [['Budi', 1234567890, 75], ['Ani', 2234567890, 80]]);
  });

  await test('Excel: sel kosong tidak menggeser kolom, tabel tanpa garis tetap berkolom', async () => {
    const { ws } = await excel(makePdf('jarang.pdf', [{ ops: gridOps([['A', 'B', 'C', 'D'], ['1', '', '', '4'], ['', '22', '', '44']]) }]));
    assert.equal(ws.getCell('D2').value, 4);
    assert.equal(ws.getCell('B2').value, null);
    assert.equal(ws.getCell('B3').value, 22);
    assert.equal(ws.getCell('D3').value, 44);
    const rows = [['Kebun', 'Luas', 'Hasil'], ['Sei Rokan', '1.250', '24.500,75'], ['Tandun', '', '18.200,10'], ['Total', '2.230', '42.700,85']];
    const ops = rows.flatMap((r, i) => r.map((t, c) => (t ? T(60 + c * 150, 700 - i * 18, 11, t) : '')));
    const open = await excel(makePdf('tanpa-garis.pdf', [{ ops }]));
    assert.equal(open.ws.getCell('C3').value, 18200.1);
    assert.equal(open.ws.getCell('B3').value, null);
    assert.equal(open.ws.getCell('C4').value, 42700.85);
    assert.equal(open.res.stats.tables, 1);
  });

  // Judul gabungan 3 kolom, sel gabungan 2 baris, latar berwarna
  const spanOps = ['0.85 0.9 1 rg 60 664 400 36 re f 0 G 0.5 w', line(60, 700, 460, 700), line(160, 682, 460, 682), line(60, 664, 460, 664), line(60, 646, 460, 646), line(60, 628, 460, 628),
    line(60, 700, 60, 628), line(460, 700, 460, 628), line(160, 700, 160, 628), line(260, 682, 260, 628), line(360, 682, 360, 628),
    T(64, 678, 10, 'Uraian', 'B'), T(282, 687, 10, 'Tahun Buku', 'B'), T(164, 669, 10, '2024', 'B'), T(264, 669, 10, '2025', 'B'), T(364, 669, 10, 'Naik', 'B'),
    T(64, 651, 10, 'Produksi'), T(164, 651, 10, '12.500'), T(264, 651, 10, '13.750'), T(364, 651, 10, '10,0%'), T(64, 633, 10, 'Laba'), T(164, 633, 10, '900'), T(264, 633, 10, '950'), T(364, 633, 10, '5,6%')];
  const span = makePdf('gabung.pdf', [{ ops: [T(60, 760, 11, 'Teks pembuka di luar tabel.'), ...spanOps] }, { ops: spanOps }]);

  await test('Excel: sel gabungan, bingkai, latar, tebal, dan lebar kolom ikut; pilihan susunan lembar bekerja', async () => {
    const { ws, wb, res } = await excel(span);
    assert.equal(wb.worksheets.length, 2);
    assert.equal(ws.name, 'Halaman 1');
    const head = cellWith(ws, 'Tahun Buku');
    assert.deepEqual([head.col, ws.getCell(head.row, 4).master.address], [2, head.address]);
    const side = cellWith(ws, 'Uraian');
    assert.equal(ws.getCell(side.row + 1, 1).master.address, side.address);
    assert.equal(side.font.bold, true);
    assert.equal(side.fill.fgColor.argb, 'FFD9E5FF');
    assert.equal(side.border.left.style, 'thin');
    assert.ok(ws.getColumn(2).width > 12);
    assert.ok(!res.warnings.length);
    const tables = await excel(span, { sheetMode: 'table' });
    assert.deepEqual(tables.wb.worksheets.map((s) => s.name), ['Hal 1 Tabel 1', 'Hal 2 Tabel 1']);
    assert.equal(tables.ws.getCell('A1').value, 'Uraian');
    assert.ok(tables.res.warnings.some((w) => /di luar tabel/.test(w)), 'teks yang tidak ikut harus diberitahukan');
    const single = await excel(span, { sheetMode: 'single' });
    assert.equal(single.wb.worksheets.length, 1);
    let uraian = 0;
    single.ws.eachRow((r) => { if (r.getCell(1).value === 'Uraian') uraian++; });
    assert.ok(uraian >= 2);
    const none = await engine.pdfToExcel({ filePath: makePdf('polos.pdf', [{ ops: [T(60, 700, 11, 'Hanya kalimat.')] }]), sheetMode: 'table', outputPath: p('none.xlsx') });
    assert.equal(none.ok, false);
    assert.match(none.error, /Tidak ada tabel/);
  });

  // ------------------------------------------------------------------ Word
  const photo = redPng();
  const rich = makePdf('kaya.pdf', [1, 2, 3].map((n) => ({
    image: photo,
    ops: [
      T(60, 800, 9, 'PT Contoh Nusantara'), T(260, 30, 9, `Halaman ${n} dari 3`),
      T(60, 740, 20, n === 1 ? 'Laporan Tahunan' : `Lampiran ${'AB'[n - 2]}`, 'B', '0.1 0.3 0.8 rg'),
      ...justified(60, 700, 475),
      T(60, 600, 11, '1. Persiapan lahan'), T(60, 585, 11, '2. Penanaman bibit'), T(84, 570, 11, 'a. Seleksi kecambah'), T(84, 555, 11, 'b. Pembibitan awal'), T(60, 540, 11, '3. Pemeliharaan'),
      T(60, 510, 11, 'kata tebal', 'B'), T(118, 510, 11, 'miring', 'I'), T(155, 510, 11, 'garis'), '0 G 0.6 w', line(155, 508.5, 179, 508.5), T(184, 510, 11, 'merah', 'R', '1 0 0 rg'),
      T(60, 480, 11, 'kunjungi situs kami'),
      'q 120 0 0 80 60 380 cm /Im Do Q',
      ...(n === 2 ? [T(60, 340, 11, 'Surat nomor 7 & <penting>')] : []),
    ],
    after: (doc, page) => page.createLink([60, 350, 160, 366], 'https://contoh.co.id/a?b=1&c=2'),
  })));

  await test('Word: judul, gaya huruf, perataan, daftar bernomor, tautan, dan gambar menjadi elemen Word asli', async () => {
    const { xml, zip, res } = await word(rich);
    const para = (needle) => xml.split('<w:p>').find((s) => s.replace(/<[^>]+>/g, '').includes(needle)) || '';
    assert.match(para('Laporan Tahunan'), /w:pStyle w:val="Heading1"/);
    assert.match(para('Laporan Tahunan'), /w:color w:val="1A4DCC"/);
    assert.match(para('Perseroan menyampaikan'), /w:jc w:val="both"/);
    assert.match(para('Perseroan menyampaikan'), /Times New Roman/);
    assert.ok(para('Perseroan menyampaikan').replace(/<[^>]+>/g, '').includes(PARA), 'baris-baris harus menyatu menjadi satu paragraf');
    const mixed = para('kata tebal');
    assert.match(mixed, /<w:b\/>.*?kata tebal/);
    assert.match(mixed, /<w:i\/>.*?miring/);
    assert.match(mixed, /w:u w:val="single".*?garis/);
    assert.match(mixed, /w:color w:val="FF0000".*?merah/);
    assert.match(para('Seleksi kecambah'), /<w:numPr><w:ilvl w:val="1"\/>/);
    assert.ok(!/>1\. /.test(xml), 'nomor daftar tidak boleh tertulis dua kali');
    const numbering = await zip.file('word/numbering.xml').async('string');
    assert.match(numbering, /w:numFmt w:val="lowerLetter"/);
    assert.match(numbering, /w:lvlText w:val="%1\."/);
    assert.match(xml, /<w:hyperlink [^>]*r:id/);
    assert.ok((await zip.file('word/_rels/document.xml.rels').async('string')).includes('https://contoh.co.id/a?b=1&amp;c=2'));
    const media = Object.keys(zip.files).filter((n) => /^word\/media\/./.test(n));
    assert.equal(media.length, 1, 'gambar yang sama cukup disimpan sekali');
    const img = new mupdf.Image(await zip.file(media[0]).async('nodebuffer'));
    const px = img.toPixmap().getPixels();
    assert.deepEqual([...px.slice(0, 3)], [0, 0, 255]);
    assert.ok(/wp:extent cx="15\d{5}" cy="10\d{5}"/.test(xml), 'ukuran gambar 120 x 80 pt');
    assert.equal(res.stats.headings, 3);
    assert.equal(res.stats.images, 3);
    assert.equal(res.pageCount, 3);
  });

  await test('Word: kepala/kaki halaman asli dengan nomor halaman hidup; pemisah halaman dan karakter khusus terjaga', async () => {
    const { xml, zip, text } = await word(rich);
    const files = Object.keys(zip.files).filter((n) => /^word\/(header|footer)\d+\.xml$/.test(n));
    const parts = (await Promise.all(files.map((n) => zip.file(n).async('string')))).join('');
    assert.match(parts, /PT Contoh Nusantara/);
    assert.match(parts.replace(/<[^>]+>/g, ''), /Halaman PAGE dari 3/);
    assert.ok(!text.includes('PT Contoh Nusantara') && !text.includes('dari 3'), 'tidak boleh tertinggal di badan');
    assert.equal((xml.match(/<w:pageBreakBefore/g) || []).length, 2);
    assert.ok(text.includes('Surat nomor 7 & <penting>'));
  });

  await test('Word: angka yang bukan nomor halaman tidak dianggap kaki halaman', async () => {
    const { text } = await word(makePdf('nomor.pdf', [5, 9, 12].map((n) => ({ ops: [...justified(60, 700, 475), T(60, 30, 9, `Surat No. ${n}`)] }))));
    for (const n of [5, 9, 12]) assert.ok(text.includes(`Surat No. ${n}`), `Surat No. ${n} hilang`);
  });

  await test('Word: hanya nomor halaman sungguhan yang hidup; nomor dokumen, tanggal, dan nol di depan tetap seperti aslinya', async () => {
    const at = (y) => (...items) => (n) => items.map(([x, s]) => [x, y, s(n)]);
    const [head, foot] = [at(815), at(30)];
    const both = (a, b) => (n) => [...a(n), ...b(n)];
    const cases = [
      // Nomor halaman: menjadi kolom PAGE di kepala atau kaki.
      ['footer', foot([290, (n) => `${n}`])],
      ['footer', foot([280, (n) => `- ${n} -`])],
      ['footer', foot([280, (n) => `${n}/4`])],
      ['footer', foot([280, (n) => `${n} | Page`])],
      ['footer', foot([280, (n) => `Hlm. III-${n + 4}`])],
      ['footer', foot([50, () => 'www.contoh.co.id'], [480, (n) => `Halaman ${n} dari 4`])],
      ['footer', foot([250, (n) => `Laporan 2025 - ${n}`])],
      ['header', head([50, () => 'SOP Keuangan'], [380, () => 'Halaman'], [440, () => ':'], [450, (n) => `${n} dari 4`])],
      ['header', head([50, () => 'UU No. 5 Tahun 2014'], [530, (n) => `${n + 44}`])],
      ['footer', (n) => (n > 1 ? [[280, 30, `Halaman ${n - 1}`]] : [])],
      ['footer', foot([280, (n) => `Hal. ${n + 8}`])],
      ['footer', foot([280, (n) => `p. ${n + 8}`])],
      ['footer', foot([280, (n) => `Pg ${n}`])],
      // Isi dokumen yang kebetulan naik satu per halaman: tetap tulisan biasa.
      ['', head([50, () => 'PT Maju Jaya'], [400, (n) => `No. 00${n}/INV/2026`])],
      ['', head([50, (n) => `Faktur ${4500 + n}`], [480, (n) => `Halaman ${n}`])],
      ['', foot([50, (n) => `Kuitansi No. ${n + 11}`])],
      ['', foot([250, (n) => `Sertifikat ${n + 300}`]), 2],
      ['', foot([250, (n) => `000${n}`])],
      ['', foot([250, (n) => `Halaman 0${n}`])],
      ['', head([50, (n) => `Lembar Data Pompa P-${n + 100}`])],
      ['', head([50, (n) => `Unit P${n}`])],
      ['', head([400, (n) => `Parkir P ${n + 20}`])],
      ['', head([400, (n) => `${n} Mei 2026`])],
      ['', head([400, (n) => `${n} - 12 - 2026`])],
      ['', head([50, () => 'Rekap tahun'], [480, (n) => `${n + 2022}`])],
      ['', head([50, () => 'Nomor Peserta'], [480, (n) => `${n + 122}`])],
      ['', (n) => [[480, 826, 'No. Nota'], [480, 814, `${n + 122}`]]],
      ['footer', both(head([50, (n) => `Lembar Data Pompa P-${n + 100}`]), foot([290, (n) => `${n}`]))],
      // Word hanya punya satu hitungan halaman: yang memakai kata "halaman" yang hidup.
      ['footer', both(head([50, () => 'Berkas'], [530, (n) => `${n + 11}`]), foot([280, (n) => `Halaman ${n}`]))],
      ['header', both(head([480, (n) => `Halaman ${n + 6}`]), foot([290, (n) => `${n}`]))],
    ];
    for (const [live, row, count = 4] of cases) {
      const numbers = Array.from({ length: count }, (_, i) => i + 1);
      const got = await shownInWord(makePdf('tepi.pdf', numbers.map((n) => ({ ops: [...row(n).map(([x, y, s]) => T(x, y, 9, s)), ...justified(60, 700, 475)] }))), count);
      const name = row(2).map(([, , s]) => s).join(' … ');
      assert.equal(got.live, live, name);
      const words = (s) => s.split(/[\t\n]/).map((t) => t.trim());
      for (const n of numbers) for (const [, , s] of row(n)) assert.ok(words(got.pages[n - 1]).includes(s) || words(got.body).includes(s), `"${s}" tidak tampil di halaman ${n}: ${JSON.stringify(got.pages)}`);
    }
  });

  await test('Word: tabel dengan sel gabungan, bingkai, dan latar', async () => {
    const { xml, res } = await word(span);
    assert.equal(res.stats.tables, 2);
    assert.match(xml, /<w:gridSpan w:val="3"\/>/);
    assert.match(xml, /<w:vMerge w:val="restart"\/>/);
    assert.match(xml, /w:fill="D9E5FF"/);
    assert.equal((xml.match(/<w:gridCol /g) || []).length, 8);
    assert.match(xml, /<w:gridCol w:w="2000"\/>/);
  });

  await test('Word: kolom koran dibaca kolom demi kolom; ukuran dan arah kertas ikut', async () => {
    const left = Array.from({ length: 12 }, (_, i) => T(50, 520 - i * 15, 11, `kiri baris ${i + 1} berisi kalimat agak panjang`));
    const right = Array.from({ length: 12 }, (_, i) => T(450, 520 - i * 15, 11, `kanan baris ${i + 1} berisi kalimat agak panjang`));
    const { xml, text } = await word(makePdf('kolom.pdf', [{ box: [0, 0, 842, 595], ops: left.flatMap((l, i) => [l, right[i]]) }]));
    assert.ok(text.indexOf('kiri baris 12') < text.indexOf('kanan baris 1 '), 'urutan baca salah');
    assert.match(xml, /<w:cols [^>]*w:num="2"/);
    assert.match(xml, /<w:br w:type="column"\/>/);
    assert.match(xml, /<w:pgSz w:w="16840" w:h="11900" w:orient="landscape"\/>/);
  });

  await test('Surat dari browser: tabel tanpa bingkai yang hanya berwarna, butir yang digambar, dan blok tanda tangan', async () => {
    const X = [60, 110, 330, 535];
    const fill = (y0, y1, color) => X.slice(1).map((x, i) => `${color} rg ${X[i]} ${y0} ${x - X[i]} ${y1 - y0} re f`).join('\n');
    const dot = (x, y, r = 2) => `0 g ${x - r} ${y} m ${x - r} ${y + r * 1.33} ${x + r} ${y + r * 1.33} ${x + r} ${y} c ${x + r} ${y - r * 1.33} ${x - r} ${y - r * 1.33} ${x - r} ${y} c f`;
    const ops = [
      fill(700, 718, '0.1 0.3 0.5'), fill(630, 665, '0.93 0.93 0.93'),
      T(62, 705, 11, 'Waktu', 'B', '1 g'), T(190, 705, 11, 'Acara', 'B', '1 g'), T(400, 705, 11, 'Keterangan', 'B', '1 g'),
      T(62, 678, 11, '08.00'), T(112, 685, 11, 'Pendaftaran peserta rapat tahunan di'), T(112, 671, 11, 'lobi utama gedung serbaguna'), T(332, 678, 11, 'Panitia'),
      T(62, 643, 11, '09.00'), T(112, 643, 11, 'Pembukaan'), T(332, 650, 11, 'Ketua pengurus bersama seluruh'), T(332, 636, 11, 'badan pengawas koperasi'),
      dot(75, 594), T(90, 590, 11, 'Laporan pengurus'), dot(75, 579), T(90, 575, 11, 'Pengesahan neraca'),
      ...Array.from({ length: 5 }, (_, i) => [T(60, 530 - i * 13, 10, `kiri ${i + 1} isi berita kolom yang agak panjang`), T(320, 530 - i * 13, 10, `kanan ${i + 1} isi berita kolom yang agak panjang`)]).flat(),
      T(120, 420, 11, 'Ketua,'), T(400, 420, 11, 'Sekretaris,'), T(110, 370, 11, 'Andi Wijaya'), T(395, 370, 11, 'Siti Rahma'),
    ];
    const file = makePdf('surat.pdf', [{ ops }]);
    const { res, text } = await word(file);
    assert.equal(res.stats.listItems, 2);
    assert.equal(res.stats.images, 0);
    assert.ok(text.includes('Pendaftaran peserta rapat tahunan di lobi utama gedung serbaguna'), 'isi sel terpecah');
    const order = ['kiri 5', 'kanan 1', 'kanan 5', 'Ketua,', 'Sekretaris,', 'Andi Wijaya', 'Siti Rahma'].map((w) => text.indexOf(w));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.ok(order[0] > 0);
    const { wb } = await excel(file);
    const cell = cellWith(wb.worksheets[0], '09.00');
    const row = wb.worksheets[0].getRow(cell.row);
    assert.equal(row.getCell(cell.col + 1).value, 'Pembukaan');
    assert.equal(row.getCell(cell.col + 2).value, 'Ketua pengurus bersama seluruh badan pengawas koperasi');
  });

  await test('Word tata letak presisi: teks di bingkai pada posisinya, tanpa gambar halaman', async () => {
    const { xml, zip, text } = await word(span, { mode: 'layout' });
    assert.match(xml, /<w:framePr [^>]*w:x="1200"/);
    assert.ok(text.includes('Tahun Buku') && text.includes('13.750'));
    assert.equal(Object.keys(zip.files).filter((n) => /^word\/media\/./.test(n)).length, 0);
    assert.match(xml, /wps:wsp/);
  });

  await test('Grafik menjadi satu gambar dengan tulisan di teks alternatif dan pemberitahuan', async () => {
    const ops = ['0.2 0.5 0.3 rg 100 400 20 50 re f', '0.9 0.5 0.3 rg 130 400 20 80 re f', '0.2 0.5 0.9 rg 160 400 20 65 re f', '0.5 g 190 400 20 30 re f', '0 G 1 w', line(95, 400, 220, 400), '0 0 1 RG 100 450 m 130 500 170 420 210 470 c S',
      ...['Q1', 'Q2', 'Q3', 'Q4'].map((t, i) => T(103 + i * 30, 388, 8, t)), T(60, 700, 11, 'Grafik produksi per triwulan:')];
    const { res, xml } = await word(makePdf('grafik.pdf', [{ ops }]));
    assert.equal(res.stats.images, 1);
    assert.match(xml, /descr="Q1 Q2 Q3 Q4"/);
    assert.ok(res.warnings.some((w) => /grafik/i.test(w)));
  });

  await test('Isian formulir dan huruf di luar BMP tidak hilang', async () => {
    const file = makePdf('isian.pdf', [{
      ops: [T(60, 700, 11, 'Nama:')],
      after: (doc, page) => {
        const field = page.createAnnotation('FreeText');
        field.setRect([110, 125, 300, 150]);
        field.setContents('Budi Santoso');
        field.setDefaultAppearance('Helv', 11, [0]);
        field.update();
        const painter = core.createTextPainter(mupdf, doc);
        const obj = page.getObject();
        const text = painter.layout('Rumus \u{1D465} selesai', { family: 'Arial', size: 11 });
        core.appendOverlayStream(doc, obj, painter.ops(obj, text, { x: 60, y: 600 }), { frame: core.getPageFrame(mupdf, page) });
        painter.destroy();
      },
    }]);
    const { text } = await word(file);
    assert.ok(text.includes('Budi Santoso'));
    assert.ok(text.includes('\u{1D465}'), 'simbol matematika berubah menjadi huruf lain');
  });

  // ------------------------------------------------------------------ PowerPoint & HTML
  await test('PowerPoint: ukuran slide = halaman, tabel, gambar, dan gaya teks asli', async () => {
    const res = ok(await engine.pdfToPptx({ filePath: span, outputPath: p('s.pptx') }));
    const zip = await assertValidPackage(res.outputPath);
    assert.equal(res.slideCount, 2);
    const pres = await zip.file('ppt/presentation.xml').async('string');
    assert.match(pres, /<p:sldSz cx="755\d{4}" cy="1069\d{4}"/);
    const s1 = await zip.file('ppt/slides/slide1.xml').async('string');
    assert.match(s1, /<a:tbl>/);
    assert.match(s1, /gridSpan="3"/);
    assert.match(s1, /rowSpan="2"/);
    assert.match(s1, /Teks pembuka di luar tabel\./);
    const r = ok(await engine.pdfToPptx({ filePath: rich, outputPath: p('s2.pptx') }));
    const z2 = await assertValidPackage(r.outputPath);
    const r1 = await z2.file('ppt/slides/slide1.xml').async('string');
    assert.match(r1, /sz="2000" b="1"[^>]*>.{0,80}1A4DCC/);
    assert.match(r1, /<a:buAutoNum type="alphaLcPeriod" startAt="1"\/>/);
    assert.match(r1, /<a:buAutoNum type="arabicPeriod" startAt="3"\/>/);
    assert.match(r1, /<p:pic>/);
    assert.ok((await z2.file('ppt/slides/_rels/slide1.xml.rels').async('string')).includes('https://contoh.co.id'));
  });

  await test('PowerPoint tata letak: slide bergambar dengan teks halaman di catatan', async () => {
    const res = ok(await engine.pdfToPptx({ filePath: rich, mode: 'layout', outputPath: p('l.pptx') }));
    const zip = await assertValidPackage(res.outputPath);
    const notes = await zip.file('ppt/notesSlides/notesSlide2.xml').async('string');
    assert.ok(notes.includes('Surat nomor 7 &amp; &lt;penting&gt;'));
    const media = Object.keys(zip.files).filter((n) => /ppt\/media\/.+\.(png|jpe?g)$/.test(n));
    assert.equal(media.length, 3);
    const img = new mupdf.Image(await zip.file(media[0]).async('nodebuffer'));
    assert.ok(Math.abs(img.getWidth() / img.getHeight() - 595 / 842) < 0.01);
  });

  await test('HTML: mandiri dan semantik; mode tata letak memakai posisi asli', async () => {
    const res = ok(await engine.pdfToHtml({ filePath: rich, outputPath: p('a.html') }));
    const html = fs.readFileSync(res.outputPath, 'utf8');
    assert.match(html, /<h1[^>]*>.*Laporan Tahunan.*<\/h1>/);
    assert.match(html, /<ol type="1">[\s\S]*<ol type="a">[\s\S]*Seleksi kecambah/);
    // Penanda selain "1." ditulis seperti aslinya.
    const marks = makePdf('penanda.pdf', [{ ops: ['(1)', '(2)', '(3)'].map((m, i) => T(60, 700 - i * 16, 11, `${m} Pasal yang ke ${i + 1} berisi ketentuan umum.`)) }]);
    const own = fs.readFileSync(ok(await engine.pdfToHtml({ filePath: marks, outputPath: p('penanda.html') })).outputPath, 'utf8');
    assert.match(own, /<ol type="1" style="list-style:none"><li[^>]*><span[^>]*>\(1\)<\/span>[^<]*Pasal yang ke 1/, own.slice(own.indexOf('<body'), own.indexOf('<body') + 600));
    assert.doesNotMatch(html, /list-style:none/);
    assert.match(html, /<a href="https:\/\/contoh\.co\.id\/a\?b=1&amp;c=2">/);
    assert.match(html, /<img src="data:image\/png;base64,/);
    assert.ok(html.includes('Surat nomor 7 &amp; &lt;penting&gt;'));
    assert.ok(!/<(script|link)\b|src="http/i.test(html));
    const tab = fs.readFileSync(ok(await engine.pdfToHtml({ filePath: span, outputPath: p('b.html') })).outputPath, 'utf8');
    assert.match(tab, /<t[dh] colspan="3"/);
    assert.match(tab, /<t[dh] rowspan="2"/);
    const lay = fs.readFileSync(ok(await engine.pdfToHtml({ filePath: span, mode: 'layout', outputPath: p('c.html') })).outputPath, 'utf8');
    assert.match(lay, /<text [^>]*x="64" y="191"[^>]*>.*Produksi/);
  });

  // ------------------------------------------------------------------ Masukan khusus
  await test('Halaman berputar dengan teks tegak dikonversi mendatar dan terbaca', async () => {
    // Isi digambar terbalik arah lalu /Rotate 90 menegakkannya, seperti keluaran Excel mendatar.
    const ops = ['q 0 1 -1 0 595 0 cm', ...gridOps([['Bulan', 'Nilai'], ['Mei', '1.500']], { y: 500 }), 'Q'];
    const file = makePdf('putar.pdf', [{ rotate: 90, ops }]);
    const { ws } = await excel(file);
    assert.equal(ws.getCell('A2').value, 'Mei');
    assert.equal(ws.getCell('B2').value, 1500);
    const { xml } = await word(file);
    assert.match(xml, /w:orient="landscape"/);
    assert.match(xml, /<w:tbl>/);
  });

  await test('Dokumen terkunci: perlu password, menolak yang salah, sumber tidak berubah', async () => {
    const file = makePdf('kunci.pdf', [{ ops: [T(60, 700, 11, 'Isi rahasia')] }], { save: 'encrypt=aes-256,user-password=buka,owner-password=pemilik' });
    const before = fs.readFileSync(file);
    for (const fn of ['pdfToWord', 'pdfToExcel', 'pdfToPptx', 'pdfToHtml']) {
      const none = await engine[fn]({ filePath: file });
      assert.deepEqual([none.ok, none.code], [false, 'PASSWORD_REQUIRED'], fn);
      assert.equal((await engine[fn]({ filePath: file, password: 'salah' })).code, 'PASSWORD_WRONG');
    }
    const { text } = await word(file, { password: 'buka' });
    assert.ok(text.includes('Isi rahasia'));
    assert.ok(before.equals(fs.readFileSync(file)));
  });

  const scan = makePdf('pindai.pdf', [{ image: photo, ops: ['q 595 0 0 842 0 0 cm /Im Do Q'] }, { ops: [T(60, 700, 11, 'Halaman biasa')] }]);
  await test('Halaman hasil pindai: dilaporkan, disarankan OCR, gambarnya tetap ada', async () => {
    const { res, zip } = await word(scan);
    assert.deepEqual(res.scannedPages, [1]);
    assert.ok(res.warnings.some((w) => /OCR/.test(w) && /Halaman 1 /.test(w)));
    assert.ok(Object.keys(zip.files).some((n) => /^word\/media\/./.test(n)));
  });

  await test('OCR: hasil pengenalan menjadi teks dan tabel, dengan pemberitahuan', async () => {
    // Mesin OCR diganti tiruan agar yang diuji hanya penyambungannya.
    const id = path.join(path.dirname(require.resolve('../src/main/pdf-to-office-engine')), 'pdf-ocr-engine.js');
    const saved = require.cache[id];
    const calls = [];
    const row = (y, ...cells) => {
      const words = cells.map((t, i) => ({ text: t, confidence: 90, xNorm: 0.1 + i * 0.3, yNorm: y, wNorm: t.length * 0.011, hNorm: 0.016 }));
      return { text: cells.join(' '), confidence: 90, xNorm: 0.1, yNorm: y, wNorm: 0.8, hNorm: 0.016, words };
    };
    const fake = { exports: { recognizePage: async (_m, _p, o) => { calls.push(o); return { lines: [row(0.1, 'Barang', 'Jumlah'), row(0.125, 'Semen', '1.500'), row(0.15, 'Pasir', '2.750')] }; } }, loaded: true, id, filename: id };
    if (!fs.existsSync(id)) return;
    require.cache[id] = fake;
    try {
      const { ws, res } = await excel(scan, { ocr: 'ind+eng', pageRange: '1' });
      assert.deepEqual(calls, [{ language: 'ind+eng', dpi: 300 }]);
      assert.equal(ws.getCell('A2').value, 'Semen');
      assert.equal(ws.getCell('B2').value, 1500);
      assert.ok(res.warnings.some((w) => /OCR/.test(w)));
    } finally {
      if (saved) require.cache[id] = saved;
      else delete require.cache[id];
    }
  });

  await test('Pindaian yang diberi nomor halaman: isinya tetap dikenali, nomornya tidak ganda, dan sampul bergambar dibiarkan', async () => {
    const id = path.join(path.dirname(require.resolve('../src/main/pdf-to-office-engine')), 'pdf-ocr-engine.js');
    const saved = require.cache[id];
    const full = 'q 595 0 0 842 0 0 cm /Im Do Q';
    const numbered = makePdf('pindai bernomor.pdf', [
      { image: photo, ops: [full, T(280, 40, 10, 'Halaman 7')] },
      { image: photo, ops: [full, T(60, 700, 24, 'Profil Usaha')] },
    ]);
    const box = (text, x, y, w) => ({ text, confidence: 90, xNorm: x / 595, yNorm: 1 - (y + 9) / 842, wNorm: w / 595, hNorm: 11 / 842 });
    const line = (...words) => ({ ...words[0], text: words.map((w) => w.text).join(' '), words });
    const seen = [
      [line(box('Kuitansi', 60, 700, 45), box('pembayaran', 110, 700, 60), box('sewa', 175, 700, 25)), line(box('Halaman', 281, 40, 38), box('7', 321, 40, 5))],
      [line(box('Profil', 60, 704, 60), box('Usaha', 126, 704, 64)), line(box('LOGO', 400, 300, 40))],
    ];
    let page = 0;
    require.cache[id] = { exports: { recognizePage: async () => ({ lines: seen[page++] }) }, loaded: true, id, filename: id };
    try {
      const { res, text, zip } = await word(numbered, { ocr: 'ind+eng' });
      assert.match(text, /Kuitansi pembayaran sewa/);
      assert.equal(text.split('Halaman 7').length, 2, text);
      assert.ok(text.includes('Profil Usaha') && !text.includes('LOGO'), text);
      assert.ok(res.warnings.some((w) => /^Teks halaman 1 berasal dari pengenalan gambar/.test(w)), res.warnings.join('|'));
      assert.ok(Object.keys(zip.files).some((n) => /^word\/media\/./.test(n)), 'gambar sampulnya tetap ada');
    } finally {
      if (saved) require.cache[id] = saved;
      else delete require.cache[id];
    }
    const { res } = await word(numbered);
    assert.deepEqual(res.scannedPages, []);
    assert.ok(res.warnings.some((w) => /^Halaman 1, 2 hampir seluruhnya gambar.*OCR/.test(w)), res.warnings.join('|'));
  });

  await test('Rentang halaman, berkas rusak, dan pilihan salah memberi pesan Indonesia yang jelas', async () => {
    const { text, res } = await word(rich, { pageRange: '2' });
    assert.equal(res.pageCount, 1);
    assert.ok(text.includes('Lampiran A') && !text.includes('Laporan Tahunan'));
    fs.writeFileSync(p('rusak.pdf'), 'ini bukan pdf');
    for (const [payload, pattern] of [
      [{ filePath: p('rusak.pdf') }, /bukan dokumen PDF/],
      [{ filePath: p('tidak-ada.pdf') }, /tidak ditemukan/],
      [{ filePath: rich, pageRange: '9' }, /Halaman 9 tidak ada/],
      [{ filePath: rich, mode: 'aneh' }, /tidak dikenal/],
      [{ filePath: rich, outputPath: rich }, /sama dengan file PDF/],
    ]) {
      const r = await engine.pdfToWord(payload);
      assert.equal(r.ok, false);
      assert.match(r.error, pattern);
    }
    assert.equal((await engine.pdfToWord()).ok, false);
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nHasil: ${passed}/${total} pengujian PDF -> Office lulus!\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
