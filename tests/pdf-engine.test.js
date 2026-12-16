const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JSZip = require('jszip');
const engine = require('../src/main/pdf-engine');

async function createSamplePdf(mupdf, { title = 'Sample Document', pages = ['Halaman Pertama - Teks Vektor Asli', 'Halaman Kedua - Rahasia Perusahaan'], saveOptions = '' } = {}) {
  const doc = new mupdf.PDFDocument();
  const font = new mupdf.Font('Helvetica');
  const fontObj = doc.addSimpleFont(font);
  const resources = doc.newDictionary();
  const fontDict = doc.newDictionary();
  fontDict.put('F1', fontObj);
  resources.put('Font', fontDict);

  for (const text of pages) {
    const safeText = text.replace(/[()\\]/g, '');
    const stream = `BT /F1 18 Tf 56 760 Td (${safeText}) Tj ET`;
    const pageObj = doc.addPage([0, 0, 595, 842], 0, resources, stream);
    doc.insertPage(-1, pageObj);
  }
  doc.setMetaData('info:Title', title);
  doc.setMetaData('info:Author', 'PDF Unlocker Test Suite');

  const buf = doc.saveToBuffer(saveOptions || 'compress');
  const bytes = Buffer.from(buf.asUint8Array());
  buf.destroy();
  doc.destroy();
  return bytes;
}

async function extractTextPage0(mupdf, bytes) {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf');
  const page = doc.loadPage(0);
  const stext = page.toStructuredText('preserve-whitespace');
  const text = stext.asText();
  stext.destroy();
  page.destroy();
  doc.destroy();
  return text;
}

async function runTests() {
  const mupdfMod = await import('mupdf');
  const mupdf = mupdfMod.default || mupdfMod;
  mupdf.setLog({ error() {}, warning() {} });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-unlocker-test-'));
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

  console.log('\nMenjalankan pengujian mesin PDF Unlocker...\n');

  try {
    // Prepare fixtures
    const aes256Path = path.join(tmpDir, 'dokumen-aes256.pdf');
    const aes128Path = path.join(tmpDir, 'dokumen-aes128.pdf');
    const rc4Path = path.join(tmpDir, 'dokumen-rc4.pdf');
    const ownerOnlyPath = path.join(tmpDir, 'dokumen-izin-terbatas.pdf');
    const cleanPath = path.join(tmpDir, 'dokumen-bebas.pdf');
    const invalidPath = path.join(tmpDir, 'bukan-pdf.pdf');

    fs.writeFileSync(
      aes256Path,
      await createSamplePdf(mupdf, {
        title: 'Laporan AES-256',
        saveOptions: 'encrypt=aes-256,user-password=rahasia256,owner-password=pemilik256,permissions=0',
      })
    );
    fs.writeFileSync(
      aes128Path,
      await createSamplePdf(mupdf, {
        title: 'Laporan AES-128',
        saveOptions: 'encrypt=aes-128,user-password=sandi128,owner-password=pemilik128,permissions=0',
      })
    );
    fs.writeFileSync(
      rc4Path,
      await createSamplePdf(mupdf, {
        title: 'Laporan RC4-128',
        saveOptions: 'encrypt=rc4-128,user-password=sandirc4,owner-password=pemilikrc4,permissions=0',
      })
    );
    fs.writeFileSync(
      ownerOnlyPath,
      await createSamplePdf(mupdf, {
        title: 'Dokumen Hanya Kunci Izin',
        saveOptions: 'encrypt=aes-128,owner-password=kunciowner,permissions=0',
      })
    );
    fs.writeFileSync(
      cleanPath,
      await createSamplePdf(mupdf, {
        title: 'Dokumen Sudah Bebas',
        saveOptions: 'compress',
      })
    );
    fs.writeFileSync(invalidPath, Buffer.from('Ini bukan file PDF sama sekali.'));

    // Test 1: Inspect & Unlock AES-256 (plus wrong password check & lossless text check)
    await test('1. Enkripsi AES-256 (PDF 2.0/R6): deteksi, tolak password salah, buka lossless & verifikasi', async () => {
      const info = await engine.inspectPdf(aes256Path);
      assert.equal(info.ok, true);
      assert.equal(info.needsUserPassword, true);
      assert.equal(info.isEncrypted, true);
      assert.match(info.encryptionMethod, /AES-256/i);

      const wrong = await engine.unlockSinglePdf({ filePath: aes256Path, password: 'salah' });
      assert.equal(wrong.ok, false);
      assert.match(wrong.error, /Password salah/i);

      const unlocked = await engine.unlockSinglePdf({ filePath: aes256Path, password: 'rahasia256' });
      assert.equal(unlocked.ok, true);
      assert.equal(fs.existsSync(unlocked.outputPath), true);
      assert.equal(unlocked.verification.verdict, 'clean');
      assert.equal(unlocked.verification.needsUserPassword, false);
      assert.equal(unlocked.verification.hasEncryptDict, false);
      assert.equal(unlocked.verification.isEncrypted, false);
      assert.equal(unlocked.verification.pageCount, 2);
      assert.equal(unlocked.verification.permissions.print, true);
      assert.equal(unlocked.verification.permissions.copy, true);
      assert.equal(unlocked.verification.permissions.edit, true);
      assert.ok(unlocked.verification.previewDataUrl.startsWith('data:image/png;base64,'));

      // Verify vector text is completely preserved (lossless!)
      const text = await extractTextPage0(mupdf, fs.readFileSync(unlocked.outputPath));
      assert.match(text, /Teks Vektor Asli/);
    });

    // Test 2: AES-128 User Password
    await test('2. Enkripsi AES-128: buka kunci & verifikasi bebas enkripsi', async () => {
      const unlocked = await engine.unlockSinglePdf({ filePath: aes128Path, password: 'sandi128' });
      assert.equal(unlocked.ok, true);
      const report = await engine.verifyPdf(unlocked.outputPath);
      assert.equal(report.verdict, 'clean');
      assert.equal(report.hasEncryptDict, false);
      assert.equal(report.pageCount, 2);
    });

    // Test 3: RC4-128 User Password
    await test('3. Enkripsi RC4-128: buka kunci & verifikasi bebas enkripsi', async () => {
      const unlocked = await engine.unlockSinglePdf({ filePath: rc4Path, password: 'sandirc4' });
      assert.equal(unlocked.ok, true);
      const report = await engine.verifyPdf(unlocked.outputPath);
      assert.equal(report.verdict, 'clean');
      assert.equal(report.hasEncryptDict, false);
    });

    // Test 4: Owner-Only Restrictions (Auto-unlock with empty password)
    await test('4. Kunci Izin Saja (Owner Password): hapus batasan Print/Copy/Edit otomatis tanpa password', async () => {
      const info = await engine.inspectPdf(ownerOnlyPath);
      assert.equal(info.ok, true);
      assert.equal(info.needsUserPassword, false);
      assert.equal(info.hasOwnerRestrictionsOnly, true);
      assert.equal(info.verdict, 'owner-only');
      assert.equal(info.permissions.print, false);
      assert.equal(info.permissions.copy, false);
      assert.equal(info.permissions.edit, false);
      assert.ok(info.previewDataUrl.startsWith('data:image/png;base64,'));

      const unlocked = await engine.unlockSinglePdf({ filePath: ownerOnlyPath, password: '' });
      assert.equal(unlocked.ok, true);
      const report = await engine.verifyPdf(unlocked.outputPath);
      assert.equal(report.verdict, 'clean');
      assert.equal(report.isEncrypted, false);
      assert.equal(report.hasEncryptDict, false);
      assert.equal(report.permissions.print, true);
      assert.equal(report.permissions.copy, true);
      assert.equal(report.permissions.edit, true);
      assert.equal(report.permissions.annotate, true);
      assert.equal(report.permissions.fillForms, true);
    });

    // Test 5: Clean PDF 6-point verification
    await test('5. Verifikasi 6-poin untuk PDF yang sudah bebas password', async () => {
      const report = await engine.verifyPdf(cleanPath);
      assert.equal(report.ok, true);
      assert.equal(report.verdict, 'clean');
      assert.equal(report.checks.length, 6);
      assert.ok(report.checks.every((c) => c.status === 'pass'));
    });

    // Test 6: Batch Unlock to Custom Folder (mixed passwords + owner-only + wrong password resilience)
    await test('6. Batch Unlock ke folder khusus (campuran password bersama, per-file, owner-only, dan error parsial)', async () => {
      const outDir = path.join(tmpDir, 'hasil-batch');
      const progressEvents = [];
      const res = await engine.unlockBatchPdfs(
        {
          items: [
            { id: '1', filePath: aes256Path, password: '' }, // uses globalPassword
            { id: '2', filePath: aes128Path, password: 'sandi128' }, // per-file override
            { id: '3', filePath: ownerOnlyPath, password: '' }, // auto-unlock
            { id: '4', filePath: rc4Path, password: 'password-salah' }, // expected error
          ],
          globalPassword: 'rahasia256',
          outputMode: 'folder',
          outputDir: outDir,
        },
        (p) => progressEvents.push(p)
      );

      assert.equal(res.ok, true);
      assert.equal(res.results.length, 4);
      assert.equal(res.results[0].ok, true);
      assert.equal(res.results[1].ok, true);
      assert.equal(res.results[2].ok, true);
      assert.equal(res.results[3].ok, false);
      assert.ok(progressEvents.length >= 4);
      assert.equal(fs.existsSync(res.results[0].outputPath), true);
      assert.equal(path.dirname(res.results[0].outputPath), outDir);
    });

    // Test 7: Batch Unlock & Export ZIP
    await test('7. Batch Unlock & Export arsip ZIP + verifikasi isi PDF di dalam ZIP', async () => {
      const zipPath = path.join(tmpDir, 'hasil-semua.zip');
      const res = await engine.unlockBatchPdfs({
        items: [
          { id: 'a', filePath: aes256Path, password: 'rahasia256' },
          { id: 'b', filePath: ownerOnlyPath, password: '' },
          { id: 'c', filePath: rc4Path, password: 'sandirc4' },
        ],
        outputMode: 'zip',
        zipPath,
      });

      assert.equal(res.ok, true);
      assert.equal(res.zipPath, zipPath);
      assert.ok(res.zipSize > 0);
      assert.equal(fs.existsSync(zipPath), true);

      const loadedZip = await JSZip.loadAsync(fs.readFileSync(zipPath));
      const names = Object.keys(loadedZip.files);
      assert.equal(names.length, 3);

      for (const name of names) {
        const entryBytes = await loadedZip.files[name].async('nodebuffer');
        const tempCheck = path.join(tmpDir, `check-${name}`);
        fs.writeFileSync(tempCheck, entryBytes);
        const report = await engine.verifyPdf(tempCheck);
        assert.equal(report.verdict, 'clean', `Isi ZIP ${name} harus 100% bebas password`);
        assert.equal(report.hasEncryptDict, false);
      }
    });

    // Test 8: Multi-page Preview Renderer
    await test('8. Render pratinjau multi-halaman (Halaman 1 & 2) beserta password tes', async () => {
      const p1 = await engine.renderPagePreview({ filePath: aes256Path, password: 'rahasia256', pageIndex: 0, scale: 1.2 });
      const p2 = await engine.renderPagePreview({ filePath: aes256Path, password: 'rahasia256', pageIndex: 1, scale: 1.5 });
      assert.equal(p1.ok, true);
      assert.equal(p2.ok, true);
      assert.equal(p1.pageCount, 2);
      assert.ok(p1.dataUrl.startsWith('data:image/png;base64,'));
      assert.ok(p2.dataUrl.startsWith('data:image/png;base64,'));
      assert.notEqual(p1.dataUrl, p2.dataUrl);
    });

    // Test 9: Corrupted / Non-PDF Handling
    await test('9. Penanganan aman untuk file rusak / bukan PDF', async () => {
      const info = await engine.inspectPdf(invalidPath);
      assert.equal(info.ok, false);
      assert.equal(info.verdict, 'invalid');
    });

    console.log(`\nHasil: ${passed}/9 pengujian lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
