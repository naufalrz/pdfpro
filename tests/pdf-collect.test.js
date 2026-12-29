// Uji "Kumpulkan Data ke Excel": bentuk angka dan tanggal, pencarian label dan kotak, formulir, hasil scan, dan tabelnya.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const ExcelJS = require('exceljs');
const core = require('../src/main/pdf-core');
const values = require('../src/main/collect-values');
const engine = require('../src/main/pdf-collect-engine');
const service = require('../src/main/collect-service');
const { fillAndCreateFormFields, fillFromTable } = require('../src/main/pdf-forms-engine');
const { protectPdf } = require('../src/main/pdf-security-engine');
const { runOcrPdf, releaseOcrWorkers } = require('../src/main/pdf-ocr-engine');
const { writeScan } = require('./scan-page');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-kumpul-'));
const at = (...parts) => path.join(dir, ...parts);

const cases = [];
const test = (name, fn) => cases.push([name, fn]);

/**
 * PDF contoh. Setiap halaman: { texts:[[x, y dari atas, teks, ukuran]], size, rotate, sideways }; angka di kolom kanan
 * ditulis rata kanan dengan x negatif (tepi kanannya).
 */
async function makePdf(name, pages) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const face = new mupdf.Font('Helvetica');
  const font = doc.addSimpleFont(face);
  const wide = (text, size) => [...text].reduce((sum, ch) => sum + face.advanceGlyph(face.encodeCharacter(ch.codePointAt(0)), 0) * size, 0);
  for (const { texts, size = [595, 842], rotate = 0, sideways = false } of pages) {
    const ops = texts.map(([x, y, text, pt = 11]) => {
      const left = x < 0 ? -x - wide(text, pt) : x;
      const escaped = text.replace(/[()\\]/g, '\\$&');
      // Lembar yang isinya dicetak melintang: tulisannya dibaca dari bawah ke atas.
      const place = sideways ? `0 1 -1 0 ${y} ${left}` : `1 0 0 1 ${left} ${size[1] - y}`;
      return `BT /F1 ${pt} Tf ${place} Tm (${escaped}) Tj ET`;
    });
    doc.insertPage(-1, doc.addPage([0, 0, ...size], rotate, { Font: { F1: font } }, ops.join('\n')));
  }
  const target = at(name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, doc.saveToBuffer('compress').asUint8Array());
  doc.destroy();
  return target;
}

/** Faktur penerbit pertama: label bertitik dua di kiri, tabel barang, total rata kanan di bawah. */
const invoiceA = ({ no, date, npwp = '01.234.567.8-901.000', items = [['Kertas A4', '2', '50.000', '100.000']], total }) => ({
  texts: [
    [60, 60, 'PT MAJU JAYA ABADI', 16],
    [60, 100, 'Nomor'], [150, 100, ':'], [160, 100, no],
    [60, 118, 'Tanggal'], [150, 118, ':'], [160, 118, date],
    [60, 136, 'NPWP'], [150, 136, ':'], [160, 136, npwp],
    [60, 180, 'Nama Barang'], [260, 180, 'Jumlah'], [340, 180, 'Harga'], [-540, 180, 'Subtotal'],
    ...items.flatMap(([a, b, c, d], i) => [[60, 200 + i * 18, a], [-296, 200 + i * 18, b], [-400, 200 + i * 18, c], [-540, 200 + i * 18, d]]),
    [340, 260 + items.length * 18, 'Total'], [-540, 260 + items.length * 18, total],
  ],
});
/** Faktur penerbit kedua: kepala tabel dengan nilainya di bawah, label menempel pada nilainya. */
const invoiceB = ({ no, date, total }) => ({
  texts: [
    [200, 70, 'CV Sumber Rejeki', 14],
    [60, 120, 'No. Faktur', 10], [220, 120, 'Tgl Faktur', 10], [400, 120, 'Jatuh Tempo', 10],
    [60, 138, no, 10], [220, 138, date, 10], [400, 138, '30 hari', 10],
    [60, 300, `Total Tagihan: ${total}`, 12],
    [60, 340, 'Nomor Telepon: 021-555123', 9],
  ],
});

const label = (text, extra = {}) => ({ type: 'label', text, where: 'auto', take: 'only', pages: 'all', ...extra });
const field = (name) => ({ type: 'field', name });
async function read(filePath, columns, extra = {}) {
  const res = await engine.collectFile({ filePath, source: 'text', columns: columns.map(([name, kind, from]) => ({ name, kind, from })), ...extra });
  assert.ok(res.ok, res.error);
  return res.cells;
}
const brief = (c) => (c.state === 'ok' ? c.number ?? c.date ?? c.text : `${c.state}: ${c.text || c.reason}`);

const collect = (payload, onProgress, context) => service.collectData(payload, onProgress, { callJob: (api, request, { onProgress: tell } = {}) => engine[api](request, tell), ...context });
async function openTable(filePath) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.readFile(filePath);
  return book;
}

// ---------------------------------------------------------------------------
test('angka hanya diubah bila bentuknya pasti menurut cara tulis Indonesia', () => {
  const sure = (text) => {
    const r = values.parseNumber(text);
    return r.certain ? [r.number, r.numFmt] : r.reason;
  };
  for (const [text, number, numFmt] of [
    ['1.250.000,00', 1250000, '#,##0.00'],
    ['Rp 1.250.000,-', 1250000, '"Rp "#,##0'],
    ['Rp1.250.000', 1250000, '"Rp "#,##0'],
    ['Rp. 12.500,50 (dua belas ribu lima ratus koma lima rupiah)', 12500.5, '"Rp "#,##0.00'],
    ['IDR 7.500', 7500, '"Rp "#,##0'],
    ['1.250 USD', 1250, '"USD "#,##0'],
    ['1.250', 1250, '#,##0'],
    ['2026', 2026, '0'],
    ['250', 250, '#,##0'],
    ['12,5', 12.5, '#,##0.0'],
    ['0,750', 0.75, '#,##0.000'],
    ['-1.250', -1250, '#,##0'],
    ['\u22121.250', -1250, '#,##0'],
    ['-Rp 500', -500, '"Rp "#,##0'],
    ['11%', 0.11, '0%'],
    ['11,5 %', 0.115, '0.0%'],
    ['0', 0, '#,##0'],
  ])
    assert.deepEqual(sure(text), [number, numFmt], text);
  // Semua ini bisa berarti hal lain; menebaknya membuat angka yang salah.
  for (const text of ['1,250', '1,250,000.00', '12.50', '1,250.00', '1.25', '(1.000)', '007', '0812345678', '3273011207900001', '1.250 000', 'Rp 5 USD', '1.250.000 (dalam ribuan)', '1.250.000 (minus)', 'Rp 1.2.3', '10-20', '1/2']) {
    const r = values.parseNumber(text);
    assert.equal(r.certain, false, `${text} → ${r.number}`);
    assert.ok(r.reason);
  }
  // Bukan angka sama sekali, jadi bukan calon nilai kolom angka.
  for (const text of ['Budi', 'INV-2026/01', '250 kg', '', 'Halaman 2 dari 3', 'Rp']) assert.equal(values.parseNumber(text).close, false, text);
  // Dokumen yang jelas memakai cara Amerika membuat "1.250" ikut meragukan.
  assert.equal(values.parseNumber('1.250', { american: true }).certain, false);
  assert.equal(values.parseNumber('1250', { american: true }).certain, true);
});

test('tanggal dibaca hari sebelum bulan, dan tidak pernah ditebak', () => {
  const sure = (text, notation) => {
    const r = values.parseDate(text, notation);
    return r.certain ? r.date : `ragu: ${r.reason}`;
  };
  for (const [text, date] of [
    ['22 Desember 2026', '2026-12-22'],
    ['Jakarta, 22 Desember 2026', '2026-12-22'],
    ['Selasa, 1 Mei 2026', '2026-05-01'],
    ['22/12/2026', '2026-12-22'],
    ['05/12/2026', '2026-12-05'],
    ['Jakarta,5-12-2026', '2026-12-05'],
    ['22.12.2026', '2026-12-22'],
    ['2026-12-22', '2026-12-22'],
    ['22-Des-2026', '2026-12-22'],
    ['22DES2026', '2026-12-22'],
    ['3 Nopember 2025 pukul 10.30 WIB', '2025-11-03'],
    ['December 22, 2026', '2026-12-22'],
    ['29 Februari 2024', '2024-02-29'],
  ])
    assert.equal(sure(text), date, text);
  for (const text of ['12/22/2026', '22/12/26', '31/02/2026', '29 Februari 2026', '22 - 24 Desember 2026', '1 Mei 2026 s.d. 3 Mei 2026', '22 Desember', 'Desember 2026', '1/22/12/2026', '22/12/2026/5', 'No. 5 tanggal 22 Desember 2026', 'INV/22/12/2026', '']) assert.match(sure(text), /^ragu/, text);
  // Nomor surat yang memuat nama bulan bukan tanggal, dan Excel menggeser tanggal sebelum Maret 1900 satu hari.
  for (const text of ['INV/12/DES/2026', 'SK-05-MEI-2026', '01/01/1900', '28 Februari 1900', '17 Agustus 1845']) assert.match(sure(text), /^ragu/, text);
  assert.equal(sure('1 Maret 1900'), '1900-03-01');
  assert.match(sure('05/12/2026', { americanDates: true }), /^ragu/);
  assert.equal(values.notationOf(['Due: April 3, 2026. Issued: 03/04/2026']).americanDates, true);
  assert.equal(sure('22/12/2026', { americanDates: true }), '2026-12-22', 'hari di atas 12 tidak bisa berarti bulan');
  assert.deepEqual(values.notationOf(['Total 1,250.00 dan 12/22/2026']), { american: true, americanDates: true });
  assert.deepEqual(values.notationOf(['Total 1.250,00 dan 22/12/2026', 'Bab 1.2.3 dan 1,5']), { american: false, americanDates: false });
});

test('label menemukan nilainya di kanan, di kolom sebelah, dan di bawah', async () => {
  const a = await makePdf('faktur/a.pdf', [invoiceA({ no: 'INV/2026/001', date: '22 Desember 2026', total: '1.250.000,00' })]);
  const b = await makePdf('faktur/b.pdf', [invoiceB({ no: 'SR-0099', date: '05/12/2026', total: 'Rp 875.500,-' })]);
  const cells = await read(a, [
    ['Nomor', 'text', label('Nomor')],
    ['Tanggal', 'date', label('tanggal :')],
    ['NPWP', 'text', label('NPWP')],
    ['Total', 'number', label('Total')],
    ['Harga', 'number', label('Harga')],
    ['Barang', 'text', label('Nama Barang', { where: 'below' })],
  ]);
  assert.deepEqual(cells.map(brief), ['INV/2026/001', '2026-12-22', '01.234.567.8-901.000', 1250000, 50000, 'Kertas A4']);
  assert.equal(cells[3].text, '1.250.000,00', 'teks aslinya tetap dibawa');
  assert.equal(cells[3].places[0].pageIndex, 0);
  assert.ok(cells[3].places[0].xNorm > 0.75 && cells[3].places[0].xNorm < 0.9, JSON.stringify(cells[3].places));

  const other = await read(b, [
    ['Nomor', 'text', label('No. Faktur', { where: 'below' })],
    ['Tanggal', 'date', label('Tgl Faktur')],
    ['Total', 'number', label('Total Tagihan')],
    ['Total saja', 'number', label('Total')],
    ['Nomor saja', 'text', label('Nomor')],
    ['Tidak ada', 'text', label('Nomor Kontrak')],
  ]);
  assert.deepEqual(other.slice(0, 3).map(brief), ['SR-0099', '2026-12-05', 875500]);
  // "Total Tagihan" dan "Nomor Telepon" adalah label lain; nilainya tidak boleh dipinjam.
  assert.deepEqual(other.slice(3).map((c) => [c.state, c.text]), [['empty', ''], ['empty', ''], ['empty', '']]);
  assert.match(other[3].reason, /bagian dari "Total Tagihan/);
  assert.match(other[4].reason, /bagian dari "Nomor Telepon/);
  assert.match(other[5].reason, /tidak ditemukan/);
});

test('beberapa calon nilai dikosongkan, kecuali pengguna memilih yang pertama atau terakhir', async () => {
  const file = await makePdf('calon.pdf', [
    { texts: [[60, 80, 'Total: 100.000'], [60, 120, 'Sub Total: 90.000'], [60, 160, 'Total: 250.000'], [60, 200, 'Kode: K-1'], [60, 240, 'Qty'], [120, 240, 'Harga'], [-155, 256, '1.000'], [-155, 272, '2.000'], [60, 256, '3'], [60, 272, '4']] },
    { texts: [[60, 80, 'Kode : K-1'], [60, 120, 'Total: 250.000']] },
  ]);
  const [only, first, last, code, table, firstPage] = await read(file, [
    ['a', 'number', label('Total')],
    ['b', 'number', label('Total', { take: 'first' })],
    ['c', 'number', label('Total', { take: 'last' })],
    ['d', 'text', label('Kode')],
    ['e', 'number', label('Harga')],
    ['f', 'number', label('Total', { pages: 'last' })],
  ]);
  assert.equal(only.state, 'empty');
  assert.equal(only.text, '');
  assert.match(only.reason, /2 calon.*"100\.000", "250\.000"/);
  assert.deepEqual(only.choices, ['100.000', '250.000'], 'nilai yang sama di dua halaman dihitung satu');
  assert.deepEqual([first, last, code, firstPage].map(brief), [100000, 250000, 'K-1', 250000]);
  assert.equal(table.state, 'empty');
  assert.deepEqual(table.choices, ['1.000', '2.000']);
});

test('yang terakhir berarti label terakhir, bukan angka terakhir di kolom tabelnya', async () => {
  const amounts = [['Kertas', '2', '50.000', '100.000'], ['Tinta', '1', '75.000', '75.000']];
  const file = await makePdf('terakhir.pdf', [
    {
      texts: [
        [60, 80, 'Nama Barang'], [-330, 80, 'Qty'], [-430, 80, 'Harga'], [-530, 80, 'Total'],
        ...amounts.flatMap(([a, b, c, d], i) => [[60, 98 + i * 18, a], [-330, 98 + i * 18, b], [-430, 98 + i * 18, c], [-530, 98 + i * 18, d]]),
        [350, 140, 'Total'], [-530, 140, '175.000'], [350, 158, 'PPN 11%'], [-530, 158, '19.250'], [350, 176, 'Total Bayar'], [-530, 176, '194.250'],
        [60, 240, 'Setoran: 100'], [60, 260, 'Setoran: 200'], [60, 280, 'Setoran: 100'],
      ],
    },
  ]);
  const [last, first, only, column, same] = await read(file, [
    ['a', 'number', label('Total', { take: 'last' })],
    ['b', 'number', label('Total', { take: 'first' })],
    ['c', 'number', label('Total')],
    ['d', 'number', label('Harga', { take: 'last' })],
    ['e', 'number', label('Setoran', { take: 'last' })],
  ]);
  assert.equal(brief(last), 175000);
  assert.equal(brief(first), 100000);
  assert.equal(only.state, 'empty');
  assert.equal(brief(column), 75000, 'baris jumlah di bawah tabel bukan isi kolom Harga');
  assert.equal(brief(same), 100, 'nilai yang pernah muncul sebelumnya tetap bisa menjadi yang terakhir');
});

test('teks yang berlanjut ke baris bawahnya tidak dipotong diam-diam', async () => {
  const file = await makePdf('lanjutan.pdf', [
    {
      texts: [
        [60, 80, 'Alamat'], [140, 80, ': Jl. Melati No. 5'], [147, 95, 'Kelurahan Sukajadi'], [147, 110, 'Bandung 40123'], [330, 95, 'Kasir: Ani'],
        [60, 125, 'Telepon'], [140, 125, ': 0812-3456-789'],
        [60, 160, 'Perihal: Undangan rapat kerja'], [60, 175, 'dan pelantikan pengurus'], [60, 190, 'Dengan hormat,'],
        [60, 230, 'Nilai: 5.000'], [90, 245, '7.000'],
      ],
    },
  ]);
  const cells = await read(file, [
    ['a', 'text', label('Alamat')],
    ['b', 'text', label('Alamat', { lines: 'more' })],
    ['c', 'text', label('Alamat', { lines: 'one' })],
    ['d', 'text', label('Telepon', { lines: 'more' })],
    ['e', 'text', label('Perihal')],
    ['f', 'text', label('Perihal', { lines: 'more' })],
    ['g', 'number', label('Nilai')],
  ]);
  assert.deepEqual(cells.map(brief), ['unsure: Jl. Melati No. 5', 'Jl. Melati No. 5\nKelurahan Sukajadi\nBandung 40123', 'Jl. Melati No. 5', '0812-3456-789', 'unsure: Undangan rapat kerja', 'Undangan rapat kerja\ndan pelantikan pengurus', 5000]);
  assert.match(cells[0].reason, /masih ada lanjutannya/);
  assert.ok(cells[1].places[0].hNorm > cells[2].places[0].hNorm * 2, 'gambarnya memuat semua barisnya');
});

test('letak nilai tanpa titik dua yang tidak pasti ditandai, dan pilihan letaknya dipatuhi', async () => {
  const file = await makePdf('tanpa-titik-dua.pdf', [
    { texts: [[60, 80, 'Nomor'], [160, 80, 'INV-7'], [60, 98, 'Pembeli'], [160, 98, 'Budi Santoso'], [60, 116, 'Alamat'], [160, 116, 'Jalan Melati'], [60, 200, 'Nama Sari Dewi'], [60, 230, 'NIK 3273011207900001'], [60, 260, 'Keterangan:'], [60, 275, 'lunas']] },
  ]);
  const [auto, right, below, inline, nik, under, sure] = await read(file, [
    ['a', 'text', label('Pembeli')],
    ['b', 'text', label('Pembeli', { where: 'right' })],
    ['c', 'text', label('Pembeli', { where: 'below' })],
    ['d', 'text', label('Nama')],
    ['e', 'text', label('NIK')],
    ['f', 'text', label('Keterangan')],
    ['g', 'text', label('Keterangan', { where: 'below' })],
  ]);
  assert.equal(auto.state, 'empty');
  assert.match(auto.reason, /kanan dan di bawah/);
  assert.deepEqual([right, below, nik, under, sure].map(brief), ['Budi Santoso', 'Alamat', '3273011207900001', 'unsure: lunas', 'lunas']);
  assert.equal(inline.state, 'unsure', 'bisa jadi "Nama Sari" adalah labelnya');
});

test('nilai berhenti di label berikutnya, dan titik-titik isian bukan nilai', async () => {
  const file = await makePdf('sebaris.pdf', [
    { texts: [[60, 80, 'Nomor:KTR-01 Tanggal: 3 Mei 2026'], [60, 100, 'Pemohon : ...............'], [60, 120, 'Nama: Budi Jabatan: Direktur'], [60, 140, 'Total (Rp) : 1.500'], [60, 160, 'Jumlah'], [200, 160, 'Rp'], [230, 160, '9.000'], [60, 180, 'Rumus: =SUM(A1:A2)'], [60, 200, 'Jam: 10:30']] },
  ]);
  const cells = await read(file, [
    ['Nomor', 'text', label('Nomor')],
    ['Tanggal', 'date', label('Tanggal')],
    ['Pemohon', 'text', label('Pemohon')],
    ['Nama', 'text', label('Nama')],
    ['Total', 'number', label('Total')],
    ['Jumlah', 'number', label('Jumlah')],
    ['Rumus', 'text', label('Rumus')],
    ['Jam', 'text', label('Jam')],
  ]);
  const [empty] = cells.splice(2, 1);
  assert.equal(empty.state, 'empty');
  assert.match(empty.reason, /nilainya kosong/);
  assert.deepEqual(cells.map(brief), ['KTR-01', '2026-05-03', 'unsure: Budi', 1500, 9000, '=SUM(A1:A2)', '10:30']);
});

test('tulisan di dalam kalimat, angka lain di baris yang sama, dan tempat yang masih kosong tidak dianggap pasti', async () => {
  const file = await makePdf('ragu.pdf', [
    { texts: [[60, 80, 'Sehubungan dengan surat nomor 123 tanggal 1 Desember 2026, kami mengundang Saudara:'], [60, 110, 'PPN 11%'], [-300, 110, '467.500'], [60, 140, 'Diterima oleh: ____________'], [60, 155, 'Tanda tangan'], [60, 190, 'Terima dari ........ Budi Santoso ........'], [60, 230, 'Nama: Sari Wulan Tempat Lahir: Medan'], [60, 250, 'Nomor: 7/A Kota Bandung Tanggal: 3 Mei 2026']] },
  ]);
  const [date, vat, signed, from, name, number] = await read(file, [
    ['a', 'date', label('tanggal', { pages: 'first', take: 'first' })],
    ['b', 'number', label('PPN')],
    ['c', 'text', label('Diterima oleh')],
    ['d', 'text', label('Terima dari')],
    ['e', 'text', label('Nama')],
    ['f', 'text', label('Nomor')],
  ]);
  assert.equal(brief(date), 'unsure: 3 Mei 2026', 'yang bertitik dua didahulukan daripada yang di tengah kalimat');
  assert.deepEqual(vat.choices, ['11%', '467.500']);
  assert.deepEqual([signed.state, signed.text], ['empty', ''], 'baris di bawah garis tanda tangan bukan namanya');
  assert.equal(brief(from), 'Budi Santoso');
  assert.equal(name.state, 'unsure');
  assert.equal(number.state, 'unsure', '"Kota Bandung" bisa jadi bagian nilainya');
});

test('tanda minus yang jauh dari angkanya tidak hilang, dan angka yang terputus tidak dianggap utuh', async () => {
  const file = await makePdf('minus.pdf', [
    {
      texts: [
        [60, 80, 'Laba'], [200, 80, '-Rp'], [-330, 80, '250.000'],
        [60, 100, 'Rugi :'], [200, 100, '-'], [-330, 100, '260.000'],
        [60, 120, 'Koreksi :'], [200, 120, '('], [-330, 120, '270.000'], [334, 120, ')'],
        [60, 140, 'Susut :'], [200, 140, 'Rp'], [220, 140, '-'], [-330, 140, '280.000'],
        [60, 160, 'Biaya (Rp)'], [200, 160, '(Rp)'], [-330, 160, '290.000'],
        [60, 180, 'Nilai : 12.500'], [97, 192, '.000,00'],
        [60, 230, 'Debit'], [200, 230, 'Kredit'], [60, 246, '-Rp'], [-130, 246, '75.000'], [200, 246, '80.000'],
      ],
    },
  ]);
  const cells = await read(file, [['Laba'], ['Rugi'], ['Koreksi'], ['Susut'], ['Biaya (Rp)'], ['Nilai'], ['Debit', { where: 'below' }], ['Kredit', { where: 'below' }]].map(([text, extra]) => [text, 'number', label(text, extra)]));
  assert.deepEqual(cells.map((c) => [c.state, c.number]), [['ok', -250000], ['unsure', undefined], ['unsure', undefined], ['unsure', undefined], ['ok', 290000], ['unsure', undefined], ['ok', -75000], ['ok', 80000]]);
  assert.match(cells[1].reason, /tanda minus atau kurung/);
  assert.match(cells[5].reason, /berlanjut di baris bawahnya/);
});

test('isian yang kosong tidak meminjam tulisan dari kolom atau baris lain', async () => {
  const file = await makePdf('kosong.pdf', [
    {
      texts: [
        [60, 80, 'Telepon :'], [330, 80, 'Nomor Faktur'], [450, 80, 'INV-1'],
        [60, 100, 'Email'], [140, 100, ':'], [330, 100, 'Kasir Ani'],
        [60, 120, 'Diskon :'], [330, 120, 'Jumlah Barang'], [450, 120, '5'],
        [60, 140, 'Bayar :'], [-530, 140, '1.250.000'],
        [60, 200, 'No. PO'], [220, 200, 'Tgl PO'], [400, 200, 'Gudang'], [220, 216, '5 Mei 2026'], [400, 216, 'Timur'], [60, 232, 'Terima kasih'],
        [60, 300, 'Sub'], [110, 300, 'Total'], [-300, 300, '900'], [60, 316, 'Grand'], [110, 316, 'Total'], [-300, 316, '999'],
        [60, 380, 'Pembeli'], [230, 380, 'Kasir'], [400, 380, 'Kota'],
      ],
    },
  ]);
  const cells = await read(file, [
    ['Telepon', 'text', label('Telepon')],
    ['Email', 'text', label('Email')],
    ['Diskon', 'number', label('Diskon')],
    ['Bayar', 'number', label('Bayar')],
    ['PO', 'text', label('No. PO', { where: 'below' })],
    ['Tgl', 'date', label('Tgl PO', { where: 'below' })],
    ['Total', 'number', label('Total', { take: 'last' })],
    ['Pembeli', 'text', label('Pembeli')],
  ]);
  assert.deepEqual(cells.map((c) => c.state), ['unsure', 'unsure', 'unsure', 'ok', 'unsure', 'ok', 'empty', 'unsure'], JSON.stringify(cells.map(brief)));
  assert.equal(brief(cells[3]), 1250000, 'angka rata kanan memang jauh dari labelnya');
  assert.match(cells[6].reason, /bagian dari "Sub Total/);
});

test('teks yang membungkus ke tepi kiri karena barisnya penuh ditandai walau diawali huruf besar', async () => {
  const line = 'Pembangunan Jalan Lingkar Kota Bandung Bagian Timur Tahap Kedua di';
  const file = await makePdf('bungkus.pdf', [{ texts: [[60, 80, `Pekerjaan : ${line}`], [60, 94, 'Kabupaten Sumedang'], [60, 120, 'Sifat : Biasa'], [60, 134, 'Dengan hormat,']] }]);
  const [auto, more, short] = await read(file, [['a', 'text', label('Pekerjaan')], ['b', 'text', label('Pekerjaan', { lines: 'more' })], ['c', 'text', label('Sifat')]]);
  assert.deepEqual([auto.state, auto.text], ['unsure', line]);
  assert.equal(brief(more), `${line}\nKabupaten Sumedang`);
  assert.equal(brief(short), 'Biasa');
});

test('halaman yang diputar dan lembar yang isinya melintang tetap terbaca', async () => {
  const texts = invoiceA({ no: 'INV-90', date: '1 Januari 2026', total: '5.000' }).texts.filter(([, y]) => y < 560);
  const turned = await makePdf('putar/diputar.pdf', [{ texts, rotate: 90 }]);
  const sideways = await makePdf('putar/melintang.pdf', [{ texts, sideways: true, size: [600, 842] }]);
  for (const file of [turned, sideways]) {
    const cells = await read(file, [['Nomor', 'text', label('Nomor')], ['Tanggal', 'date', label('Tanggal')], ['Total', 'number', label('Total')]]);
    assert.deepEqual(cells.map(brief), ['INV-90', '2026-01-01', 5000], path.basename(file));
  }
});

// ---------------------------------------------------------------------------
const areaAround = (x0, y0, x1, y1, [W, H] = [595, 842]) => ({ xNorm: x0 / W, yNorm: y0 / H, wNorm: (x1 - x0) / W, hNorm: (y1 - y0) / H });
async function boxOn(filePath, area, extra = {}) {
  const res = await engine.describeCollectBox({ filePath, pageIndex: 0, area, ...extra });
  assert.ok(res.ok, res.error);
  return res;
}

test('kotak mengikuti ukuran kertas, pergeseran kecil, dan halaman dari belakang', async () => {
  const letter = (no, shift = 0, scale = 1) => ({ size: [595 * scale, 842 * scale], texts: [[60, 100 + shift, 'Nomor'], [120, 100 + shift, ':'], [130, 100 + shift, no], [60, 118 + shift, 'Perihal : Undangan'], [60, 700, 'Hormat kami,']].map(([x, y, t]) => [x * scale, y * scale, t, 11 * scale]) });
  const sample = await makePdf('surat/contoh.pdf', [letter('001/SK/2026')]);
  const box = await boxOn(sample, areaAround(126, 88, 260, 104));
  assert.equal(box.text, '001/SK/2026');
  assert.equal(box.name, 'Nomor');
  assert.equal(box.rule.anchor.text, 'Nomor');
  assert.ok(!JSON.stringify(box.rule).includes('001/SK'), 'aturan tidak boleh memuat isi dokumen contoh');

  const wide = await makePdf('surat/a3.pdf', [letter('002/SK/2026', 0, 1.414)]);
  const moved = await makePdf('surat/geser.pdf', [letter('003/SK/2026', 24)]);
  const longer = await makePdf('surat/panjang.pdf', [letter('004/SK-DIREKSI/HRD/XII/2026 lampiran A')]);
  const twoPages = await makePdf('surat/dua.pdf', [{ texts: [[60, 100, 'Sampul']] }, letter('005/SK/2026')]);
  for (const [file, text] of [[wide, '002/SK/2026'], [moved, '003/SK/2026']]) assert.equal(brief((await read(file, [['n', 'text', box.rule]]))[0]), text);
  const [long] = await read(longer, [['n', 'text', box.rule]]);
  assert.equal(long.state, 'unsure', 'isi yang terpotong kotaknya tidak boleh dianggap pasti');
  assert.match(long.reason, /lebih panjang/);

  const [missing] = await read(twoPages, [['n', 'text', box.rule]]);
  assert.equal(missing.state, 'empty');
  const back = await boxOn(sample, areaAround(126, 88, 260, 104), { from: 'back' });
  assert.deepEqual(back.rule.page, { n: 1, from: 'back' });
  assert.equal(brief((await read(twoPages, [['n', 'text', back.rule]]))[0]), '005/SK/2026');
  const [absent] = await read(sample, [['n', 'text', { ...box.rule, page: { n: 3, from: 'front' } }]]);
  assert.match(absent.reason, /Halaman 3 tidak ada/);
});

test('kotak tanpa label bertitik dua mengikuti tulisan di sampingnya, dan tidak pernah diam-diam memberi nilai baris lain', async () => {
  const sums = (rows, shift = 0) => ({ texts: [[60, 60, 'PT MAJU'], ...rows.flatMap(([a, b], i) => [[340, 300 + shift + i * 18, a], [-540, 300 + shift + i * 18, b]])] });
  const rows = [['Subtotal', '1.000.000'], ['PPN 11%', '110.000'], ['Total', '1.110.000'], ['Uang Muka', '500.000']];
  const sample = await makePdf('geser/contoh.pdf', [sums(rows)]);
  const { rule, text } = await boxOn(sample, areaAround(470, 324, 545, 340));
  assert.equal(text, '1.110.000');
  assert.equal(rule.anchor, null);
  assert.doesNotMatch(JSON.stringify(rule), /total/i, 'tulisan di sampingnya bisa jadi isi dokumen, jadi tidak ikut tersimpan');
  for (let shift = -40; shift <= 40; shift += 5) {
    const [cell] = await read(await makePdf('geser/lain.pdf', [sums(rows, shift)]), [['t', 'number', rule]]);
    assert.equal(brief(cell), 1110000, `bergeser ${shift} pt`);
  }
  // Baris Total tidak ada: yang sekarang ada di tempat itu milik baris lain.
  const [other] = await read(await makePdf('geser/tanpa.pdf', [sums(rows.filter(([a]) => a !== 'Total'))]), [['t', 'number', rule]]);
  assert.deepEqual([other.state, other.number], ['unsure', undefined]);
  assert.match(other.reason, /baris lain/);

  // Nilai di bawah kepala kolomnya
  const heads = (shift) => ({ texts: [[60, 100 + shift, 'No. Faktur'], [220, 100 + shift, 'Kota'], [60, 116 + shift, 'SR-0099'], [220, 116 + shift, 'Medan'], [60, 132 + shift, 'Kepada'], [60, 148 + shift, 'PT Angin']] });
  const under = (await boxOn(await makePdf('geser/kepala.pdf', [heads(0)]), areaAround(56, 104, 150, 120))).rule;
  for (const shift of [-20, -16, 8, 16, 20]) assert.equal(brief((await read(await makePdf('geser/kepala2.pdf', [heads(shift)]), [['n', 'text', under]]))[0]), 'SR-0099', `bergeser ${shift} pt`);

  // Label yang sama ada di dua blok; bloknya bergeser lebih jauh daripada jarak ke blok yang salah
  const parties = (shift) => ({ texts: [[60, 100 + shift, 'Nama : Sari'], [60, 118 + shift, 'Pembeli'], [60, 136 + shift, 'Nama : Budi']] });
  const buyer = (await boxOn(await makePdf('geser/dua.pdf', [parties(0)]), areaAround(94, 124, 200, 140))).rule;
  assert.equal(buyer.anchor.text, 'Nama');
  assert.equal(brief((await read(await makePdf('geser/dua2.pdf', [parties(30)]), [['n', 'text', buyer]]))[0]), 'Budi');
});

test('tanda minus dan kurung di luar kotak membuat angkanya ditandai', async () => {
  const amount = (...parts) => ({ texts: [[60, 100, 'Sisa'], ...parts] });
  const { rule } = await boxOn(await makePdf('tanda/contoh.pdf', [amount([212, 100, '250.000'])]), areaAround(209, 88, 254, 104));
  const from = async (...parts) => (await read(await makePdf('tanda/lain.pdf', [amount(...parts)]), [['s', 'number', rule]]))[0];
  assert.equal(brief(await from([208, 100, '-250.000'])), -250000);
  for (const parts of [[[200, 100, '-'], [212, 100, '250.000']], [[205, 100, '('], [212, 100, '250.000'], [256, 100, ')']], [[150, 100, '-Rp'], [212, 100, '250.000']], [[212, 100, '250.000'], [214, 112, '.000']]]) {
    const cell = await from(...parts);
    assert.deepEqual([cell.state, cell.number], ['unsure', undefined], JSON.stringify(parts));
  }
});

test('kotak dipakai lintas arah halaman, dan isi yang berlanjut di bawahnya ditandai', async () => {
  const texts = (no, ...more) => [[60, 100, `Nomor : ${no}`], [60, 118, 'Alamat'], [120, 118, ': Jl. Satu 1'], ...more.map((t, i) => [127, 133 + i * 15, t]), [60, 260, 'Hormat kami,']];
  const flat = await makePdf('arah/tegak.pdf', [{ texts: texts('A-1') }]);
  const turned = await makePdf('arah/diputar.pdf', [{ texts: texts('A-2'), rotate: 90 }]);
  const sideways = await makePdf('arah/melintang.pdf', [{ texts: texts('A-3'), sideways: true, size: [842, 595] }]);
  const longer = await makePdf('arah/panjang.pdf', [{ texts: texts('A-4', 'Bandung') }]);
  const number = (await boxOn(flat, areaAround(104, 88, 200, 104))).rule;
  const address = (await boxOn(flat, areaAround(124, 107, 240, 122))).rule;
  // Halaman yang diputar tampil melintang: kotak dari dokumen tegak tidak boleh menebak letaknya di sana.
  const [other] = await read(turned, [['n', 'text', number]]);
  assert.ok(other.state === 'unsure' || other.text === 'A-2', JSON.stringify(other));
  // Contohnya sendiri boleh diputar: kotaknya digambar di halaman yang tampil.
  const shown = { xNorm: 1 - 104 / 842, yNorm: 100 / 595, wNorm: 16 / 842, hNorm: 100 / 595 };
  const drawn = await boxOn(turned, shown);
  assert.deepEqual([drawn.text, drawn.name], ['A-2', 'Nomor']);
  assert.equal(brief((await read(turned, [['n', 'text', drawn.rule]]))[0]), 'A-2');
  const upright = { xNorm: 88 / 842, yNorm: 1 - 200 / 595, wNorm: 16 / 842, hNorm: 100 / 595 };
  assert.equal((await boxOn(sideways, upright)).text, 'A-3');

  assert.equal(brief((await read(flat, [['a', 'text', address]]))[0]), 'Jl. Satu 1');
  const [cut] = await read(longer, [['a', 'text', address]]);
  assert.deepEqual([cut.state, cut.text], ['unsure', 'Jl. Satu 1']);
  assert.match(cut.reason, /Di bawah kotaknya/);
});

test('kotak pada kertas yang bentuknya lain hanya dipercaya bila label di sebelahnya ketemu', async () => {
  const sample = await makePdf('bentuk/contoh.pdf', [{ texts: [[60, 100, 'Nomor: A-1'], [400, 700, '5.000']] }]);
  const legal = await makePdf('bentuk/folio.pdf', [{ size: [612, 936], texts: [[80, 150, 'Nomor: A-2'], [400, 700, '6.000']] }]);
  const withLabel = await boxOn(sample, areaAround(96, 88, 160, 104));
  const bare = await boxOn(sample, areaAround(390, 688, 450, 704));
  assert.equal(bare.rule.anchor, null);
  assert.equal(bare.kind, 'number');
  const [near, alone] = await read(legal, [['a', 'text', withLabel.rule], ['b', 'number', bare.rule]]);
  assert.equal(brief(near), 'A-2');
  assert.equal(alone.state, 'unsure');
  assert.equal(alone.number, undefined, 'angka yang ragu tetap teks supaya tidak ikut dijumlahkan');
  assert.match(alone.reason, /Ukuran kertas/);
});

// ---------------------------------------------------------------------------
async function makeForm(name, fill = {}) {
  const blank = await makePdf(`${name}.kosong.pdf`, [{ texts: [[60, 60, 'FORMULIR PENDAFTARAN']] }]);
  const spot = (y) => ({ pageIndex: 0, xNorm: 0.3, yNorm: y, wNorm: 0.3, hNorm: 0.03 });
  const outputPath = at(name);
  const made = await fillAndCreateFormFields({
    filePath: blank,
    outputPath,
    newFields: [
      { type: 'text', name: 'pemohon.nama', value: fill.nama ?? '', tooltip: 'Nama lengkap', ...spot(0.1) },
      { type: 'text', name: 'nik', value: fill.nik ?? '', ...spot(0.15) },
      { type: 'text', name: 'gaji', value: fill.gaji ?? '', ...spot(0.2) },
      { type: 'text', name: 'lahir', value: fill.lahir ?? '', ...spot(0.25) },
      { type: 'checkbox', name: 'menikah', checked: Boolean(fill.menikah), ...spot(0.3), wNorm: 0.03 },
      { type: 'dropdown', name: 'kota', options: ['Bandung', 'Jakarta', 'Medan'], value: fill.kota ?? '', ...spot(0.35) },
      { type: 'text', name: 'pin', password: true, ...spot(0.4) },
    ],
  });
  assert.ok(made.ok, made.error);
  return outputPath;
}

test('isian formulir menjadi satu baris per file, dan tabelnya bisa dibaca lagi untuk mengisi formulir', async () => {
  const a = await makeForm('formulir/budi.pdf', { nama: 'Budi', nik: '3273011207900001', gaji: '5.250.000', lahir: '12/07/1990', menikah: true, kota: 'Bandung' });
  const b = await makeForm('formulir/sari.pdf', { nama: '=HYPERLINK("http://x")', nik: '0012', gaji: '1,250', kota: 'Medan' });
  const other = await makePdf('formulir/bukan.pdf', [{ texts: [[60, 60, 'Surat biasa']] }]);
  const items = [a, b, other].map((filePath, i) => ({ id: i + 1, filePath }));

  const found = await service.collectFields({ items }, null, { callJob: (api, request) => engine[api](request) });
  assert.ok(found.ok, found.error);
  assert.deepEqual(found.fields.map((f) => [f.name, f.type, f.count]), [['pemohon.nama', 'text', 2], ['nik', 'text', 2], ['gaji', 'text', 2], ['lahir', 'text', 2], ['menikah', 'checkbox', 2], ['kota', 'dropdown', 2]]);
  assert.equal(found.withForm, 2);
  assert.equal(found.fields[0].label, 'Nama lengkap');

  const columns = found.fields.map((f) => ({ name: f.name, kind: { gaji: 'number', lahir: 'date' }[f.name] || 'text', from: field(f.name) }));
  const outputPath = at('formulir', 'hasil.xlsx');
  const res = await collect({ items, source: 'form', columns, outputPath });
  assert.ok(res.ok, res.error);
  assert.deepEqual(res.counts, { files: 3, clean: 1, review: 2, failed: 0, empty: 6, unsure: 1, ocr: 0, scans: 0 });
  assert.match(res.rows[1].review, /gaji: .*"1,250"/);
  assert.match(res.rows[2].review, /tidak punya kolom isian/);

  const sheet = (await openTable(outputPath)).worksheets[0];
  const row = (n) => sheet.getRow(n);
  assert.deepEqual(row(1).values.slice(1), ['File', ...columns.map((c) => c.name), 'Perlu diperiksa']);
  assert.equal(row(2).getCell(1).value.text, 'budi.pdf');
  assert.ok(row(2).getCell(1).value.hyperlink.startsWith('file:///'));
  assert.equal(row(2).getCell(3).value, '3273011207900001', 'NIK tetap teks');
  assert.equal(row(3).getCell(3).value, '0012');
  assert.equal(row(2).getCell(4).value, 5250000);
  assert.equal(row(2).getCell(5).value.toISOString().slice(0, 10), '1990-07-12');
  assert.equal(row(2).getCell(6).value, 'Ya');
  assert.equal(row(3).getCell(6).value, 'Tidak');
  assert.equal(row(3).getCell(2).value, '=HYPERLINK("http://x")', 'rumus dari dokumen harus tetap tulisan');
  assert.equal(row(3).getCell(2).type, ExcelJS.ValueType.String);
  assert.equal(row(3).getCell(2).numFmt, '@');
  assert.equal(row(3).getCell(4).value, '1,250');
  assert.ok(row(3).getCell(4).fill?.fgColor?.argb, 'sel yang ragu harus berwarna');

  const template = await makeForm('formulir/isi-lagi.pdf');
  const refilled = await fillFromTable({ filePath: template, tablePath: outputPath, outputDir: at('formulir', 'terisi') });
  assert.ok(refilled.ok, refilled.error);
  const back = await engine.collectFile({ filePath: refilled.files[0].outputPath, source: 'form', columns });
  assert.deepEqual(back.cells.map(brief), res.rows[0].cells.map(brief), 'isi formulir harus kembali sama');
});

test('format kolom formulir menentukan arti tanggalnya', async () => {
  const blank = await makePdf('format/kosong.pdf', [{ texts: [[60, 60, 'FORMAT']] }]);
  const spot = (y) => ({ type: 'text', pageIndex: 0, xNorm: 0.3, yNorm: y, wNorm: 0.3, hNorm: 0.03 });
  const outputPath = at('format', 'isi.pdf');
  const made = await fillAndCreateFormFields({
    filePath: blank,
    outputPath,
    newFields: [
      { name: 'us', format: { type: 'date', pattern: 'mm/dd/yyyy' }, value: '05/12/2026', ...spot(0.1) },
      { name: 'id', format: { type: 'date', pattern: 'dd/mm/yyyy' }, value: '05/12/2026', ...spot(0.2) },
      { name: 'harga', format: { type: 'number', decimals: 2, separatorStyle: 2 }, value: '1.250,5', ...spot(0.3) },
    ],
  });
  assert.ok(made.ok, made.error);
  const res = await engine.collectFile({ filePath: outputPath, source: 'form', columns: [['us', 'date'], ['id', 'date'], ['harga', 'number']].map(([name, kind]) => ({ name, kind, from: field(name) })) });
  assert.deepEqual(res.cells.map(brief), ['2026-05-12', '2026-12-05', 1250.5]);
  assert.deepEqual((await engine.listFormFields({ filePath: outputPath })).fields.map((f) => f.kind), ['date', 'date', 'number'], 'jenis kolom tabel diusulkan dari formatnya');
});

test('selagi aturan disusun, jenis nilainya diusulkan tanpa mengubah hasilnya', async () => {
  const file = await makePdf('usul/a.pdf', [{ texts: [[60, 80, 'Total: 1.250.000,00'], [60, 100, 'Tanggal: 22 Desember 2026'], [60, 120, 'NIK: 3273011207900001'], [60, 140, 'Nama: Budi']] }]);
  const columns = ['Total', 'Tanggal', 'NIK', 'Nama'].map((name) => ({ name, kind: 'text', from: label(name) }));
  const items = [{ filePath: file }];
  const [quiet, plain] = [await collect({ items, columns, previewOnly: true }), await collect({ items, columns })];
  assert.deepEqual(quiet.rows[0].cells.map((c) => c.looks), ['number', 'date', 'text', 'text'], 'nomor panjang tidak diusulkan menjadi angka');
  assert.ok(plain.rows[0].cells.every((c) => c.state === 'ok' && !('looks' in c)));
});

// ---------------------------------------------------------------------------
test('file terkunci dan rusak mendapat baris beserta alasannya', async () => {
  const plain = await makePdf('campur/baik.pdf', [{ texts: [[60, 80, 'Nomor: A-1']] }]);
  const locked = at('campur', 'terkunci.pdf');
  assert.ok((await protectPdf({ filePath: plain, userPassword: 'rahasia', outputPath: locked })).ok);
  const broken = at('campur', 'rusak.pdf');
  fs.writeFileSync(broken, 'bukan pdf');
  const columns = [{ name: 'Nomor', kind: 'text', from: label('Nomor') }];
  const outputPath = at('campur', 'tabel.xlsx');
  const items = [{ id: 1, filePath: plain }, { id: 2, filePath: locked }, { id: 3, filePath: broken, problem: { error: 'File bukan dokumen PDF yang valid.', code: 'INVALID' } }];
  const res = await collect({ items, columns, outputPath });
  assert.ok(res.ok, res.error);
  assert.deepEqual(res.rows.map((r) => [r.id, Boolean(r.error), r.code]), [[1, false, undefined], [2, true, 'PASSWORD_REQUIRED'], [3, true, 'INVALID']]);
  const sheet = (await openTable(outputPath)).worksheets[0];
  assert.equal(sheet.rowCount, 4);
  assert.match(sheet.getRow(3).getCell(3).value, /password/i);
  const open = await collect({ items: [{ ...items[1], password: 'rahasia' }], columns, outputPath: at('campur', 'terbuka.xlsx') });
  assert.equal(brief(open.rows[0].cells[0]), 'A-1');
  // Semua gagal: tidak ada tabel kosong yang ditulis.
  const none = await collect({ items: items.slice(1), columns, outputPath: at('campur', 'gagal.xlsx') });
  assert.equal(none.ok, false);
  assert.equal(fs.existsSync(at('campur', 'gagal.xlsx')), false);
});

test('file yang unduhannya terputus tidak tampak lengkap: halaman yang hilang disebut, dan yang tanpa halaman gagal', async () => {
  const whole = await makePdf('putus/surat.pdf', ['P-1', 'P-2', 'P-3'].map((no) => ({ texts: [[60, 80, `Nomor: ${no}`]] })));
  const doc = core.openAuthenticatedPdf(await core.getMuPDF(), whole, '');
  doc.deleteObject(doc.findPage(2).asIndirect());
  fs.writeFileSync(at('putus', 'dua.pdf'), doc.saveToBuffer('').asUint8Array());
  doc.destroy();
  fs.writeFileSync(at('putus', 'nol.pdf'), new (await core.getMuPDF()).PDFDocument().saveToBuffer('').asUint8Array());
  const items = ['dua.pdf', 'nol.pdf', 'surat.pdf'].map((name, id) => ({ id, filePath: at('putus', name) }));
  const res = await collect({ items, columns: [{ name: 'Nomor', kind: 'text', from: label('Nomor', { pages: 'last' }) }] });
  assert.ok(res.ok, res.error);
  assert.deepEqual(res.rows.map((r) => r.code || brief(r.cells[0])), ['P-2', 'INVALID', 'P-3']);
  assert.match(res.rows[0].review, /^1 halaman dokumen ini tidak ada di dalam filenya/);
  assert.match(res.rows[1].review, /tidak punya halaman yang bisa dibaca/);
  assert.equal(res.rows[2].review, '');
  const form = await collect({ items, source: 'form', columns: [{ name: 'Nomor', kind: 'text', from: field('nomor') }] });
  assert.match(form.rows[0].review, /^1 halaman .* Dokumen ini tidak punya kolom isian formulir\.$/);
  assert.match(form.rows[1].review, /tidak punya halaman yang bisa dibaca/);
});

test('membatalkan menyimpan yang sudah dibaca, dan sisanya disebut di tabel', async () => {
  const files = [];
  for (let i = 1; i <= 4; i++) files.push(await makePdf(`batal/${i}.pdf`, [{ texts: [[60, 80, `Nomor: B-${i}`]] }]));
  const stop = new AbortController();
  const outputPath = at('batal', 'tabel.xlsx');
  let calls = 0;
  const callJob = async (api, request) => {
    if (api === 'collectFile' && ++calls === 3) {
      stop.abort();
      return { ok: false, cancelled: true };
    }
    return engine[api](request);
  };
  const columns = [{ name: 'Nomor', kind: 'text', from: label('Nomor') }];
  const res = await service.collectData({ items: files.map((filePath, i) => ({ id: i, filePath })), columns, outputPath }, null, { callJob, cores: 1, signal: stop.signal });
  assert.ok(res.ok, res.error);
  assert.equal(res.stopped, true);
  assert.equal(res.unfinished, 2);
  const sheet = (await openTable(outputPath)).worksheets[0];
  assert.deepEqual([2, 3, 4, 5].map((n) => sheet.getRow(n).getCell(2).value), ['B-1', 'B-2', null, null]);
  assert.match(sheet.getRow(5).getCell(3).value, /dihentikan/);
  assert.deepEqual([res.outputPath, res.warnings], [outputPath, []]);
  // Tabel bulan lalu yang dipilih untuk diganti: baru diganti bila yang baru lengkap.
  const complete = fs.readFileSync(outputPath);
  const again = new AbortController();
  const half = await service.collectData({ items: files.map((filePath, i) => ({ id: i, filePath })), columns, outputPath }, ({ finished }) => finished === 0 && again.abort(), { callJob: async (api, request) => engine[api](request), cores: 1, signal: again.signal });
  assert.deepEqual([half.stopped, half.unfinished, half.outputFileName], [true, 3, 'tabel (2).xlsx'], half.error);
  assert.match(half.warnings.join(), /^"tabel\.xlsx" yang lama tidak diganti karena prosesnya dihentikan/);
  assert.ok(fs.readFileSync(outputPath).equals(complete));
  const early = new AbortController();
  early.abort();
  const nothing = await service.collectData({ items: [{ filePath: files[0] }], columns, outputPath: at('batal', 'kosong.xlsx') }, null, { callJob, signal: early.signal });
  assert.equal(nothing.cancelled, true);
  assert.equal(fs.existsSync(at('batal', 'kosong.xlsx')), false);
});

test('salinan bernama dari kolom: aman, tidak menimpa, dan nilai yang ragu tidak menjadi nama', async () => {
  const invoices = [['INV/2026/001', '22 Desember 2026'], ['INV/2026/001', '22/12/2026'], ['A: "B"?', '3 Mei 2026'], ['INV-9', '12/22/2026'], ['INV-10', '5 Mei 2026']];
  const files = [];
  for (const [i, [no, date]] of invoices.entries()) files.push(await makePdf(`salin/asal/f${i + 1}.pdf`, [{ texts: [[60, 80, `Nomor: ${no}`], [60, 100, `Tanggal: ${date}`]] }]));
  const read = await collect({ items: files.map((filePath, id) => ({ id, filePath })), columns: [{ name: 'Nomor', kind: 'text', from: label('Nomor') }, { name: 'Tanggal', kind: 'date', from: label('Tanggal') }] });
  const outputDir = at('salin', 'hasil');
  const request = { rows: [...read.rows, { id: 9, filePath: at('salin', 'rusak.pdf'), error: true, cells: [] }], columns: ['Nomor', 'Tanggal'], pattern: '{tanggal}_{Nomor} ({File})', outputDir };

  const shown = await service.copyNamed({ ...request, previewOnly: true });
  assert.deepEqual(shown.names.map((n) => n.name || n.why), ['2026-12-22_INV_2026_001 (f1).pdf', '2026-12-22_INV_2026_001 (f2).pdf', '2026-05-03_A_ _B__ (f3).pdf', 'Kolom "Tanggal" perlu diperiksa', '2026-05-05_INV-10 (f5).pdf', 'File ini tidak bisa dibaca']);
  assert.ok(!fs.existsSync(outputDir), 'melihat namanya tidak membuat apa pun');

  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(outputDir, '2026-12-22_INV_2026_001.pdf'), 'milik orang lain');
  fs.rmSync(files[4]);
  const res = await service.copyNamed({ ...request, pattern: '{Tanggal}_{Nomor}' });
  assert.ok(res.ok, res.error);
  assert.deepEqual([res.copied, res.skipped], [3, 2]);
  assert.match(res.warnings.join(' '), /2 file tidak disalin.*1 file aslinya tidak ditemukan lagi: f5\.pdf/);
  assert.deepEqual(fs.readdirSync(outputDir).sort(), ['2026-05-03_A_ _B__.pdf', '2026-12-22_INV_2026_001 (2).pdf', '2026-12-22_INV_2026_001 (3).pdf', '2026-12-22_INV_2026_001.pdf']);
  assert.equal(fs.readFileSync(path.join(outputDir, '2026-12-22_INV_2026_001.pdf'), 'utf8'), 'milik orang lain');
  assert.ok(fs.readFileSync(path.join(outputDir, '2026-12-22_INV_2026_001 (3).pdf')).equals(fs.readFileSync(files[1])));
  assert.equal(fs.existsSync(files[0]), true, 'aslinya tidak dipindahkan');

  // File asal yang tidak bisa dibuka bukan salah folder tujuannya, dan tidak menghentikan file sesudahnya.
  const { open } = fs.promises;
  fs.promises.open = (file, ...rest) => (file === files[0] ? Promise.reject(Object.assign(new Error('dikunci'), { code: 'EBUSY' })) : open(file, ...rest));
  try {
    const refused = await service.copyNamed({ ...request, rows: [request.rows[0], request.rows[2]], pattern: '{Nomor}', outputDir: at('salin', 'kunci') });
    assert.equal(refused.copied, 1, refused.error);
    assert.match(refused.warnings.join(' '), /1 file aslinya sedang dikunci program lain atau tidak boleh dibuka: f1\.pdf/);
    // Begitu juga yang hilang sesudah sempat dibuka, selagi disalin.
    let opened = 0;
    fs.promises.open = (file, ...rest) => (file === files[0] && opened++ ? Promise.reject(Object.assign(new Error('hilang'), { code: 'ENOENT', path: file })) : open(file, ...rest));
    const gone = await service.copyNamed({ ...request, rows: [request.rows[0], request.rows[2]], pattern: '{Nomor}', outputDir: at('salin', 'hilang') });
    assert.deepEqual([gone.copied, fs.readdirSync(gone.outputDir)], [1, ['A_ _B__.pdf']], gone.error);
    assert.deepEqual(gone.warnings, ['1 file aslinya tidak ditemukan lagi: f1.pdf.']);
  } finally {
    fs.promises.open = open;
  }

  assert.match((await service.copyNamed({ ...request, pattern: 'faktur {File}' })).error, /minimal satu kolom/);
  assert.match((await service.copyNamed({ ...request, pattern: '{Nomor} {Kota}' })).error, /Tidak ada kolom bernama "Kota"/);
  const stop = new AbortController();
  const half = await service.copyNamed({ ...request, pattern: '{Nomor}', outputDir: at('salin', 'batal') }, ({ current }) => current === 1 && stop.abort(), { signal: stop.signal });
  assert.deepEqual([half.stopped, half.copied], [true, 2]);
  assert.equal(fs.readdirSync(at('salin', 'batal')).length, 2, 'tidak ada sisa file kerja');

  fs.chmodSync(files[0], 0o444); // seperti file dari CD, atau lampiran yang ditandai hanya-baca
  try {
    const locked = await service.copyNamed({ ...request, rows: request.rows.slice(0, 2), pattern: '{File}_{Nomor}', outputDir: at('salin', 'hanya-baca') });
    assert.deepEqual([locked.ok, locked.copied, locked.warnings], [true, 2, []], locked.error);
    for (const name of fs.readdirSync(locked.outputDir)) fs.appendFileSync(path.join(locked.outputDir, name), ' '); // salinannya milik pengguna
  } finally {
    fs.chmodSync(files[0], 0o666);
  }
});

test('file yang membuat mesin berhenti dicoba sekali lagi, dan hanya menggagalkan barisnya', async () => {
  const good = await makePdf('macet/baik.pdf', [{ texts: [[60, 80, 'Nomor: C-1']] }]);
  const bad = await makePdf('macet/macet.pdf', [{ texts: [[60, 80, 'Nomor: C-2']] }]);
  let tries = 0;
  const callJob = async (api, request) => (request.filePath === bad && ++tries ? { ok: false, code: 'ENGINE_STOPPED', error: 'berhenti' } : engine[api](request));
  const res = await service.collectData({ items: [{ filePath: bad }, { filePath: good }], columns: [{ name: 'N', kind: 'text', from: label('Nomor') }] }, null, { callJob });
  assert.equal(tries, 2);
  assert.match(res.rows[0].review, /dua kali berhenti/);
  assert.equal(brief(res.rows[1].cells[0]), 'C-1');
});

test('file yang disimpan ulang, hilang, atau melebihi 2 GB di tengah jalan tidak mengganggu baris yang lain', async () => {
  const page = (no) => [{ texts: [[60, 80, `Nomor: ${no}`]] }];
  const [saved, gone, huge, last] = await Promise.all([['disimpan', 'H-1'], ['hilang', 'H-2'], ['besar', 'H-3'], ['akhir', 'H-4']].map(([name, no]) => makePdf(`tengah/${name}.pdf`, page(no))));
  const newer = await makePdf('tengah/versi-baru.pdf', page('H-9'));
  const { confirmRead } = core;
  const { fstatSync } = fs;
  let writes = 0;
  core.confirmRead = (doc) => {
    if (core.sourceOf(doc)?.filePath === saved && !writes++) fs.writeFileSync(saved, Buffer.concat([fs.readFileSync(newer), Buffer.from('\n')])); // program lain menyimpan file itu selagi dibaca
    confirmRead(doc);
  };
  const callJob = async (api, request) => {
    if (request.filePath === saved && !writes) fs.rmSync(gone);
    if (request.filePath === huge) fs.fstatSync = (fd) => Object.assign(fstatSync(fd), { size: 2 ** 31 });
    try {
      return await engine[api](request);
    } finally {
      fs.fstatSync = fstatSync;
    }
  };
  try {
    const items = [saved, gone, huge, last].map((filePath, id) => ({ id, filePath }));
    const res = await service.collectData({ items, columns: [{ name: 'Nomor', kind: 'text', from: label('Nomor') }] }, null, { callJob, cores: 1 });
    assert.ok(res.ok, res.error);
    assert.deepEqual(res.rows.map((r) => r.code || brief(r.cells[0])), ['H-9', 'NOT_FOUND', 'TOO_LARGE', 'H-4']);
  } finally {
    core.confirmRead = confirmRead;
  }
});

test('aturan yang belum lengkap ditolak dengan kalimat yang jelas', async () => {
  const items = [{ filePath: at('ada.pdf') }];
  const say = async (columns, source = 'text') => (await collect({ items, columns, source })).error;
  assert.match(await say([]), /minimal satu kolom/);
  assert.match(await say([{ name: ' ', kind: 'text', from: label('A') }]), /belum diberi nama/);
  assert.match(await say([{ name: 'Total', kind: 'text', from: label('A') }, { name: 'total ', kind: 'text', from: label('B') }]), /dua kolom bernama/);
  assert.match(await say([{ name: 'Total', kind: 'text', from: label(' : ') }]), /belum punya tempat/);
  assert.match(await say([{ name: 'Total', kind: 'text', from: field('x') }]), /belum punya tempat/);
});

test('CSV memakai teks aslinya, dan rumus dari dokumen tidak dijalankan', async () => {
  const file = await makePdf('csv/a.pdf', [{ texts: [[60, 80, 'Nama: @SUM(1)'], [60, 100, 'Total: 1.250,00'], [60, 120, 'NIK: 3273011207900001']] }]);
  const outputPath = at('csv', 'hasil.csv');
  const res = await collect({ items: [{ filePath: file }], columns: [{ name: 'Nama', kind: 'text', from: label('Nama') }, { name: 'Total', kind: 'number', from: label('Total') }, { name: 'NIK', kind: 'text', from: label('NIK') }], outputPath, format: 'csv' });
  assert.ok(res.ok, res.error);
  const text = fs.readFileSync(outputPath, 'utf8');
  assert.match(text, /^\ufeffFile[;,]Nama[;,]Total[;,]NIK[;,]Perlu diperiksa[;,]Folder\r\n/);
  assert.match(text, /a\.pdf[;,]'@SUM\(1\)[;,]"?1\.250,00"?[;,]3273011207900001[;,]/);
  assert.match(res.warnings.join(' '), /angka panjang/);
});

test('tabel lama yang sedang dibuka tidak membuat hasilnya hilang', async () => {
  const file = await makePdf('dipakai/a.pdf', [{ texts: [[60, 80, 'Nomor: D-1']] }]);
  const outputPath = at('dipakai', 'tabel.xlsx');
  fs.writeFileSync(outputPath, 'lama');
  fs.chmodSync(outputPath, 0o444); // hanya-baca: sama seperti yang dipegang Excel, tidak bisa dibuka untuk ditulis
  const res = await collect({ items: [{ filePath: file }], columns: [{ name: 'File', kind: 'text', from: label('Nomor') }], outputPath });
  assert.ok(res.ok, res.error);
  assert.equal(fs.readFileSync(outputPath, 'utf8'), 'lama');
  fs.chmodSync(outputPath, 0o666);
  assert.equal(res.outputFileName, 'tabel (2).xlsx');
  assert.match(res.warnings.join(' '), /tabel \(2\)\.xlsx/);
  const sheet = (await openTable(res.outputPath)).worksheets[0];
  assert.deepEqual(sheet.getRow(1).values.slice(1), ['File PDF', 'File', 'Perlu diperiksa'], 'kolom pengguna boleh bernama "File"');
});

// ---------------------------------------------------------------------------
test('hasil scan tanpa teks disebut apa adanya, lalu dibaca bila diminta dan selalu ditandai', async () => {
  const mupdf = await core.getMuPDF();
  fs.mkdirSync(at('scan'), { recursive: true });
  const texts = (no, total) => [{ text: 'PT SINAR TERANG', x: 200, y: 50, size: 16, bold: true }, { text: `Nomor : ${no}`, x: 60, y: 110, size: 13 }, { text: `Total : ${total}`, x: 60, y: 150, size: 13 }];
  const sample = writeScan(mupdf, at('scan', 'satu.pdf'), texts('INV-2026-17', 'Rp 1.750.000'), { layer: 'tanpa' });
  const layered = writeScan(mupdf, at('scan', 'berteks.pdf'), texts('INV-2026-18', 'Rp 2.000.000'));
  const columns = [['Nomor', 'text', label('Nomor')], ['Total', 'number', label('Total')]];
  const blind = await read(sample, columns);
  assert.ok(blind.every((c) => c.state === 'empty' && c.scan && /hasil scan/.test(c.reason)), JSON.stringify(blind));
  // Gambar yang terputus di tengah pembacaan tampak kosong. Bacaannya tidak boleh diingat sebagai isi halaman itu.
  const { openSync, readSync } = fs;
  const cutAfter = async (count) => {
    let reads = 0;
    let held = null;
    fs.openSync = (target, ...rest) => {
      const fd = openSync(target, ...rest);
      if (target === sample) held = fd;
      else if (fd === held) held = null;
      return fd;
    };
    fs.readSync = (fd, ...rest) => {
      if (fd === held && ++reads > count) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' });
      return readSync(fd, ...rest);
    };
    try {
      return { res: await engine.collectFile({ filePath: sample, columns: columns.map(([name, kind, from]) => ({ name, kind, from })), ocr: true }), reads };
    } finally {
      Object.assign(fs, { openSync, readSync });
    }
  };
  for (let count = 1; ; count++) {
    const { res, reads } = await cutAfter(count);
    if (reads <= count) break;
    assert.deepEqual([res.ok, res.code], [false, 'READ_FAILED'], `terputus sesudah ${count} pembacaan`);
  }
  const seen = await read(sample, columns, { ocr: true });
  assert.deepEqual(seen.map((c) => [c.state, c.text, c.number]), [['ocr', 'INV-2026-17', undefined], ['ocr', 'Rp 1.750.000', 1750000]]);

  const area = areaAround(104, 136, 230, 156, [595, 420]);
  const unread = await boxOn(sample, area);
  assert.equal(unread.scan, true);
  const box = await boxOn(sample, area, { ocr: true });
  assert.equal(box.text, 'Rp 1.750.000');
  assert.equal(box.rule.anchor?.text, 'Total');
  const [cell] = await read(sample, [['Total', 'number', box.rule]], { ocr: true });
  assert.deepEqual([cell.state, cell.number], ['ocr', 1750000]);
  // Scan yang sudah pernah dikenali punya teks, tetapi asalnya tetap gambar.
  const [known] = await read(layered, [columns[1]]);
  assert.deepEqual([known.state, known.number], ['ocr', 2000000]);
  // "Kenali Teks Dulu" memakai lapisan teks buatan aplikasi ini sendiri.
  const own = at('scan', 'dikenali.pdf');
  assert.ok((await runOcrPdf({ filePath: sample, outputPath: own })).ok);
  assert.deepEqual((await read(own, columns)).map((c) => [c.state, c.text]), [['ocr', 'INV-2026-17'], ['ocr', 'Rp 1.750.000']]);
  const turned = writeScan(mupdf, at('scan', 'diputar.pdf'), texts('INV-2026-19', 'Rp 3.000.000'), { turned: true });
  assert.deepEqual((await read(turned, columns)).map((c) => c.state), ['ocr', 'ocr']);

  // Program lain menaruh teks biasa di bawah gambar pindaiannya. Di halaman digital, tulisan yang tampak tetap pasti walau ada gambar di sana.
  const withText = async (name, order) => {
    const doc = core.openAuthenticatedPdf(mupdf, sample, '');
    const page = doc.findPage(0);
    page.get('Resources').put('Font', doc.newDictionary());
    page.get('Resources', 'Font').put('F9', doc.addSimpleFont(new mupdf.Font('Helvetica')));
    const contents = page.get('Contents');
    contents.writeStream(order(contents.readStream().asString(), 'BT /F9 13 Tf 60 310 Td (Nomor : INV-2026-20) Tj ET'));
    fs.writeFileSync(at('scan', name), doc.saveToBuffer('').asUint8Array());
    doc.destroy();
    return read(at('scan', name), [columns[0]]);
  };
  assert.deepEqual((await withText('dibawah.pdf', (picture, words) => `${words}\n${picture}`)).map(brief), ['ocr: INV-2026-20']);
  assert.deepEqual((await withText('diatas.pdf', (picture, words) => `${picture}\n${words}`)).map(brief), ['INV-2026-20']);
});

test('isi sel sama persis dengan dokumennya, juga tulisan yang punya arti khusus di file Excel', async () => {
  const names = ["A & B's #1 100%.pdf", 'surat é 发票.pdf', 'a_x0041_b.pdf', '=1+1.pdf'];
  const numbers = ['A_x0042_C', '+62812', '1E5', '1234567890123456789'];
  const items = [];
  for (const [i, name] of names.entries()) items.push({ id: i, filePath: await makePdf(`sama/${name}`, [{ texts: [[60, 80, `Nomor: ${numbers[i]}`]] }]) });
  const outputPath = at('sama', 'tabel.xlsx');
  assert.ok((await collect({ items, columns: [{ name: 'Nomor', kind: 'text', from: label('Nomor') }], outputPath })).ok);
  const sheet = (await openTable(outputPath)).worksheets[0];
  names.forEach((name, i) => {
    const [link, cell] = [sheet.getRow(i + 2).getCell(1).value, sheet.getRow(i + 2).getCell(2)];
    assert.deepEqual([link.text, fileURLToPath(link.hyperlink)], [name, items[i].filePath]);
    assert.deepEqual([cell.value, cell.type, cell.numFmt], [numbers[i], ExcelJS.ValueType.String, '@']);
  });
});

test('tabel yang gagal ditulis tidak membuang yang sudah dibaca', async () => {
  const file = await makePdf('gagal/a.pdf', [{ texts: [[60, 80, 'Nomor: G-1']] }]);
  const columns = [{ name: 'Nomor', kind: 'text', from: label('Nomor') }];
  const res = await collect({ items: [{ id: 1, filePath: file }], columns, outputPath: path.join(file, 'tabel.xlsx') }); // foldernya ternyata file
  assert.deepEqual([res.ok, res.code, res.rows[0].cells[0].text], [false, 'WRITE_FAILED', 'G-1']);
  assert.match(res.error, /pilih tempat lain/);
  const again = await engine.writeCollected({ rows: res.rows, columns, outputPath: at('gagal', 'tabel.xlsx') });
  assert.ok(again.ok, again.error);
  assert.equal((await openTable(again.outputPath)).worksheets[0].getRow(2).getCell(2).value, 'G-1');
});

test('gambar tempat nilainya memuat nilai itu', async () => {
  const file = await makePdf('gambar/a.pdf', [{ texts: [[60, 80, 'Awal']] }, { texts: [[60, 400, 'Nomor: E-1']] }]);
  const [cell] = await read(file, [['n', 'text', label('Nomor')]]);
  const res = await engine.collectPicture({ filePath: file, places: cell.places });
  assert.ok(res.ok, res.error);
  assert.equal(res.pageIndex, 1);
  assert.match(res.dataUrl, /^data:image\/png;base64,/);
  assert.ok(res.width > 200 && res.height > 60 && res.height < 400, `${res.width}×${res.height}`);
  const form = await makeForm('gambar/formulir.pdf', { nama: 'Budi' });
  const filled = await engine.collectFile({ filePath: form, source: 'form', columns: [{ name: 'n', kind: 'text', from: field('pemohon.nama') }] });
  assert.ok((await engine.collectPicture({ filePath: form, places: filled.cells[0].places })).ok);
});

(async () => {
  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`OK   ${name}`);
    } catch (err) {
      failed++;
      console.log(`GAGAL ${name}\n     ${err?.stack || err}`);
    }
  }
  await releaseOcrWorkers();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} dari ${cases.length} pengujian gagal.` : `Semua ${cases.length} pengujian lulus.`);
  process.exit(failed ? 1 : 0);
})();
