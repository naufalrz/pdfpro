// Memori habis di setiap mesin: MuPDF gagal mengambil memori ("malloc (… bytes) failed") di tengah pekerjaan pada file yang sehat.
// Jawabannya harus menyebut memori, dengan kode yang sama, dan tidak menuduh filenya rusak.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-memory-test-'));
const engine = (name) => require(`../src/main/${name}`);

async function runTests() {
  const mupdf = await core.getMuPDF();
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
  function makePdf(name, texts, options = 'compress') {
    const doc = new mupdf.PDFDocument();
    const fonts = doc.newDictionary();
    fonts.put('F1', doc.addSimpleFont(new mupdf.Font('Helvetica')));
    const resources = doc.newDictionary();
    resources.put('Font', fonts);
    for (const text of texts) doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, resources, `BT /F1 18 Tf 60 760 Td (${text}) Tj ET 1 0 0 rg 60 600 90 40 re f`));
    fs.writeFileSync(p(name), Buffer.from(doc.saveToBuffer(options).asUint8Array()));
    doc.destroy();
    return p(name);
  }
  const PLACES = { baca: [fs, 'readFileSync'], 'baca sepotong': [fs, 'readSync'], buka: [mupdf.Document, 'openDocument'], halaman: [mupdf.PDFDocument.prototype, 'loadPage'], simpan: [mupdf.PDFDocument.prototype, 'saveToBuffer'] };
  /** Jalankan `work` selagi satu langkah MuPDF selalu gagal karena memori habis. */
  async function whileFull(place, message, work) {
    const [owner, method] = PLACES[place];
    const own = Object.getOwnPropertyDescriptor(owner, method);
    const { error } = console;
    owner[method] = () => {
      throw new Error(message);
    };
    console.error = () => {};
    try {
      return await work();
    } finally {
      if (own) Object.defineProperty(owner, method, own);
      else delete owner[method];
      console.error = error;
    }
  }

  console.log('\nMenjalankan pengujian memori habis...\n');
  try {
    const file = makePdf('sehat.pdf', ['Laporan tahun ini', 'Lampiran']);
    const other = makePdf('sehat-2.pdf', ['Laporan tahun lalu', 'Lampiran']);
    const locked = makePdf('kunci.pdf', ['Rahasia'], 'encrypt=aes-256,user-password=buka,owner-password=pemilik');
    const out = p('hasil.pdf');
    const stamped = { filePath: file, outputPath: out };
    /** [pekerjaan, langkah yang gagal, panggilan mesinnya] */
    const jobs = [
      ['Periksa', 'buka', () => engine('pdf-engine').verifyPdf(file)],
      ['Periksa', 'baca sepotong', () => engine('pdf-engine').verifyPdf(file)],
      ['Buka kunci', 'buka', () => engine('pdf-engine').decryptPdfToBuffer(locked, 'buka')],
      ['Buka kunci', 'simpan', () => engine('pdf-engine').decryptPdfToBuffer(locked, 'buka')],
      ['Metadata', 'buka', () => engine('pdf-security-engine').editMetadata({ ...stamped, metadata: { title: 'Baru' } })],
      ['Metadata', 'simpan', () => engine('pdf-security-engine').editMetadata({ ...stamped, metadata: { title: 'Baru' } })],
      ['Formulir', 'simpan', () => engine('pdf-forms-engine').fillAndCreateFormFields({ ...stamped, newFields: [{ kind: 'text', name: 'nama', pageIndex: 0, xNorm: 0.1, yNorm: 0.3, wNorm: 0.4, hNorm: 0.03 }] })],
      ['Warna', 'simpan', () => engine('pdf-production-engine').convertColorSpace({ ...stamped, mode: 'grayscale' })],
      ['Bandingkan', 'buka', () => engine('pdf-compare-engine').comparePdfs({ filePathA: file, filePathB: other, options: {} })],
      ['Bandingkan', 'halaman', () => engine('pdf-compare-engine').comparePdfs({ filePathA: file, filePathB: other, options: {} })],
      ['Komentar', 'halaman', () => engine('pdf-review-engine').saveComments({ ...stamped, additions: [{ type: 'square', pageIndex: 0, xNorm: 0.1, yNorm: 0.1, wNorm: 0.2, hNorm: 0.1 }] })],
      ['Kompres', 'buka', () => engine('pdf-optimize-engine').compressPdf({ ...stamped, level: 'lossless' })],
      ['Kompres', 'baca', () => engine('pdf-optimize-engine').compressPdf({ ...stamped, level: 'lossless' })],
      ['Periksa aksesibilitas', 'halaman', () => engine('pdf-access-engine').checkAccessibility({ filePath: file })],
      ['Word', 'halaman', () => engine('pdf-to-office-engine').pdfToWord({ filePath: file, outputPath: p('hasil.docx') })],
      ['Gambar mini', 'halaman', () => engine('pdf-pages-engine').getPageThumbnails({ filePath: file })],
      ['Nomor halaman', 'halaman', () => engine('pdf-stamp-engine').applyWatermarkAndPageNumbers({ ...stamped, pageNumbers: { enabled: true, format: '{n}' } })],
      ['Margin', 'halaman', () => engine('pdf-stamp-engine').detectContentMargins({ filePath: file })],
      ['OCR', 'halaman', () => engine('pdf-ocr-engine').runOcrPdf({ ...stamped })],
      ['Cetak', 'buka', () => engine('pdf-print-engine').renderPrintSheets({ filePath: file })],
    ];
    for (const [name, place, work] of jobs) {
      await test(`${name}: memori habis saat langkah "${place}"`, async () => {
        for (const message of ['calloc (4096 x 8 bytes) failed', 'realloc (8388608 bytes) failed']) {
          const res = await whileFull(place, message, work);
          assert.deepEqual([res.ok, res.code], [false, 'OUT_OF_MEMORY'], `${message}: ${JSON.stringify(res)}`);
          assert.match(res.error, /[Mm]emori tidak cukup/);
          assert.doesNotMatch([res.error, res.verdictTitle, res.verdictSummary].join(' '), /rusak|alloc/);
        }
        assert.deepEqual(fs.readdirSync(tmp).sort(), ['kunci.pdf', 'sehat-2.pdf', 'sehat.pdf'], 'tidak ada hasil setengah jadi');
      });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian memori habis lolos.\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});