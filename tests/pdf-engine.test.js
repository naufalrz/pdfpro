const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const JSZip = require('jszip');
const engine = require('../src/main/pdf-engine');
const { protectPdf } = require('../src/main/pdf-security-engine');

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

/** Dokumen dengan gambar, komentar, bookmark, lampiran, formulir, layer, dan tag: semuanya harus selamat saat kunci dibuka. */
function createRichPdf(mupdf, saveOptions) {
  const doc = new mupdf.PDFDocument();
  const name = (n) => doc.newName(n);
  const str = (s) => doc.newString(s);
  const arr = (...items) => {
    const list = doc.newArray();
    items.forEach((item) => list.push(item));
    return list;
  };
  const dict = (entries) => {
    const out = doc.newDictionary();
    for (const [key, value] of Object.entries(entries)) out.put(key, value);
    return out;
  };
  const obj = (entries) => doc.addObject(dict(entries));
  const image = (gray, entries) => doc.addStream(Buffer.alloc(gray ? 64 : 192, (_) => 0).map((_, i) => (i * 37) % 256), dict({ Type: name('XObject'), Subtype: name('Image'), Width: 8, Height: 8, ColorSpace: name(gray ? 'DeviceGray' : 'DeviceRGB'), ...entries }));

  const depth = doc.addObject(8); // kamus gambar yang merujuk objek lain
  const picture = image(false, { BitsPerComponent: depth, SMask: image(true, { BitsPerComponent: depth }) });
  const layer = obj({ Type: name('OCG'), Name: str('Catatan') });
  const resources = dict({ Font: dict({ F1: doc.addFont(new mupdf.Font('Times-Roman')), F2: doc.addSimpleFont(new mupdf.Font('Helvetica')) }), XObject: dict({ Im: picture }), Properties: dict({ L1: layer }) });
  const add = (content, entries = {}) => {
    const page = doc.addPage([0, 0, 595, 842], 0, resources, content);
    for (const [key, value] of Object.entries(entries)) page.put(key, value);
    doc.insertPage(-1, page);
    return doc.findPage(doc.countPages() - 1);
  };
  const note = obj({ Type: name('Annot'), Subtype: name('Text'), Rect: arr(300, 700, 320, 720), Contents: str('Tolong diperiksa') });
  const field = obj({ Type: name('Annot'), Subtype: name('Widget'), FT: name('Tx'), T: str('nama'), V: str('Siti'), Rect: arr(60, 600, 200, 620), F: 4, DA: str('/F2 12 Tf 0 g') });
  const first = add('/P <</MCID 0>> BDC BT /F2 18 Tf 60 760 Td (Laporan bergambar) Tj ET EMC q 200 0 0 200 60 300 cm /Im Do Q /OC /L1 BDC BT /F2 12 Tf 60 280 Td (Isi layer) Tj ET EMC', { Annots: arr(note, field), StructParents: 0 });
  add('BT /F2 18 Tf 60 760 Td (Lampiran) Tj ET', { Rotate: 90 });

  const root = doc.getTrailer().get('Root');
  const file = obj({ Type: name('Filespec'), F: str('data.csv'), UF: str('data.csv'), EF: dict({ F: doc.addStream('a;b\n1;2', dict({ Type: name('EmbeddedFile') })) }) });
  const chapter = obj({ Title: str('Bab “1”'), Dest: arr(first, name('Fit')) });
  const outline = obj({ Type: name('Outlines'), First: chapter, Last: chapter, Count: 1 });
  chapter.resolve().put('Parent', outline);
  const tree = obj({ Type: name('StructTreeRoot') });
  const paragraph = obj({ Type: name('StructElem'), S: name('P'), P: tree, Pg: first, K: 0 });
  tree.resolve().put('K', paragraph);
  root.put('StructTreeRoot', tree);
  root.put('Outlines', outline);
  root.put('Names', dict({ EmbeddedFiles: dict({ Names: arr(str('data.csv'), file) }) }));
  root.put('AcroForm', obj({ Fields: arr(field), DA: str('/F2 12 Tf 0 g') }));
  root.put('OCProperties', dict({ OCGs: arr(layer), D: dict({ ON: arr(layer), Order: arr(layer) }) }));
  root.put('PageLabels', dict({ Nums: arr(0, dict({ S: name('r') })) }));
  root.put('Metadata', doc.addStream('<x:xmpmeta xmlns:x="adobe:ns:meta/"/>', dict({ Type: name('Metadata'), Subtype: name('XML') })));
  const bytes = Buffer.from(doc.saveToBuffer(saveOptions).asUint8Array());
  doc.destroy();
  return bytes;
}

/** Segala yang dilihat dan dipakai pembaca: gambar tiap halaman, teks, isi semua stream, dan isi katalog. */
function fingerprint(mupdf, bytes) {
  const doc = mupdf.Document.openDocument(bytes, 'application/pdf').asPDF();
  const pages = Array.from({ length: doc.countPages() }, (_, i) => {
    const page = doc.loadPage(i);
    const pixmap = page.toPixmap(mupdf.Matrix.identity, mupdf.ColorSpace.DeviceRGB, false, true);
    return { text: page.toStructuredText().asText(), label: page.getLabel(), pixels: createHash('sha1').update(pixmap.getPixels()).digest('hex') };
  });
  const streams = [];
  for (let n = 1; n < doc.countObjects(); n++) {
    const ref = doc.newIndirect(n);
    if (ref.isStream()) streams.push(createHash('sha1').update(ref.readStream().asUint8Array()).digest('hex'));
  }
  const root = doc.getTrailer().get('Root');
  const out = {
    pages,
    streams: streams.sort(),
    catalog: ['StructTreeRoot', 'Outlines', 'Names', 'AcroForm', 'OCProperties', 'PageLabels', 'Metadata'].filter((key) => !root.get(key).isNull()),
    outline: (doc.loadOutline() || []).map((item) => item.title),
    notes: doc.loadPage(0).getAnnotations().map((a) => a.getContents()),
    fields: doc.loadPage(0).getWidgets().map((w) => w.getValue()),
    title: doc.getMetaData('info:Title'),
  };
  doc.destroy();
  return out;
}

async function runTests() {
  const mupdfMod = await import('mupdf');
  const mupdf = mupdfMod.default || mupdfMod;
  mupdf.setLog({ error() {}, warning() {} });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-unlocker-test-'));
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

    await test('10. Buka kunci izin tidak mengubah apa pun: gambar, komentar, bookmark, lampiran, formulir, layer, dan tag', async () => {
      const locked = path.join(tmpDir, 'lengkap.pdf');
      fs.writeFileSync(locked, createRichPdf(mupdf, 'encrypt=aes-256,owner-password=pemilik,permissions=0'));
      const expected = fingerprint(mupdf, createRichPdf(mupdf, 'compress'));
      assert.equal(expected.catalog.length, 7);
      const res = await engine.unlockSinglePdf({ filePath: locked });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.warnings, undefined);
      assert.deepEqual(fingerprint(mupdf, fs.readFileSync(res.outputPath)), expected);
    });

    await test('11. Password dengan tanda baca dan huruf non-ASCII, lewat password buka maupun password izin', async () => {
      const locked = path.join(tmpDir, 'sandi-khusus.pdf');
      const made = await protectPdf({ filePath: cleanPath, userPassword: 'buka,é=1', ownerPassword: 'izin 密码', permissions: { print: 'none' }, outputPath: locked });
      assert.equal(made.ok, true, made.error);
      // Papan ketik tertentu mengirim "é" sebagai dua karakter.
      for (const password of ['buka,é=1', 'buka,é=1'.normalize('NFD'), 'izin 密码']) {
        const res = await engine.unlockSinglePdf({ filePath: locked, password });
        assert.equal(res.ok, true, `${password}: ${res.error}`);
        assert.match(await extractTextPage0(mupdf, fs.readFileSync(res.outputPath)), /Teks Vektor Asli/);
      }
      const codes = [];
      for (const password of ['', 'buka']) codes.push((await engine.unlockSinglePdf({ filePath: locked, password })).code);
      assert.deepEqual(codes, ['PASSWORD_REQUIRED', 'PASSWORD_WRONG']);
    });

    await test('12. Dokumen yang tidak terkunci disalin persis, supaya tanda tangan digitalnya tetap berlaku', async () => {
      const res = await engine.unlockSinglePdf({ filePath: cleanPath });
      assert.equal(res.ok, true);
      assert.equal(res.wasEncrypted, false);
      assert.match(res.warnings.join(' '), /memang tidak terkunci/);
      assert.ok(fs.readFileSync(res.outputPath).equals(fs.readFileSync(cleanPath)));
    });

    await test('13. Hasil tidak menimpa file lain, dan gagal simpan tidak meninggalkan file setengah jadi', async () => {
      const dir = path.join(tmpDir, 'simpan');
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'dokumen-aes128_unlocked.pdf'), 'milik pengguna');
      const res = await engine.unlockSinglePdf({ filePath: aes128Path, password: 'sandi128', outputMode: 'folder', outputDir: dir });
      assert.equal(res.ok, true);
      assert.notEqual(res.outputFileName, 'dokumen-aes128_unlocked.pdf');
      assert.equal(fs.readFileSync(path.join(dir, 'dokumen-aes128_unlocked.pdf'), 'utf8'), 'milik pengguna');
      assert.equal(fs.readdirSync(dir).length, 2);

      const blocked = await engine.unlockSinglePdf({ filePath: aes128Path, password: 'sandi128', outputMode: 'folder', outputDir: invalidPath });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.code, 'WRITE_FAILED');
      assert.match(blocked.error, /[Ff]older|tujuan/);
      assert.equal(fs.readFileSync(invalidPath, 'utf8'), 'Ini bukan file PDF sama sekali.');
      const zip = await engine.unlockBatchPdfs({ items: [{ id: 1, filePath: aes128Path, password: 'sandi128' }], outputMode: 'zip', zipPath: path.join(invalidPath, 'x.zip') });
      assert.deepEqual([zip.ok, zip.results[0].ok, zip.zipPath], [false, false, null], 'tanpa arsip, tidak ada hasil yang boleh dilaporkan berhasil');
    });

    await test('14. Batch: file rusak, hilang, berupa folder, atau kosong tidak menghentikan file lainnya', async () => {
      const cut = path.join(tmpDir, 'terpotong.pdf');
      const whole = fs.readFileSync(cleanPath);
      fs.writeFileSync(cut, whole.subarray(0, whole.lastIndexOf('startxref') - 40));
      const outputDir = path.join(tmpDir, 'hasil-campur');
      const res = await engine.unlockBatchPdfs({
        items: [{ id: 'rusak', filePath: invalidPath }, { id: 'hilang', filePath: path.join(tmpDir, 'tidak-ada.pdf') }, null, { id: 'folder', filePath: tmpDir }, { id: 'terpotong', filePath: cut }, { id: 'baik', filePath: aes128Path, password: 'sandi128' }],
        outputMode: 'folder',
        outputDir,
      });
      assert.equal(res.ok, true);
      assert.deepEqual([res.succeeded, res.failed], [2, 4]);
      assert.deepEqual(res.results.map((r) => r.code || r.ok), ['INVALID', 'NOT_FOUND', 'NOT_FOUND', 'INVALID', true, true]);
      assert.ok(res.results.filter((r) => !r.ok).every((r) => /[a-z]{4,}/.test(r.error) && !/cannot|error:|ENOENT|EISDIR/i.test(r.error)));
      assert.match(res.results[4].warnings.join(' '), /rusak dan diperbaiki/);
      assert.equal(fs.readdirSync(outputDir).length, 2);
    });

    await test('15. Pratinjau: password salah dan nomor halaman di luar jangkauan ditangani', async () => {
      const locked = await engine.renderPagePreview({ filePath: aes256Path, password: 'salah' });
      assert.deepEqual([locked.ok, locked.code], [false, 'PASSWORD_WRONG']);
      const [last, beyond] = [await engine.renderPagePreview({ filePath: cleanPath, pageIndex: 1 }), await engine.renderPagePreview({ filePath: cleanPath, pageIndex: 99, scale: NaN })];
      assert.equal(beyond.ok, true);
      assert.equal(beyond.dataUrl, last.dataUrl);
      assert.deepEqual([last.widthPt, last.heightPt], [595, 842]);
    });

    console.log(`\nHasil: ${passed}/${total} pengujian lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
