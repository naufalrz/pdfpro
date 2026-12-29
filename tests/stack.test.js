// Tumpukan memori MuPDF: ribuan galat dalam satu proses tidak boleh membuat dokumen yang sehat terbaca kosong atau rusak.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { withStackPointer, memoryUsed, health } = require('../src/main/mupdf-stack');
const { searchFiles } = require('../src/main/pdf-search-engine');
const { probePdf } = require('../src/main/pdf-session-engine');

const MANY = 1500;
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

(async () => {
  console.log('Menguji tumpukan memori MuPDF...');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-tumpukan-'));
  try {
    const mupdf = await core.getMuPDF();
    const makePdf = (texts) => {
      const doc = new mupdf.PDFDocument();
      const font = doc.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
      for (const text of texts) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font } }), `BT /F1 18 Tf 60 760 Td (${text}) Tj ET`));
      const bytes = Buffer.from(doc.saveToBuffer('compress').asUint8Array());
      doc.destroy();
      return bytes;
    };
    const healthy = makePdf(['Kontrak kebun', 'Halaman kedua']);
    // Punya objek, jadi lolos dari pemeriksaan murah di openAuthenticatedPdf(), tetapi MuPDF tidak bisa memperbaikinya.
    const DAMAGED = [
      (i) => Buffer.from(`%PDF-1.7\nobj rusak ${'sampah '.repeat(i % 40)}`),
      () => Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Count 0 /Kids [] >>\nendobj\ntrailer << /Root 1 0 R /Encrypt << /Filter /Aneh /V 9 >> /ID [<00><00>] >>'),
    ];
    const damaged = (i) => DAMAGED[i % DAMAGED.length](i);
    const textOf = (doc) => {
      const page = doc.loadPage(0);
      const text = page.toStructuredText().asText().trim();
      page.destroy();
      return text;
    };
    const readHealthy = () => {
      const doc = core.openPdfBytes(mupdf, healthy);
      try {
        return `${doc.countPages()} ${textOf(doc)}`;
      } finally {
        doc.destroy();
      }
    };
    const refused = (fn) => {
      try {
        fn();
      } catch (err) {
        return err;
      }
      throw new Error('seharusnya ditolak');
    };
    await test('Penunjuk tumpukannya terjangkau di versi mupdf yang terpasang', () => {
      assert.ok(health.pointer, 'modulnya berubah: periksa withStackPointer()');
      assert.ok(health.top > 65536);
      assert.equal(core.isWorn(), false);
      assert.equal(memoryUsed(), core.rawMuPDF().HEAPU8.length);
    });

    await test(`${MANY} file rusak yang punya objek, lalu file yang sehat tetap terbaca`, () => {
      const before = health.errors;
      for (let i = 1; i <= MANY; i++) assert.equal(refused(() => core.openPdfBytes(mupdf, damaged(i))).code, 'INVALID');
      assert.ok(health.errors - before >= MANY, 'filenya memang membuat MuPDF melempar galat');
      assert.equal(health.pointer.value, health.top, 'tidak ada tumpukan yang tertinggal');
      assert.equal(core.isWorn(), false);
      assert.equal(readHealthy(), '2 Kontrak kebun');
    });

    await test(`Cari di Banyak File: file sehat sesudah ${MANY} file rusak tetap ditemukan`, async () => {
      const folder = path.join(tmp, 'arsip');
      fs.mkdirSync(folder);
      for (let i = 1; i <= MANY; i++) fs.writeFileSync(path.join(folder, `a${i}.pdf`), damaged(i));
      fs.writeFileSync(path.join(folder, 'z sehat.pdf'), healthy);
      const res = await searchFiles({ places: [folder], query: 'kontrak' });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.skipped.length, MANY);
      assert.deepEqual(res.files.map((f) => [f.fileName, f.total, f.pageCount]), [['z sehat.pdf', 1, 2]]);
      const probe = await probePdf({ filePath: path.join(folder, 'z sehat.pdf') });
      assert.deepEqual([probe.ok, probe.pageCount], [true, 2], probe.error);
    });

    await test('Galat di dalam panggilan balik MuPDF juga tidak meninggalkan apa pun', () => {
      const doc = core.openPdfBytes(mupdf, healthy);
      const page = doc.loadPage(0);
      let inner = 0;
      for (let i = 0; i < 700; i++) {
        const device = new mupdf.Device({
          fillText() {
            refused(() => core.openPdfBytes(mupdf, damaged(1))); // galat MuPDF selagi MuPDF sendiri sedang bekerja
            inner++;
          },
        });
        page.run(device, mupdf.Matrix.identity);
        device.close();
        device.destroy();
      }
      assert.equal(inner, 700);
      assert.equal(core.isWorn(), false);
      assert.equal(textOf(doc), 'Kontrak kebun', 'dokumen yang sedang terbuka tetap utuh');
      page.destroy();
      doc.destroy();
      assert.equal(readHealthy(), '2 Kontrak kebun');
    });

    await test('Modul yang susunannya tidak dikenal dibiarkan apa adanya', () => {
      const module = (globals) => Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 6, globals.length + 1, globals.length / 5, ...globals, 7, 1, 0]);
      const number = [0x7f, 1, 0x41, 7, 0x0b]; // i32 yang bisa berubah, bernilai 7
      const constant = [0x7f, 0, 0x41, 7, 0x0b];
      const patched = withStackPointer(module(number));
      const pointer = new WebAssembly.Instance(new WebAssembly.Module(patched)).exports.__stack_pointer;
      assert.equal(pointer.value, 7);
      assert.equal(withStackPointer(module([...number, ...number])), null, 'dua variabel: tidak ditebak');
      assert.equal(withStackPointer(module(constant)), null);
      assert.equal(withStackPointer(Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])), null);
    });

    // Paling akhir: sesudah ini memori MuPDF di proses ini tidak bisa dipercaya lagi.
    await test('Galat WebAssembly yang memutus MuPDF di tengah jalan dikenali', () => {
      assert.equal(core.isWorn(), false);
      assert.ok(refused(() => core.rawMuPDF()._wasm_load_page(0x7ffffff0, 0)) instanceof WebAssembly.RuntimeError);
      assert.equal(core.isWorn(), true);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/6 pengujian tumpukan memori lolos.\n`);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
