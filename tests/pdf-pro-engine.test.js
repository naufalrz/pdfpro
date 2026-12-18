const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const baseEngine = require('../src/main/pdf-engine');
const optimize = require('../src/main/pdf-optimize-engine');
const pages = require('../src/main/pdf-pages-engine');
const security = require('../src/main/pdf-security-engine');
const stamp = require('../src/main/pdf-stamp-engine');

async function makePdf(mupdf, pagesText, meta = {}) {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Helvetica');
  const fObj = doc.addSimpleFont(font);
  const res = doc.newDictionary();
  const fd = doc.newDictionary();
  fd.put('F1', fObj);
  res.put('Font', fd);

  for (const txt of pagesText) {
    const lines = String(txt).split('\n');
    const ops = ['BT', '/F1 13 Tf', '56 760 Td'];
    lines.forEach((line, idx) => {
      const safe = line.replace(/[()\\]/g, '');
      if (idx > 0) ops.push('0 -22 Td');
      ops.push(`(${safe}) Tj`);
    });
    ops.push('ET');
    const page = doc.addPage([0, 0, 595, 842], 0, res, ops.join(' '));
    doc.insertPage(-1, page);
  }
  if (meta.title) doc.setMetaData('info:Title', meta.title);
  if (meta.author) doc.setMetaData('info:Author', meta.author);
  if (meta.keywords) doc.setMetaData('info:Keywords', meta.keywords);

  const buf = doc.saveToBuffer('compress');
  const out = Buffer.from(buf.asUint8Array());
  buf.destroy();
  doc.destroy();
  return out;
}

async function runProTests() {
  const mupdfMod = await import('mupdf');
  const mupdf = mupdfMod.default || mupdfMod;
  mupdf.setLog({ error() {}, warning() {} });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-pro-test-'));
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

  console.log('\nMenjalankan pengujian 12 modul PDF Studio Pro...\n');

  try {
    const docAPath = path.join(tmpDir, 'dokumen-A.pdf');
    const docBPath = path.join(tmpDir, 'dokumen-B.pdf');
    const sensitivePath = path.join(tmpDir, 'dokumen-sensitif.pdf');

    fs.writeFileSync(
      docAPath,
      await makePdf(mupdf, ['Dokumen A Halaman 1', 'Dokumen A Halaman 2', 'Dokumen A Halaman 3'], {
        title: 'Laporan Tahunan',
        author: 'Tim Keuangan',
        keywords: 'finance, 2026',
      })
    );
    fs.writeFileSync(docBPath, await makePdf(mupdf, ['Dokumen B Halaman 1', 'Dokumen B Halaman 2']));
    fs.writeFileSync(
      sensitivePath,
      await makePdf(mupdf, [
        'Nama: Budi Santoso\nNIK: 3174012345678901\nEmail: budi.rahasia@contoh.co.id',
        'Nomor HP: 081234567890\nStatus: Rahasia Perusahaan',
      ])
    );

    // 1. Protect / Encrypt PDF
    await test('1. Proteksi & Enkripsi PDF (AES-256 + izin print saja, blokir copy/edit)', async () => {
      const outPath = path.join(tmpDir, 'terkunci.pdf');
      const res = await security.protectPdf({
        filePath: docAPath,
        userPassword: 'buka123',
        ownerPassword: 'owner123',
        encryption: 'aes-256',
        permissions: { print: true, copy: false, edit: false, annotate: false },
        outputPath: outPath,
      });
      assert.equal(res.ok, true);
      const check = await baseEngine.verifyPdf(res.outputPath);
      assert.equal(check.needsUserPassword, true);
      assert.match(check.encryptionMethod, /AES-256/i);

      const authCheck = await baseEngine.verifyPdf(res.outputPath, 'buka123');
      assert.equal(authCheck.authenticatedWithTestPassword, true);
      assert.equal(authCheck.permissions.print, true);
      assert.equal(authCheck.permissions.copy, false);
      assert.equal(authCheck.permissions.edit, false);
    });

    // 2. Merge PDF with custom page ranges
    await test('2. Gabung PDF (Merge) dengan urutan & rentang halaman parsial', async () => {
      const mergedPath = path.join(tmpDir, 'gabungan.pdf');
      const res = await pages.mergePdfs({
        items: [
          { filePath: docAPath, pageRange: '1, 3' },
          { filePath: docBPath, pageRange: '1-2' },
        ],
        outputPath: mergedPath,
      });
      assert.equal(res.ok, true);
      assert.equal(res.totalPages, 4);
      const info = await baseEngine.inspectPdf(res.outputPath);
      assert.equal(info.pageCount, 4);
    });

    // 3. Split PDF (every N -> folder, ranges -> ZIP, extract -> single PDF)
    await test('3. Pisah & Ekstrak Halaman (Every N, Rentang ke ZIP, dan Ekstrak)', async () => {
      const splitDir = path.join(tmpDir, 'split-out');
      const rEvery = await pages.splitPdf({
        filePath: docAPath,
        mode: 'every',
        everyN: 1,
        outputMode: 'folder',
        outputDir: splitDir,
      });
      assert.equal(rEvery.ok, true);
      assert.equal(rEvery.fileCount, 3);

      const zipOut = path.join(tmpDir, 'split-ranges.zip');
      const rRanges = await pages.splitPdf({
        filePath: docAPath,
        mode: 'ranges',
        rangeText: '1-2; 3',
        outputMode: 'zip',
        zipPath: zipOut,
      });
      assert.equal(rRanges.ok, true);
      assert.equal(rRanges.fileCount, 2);
      const loadedZip = await JSZip.loadAsync(fs.readFileSync(zipOut));
      assert.equal(Object.keys(loadedZip.files).length, 2);

      const extDir = path.join(tmpDir, 'extract-out');
      const rExt = await pages.splitPdf({
        filePath: docAPath,
        mode: 'extract',
        rangeText: '2-3',
        outputMode: 'folder',
        outputDir: extDir,
      });
      assert.equal(rExt.ok, true);
      assert.equal(rExt.files[0].pageCount, 2);
    });

    // 4. Organize Pages (Thumbnails + Reorder + Rotate + Duplicate + Delete)
    await test('4. Atur Halaman Visual (Thumbnail, Urutkan Ulang, Putar 90°, Duplikat, Hapus)', async () => {
      const thumbs = await pages.getPageThumbnails({ filePath: docAPath });
      assert.equal(thumbs.ok, true);
      assert.equal(thumbs.pages.length, 3);
      assert.ok(thumbs.pages[0].dataUrl.startsWith('data:image/png;base64,'));

      const orgOut = path.join(tmpDir, 'organized.pdf');
      const res = await pages.organizePages({
        filePath: docAPath,
        operations: [
          { sourceIndex: 2, extraRotation: 90 },
          { sourceIndex: 0, extraRotation: 180 },
          { sourceIndex: 0, extraRotation: 0 }, // duplicated page 1, deleted page 2
        ],
        outputPath: orgOut,
      });
      assert.equal(res.ok, true);
      assert.equal(res.pageCount, 3);

      const checkDoc = mupdf.Document.openDocument(fs.readFileSync(res.outputPath), 'application/pdf').asPDF();
      assert.equal(checkDoc.findPage(0).getInheritable('Rotate').asNumber(), 90);
      assert.equal(checkDoc.findPage(1).getInheritable('Rotate').asNumber(), 180);
      checkDoc.destroy();
    });

    // 5. Compress PDF (Lossless & Balanced)
    await test('5. Kompres & Optimasi PDF (Mode Lossless dan Seimbang)', async () => {
      const c1 = await optimize.compressPdf({
        filePath: docAPath,
        level: 'lossless',
        outputPath: path.join(tmpDir, 'comp-lossless.pdf'),
      });
      assert.equal(c1.ok, true);
      assert.equal(c1.pageCount, 3);
      assert.ok(fs.existsSync(c1.outputPath));

      const c2 = await optimize.compressPdf({
        filePath: docAPath,
        level: 'balanced',
        outputPath: path.join(tmpDir, 'comp-balanced.pdf'),
      });
      assert.equal(c2.ok, true);
      assert.equal(c2.pageCount, 3);
    });

    // 6. PDF -> Images (PNG to folder & JPEG to ZIP)
    await test('6. Konversi PDF ke Gambar (PNG ke Folder & JPEG ke ZIP)', async () => {
      const imgDir = path.join(tmpDir, 'imgs');
      const rPng = await optimize.pdfToImages({
        filePath: docAPath,
        format: 'png',
        dpi: 100,
        pageRange: '1-2',
        outputMode: 'folder',
        outputDir: imgDir,
      });
      assert.equal(rPng.ok, true);
      assert.equal(rPng.count, 2);
      assert.equal(fs.existsSync(rPng.files[0].outputPath), true);

      const imgZip = path.join(tmpDir, 'imgs.zip');
      const rJpg = await optimize.pdfToImages({
        filePath: docAPath,
        format: 'jpeg',
        dpi: 120,
        outputMode: 'zip',
        zipPath: imgZip,
      });
      assert.equal(rJpg.ok, true);
      assert.equal(rJpg.count, 3);
      assert.ok(rJpg.zipSize > 0);
    });

    // 7. Images -> PDF
    await test('7. Konversi Gambar ke PDF (A4 Potret + Margin)', async () => {
      const iconPng = path.join(__dirname, '..', 'assets', 'icon.png');
      const outPdf = path.join(tmpDir, 'from-images.pdf');
      const res = await optimize.imagesToPdf({
        imagePaths: [iconPng, iconPng],
        pageSize: 'a4',
        orientation: 'portrait',
        marginPt: 24,
        outputPath: outPdf,
      });
      assert.equal(res.ok, true);
      assert.equal(res.pageCount, 2);
      const info = await baseEngine.inspectPdf(res.outputPath);
      assert.equal(info.pageCount, 2);
    });

    // 8. Extract Text
    await test('8. Ekstrak Teks PDF & Simpan ke .TXT', async () => {
      const txtOut = path.join(tmpDir, 'extracted.txt');
      const res = await optimize.extractText({
        filePath: docAPath,
        includePageHeaders: true,
        saveTxtPath: txtOut,
      });
      assert.equal(res.ok, true);
      assert.equal(res.pageCount, 3);
      assert.match(res.text, /Dokumen A Halaman 1/);
      assert.match(res.text, /Dokumen A Halaman 3/);
      assert.equal(fs.existsSync(txtOut), true);
    });

    // 9. Watermark & Page Numbers (Preview + Full Save)
    await test('9. Watermark (Pola Tile/Tengah) & Nomor Halaman + Pratinjau Langsung', async () => {
      const prev = await stamp.applyWatermarkAndPageNumbers({
        filePath: docAPath,
        previewOnly: true,
        watermark: { enabled: true, text: 'RAHASIA', position: 'tile', opacity: 0.2, angle: 45, fontSize: 42 },
        pageNumbers: { enabled: true, format: 'Halaman {n} dari {total}', position: 'bottom-center', startNumber: 1 },
      });
      assert.equal(prev.ok, true);
      assert.ok(prev.previewDataUrl.startsWith('data:image/png;base64,'));

      const stampedPath = path.join(tmpDir, 'stamped.pdf');
      const saved = await stamp.applyWatermarkAndPageNumbers({
        filePath: docAPath,
        previewOnly: false,
        watermark: { enabled: true, text: 'SALINAN RESMI', position: 'center', opacity: 0.25, angle: 30, fontSize: 48 },
        pageNumbers: { enabled: true, format: 'Hal {n} / {total}', position: 'bottom-right', startNumber: 1 },
        outputPath: stampedPath,
      });
      assert.equal(saved.ok, true);
      const ext = await optimize.extractText({ filePath: saved.outputPath, includePageHeaders: false });
      assert.match(ext.text, /SALINAN RESMI/);
      assert.match(ext.text, /Hal 1 \/ 3/);
      assert.match(ext.text, /Hal 3 \/ 3/);
    });

    // 10. Edit & Sanitize Metadata
    await test('10. Edit Metadata & Sanitasi Total Metadata/XMP', async () => {
      const updatedPath = path.join(tmpDir, 'meta-updated.pdf');
      const u = await security.editMetadata({
        filePath: docAPath,
        mode: 'update',
        metadata: { title: 'Judul Baru Pro', author: 'Editor Baru', keywords: 'pro, pdf' },
        outputPath: updatedPath,
      });
      assert.equal(u.ok, true);
      assert.equal(u.metadata.title, 'Judul Baru Pro');
      assert.equal(u.metadata.author, 'Editor Baru');
      assert.equal(u.metadata.keywords, 'pro, pdf');

      const sanitizedPath = path.join(tmpDir, 'meta-sanitized.pdf');
      const s = await security.editMetadata({
        filePath: updatedPath,
        mode: 'sanitize',
        outputPath: sanitizedPath,
      });
      assert.equal(s.ok, true);
      assert.equal(s.metadata.title, '');
      assert.equal(s.metadata.author, '');
      assert.equal(s.metadata.keywords, '');
    });

    // 11. Permanent Redaction (Regex: NIK + Email + Phone)
    await test('11. Sensor / Redaksi Permanen (Regex NIK, Email, & No. HP terhapus permanen dari teks PDF)', async () => {
      const patterns = ['\\b\\d{16}\\b', '[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}', '(?:\\+62|62|0)8[1-9][0-9\\s-]{6,12}'];
      const scan = await security.searchRedactMatches({
        filePath: sensitivePath,
        patterns,
        useRegex: true,
      });
      assert.equal(scan.ok, true);
      assert.equal(scan.totalMatches, 3);

      const redactedPath = path.join(tmpDir, 'redacted.pdf');
      const res = await security.applyPermanentRedaction({
        filePath: sensitivePath,
        patterns,
        useRegex: true,
        outputPath: redactedPath,
      });
      assert.equal(res.ok, true);
      assert.equal(res.totalRedacted, 3);
      assert.ok(res.previewDataUrl.startsWith('data:image/png;base64,'));

      // Verify sensitive strings are PERMANENTLY GONE from PDF text stream!
      const afterText = await optimize.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.doesNotMatch(afterText.text, /3174012345678901/);
      assert.doesNotMatch(afterText.text, /budi\.rahasia@contoh\.co\.id/);
      assert.doesNotMatch(afterText.text, /081234567890/);
      assert.match(afterText.text, /Budi Santoso/); // non-redacted text stays intact!
    });

    // 12. Sign PDF
    await test('12. Tanda Tangan PDF (Tempel Gambar PNG + Keterangan Tanggal di Koordinat Halaman)', async () => {
      const iconPng = fs.readFileSync(path.join(__dirname, '..', 'assets', 'icon.png'));
      const sigDataUrl = `data:image/png;base64,${iconPng.toString('base64')}`;
      const signedPath = path.join(tmpDir, 'signed.pdf');
      const res = await stamp.signPdf({
        filePath: docAPath,
        placements: [
          {
            pageIndex: 0,
            imageDataUrl: sigDataUrl,
            xNorm: 0.62,
            yNorm: 0.72,
            wNorm: 0.25,
            hNorm: 0.1,
            caption: 'Ditandatangani 16/12/2026',
          },
        ],
        outputPath: signedPath,
      });
      assert.equal(res.ok, true);
      assert.equal(res.placementCount, 1);
      assert.ok(res.previewDataUrl.startsWith('data:image/png;base64,'));
      const afterText = await optimize.extractText({ filePath: res.outputPath, includePageHeaders: false });
      assert.match(afterText.text, /Ditandatangani 16\/12\/2026/);
    });

    console.log(`\nHasil: ${passed}/12 pengujian PDF Studio Pro lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runProTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
