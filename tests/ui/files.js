// PDF contoh untuk uji layar, dan pembacaan isinya kembali.
const fs = require('node:fs');
const path = require('node:path');
const core = require(path.resolve(__dirname, '..', '..', 'src', 'main', 'pdf-core.js'));

/** Satu halaman A4 untuk setiap isi; isinya satu baris atau daftar baris. `extra(mupdf, doc)` menambah hal lain; `options` = cara menyimpannya. */
async function makePdf(filePath, pages, extra = null, options = 'compress') {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  for (const lines of pages) {
    const text = [lines].flat().map((line, i) => `BT /F1 ${i ? 12 : 20} Tf 72 ${740 - i * 40} Td (${line}) Tj ET`).join(' ');
    doc.insertPage(-1, doc.addPage([0, 0, 595, 842], 0, doc.addObject({ Font: { F1: font } }), text));
  }
  extra?.(mupdf, doc);
  fs.writeFileSync(filePath, doc.saveToBuffer(options).asUint8Array());
  doc.destroy();
  return filePath;
}

async function read(filePath, take) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument(fs.readFileSync(filePath));
  try {
    return Array.from({ length: doc.countPages() }, (_, i) => take(doc.loadPage(i)));
  } finally {
    doc.destroy();
  }
}
/** Teks tiap halaman. */
const textsOf = (filePath) => read(filePath, (page) => page.toStructuredText().asText().replace(/\s+/g, ' ').trim());
/** Isi komentar tiap halaman. */
const notesOf = (filePath) => read(filePath, (page) => page.getAnnotations().map((a) => a.getContents()));

module.exports = { makePdf, textsOf, notesOf };
