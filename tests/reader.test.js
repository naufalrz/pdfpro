const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readerEngine = require('../src/main/pdf-reader-engine');

async function runTests() {
  const mupdfMod = await import('mupdf');
  const mupdf = mupdfMod.default || mupdfMod;
  mupdf.setLog({ error() {}, warning() {} });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-reader-test-'));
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

  console.log('\nMenjalankan pengujian Pembaca PDF Multi-Tab (Reader Engine)...\n');

  try {
    const doc = new mupdf.PDFDocument();
    const fObj = doc.addSimpleFont(new mupdf.Font('Helvetica'));
    const res = doc.newDictionary();
    const fd = doc.newDictionary();
    fd.put('F1', fObj);
    res.put('Font', fd);

    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'BT /F1 16 Tf 56 760 Td (Bab 1: Pendahuluan Kontrak Resmi) Tj ET'));
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, res, 'BT /F1 16 Tf 56 760 Td (Bab 2: Ketentuan Kontrak Kerja) Tj ET'));

    const openPdf = path.join(tmpDir, 'baca-terbuka.pdf');
    fs.writeFileSync(openPdf, Buffer.from(doc.saveToBuffer('compress').asUint8Array()));

    const lockedPdf = path.join(tmpDir, 'baca-terkunci.pdf');
    fs.writeFileSync(
      lockedPdf,
      Buffer.from(doc.saveToBuffer('encrypt=aes-256,user-password=baca123,owner-password=owner123,permissions=0').asUint8Array())
    );
    doc.destroy();

    await test('1. Muat PDF di Pembaca (deteksi jumlah halaman & metadata)', async () => {
      const info = await readerEngine.loadReaderDocument({ filePath: openPdf });
      assert.equal(info.ok, true);
      assert.equal(info.needsPassword, false);
      assert.equal(info.pageCount, 2);
    });

    await test('2. Muat PDF terenkripsi AES-256 di Pembaca (tolak salah, terima benar)', async () => {
      const locked = await readerEngine.loadReaderDocument({ filePath: lockedPdf });
      assert.equal(locked.ok, true);
      assert.equal(locked.needsPassword, true);

      const wrong = await readerEngine.loadReaderDocument({ filePath: lockedPdf, password: 'salah' });
      assert.equal(wrong.wrongPassword, true);

      const right = await readerEngine.loadReaderDocument({ filePath: lockedPdf, password: 'baca123' });
      assert.equal(right.needsPassword, false);
      assert.equal(right.pageCount, 2);
    });

    await test('3. Render halaman dengan zoom & rotasi +90 derajat', async () => {
      const r0 = await readerEngine.renderReaderPage({ filePath: openPdf, pageIndex: 0, scale: 1.5, rotation: 0 });
      const r90 = await readerEngine.renderReaderPage({ filePath: openPdf, pageIndex: 0, scale: 1.5, rotation: 90 });
      assert.equal(r0.ok, true);
      assert.equal(r90.ok, true);
      assert.ok(r0.height > r0.width);
      assert.ok(r90.width > r90.height);
    });

    await test('4. Pencarian teks lintas halaman (Ctrl+F) case-insensitive dengan koordinat highlight akurat', async () => {
      const search = await readerEngine.searchReaderDocument({ filePath: openPdf, query: 'KONTRAK' });
      assert.equal(search.ok, true);
      assert.equal(search.totalMatches, 2);
      assert.equal(search.matches[0].pageIndex, 0);
      assert.equal(search.matches[1].pageIndex, 1);
      assert.ok(search.matches[0].rects[0].xNorm >= 0 && search.matches[0].rects[0].wNorm > 0);
    });

    await test('5. Parser rentang halaman cetak (Semua, Tunggal, Rentang Campuran)', async () => {
      assert.deepEqual(readerEngine.parsePrintPageRange('', 5), [0, 1, 2, 3, 4]);
      assert.deepEqual(readerEngine.parsePrintPageRange('2', 5), [1]);
      assert.deepEqual(readerEngine.parsePrintPageRange('1-3, 5', 5), [0, 1, 2, 4]);
    });

    console.log(`\nHasil: ${passed}/5 pengujian Reader Engine lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
