const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const mammoth = require('mammoth');
const ExcelJS = require('exceljs');
const editorEngine = require('../src/main/pdf-editor-engine');
const fromOffice = require('../src/main/office-to-pdf-engine');
const optimize = require('../src/main/pdf-optimize-engine');
const toOffice = require('../src/main/pdf-to-office-engine');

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
      const res = await toOffice.pdfToWord({ filePath: samplePdf, mode: 'editable', outputPath: outDocx });
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(res.outputPath));
      const parsed = await mammoth.extractRawText({ path: res.outputPath });
      assert.match(parsed.value, /Laporan Penjualan Tahun 2025/);
      assert.match(parsed.value, /Laptop Pro/);
    });

    // 2. PDF -> Word (.docx) Layout-Preserved
    await test('2. Konversi PDF -> Word (.docx) Mode Tata Letak Presisi', async () => {
      const outDocx = path.join(tmpDir, 'laporan-layout.docx');
      const res = await toOffice.pdfToWord({ filePath: samplePdf, mode: 'layout', outputPath: outDocx });
      assert.equal(res.ok, true);
      assert.ok(res.outputSize > 5000);
    });

    // 3. PDF -> Excel (.xlsx)
    await test('3. Konversi PDF -> Excel (.xlsx) dengan deteksi baris, kolom, & angka otomatis', async () => {
      const outXlsx = path.join(tmpDir, 'laporan.xlsx');
      const res = await toOffice.pdfToExcel({ filePath: samplePdf, outputPath: outXlsx });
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
      const res = await toOffice.pdfToHtml({ filePath: samplePdf, outputPath: outHtml });
      assert.equal(res.ok, true);
      const html = fs.readFileSync(res.outputPath, 'utf8');
      assert.match(html, /<!DOCTYPE html>/i);
      assert.match(html, /Laptop Pro/);
    });

    // 5. Word (.docx) & Excel (.xlsx) -> HTML pipeline check
    await test('5. Parser Word (.docx) & Excel (.xlsx) siap cetak ke PDF', async () => {
      const docxRes = await fromOffice.buildHtmlFromOfficeFile(path.join(tmpDir, 'laporan.docx'));
      assert.match(docxRes.html, /Laporan Penjualan/);
      const xlsxRes = await fromOffice.buildHtmlFromOfficeFile(path.join(tmpDir, 'laporan.xlsx'));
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
      const textAfter = await optimize.extractText({ filePath: res.outputPath, includePageHeaders: false });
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
      const after = await optimize.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.doesNotMatch(after.text, /Tahun 2025/);
      assert.match(after.text, /Tahun 2026/);
    });

    // 8. Extract Editable Original Text Lines (with style & table-column splitting)
    let extractedLines = [];
    await test('8. Ekstraksi baris teks asli PDF + deteksi bold/ukuran font & pemisahan kolom tabel', async () => {
      const res = await editorEngine.extractEditableTextLines({ filePath: samplePdf, pageIndex: 0 });
      assert.equal(res.ok, true);
      assert.equal(res.isLikelyScanned, false);
      assert.ok(res.lines.length >= 6);
      extractedLines = res.lines;

      const heading = res.lines.find((l) => l.text.includes('Laporan Penjualan Tahun 2025'));
      assert.ok(heading, 'Heading harus terdeteksi');
      assert.equal(heading.bold, true);
      assert.equal(heading.fontSize, 20);

      const laptopCell = res.lines.find((l) => l.text === 'Laptop Pro');
      const totalCell = res.lines.find((l) => l.text === '180000');
      assert.ok(laptopCell, 'Kolom Laptop Pro harus terpisah rapi');
      assert.ok(totalCell, 'Kolom 180000 harus terpisah rapi');
    });

    // 9. Direct Inline Edit & Delete of Original PDF Text Lines
    await test('9. Edit & hapus langsung tulisan asli PDF (edit-text) tanpa merusak kolom/baris lain', async () => {
      const heading = extractedLines.find((l) => l.text.includes('Laporan Penjualan Tahun 2025'));
      const monitorCell = extractedLines.find((l) => l.text === 'Monitor 4K');
      assert.ok(heading && monitorCell);

      const directOut = path.join(tmpDir, 'laporan-direct-edit.pdf');
      const res = await editorEngine.applyCanvasEdits({
        filePath: samplePdf,
        edits: [
          {
            type: 'edit-text',
            sourceLineId: heading.id,
            pageIndex: 0,
            origXNorm: heading.xNorm,
            origYNorm: heading.yNorm,
            origWNorm: heading.wNorm,
            origHNorm: heading.hNorm,
            xNorm: heading.xNorm,
            yNorm: heading.yNorm,
            baselineYNorm: heading.baselineYNorm,
            text: 'Laporan Keuangan Q4 2026',
            fontFamily: heading.fontFamily,
            fontSize: heading.fontSize,
            bold: heading.bold,
            italic: heading.italic,
            color: heading.color,
          },
          {
            type: 'edit-text',
            sourceLineId: monitorCell.id,
            pageIndex: 0,
            origXNorm: monitorCell.xNorm,
            origYNorm: monitorCell.yNorm,
            origWNorm: monitorCell.wNorm,
            origHNorm: monitorCell.hNorm,
            xNorm: monitorCell.xNorm,
            yNorm: monitorCell.yNorm,
            baselineYNorm: monitorCell.baselineYNorm,
            text: '', // delete cell cleanly
          },
        ],
        outputPath: directOut,
      });

      assert.equal(res.ok, true);
      const after = await optimize.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.doesNotMatch(after.text, /Laporan Penjualan Tahun 2025/);
      assert.match(after.text, /Laporan Keuangan Q4 2026/);
      assert.doesNotMatch(after.text, /Monitor 4K/);
      assert.match(after.text, /Laptop Pro/);
      assert.match(after.text, /64000/); // adjacent column untouched!
    });

    // 10. Scanned / Image-Only PDF Detection
    await test('10. Deteksi otomatis PDF hasil scan/gambar (isLikelyScanned = true)', async () => {
      const imgDoc = new mupdf.PDFDocument();
      const iconPng = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.png'));
      const img = new mupdf.Image(iconPng);
      const imgRef = imgDoc.addImage(img);
      const resDict = imgDoc.newDictionary();
      const xDict = imgDoc.newDictionary();
      xDict.put('Im0', imgRef);
      resDict.put('XObject', xDict);
      imgDoc.insertPage(-1, imgDoc.addPage([0, 0, 595, 842], 0, resDict, 'q 400 0 0 400 90 220 cm /Im0 Do Q'));
      const buf = imgDoc.saveToBuffer('compress');
      const scanPdf = path.join(tmpDir, 'scan-only.pdf');
      fs.writeFileSync(scanPdf, Buffer.from(buf.asUint8Array()));
      buf.destroy();
      img.destroy();
      imgDoc.destroy();

      const scanRes = await editorEngine.extractEditableTextLines({ filePath: scanPdf, pageIndex: 0 });
      assert.equal(scanRes.ok, true);
      assert.equal(scanRes.isLikelyScanned, true);
      assert.equal(scanRes.lines.length, 0);
    });

    // 11. Full Windows TrueType Font Catalog & Auto-Matching
    await test('11. Katalog Font TrueType Sistem lengkap & auto-matching nama font PDF asli', async () => {
      const fonts = editorEngine.getAvailableFonts();
      assert.equal(fonts.ok, true);
      assert.ok(fonts.totalCount >= 10, `Minimal 10 font tersedia (terdeteksi ${fonts.totalCount})`);
      assert.equal(fonts.standard.length, 3);
      if (process.platform === 'win32') {
        const names = [...fonts.popular, ...fonts.system].map((f) => f.name);
        assert.ok(names.includes('Arial'), 'Arial harus terdeteksi di Windows');
        assert.ok(names.includes('Times New Roman'), 'Times New Roman harus terdeteksi di Windows');
      }
    });

    // 12. Real TrueType Multi-Font Edit + Subsetting Verification (Calibri, Times New Roman, Georgia, Consolas)
    await test('12. Edit teks asli PDF multi-font TrueType (Calibri/Times/Georgia/Consolas) + subsetting rapi', async () => {
      const fontCatalog = require('../src/main/font-catalog');
      const tryFaces = [
        { fam: 'Calibri', bold: true, italic: false, label: 'Judul Dokumen Calibri 2025', newText: 'Judul Dokumen Calibri 2026' },
        { fam: 'Times New Roman', bold: false, italic: false, label: 'Paragraf resmi Times New Roman lama.', newText: 'Paragraf resmi Times New Roman baru.' },
        { fam: 'Georgia', bold: false, italic: true, label: 'Kutipan miring Georgia asli', newText: 'Kutipan miring Georgia edit' },
        { fam: 'Consolas', bold: false, italic: false, label: 'INV-2025-001', newText: 'INV-2026-999' },
      ];

      const doc = new mupdf.PDFDocument();
      const fd = doc.newDictionary();
      const ops = [];
      const loadedFzs = [];
      let y = 760;

      try {
        tryFaces.forEach((item, idx) => {
          const desc = fontCatalog.resolveFontDescriptor(item.fam, item.bold, item.italic);
          const fz = desc.kind === 'truetype'
            ? new mupdf.Font(desc.postScript || desc.family, fs.readFileSync(desc.filePath), desc.subfontIndex || 0)
            : new mupdf.Font(desc.pdfFontName);
          loadedFzs.push(fz);
          const fObj = desc.kind === 'truetype' ? doc.addFont(fz) : doc.addSimpleFont(fz);
          fd.put(`F${idx}`, fObj);
          const operand = desc.kind === 'truetype'
            ? `<${Array.from(item.label).map((ch) => fz.encodeCharacter(ch).toString(16).padStart(4, '0')).join('')}>`
            : `(${item.label})`;
          ops.push(`BT /F${idx} 14 Tf 56 ${y} Td ${operand} Tj ET`);
          y -= 36;
        });

        const resDict = doc.newDictionary();
        resDict.put('Font', fd);
        doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, resDict, ops.join('\n')));
        try { doc.subsetFonts(); } catch {}
        const multiPdf = path.join(tmpDir, 'multi-truetype.pdf');
        const buf = doc.saveToBuffer('compress,garbage=4');
        fs.writeFileSync(multiPdf, Buffer.from(buf.asUint8Array()));
        buf.destroy();

        const extracted = await editorEngine.extractEditableTextLines({ filePath: multiPdf, pageIndex: 0 });
        assert.equal(extracted.ok, true);
        assert.equal(extracted.lines.length, 4);

        const edits = extracted.lines.map((line, i) => ({
          type: 'edit-text',
          sourceLineId: line.id,
          pageIndex: 0,
          origXNorm: line.xNorm,
          origYNorm: line.yNorm,
          origWNorm: line.wNorm,
          origHNorm: line.hNorm,
          xNorm: line.xNorm,
          yNorm: line.yNorm,
          baselineYNorm: line.baselineYNorm,
          origText: line.text,
          origWidthPt: line.origWidthPt,
          origMatchedFontFamily: line.fontFamily,
          text: tryFaces[i].newText,
          fontFamily: line.fontFamily,
          fontSize: line.fontSize,
          bold: line.bold,
          italic: line.italic,
          color: line.color,
        }));

        if (process.platform === 'win32') {
          assert.equal(extracted.lines[0].fontFamily, 'Calibri');
          assert.equal(extracted.lines[0].bold, true);
          assert.equal(extracted.lines[1].fontFamily, 'Times New Roman');
          assert.equal(extracted.lines[2].fontFamily, 'Georgia');
          assert.equal(extracted.lines[2].italic, true);
          assert.equal(extracted.lines[3].fontFamily, 'Consolas');
        }

        const outPdf = path.join(tmpDir, 'multi-truetype-edited.pdf');
        const saveRes = await editorEngine.applyCanvasEdits({ filePath: multiPdf, edits, outputPath: outPdf });
        assert.equal(saveRes.ok, true);
        // Subsetting keeps 4 TrueType fonts compact (< 450 KB instead of 4+ MB)
        assert.ok(saveRes.outputSize < 500 * 1024, `PDF subsetted harus ringkas (${saveRes.outputSize} bytes)`);

        const textAfter = await optimize.extractText({ filePath: outPdf, includePageHeaders: false });
        for (const item of tryFaces) {
          assert.doesNotMatch(textAfter.text, new RegExp(item.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
          assert.match(textAfter.text, new RegExp(item.newText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        }

        // 13. Verify Atomic In-Place Save (Ctrl+S overwrite onto same filePath)
        const inPlacePdf = path.join(tmpDir, 'inplace-save.pdf');
        fs.copyFileSync(outPdf, inPlacePdf);
        const extracted2 = await editorEngine.extractEditableTextLines({ filePath: inPlacePdf, pageIndex: 0 });
        const invLine = extracted2.lines.find((l) => l.text.includes('INV-2026-999'));
        assert.ok(invLine, 'Baris INV-2026-999 harus terbaca sebelum Simpan langsung');

        const inPlaceRes = await editorEngine.applyCanvasEdits({
          filePath: inPlacePdf,
          edits: [
            {
              type: 'edit-text',
              sourceLineId: invLine.id,
              pageIndex: 0,
              origXNorm: invLine.xNorm,
              origYNorm: invLine.yNorm,
              origWNorm: invLine.wNorm,
              origHNorm: invLine.hNorm,
              xNorm: invLine.xNorm,
              yNorm: invLine.yNorm,
              baselineYNorm: invLine.baselineYNorm,
              origText: invLine.text,
              origWidthPt: invLine.origWidthPt,
              origMatchedFontFamily: invLine.fontFamily,
              text: 'INV-2026-FINAL',
              fontFamily: invLine.fontFamily,
              fontSize: invLine.fontSize,
              bold: invLine.bold,
              italic: invLine.italic,
              color: invLine.color,
            },
          ],
          outputPath: inPlacePdf, // Same path = Save (Ctrl+S)!
        });
        assert.equal(inPlaceRes.ok, true);
        assert.equal(inPlaceRes.outputPath, inPlacePdf);
        const textInPlace = await optimize.extractText({ filePath: inPlacePdf, includePageHeaders: false });
        assert.doesNotMatch(textInPlace.text, /INV-2026-999/);
        assert.match(textInPlace.text, /INV-2026-FINAL/);
      } finally {
        loadedFzs.forEach((f) => { try { f.destroy(); } catch {} });
        doc.destroy();
      }
    });

    console.log(`\nHasil: ${passed}/12 pengujian Konversi Office & Editor PDF lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
