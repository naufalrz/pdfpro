const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');

const compare = require('../src/main/pdf-compare-engine');
const forms = require('../src/main/pdf-forms-engine');
const ocr = require('../src/main/pdf-ocr-engine');
const production = require('../src/main/pdf-production-engine');
const stamp = require('../src/main/pdf-stamp-engine');
const toOffice = require('../src/main/pdf-to-office-engine');
const review = require('../src/main/pdf-review-engine');
const digisign = require('../src/main/pdf-digital-sign-engine');
const editEngine = require('../src/main/pdf-editor-engine');

async function getMuPDF() {
  const mod = await import('mupdf');
  const lib = mod.default || mod;
  if (typeof lib.setLog === 'function') lib.setLog({ error() {}, warning() {} });
  return lib;
}

function createSamplePdf(mupdf, filePath, pagesSpec) {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  const fontBold = doc.addSimpleFont(new mupdf.Font('Helvetica-Bold'));
  for (const spec of pagesSpec) {
    const res = doc.newDictionary();
    const fDict = doc.newDictionary();
    fDict.put('F1', font);
    fDict.put('F2', fontBold);
    res.put('Font', fDict);
    const ops = [];
    // White background
    ops.push('q 1 1 1 rg 0 0 595 842 re f Q');
    if (spec.redBox) {
      ops.push('q 0.9 0.1 0.1 rg 60 650 180 80 re f Q');
    }
    let y = 760;
    for (const ln of spec.lines || []) {
      const fKey = ln.bold ? 'F2' : 'F1';
      const sz = ln.size || 14;
      const esc = String(ln.text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
      ops.push(`q 0.06 0.09 0.16 rg BT /${fKey} ${sz} Tf 60 ${y} Td (${esc}) Tj ET Q`);
      y -= sz + 12;
    }
    const pageObj = doc.addPage([0, 0, 595, 842], 0, res, ops.join('\n'));
    doc.insertPage(-1, pageObj);
  }
  const buf = doc.saveToBuffer('compress');
  fs.writeFileSync(filePath, Buffer.from(buf.asUint8Array()));
  buf.destroy();
  doc.destroy();
}

function createScannedImageOnlyPdf(mupdf, srcTextPdf, outScannedPdf) {
  const src = mupdf.Document.openDocument(fs.readFileSync(srcTextPdf), 'application/pdf').asPDF();
  const out = new mupdf.PDFDocument();
  for (let i = 0; i < src.countPages(); i++) {
    const p = src.loadPage(i);
    const b = p.getBounds();
    const w = b[2] - b[0];
    const h = b[3] - b[1];
    const pix = p.toPixmap(mupdf.Matrix.scale(2.5, 2.5), mupdf.ColorSpace.DeviceRGB, false, true);
    const pngBytes = Buffer.from(pix.asPNG());
    const img = new mupdf.Image(pngBytes);
    const imgRef = out.addImage(img);
    const res = out.newDictionary();
    const xDict = out.newDictionary();
    xDict.put('Im0', imgRef);
    res.put('XObject', xDict);
    out.insertPage(-1, out.addPage([0, 0, w, h], 0, res, `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`));
    img.destroy();
    pix.destroy();
    p.destroy();
  }
  const buf = out.saveToBuffer('compress');
  fs.writeFileSync(outScannedPdf, Buffer.from(buf.asUint8Array()));
  buf.destroy();
  out.destroy();
  src.destroy();
}

function extractAllText(mupdf, filePath) {
  const doc = mupdf.Document.openDocument(fs.readFileSync(filePath), 'application/pdf').asPDF();
  const texts = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const p = doc.loadPage(i);
    const st = p.toStructuredText('preserve-whitespace');
    texts.push(st.asText());
    st.destroy();
    p.destroy();
  }
  doc.destroy();
  return texts;
}

async function runTests() {
  const mupdf = await getMuPDF();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-v3-test-'));
  console.log('Running Acrobat Pro v3.0.0 backend unit tests in:', tmpDir);

  let passed = 0;
  const runCase = async (name, fn) => {
    try {
      await fn();
      passed++;
      console.log(`  PASS: ${name}`);
    } catch (err) {
      console.error(`  FAIL: ${name}`);
      console.error('   ', err && err.stack ? err.stack : err);
      throw err;
    }
  };

  try {
    const basePdf = path.join(tmpDir, 'base_2pages.pdf');
    createSamplePdf(mupdf, basePdf, [
      {
        redBox: true,
        lines: [
          { text: 'SURAT KONTRAK RESMI 2026', size: 22, bold: true },
          { text: 'PT Teknologi Nusantara Indonesia', size: 16 },
          { text: 'Nilai Kontrak: Rp 100.000.000', size: 14 },
        ],
      },
      {
        lines: [
          { text: 'LAMPIRAN DOKUMEN HALAMAN DUA', size: 18, bold: true },
          { text: 'Semua ketentuan berlaku sejak tanggal ditandatangani.', size: 13 },
        ],
      },
    ]);

    const v2Pdf = path.join(tmpDir, 'base_v2.pdf');
    createSamplePdf(mupdf, v2Pdf, [
      {
        redBox: true,
        lines: [
          { text: 'SURAT KONTRAK RESMI 2026', size: 22, bold: true },
          { text: 'PT Teknologi Nusantara Indonesia', size: 16 },
          { text: 'Nilai Kontrak: Rp 150.000.000', size: 14 },
          { text: 'Tambahan Klausul Garansi Resmi', size: 14 },
        ],
      },
      {
        lines: [
          { text: 'LAMPIRAN DOKUMEN HALAMAN DUA', size: 18, bold: true },
          { text: 'Semua ketentuan berlaku sejak tanggal ditandatangani.', size: 13 },
        ],
      },
    ]);

    // 1. Offline OCR on pure scanned image-only PDF
    await runCase('1. Offline OCR turns scanned image PDF into searchable & editable PDF', async () => {
      const scanSource = path.join(tmpDir, 'scan_src.pdf');
      createSamplePdf(mupdf, scanSource, [
        {
          lines: [
            { text: 'SURAT RESMI INDONESIA 2026', size: 24, bold: true },
            { text: 'DOKUMEN HASIL SCANNING OFFLINE', size: 18 },
          ],
        },
      ]);
      const scannedPdf = path.join(tmpDir, 'scanned_image_only.pdf');
      createScannedImageOnlyPdf(mupdf, scanSource, scannedPdf);

      const beforeTxt = extractAllText(mupdf, scannedPdf).join('').trim();
      assert.equal(beforeTxt.length, 0, 'Pre-OCR scanned PDF must have 0 text layer');

      let lastPct = 0;
      const ocrOut = path.join(tmpDir, 'scanned_ocr.pdf');
      const res = await ocr.runOcrPdf(
        { filePath: scannedPdf, language: 'ind+eng', dpi: 200, outputPath: ocrOut },
        (p) => { lastPct = p.percent; }
      );
      assert.equal(res.ok, true, res.error || 'OCR should succeed');
      assert.equal(lastPct, 100, 'Progress should reach 100%');
      assert.ok(res.totalWords >= 4, `Expected >= 4 OCR words, got ${res.totalWords}`);

      const afterTxt = extractAllText(mupdf, ocrOut).join(' ').toUpperCase();
      assert.ok(afterTxt.includes('SURAT') && afterTxt.includes('INDONESIA') && afterTxt.includes('2026'),
        `OCR invisible text layer missing expected words: "${afterTxt}"`);

      const editable = await editEngine.extractEditableTextLines({ filePath: ocrOut, pageIndex: 0 });
      assert.equal(editable.ok, true);
      assert.ok(editable.lines.length >= 2, `Expected >=2 editable lines after OCR, got ${editable.lines.length}`);
    });

    // 2. Interactive AcroForm: create, inspect, fill, and flatten
    let formFilledPdf = path.join(tmpDir, 'form_filled.pdf');
    await runCase('2. AcroForm: create Text/Checkbox/Dropdown, inspect, fill, and flatten', async () => {
      const formCreatedPdf = path.join(tmpDir, 'form_created.pdf');
      const createRes = await forms.fillAndCreateFormFields({
        filePath: basePdf,
        newFields: [
          { pageIndex: 0, kind: 'text', name: 'NamaLengkap', value: 'Awal', xNorm: 0.1, yNorm: 0.45, wNorm: 0.4, hNorm: 0.04 },
          { pageIndex: 0, kind: 'checkbox', name: 'SetujuSyarat', value: false, xNorm: 0.1, yNorm: 0.52, wNorm: 0.035, hNorm: 0.028 },
          { pageIndex: 0, kind: 'dropdown', name: 'Divisi', value: 'Keuangan', options: ['Keuangan', 'Legal', 'Teknologi'], xNorm: 0.1, yNorm: 0.58, wNorm: 0.35, hNorm: 0.04 },
        ],
        flatten: false,
        outputPath: formCreatedPdf,
      });
      assert.equal(createRes.ok, true, createRes.error);
      assert.equal(createRes.createdCount, 3);

      const insp1 = await forms.inspectFormFields({ filePath: formCreatedPdf });
      assert.equal(insp1.ok, true, insp1.error);
      assert.equal(insp1.fieldCount, 3, `Expected 3 fields, got ${insp1.fieldCount}`);
      const fText = insp1.fields.find((f) => f.name === 'NamaLengkap');
      const fChk = insp1.fields.find((f) => f.name === 'SetujuSyarat');
      const fDrop = insp1.fields.find((f) => f.name === 'Divisi');
      assert.ok(fText && fText.kind === 'text');
      assert.ok(fChk && fChk.kind === 'checkbox' && fChk.value === false);
      assert.ok(fDrop && fDrop.kind === 'dropdown' && fDrop.options.includes('Teknologi'));

      // Fill values
      const fillRes = await forms.fillAndCreateFormFields({
        filePath: formCreatedPdf,
        updates: [
          { pageIndex: fText.pageIndex, widgetIndex: fText.widgetIndex, kind: 'text', value: 'Naufal Ramadhan' },
          { pageIndex: fChk.pageIndex, widgetIndex: fChk.widgetIndex, kind: 'checkbox', value: true },
          { pageIndex: fDrop.pageIndex, widgetIndex: fDrop.widgetIndex, kind: 'dropdown', value: 'Teknologi' },
        ],
        flatten: false,
        outputPath: formFilledPdf,
      });
      assert.equal(fillRes.ok, true, fillRes.error);
      assert.equal(fillRes.updatedCount, 3);

      const insp2 = await forms.inspectFormFields({ filePath: formFilledPdf });
      assert.equal(insp2.fields.find((f) => f.name === 'NamaLengkap').value, 'Naufal Ramadhan');
      assert.equal(insp2.fields.find((f) => f.name === 'SetujuSyarat').value, true);
      assert.equal(insp2.fields.find((f) => f.name === 'Divisi').value, 'Teknologi');

      // Flatten
      const flatOut = path.join(tmpDir, 'form_flattened.pdf');
      const flatRes = await forms.fillAndCreateFormFields({
        filePath: formFilledPdf,
        flatten: true,
        outputPath: flatOut,
      });
      assert.equal(flatRes.ok, true, flatRes.error);
      const insp3 = await forms.inspectFormFields({ filePath: flatOut });
      assert.equal(insp3.fieldCount, 0, 'Flattened form should have 0 interactive widgets');
      const flatText = extractAllText(mupdf, flatOut).join(' ');
      assert.ok(flatText.includes('Naufal Ramadhan'), `Baked text missing: ${flatText}`);
    });

    // 3. Compare 2 PDFs
    await runCase('3. Compare 2 PDFs detects text & visual diffs + exports HTML report', async () => {
      const reportHtml = path.join(tmpDir, 'compare_report.html');
      const res = await compare.comparePdfs({
        filePathA: basePdf,
        filePathB: v2Pdf,
        exportReportPath: reportHtml,
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.identical, false);
      assert.ok(res.totalAdded >= 2, `Expected >=2 added lines, got ${res.totalAdded}`);
      assert.ok(res.totalRemoved >= 1, `Expected >=1 removed line, got ${res.totalRemoved}`);
      assert.equal(res.visualChangedPages, 1);
      assert.ok(res.pages[0].visualDiffPercent > 0);
      assert.ok(res.pages[0].diffDataUrl.startsWith('data:image/png;base64,'));
      assert.equal(res.pages[1].hasChanges, false);
      assert.ok(fs.existsSync(reportHtml));
      const htmlStr = fs.readFileSync(reportHtml, 'utf8');
      assert.ok(htmlStr.includes('base_2pages.pdf') && htmlStr.includes('base_v2.pdf'));

      // Identical self-compare
      const sameRes = await compare.comparePdfs({ filePathA: basePdf, filePathB: basePdf });
      assert.equal(sameRes.ok, true);
      assert.equal(sameRes.identical, true);
      assert.equal(sameRes.visualChangedPages, 0);
    });

    // 4. Crop Pages
    await runCase('4. Crop Pages shrinks CropBox/MediaBox accurately (all & odd scope)', async () => {
      const croppedAll = path.join(tmpDir, 'cropped_all.pdf');
      const res = await stamp.cropPdfPages({
        filePath: basePdf,
        cropNorm: { left: 0.1, top: 0.1, right: 0.9, bottom: 0.9 },
        pageScope: 'all',
        outputPath: croppedAll,
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.croppedPages, 2);

      const d = mupdf.Document.openDocument(fs.readFileSync(croppedAll), 'application/pdf').asPDF();
      const b0 = d.loadPage(0).getBounds();
      assert.ok(Math.abs((b0[2] - b0[0]) - 595 * 0.8) < 2, `Expected width ~476, got ${b0[2] - b0[0]}`);
      assert.ok(Math.abs((b0[3] - b0[1]) - 842 * 0.8) < 2, `Expected height ~673.6, got ${b0[3] - b0[1]}`);
      d.destroy();

      // Odd pages only
      const croppedOdd = path.join(tmpDir, 'cropped_odd.pdf');
      const resOdd = await stamp.cropPdfPages({
        filePath: basePdf,
        cropNorm: { left: 0.2, top: 0.2, right: 0.8, bottom: 0.8 },
        pageScope: 'odd',
        outputPath: croppedOdd,
      });
      assert.equal(resOdd.ok, true);
      assert.equal(resOdd.croppedPages, 1);
      const dOdd = mupdf.Document.openDocument(fs.readFileSync(croppedOdd), 'application/pdf').asPDF();
      const p1b = dOdd.loadPage(0).getBounds();
      const p2b = dOdd.loadPage(1).getBounds();
      assert.ok((p1b[2] - p1b[0]) < 400);
      assert.ok(Math.abs((p2b[2] - p2b[0]) - 595) < 2);
      dOdd.destroy();
    });

    // 5. Header & Footer 6-zone
    await runCase('5. Header & Footer 6-zone expands tokens with TrueType font + preview', async () => {
      const prev = await stamp.applyHeaderFooter({
        filePath: basePdf,
        header: { left: 'RAHASIA', center: '{filename}', right: '{date}' },
        footer: { left: 'PDF Studio Pro', right: 'Hal {page} / {total}' },
        fontFamily: 'Arial',
        previewOnly: true,
      });
      assert.equal(prev.ok, true, prev.error);
      assert.ok(prev.previewDataUrl.startsWith('data:image/png;base64,'));

      const hfOut = path.join(tmpDir, 'with_hf.pdf');
      const res = await stamp.applyHeaderFooter({
        filePath: basePdf,
        header: { left: 'RAHASIA', center: '{filename}', right: '{date}' },
        footer: { left: 'PDF Studio Pro', right: 'Hal {page} / {total}' },
        fontFamily: 'Arial',
        outputPath: hfOut,
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.pagesModified, 2);
      const texts = extractAllText(mupdf, hfOut);
      assert.ok(texts[0].includes('RAHASIA') && texts[0].includes('Hal 1 / 2') && texts[0].includes('base_2pages'));
      assert.ok(texts[1].includes('Hal 2 / 2'));
    });

    // 6. Sticky Notes & Comments + Flatten PDF
    await runCase('6. Sticky Notes add/list/edit/delete/export + Flatten PDF', async () => {
      const commentedPdf = path.join(tmpDir, 'commented.pdf');
      const addRes = await review.saveComments({
        filePath: formFilledPdf,
        additions: [
          { pageIndex: 0, xNorm: 0.2, yNorm: 0.2, author: 'Naufal', subject: 'Revisi Harga', contents: 'Mohon cek angka kontrak', color: '#f59e0b' },
          { pageIndex: 1, xNorm: 0.3, yNorm: 0.3, author: 'Budi', subject: 'Lampiran', contents: 'Sudah sesuai', color: '#10b981' },
        ],
        outputPath: commentedPdf,
      });
      assert.equal(addRes.ok, true, addRes.error);
      assert.equal(addRes.addedCount, 2);

      const list1 = await review.listComments({ filePath: commentedPdf });
      assert.equal(list1.ok, true);
      assert.equal(list1.comments.length, 2);
      assert.equal(list1.comments[0].author, 'Naufal');

      // Edit first, delete second
      const editedCommentsPdf = path.join(tmpDir, 'commented_edited.pdf');
      const updRes = await review.saveComments({
        filePath: commentedPdf,
        updates: [{ pageIndex: list1.comments[0].pageIndex, annotIndex: list1.comments[0].annotIndex, contents: 'Harga sudah disetujui!' }],
        deletions: [{ pageIndex: list1.comments[1].pageIndex, annotIndex: list1.comments[1].annotIndex }],
        outputPath: editedCommentsPdf,
      });
      assert.equal(updRes.ok, true, updRes.error);

      const list2 = await review.listComments({ filePath: editedCommentsPdf });
      assert.equal(list2.comments.length, 1);
      assert.equal(list2.comments[0].contents, 'Harga sudah disetujui!');

      // Export TXT & HTML summaries
      const txtPath = path.join(tmpDir, 'comments.txt');
      const htmlPath = path.join(tmpDir, 'comments.html');
      const expTxt = await review.exportCommentsSummary({ filePath: editedCommentsPdf, outputPath: txtPath });
      const expHtml = await review.exportCommentsSummary({ filePath: editedCommentsPdf, outputPath: htmlPath });
      assert.equal(expTxt.ok, true);
      assert.equal(expHtml.ok, true);
      assert.ok(fs.readFileSync(txtPath, 'utf8').includes('Harga sudah disetujui!'));
      assert.ok(fs.readFileSync(htmlPath, 'utf8').includes('Harga sudah disetujui!'));

      // Flatten PDF (has BOTH widgets AND sticky note annot)
      const flatAllPdf = path.join(tmpDir, 'flattened_all.pdf');
      const flatRes = await forms.flattenPdf({
        filePath: commentedPdf,
        flattenAnnots: true,
        flattenForms: true,
        outputPath: flatAllPdf,
      });
      assert.equal(flatRes.ok, true, flatRes.error);
      assert.ok(flatRes.beforeAnnots >= 2 && flatRes.beforeWidgets >= 3);
      assert.equal(flatRes.afterAnnots, 0);
      assert.equal(flatRes.afterWidgets, 0);
    });

    // 7. PDF -> PowerPoint (.pptx)
    await runCase('7. PDF -> PowerPoint (.pptx) works in both editable and layout modes', async () => {
      const pptxEdit = path.join(tmpDir, 'slides_editable.pptx');
      const resE = await toOffice.pdfToPptx({ filePath: basePdf, mode: 'editable', outputPath: pptxEdit });
      assert.equal(resE.ok, true, resE.error);
      assert.equal(resE.slideCount, 2);
      const zipE = await JSZip.loadAsync(fs.readFileSync(pptxEdit));
      const slide1Xml = await zipE.file('ppt/slides/slide1.xml').async('string');
      const slide2Xml = await zipE.file('ppt/slides/slide2.xml').async('string');
      assert.ok(slide1Xml.includes('SURAT KONTRAK RESMI 2026'), 'Editable PPTX slide 1 missing text');
      assert.ok(slide2Xml.includes('LAMPIRAN DOKUMEN'), 'Editable PPTX slide 2 missing text');

      const pptxLayout = path.join(tmpDir, 'slides_layout.pptx');
      const resL = await toOffice.pdfToPptx({ filePath: basePdf, mode: 'layout', outputPath: pptxLayout });
      assert.equal(resL.ok, true, resL.error);
      assert.equal(resL.slideCount, 2);
      const zipL = await JSZip.loadAsync(fs.readFileSync(pptxLayout));
      assert.ok(zipL.file('ppt/slides/slide1.xml'));
      assert.ok(Object.keys(zipL.files).some((f) => f.startsWith('ppt/media/')));
    });

    // 8. Bookmarks (Outlines) & Hyperlinks
    await runCase('8. Bookmarks (Outlines) & clickable Hyperlinks save & reload cleanly', async () => {
      const bmPdf = path.join(tmpDir, 'bookmarks_links.pdf');
      const saveRes = await review.saveBookmarksAndLinks({
        filePath: basePdf,
        bookmarks: [
          { title: 'Bab 1 - Kontrak Utama', pageNumber: 1 },
          { title: 'Bab 2 - Lampiran', pageNumber: 2 },
        ],
        newLinks: [
          { pageIndex: 0, kind: 'url', url: 'https://github.com/naufalrz/pdfpro', label: 'Kunjungi Situs', xNorm: 0.1, yNorm: 0.65, wNorm: 0.3, hNorm: 0.04 },
          { pageIndex: 0, kind: 'page', targetPage: 2, label: 'Ke Lampiran Hal 2', xNorm: 0.5, yNorm: 0.65, wNorm: 0.3, hNorm: 0.04 },
        ],
        outputPath: bmPdf,
      });
      assert.equal(saveRes.ok, true, saveRes.error);
      assert.equal(saveRes.bookmarkCount, 2);
      assert.equal(saveRes.linksAdded, 2);

      const loaded = await review.getBookmarksAndLinks({ filePath: bmPdf });
      assert.equal(loaded.ok, true, loaded.error);
      assert.equal(loaded.bookmarks.length, 2);
      assert.equal(loaded.bookmarks[0].title, 'Bab 1 - Kontrak Utama');
      assert.equal(loaded.bookmarks[1].pageNumber, 2);
      assert.equal(loaded.links.length, 2);
      assert.ok(loaded.links.some((l) => l.kind === 'url' && l.uri.includes('github.com')));
      assert.ok(loaded.links.some((l) => l.kind === 'page'));
    });

    // 9. Measure Tool Stamping
    await runCase('9. Measure Tool stamps distance & area vector callouts onto PDF', async () => {
      const msrOut = path.join(tmpDir, 'measured.pdf');
      const res = await review.stampMeasurements({
        filePath: basePdf,
        measurements: [
          { pageIndex: 0, mode: 'distance', color: '#dc2626', label: '12.50 cm', points: [{ xNorm: 0.1, yNorm: 0.4 }, { xNorm: 0.6, yNorm: 0.4 }] },
          { pageIndex: 0, mode: 'area', color: '#2563eb', label: '45.20 cm2', points: [{ xNorm: 0.2, yNorm: 0.5 }, { xNorm: 0.5, yNorm: 0.5 }, { xNorm: 0.5, yNorm: 0.7 }, { xNorm: 0.2, yNorm: 0.7 }] },
        ],
        outputPath: msrOut,
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.count, 2);
      const txt = extractAllText(mupdf, msrOut)[0];
      assert.ok(txt.includes('12.50 cm') && txt.includes('45.20 cm2'), `Measurement labels missing: ${txt}`);
    });

    // 10. Bates Numbering (ZIP & Folder)
    await runCase('10. Bates Numbering numbers multiple PDFs sequentially + bates_index.csv', async () => {
      const docB = path.join(tmpDir, 'bates_doc2.pdf');
      createSamplePdf(mupdf, docB, [{ lines: [{ text: 'BERKAS BUKTI KEDUA', size: 16 }] }]);

      const zipOut = path.join(tmpDir, 'bates_bundle.zip');
      const res = await stamp.applyBatesNumbering({
        filePaths: [basePdf, docB],
        prefix: 'LEGAL-',
        suffix: '-ID',
        startNumber: 1,
        digits: 6,
        position: 'bottom-right',
        outputMode: 'zip',
        zipPath: zipOut,
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.totalPagesNumbered, 3);
      assert.equal(res.firstBates, 'LEGAL-000001-ID');
      assert.equal(res.lastBates, 'LEGAL-000003-ID');

      const z = await JSZip.loadAsync(fs.readFileSync(zipOut));
      const csv = await z.file('bates_index.csv').async('string');
      assert.ok(csv.includes('LEGAL-000001-ID') && csv.includes('LEGAL-000003-ID'));

      const doc2Bytes = await z.file('bates_doc2_bates.pdf').async('nodebuffer');
      const doc2Tmp = path.join(tmpDir, 'bates_doc2_check.pdf');
      fs.writeFileSync(doc2Tmp, doc2Bytes);
      const txt2 = extractAllText(mupdf, doc2Tmp)[0];
      assert.ok(txt2.includes('LEGAL-000003-ID'), `Expected LEGAL-000003-ID in doc 2, got ${txt2}`);

      // Also folder mode
      const batesDir = path.join(tmpDir, 'bates_folder');
      const resDir = await stamp.applyBatesNumbering({
        filePaths: [basePdf],
        prefix: 'CASE-',
        startNumber: 10,
        digits: 4,
        outputMode: 'folder',
        outputDir: batesDir,
      });
      assert.equal(resDir.ok, true, resDir.error);
      assert.ok(fs.existsSync(path.join(batesDir, 'bates_index.csv')));
    });

    // 11. Preflight Audit, Grayscale/CMYK Color Space (with pixel color polarity check!), & PDF/A
    await runCase('11. Preflight, Grayscale/CMYK (non-inverted color check!) & PDF/A Archive', async () => {
      const pre1 = await production.runPreflightAudit({ filePath: basePdf });
      assert.equal(pre1.ok, true, pre1.error);
      assert.equal(pre1.checks.length, 6);
      assert.equal(pre1.hasOutputIntent, false);

      // Grayscale
      const grayPdf = path.join(tmpDir, 'out_gray.pdf');
      const gRes = await production.convertColorSpace({ filePath: basePdf, mode: 'grayscale', dpi: 150, outputPath: grayPdf });
      assert.equal(gRes.ok, true, gRes.error);
      const preGray = await production.runPreflightAudit({ filePath: grayPdf });
      assert.ok(preGray.colorSpaces.includes('DeviceGray'), `Expected DeviceGray, got ${preGray.colorSpaces}`);

      // CMYK + verify colors are NOT inverted!
      const cmykPdf = path.join(tmpDir, 'out_cmyk.pdf');
      const cRes = await production.convertColorSpace({ filePath: basePdf, mode: 'cmyk', dpi: 150, outputPath: cmykPdf });
      assert.equal(cRes.ok, true, cRes.error);
      const preCmyk = await production.runPreflightAudit({ filePath: cmykPdf });
      assert.ok(preCmyk.colorSpaces.includes('DeviceCMYK'), `Expected DeviceCMYK, got ${preCmyk.colorSpaces}`);

      // Render CMYK PDF back to RGB and inspect background (should be WHITE!) & red box (should be RED!)
      const cDoc = mupdf.Document.openDocument(fs.readFileSync(cmykPdf), 'application/pdf').asPDF();
      const cPage = cDoc.loadPage(0);
      const cPix = cPage.toPixmap(mupdf.Matrix.scale(1, 1), mupdf.ColorSpace.DeviceRGB, false, true);
      const cPixels = cPix.getPixels();
      const cw = cPix.getWidth();
      // White corner (x=10, y=10)
      const wIdx = (10 * cw + 10) * 3;
      const wR = cPixels[wIdx], wG = cPixels[wIdx + 1], wB = cPixels[wIdx + 2];
      // Red box in PDF y=650..730 => top-down y = 842-730=112 .. 842-650=192 => sample (x=120, y=150)
      const rIdx = (150 * cw + 120) * 3;
      const rR = cPixels[rIdx], rG = cPixels[rIdx + 1], rB = cPixels[rIdx + 2];
      cPix.destroy();
      cPage.destroy();
      cDoc.destroy();
      assert.ok(wR > 230 && wG > 230 && wB > 230, `CMYK white background INVERTED! Got RGB(${wR},${wG},${wB})`);
      assert.ok(rR > 160 && rG < 100 && rB < 100, `CMYK red box colors WRONG! Got RGB(${rR},${rG},${rB})`);

      // PDF/A-2b Archive
      const pdfaOut = path.join(tmpDir, 'archive_pdfa2b.pdf');
      const aRes = await production.convertToPdfA({ filePath: formFilledPdf, conformance: '2b', outputPath: pdfaOut });
      assert.equal(aRes.ok, true, aRes.error);
      assert.equal(aRes.standard, 'PDF/A-2b');
      const preA = await production.runPreflightAudit({ filePath: pdfaOut });
      assert.equal(preA.hasOutputIntent, true, 'PDF/A must have OutputIntent');
      assert.equal(preA.hasMetadataStream, true, 'PDF/A must have XMP Metadata');
      assert.equal(preA.hasJavaScript, false);
      assert.equal(preA.totalWidgets, 0, 'PDF/A must bake all form widgets');
      assert.equal(preA.isEncrypted, false);
    });

    // 12. Digital Certificate (.p12) Generation, PDF PKCS#7 Signing & Tamper Verification!
    await runCase('12. Digital Signature (.p12): generate, sign, verify intact, and catch 1-byte tampering', async () => {
      const p12Path = path.join(tmpDir, 'naufal_id.p12');
      const genRes = await digisign.generateSelfSignedP12({
        commonName: 'Naufal Ramadhan',
        organization: 'PT Teknologi Nusantara',
        organizationalUnit: 'Direksi',
        country: 'ID',
        email: 'naufal@example.id',
        validityDays: 730,
        password: 'CertPassword123',
        outputPath: p12Path,
      });
      assert.equal(genRes.ok, true, genRes.error);
      assert.equal(genRes.certInfo.subjectCN, 'Naufal Ramadhan');
      assert.equal(genRes.certInfo.organization, 'PT Teknologi Nusantara');

      // Wrong password rejected
      const badInspect = await digisign.inspectCertificate({ certPath: p12Path, password: 'WrongPassword' });
      assert.equal(badInspect.ok, false);

      // Sign PDF with visible seal
      const signedPdf = path.join(tmpDir, 'signed_official.pdf');
      const signRes = await digisign.signPdfWithCertificate({
        filePath: basePdf,
        certPath: p12Path,
        certPassword: 'CertPassword123',
        reason: 'Disetujui Direktur Utama',
        location: 'Jakarta',
        visibleSeal: { enabled: true, pageIndex: 0, xNorm: 0.55, yNorm: 0.78, wNorm: 0.38, hNorm: 0.1 },
        outputPath: signedPdf,
      });
      assert.equal(signRes.ok, true, signRes.error);
      assert.equal(signRes.verification.ok, true);
      assert.equal(signRes.verification.hasSignatures, true);
      assert.equal(signRes.verification.allIntact, true, JSON.stringify(signRes.verification.signatures));
      assert.equal(signRes.verification.signatures[0].coversWholeDocument, true);
      assert.equal(signRes.verification.signatures[0].certSubjectCN, 'Naufal Ramadhan');

      // Re-open with MuPDF cleanly & verify visible seal text rendered
      const reopened = mupdf.Document.openDocument(fs.readFileSync(signedPdf), 'application/pdf').asPDF();
      assert.equal(reopened.countPages(), 2);
      const p0 = reopened.loadPage(0);
      // Stempel digambar di kolom tanda tangan, bukan ditulis ke isi halaman, supaya isi dokumen aslinya tidak berubah.
      const signedText = p0.toDisplayList(true).toStructuredText('preserve-whitespace').asText();
      const pix = p0.toPixmap(mupdf.Matrix.scale(1, 1), mupdf.ColorSpace.DeviceRGB, false, true);
      assert.ok(pix.asPNG().length > 1000);
      pix.destroy();
      p0.destroy();
      reopened.destroy();

      assert.ok(signedText.includes('DITANDATANGANI SECARA DIGITAL') && signedText.includes('Naufal Ramadhan'),
        `Visible digital seal missing: ${signedText}`);

      // Tamper 1 byte in signed PDF and assert cryptographic verification catches it!
      const tamperedPdf = path.join(tmpDir, 'signed_tampered.pdf');
      const rawSigned = Buffer.from(fs.readFileSync(signedPdf));
      const idxHit = rawSigned.indexOf(Buffer.from('Jakarta', 'latin1'));
      assert.ok(idxHit > 0, 'Expected location string in signed PDF');
      rawSigned[idxHit] = 'X'.charCodeAt(0); // flip 1 byte!
      fs.writeFileSync(tamperedPdf, rawSigned);

      const verTampered = await digisign.verifyDigitalSignatures({ filePath: tamperedPdf });
      assert.equal(verTampered.ok, true);
      assert.equal(verTampered.hasSignatures, true);
      assert.equal(verTampered.allIntact, false, 'Tampered PDF MUST fail cryptographic integrity check!');
      assert.equal(verTampered.signatures[0].intact, false);
    });

    console.log(`\nALL ${passed} ACROBAT PRO v3.0.0 BACKEND TESTS PASSED!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('Acrobat Pro v3.0.0 test suite failed:', err?.message || err);
  process.exit(1);
});
