const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mammoth = require('mammoth');
const ExcelJS = require('exceljs');
const editorEngine = require('../src/main/pdf-editor-engine');
const convertEngine = require('../src/main/pdf-convert-engine');
const proEngine = require('../src/main/pdf-pro-engine');

async function makeTabularPdf(mupdf) {
  const doc = new mupdf.PDFDocument();
  const fBold = doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
  const fReg = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  const res = doc.newDictionary();
  const fd = doc.newDictionary();
  fd.put('FB', fBold);
  fd.put('FR', fReg);
  res.put('Font', fd);

  const ops = [
    'BT /FB 20 Tf 56 770 Td (Laporan Penjualan Tahun 2025) Tj ET',
    'BT /FB 11 Tf 56 720 Td (Produk) Tj 200 0 Td (Qty) Tj 120 0 Td (Total) Tj ET',
    'BT /FR 11 Tf 56 696 Td (Laptop Pro) Tj 200 0 Td (12) Tj 120 0 Td (180000) Tj ET',
    'BT /FR 11 Tf 56 672 Td (Monitor 4K) Tj 200 0 Td (8) Tj 120 0 Td (64000) Tj ET',
  ].join('\n');

  doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, ops));
  const buf = doc.saveToBuffer('compress');
  const out = Buffer.from(buf.asUint8Array());
  buf.destroy();
  doc.destroy();
  return out;
}

async function runTests() {
  const mupdfMod = await import('mupdf');
  const mupdf = mupdfMod.default || mupdfMod;
  mupdf.setLog({ error() {}, warning() {} });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-edit-convert-test-'));
  let passed = 0;

  async function test(name, fn) {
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

  console.log('\nMenjalankan pengujian Konversi Office & Editor PDF Visual...\n');

  try {
    const samplePdf = path.join(tmpDir, 'laporan.pdf');
    fs.writeFileSync(samplePdf, await makeTabularPdf(mupdf));

    // 1. PDF -> Word (.docx) Editable
    await test('1. Konversi PDF -> Word (.docx) Mode Editable & baca balik isi DOCX', async () => {
      const outDocx = path.join(tmpDir, 'laporan.docx');
      const res = await convertEngine.pdfToWord({ filePath: samplePdf, mode: 'editable', outputPath: outDocx });
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(res.outputPath));
      const parsed = await mammoth.extractRawText({ path: res.outputPath });
      assert.match(parsed.value, /Laporan Penjualan Tahun 2025/);
      assert.match(parsed.value, /Laptop Pro/);
    });

    // 2. PDF -> Word (.docx) Layout-Preserved
    await test('2. Konversi PDF -> Word (.docx) Mode Tata Letak Presisi', async () => {
      const outDocx = path.join(tmpDir, 'laporan-layout.docx');
      const res = await convertEngine.pdfToWord({ filePath: samplePdf, mode: 'layout', outputPath: outDocx });
      assert.equal(res.ok, true);
      assert.ok(res.outputSize > 5000);
    });

    // 3. PDF -> Excel (.xlsx)
    await test('3. Konversi PDF -> Excel (.xlsx) dengan deteksi baris, kolom, & angka otomatis', async () => {
      const outXlsx = path.join(tmpDir, 'laporan.xlsx');
      const res = await convertEngine.pdfToExcel({ filePath: samplePdf, outputPath: outXlsx });
      assert.equal(res.ok, true);
      assert.ok(res.totalRows >= 4);

      const wb = new ExcelJS.Workbook();
      await wb.xlsx.readFile(res.outputPath);
      const ws = wb.getWorksheet('Halaman 1');
      assert.ok(ws);
      const allVals = [];
      ws.eachRow((row) => allVals.push(...row.values.slice(1)));
      assert.ok(allVals.includes('Laptop Pro'));
      assert.ok(allVals.includes(180000)); // Auto-converted to Number!
    });

    // 4. PDF -> HTML (.html)
    await test('4. Konversi PDF -> HTML (.html) mandiri', async () => {
      const outHtml = path.join(tmpDir, 'laporan.html');
      const res = await convertEngine.pdfToHtml({ filePath: samplePdf, outputPath: outHtml });
      assert.equal(res.ok, true);
      const html = fs.readFileSync(res.outputPath, 'utf8');
      assert.match(html, /<!DOCTYPE html>/i);
      assert.match(html, /Laptop Pro/);
    });

    // 5. Word (.docx) & Excel (.xlsx) -> HTML pipeline check
    await test('5. Parser Word (.docx) & Excel (.xlsx) siap cetak ke PDF', async () => {
      const docxRes = await convertEngine.buildHtmlFromOfficeFile(path.join(tmpDir, 'laporan.docx'));
      assert.match(docxRes.html, /Laporan Penjualan/);
      const xlsxRes = await convertEngine.buildHtmlFromOfficeFile(path.join(tmpDir, 'laporan.xlsx'));
      assert.match(xlsxRes.html, /<table>/i);
      assert.match(xlsxRes.html, /Laptop Pro/);
    });

    // 6. Visual PDF Editor (all 9 object types)
    await test('6. Editor PDF Vektor: Teks, Whiteout, Stabilo, Kotak, Lingkaran, Panah, Garis, Pena, Stempel, & Gambar', async () => {
      const iconPng = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.png'));
      const imgDataUrl = `data:image/png;base64,${iconPng.toString('base64')}`;
      const editedPath = path.join(tmpDir, 'laporan-edited.pdf');

      const res = await editorEngine.applyCanvasEdits({
        filePath: samplePdf,
        edits: [
          { type: 'whiteout', pageIndex: 0, xNorm: 0.1, yNorm: 0.25, wNorm: 0.2, hNorm: 0.04, fillColor: '#ffffff' },
          { type: 'text', pageIndex: 0, xNorm: 0.1, yNorm: 0.32, text: 'Catatan Revisi Final\nBaris Kedua', fontFamily: 'helvetica', fontSize: 14, bold: true, color: '#dc2626', bgColor: '#ffffff' },
          { type: 'highlight', pageIndex: 0, xNorm: 0.08, yNorm: 0.07, wNorm: 0.55, hNorm: 0.035, color: '#facc15', opacity: 0.38 },
          { type: 'rect', pageIndex: 0, xNorm: 0.08, yNorm: 0.14, wNorm: 0.7, hNorm: 0.1, strokeColor: '#2563eb', strokeWidth: 2 },
          { type: 'ellipse', pageIndex: 0, xNorm: 0.65, yNorm: 0.4, wNorm: 0.18, hNorm: 0.1, strokeColor: '#059669', strokeWidth: 2 },
          { type: 'arrow', pageIndex: 0, x1Norm: 0.2, y1Norm: 0.5, x2Norm: 0.5, y2Norm: 0.45, strokeColor: '#dc2626', strokeWidth: 2.5 },
          { type: 'line', pageIndex: 0, x1Norm: 0.1, y1Norm: 0.6, x2Norm: 0.8, y2Norm: 0.6, strokeColor: '#0f172a', strokeWidth: 1.5 },
          { type: 'pen', pageIndex: 0, points: [{ xNorm: 0.15, yNorm: 0.65 }, { xNorm: 0.22, yNorm: 0.68 }, { xNorm: 0.3, yNorm: 0.64 }], strokeColor: '#1d4ed8', strokeWidth: 2.2 },
          { type: 'stamp', pageIndex: 0, xNorm: 0.62, yNorm: 0.72, wNorm: 0.26, hNorm: 0.07, label: 'DISETUJUI', color: '#059669', opacity: 0.85 },
          { type: 'image', pageIndex: 0, xNorm: 0.1, yNorm: 0.75, wNorm: 0.16, hNorm: 0.11, imageDataUrl: imgDataUrl },
        ],
        outputPath: editedPath,
      });

      assert.equal(res.ok, true);
      assert.equal(res.editCount, 10);
      assert.ok(res.previewDataUrl.startsWith('data:image/png;base64,'));
      const textAfter = await proEngine.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.match(textAfter.text, /Catatan Revisi Final/);
      assert.match(textAfter.text, /DISETUJUI/);
    });

    // 7. Find & Replace Text in PDF
    await test('7. Cari & Ganti Teks Otomatis di PDF (teks lama terhapus & teks baru tertanam)', async () => {
      const replacedPath = path.join(tmpDir, 'laporan-replaced.pdf');
      const res = await editorEngine.findAndReplaceText({
        filePath: samplePdf,
        findText: 'Tahun 2025',
        replaceText: 'Tahun 2026',
        outputPath: replacedPath,
      });
      assert.equal(res.ok, true);
      assert.equal(res.totalReplaced, 1);
      const after = await proEngine.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.doesNotMatch(after.text, /Tahun 2025/);
      assert.match(after.text, /Tahun 2026/);
    });

    console.log(`\nHasil: ${passed}/7 pengujian Konversi Office & Editor PDF lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
