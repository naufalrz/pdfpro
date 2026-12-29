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

// ---------- WebP ----------
/** Bungkus WebP dari potongan [nama, isi]. */
function webp(chunks) {
  const parts = chunks.map(([id, data]) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, Buffer.alloc(data.length & 1)]);
  });
  const body = Buffer.concat([Buffer.from('WEBP'), ...parts]);
  const head = Buffer.alloc(8);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
const u24 = (value) => Buffer.from([value & 255, (value >> 8) & 255, value >> 16]);
/** Potongan gambarnya saja, tanpa keterangan warna dan lainnya. */
function webpPicture(bytes) {
  const out = [];
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = bytes.readUInt32LE(at + 4);
    const id = bytes.toString('latin1', at, at + 4);
    if (/^(VP8[ L]|ALPH)$/.test(id)) out.push([id, bytes.subarray(at + 8, at + 8 + size)]);
    at += 8 + size + (size & 1);
  }
  return out;
}
/** Ukuran dan ciri WebP: 8 = ada EXIF, 2 = animasi. */
const webpHeader = (flags, width, height) => ['VP8X', Buffer.concat([Buffer.from([flags, 0, 0, 0]), u24(width - 1), u24(height - 1)])];
const exifOf = (orientation) => Buffer.from(`49492a0008000000010012010300010000000${orientation}00000000000000`, 'hex');
/** WebP yang sama dengan arah foto di data EXIF-nya. */
const turnedWebp = (bytes, orientation, width, height) => webp([webpHeader(8, width, height), ...webpPicture(bytes), ['EXIF', exifOf(orientation)]]);
/** WebP animasi dari beberapa WebP seukuran. */
function animatedWebp(frames, width, height) {
  const frame = (bytes) => Buffer.concat([u24(0), u24(0), u24(width - 1), u24(height - 1), u24(100), Buffer.from([0]), webp(webpPicture(bytes)).subarray(12)]);
  return webp([webpHeader(2, width, height), ['ANIM', Buffer.from([255, 255, 255, 255, 0, 0])], ...frames.map((bytes) => ['ANMF', frame(bytes)])]);
}

/** Foto HEIC 400 × 300 yang disimpan rebah, dengan tanda "putar 90 derajat": merah di kiri atas aslinya, biru di kanan bawah. */
const HEIC = Buffer.from('AAAAIGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZk1pSEIAAAGHbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAADhpaW5mAAAAAAACAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAAFWluZmUCAAABAAIAAEV4aWYAAAAALGlsb2MAAAAARAAAAgABAAAAAQAAAe8AAANAAAIAAAABAAAFLwAAAEYAAADOaXBycAAAAK9pcGNvAAAAFGlzcGUAAAAAAAABkAAAASwAAAB6aHZjQwEBQAAAALAAAAAAAAbwAPz9+PgBAAsDoAABABhAAQwB//8BQAAAAwCwAAADAAADAAYqAkChAAEALEIBAQFAAAADALAAAAMAAAMABqAMiATH3ypO3Lk3AQ0CBAAAAwGQAAADAZAgogABAAhEAcBxhSSbIAAAABBwaXhpAAAAAAMICAgAAAAJaXJvdAMAAAAXaXBtYQAAAAAAAAABAAEEAYIDhAAAABppcmVmAAAAAAAAAA5jZHNjAAIAAQABAAAAQGZyZWUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA45tZGF0AAADPCgBrwuQUNK6BLAapj/zif/+ofZe2v3Ow6weLXb0Re7BYADsuDYAAiDmqPJs2cThduRXxZNOC1uw1ctRm+oDdKF0FfTreLPeXPY6fWi0bh8gZMRs1wjHBat6lVm4p5kq826/DsAd8TgAABFwABYAAI0ABnLgypG1KDH/nE//9Q+y9tfudh1g8Wu3o6+P/ybNnE4Xc4X7pqaHUtoauWozfTaTjM35Ph2OwkO4s5J8qzGPs+QMmI2WPMPS8MlCezcU8yVebdkCTYra+iO7GNwACHFE8CbNnE4XfPHtyIk7q1G0LspIvs4OhqUevWcridBbo4x2QG38y+2o8MLP+F9svJrmzu9RLk0zYxAEIFX9//+4nijakVDlqReOEJnILtDjWSYgDBLWeEAfT3iMgax2pi9AlJCZ43oNn2+swRU1vgCloAUiC6n7bBQ8k98oKg83dwYzOrH/cBS0FCp6tXIJr/85Ohoc/vVqsoiX+BrhU/wxyBz1ESyqSuYWIki0QR7GZm61BaAY+48lB2J57qzLOSxCBKgWtRnVdYjaBebLJv9f8TfgB2fC2IYAJbF4ytafnoS5jRoAHObiVPQ8PD/yfCM8O8BGPZ/1sjbncu09WGd7DpVcnNPtNs+BtAAAAwAe4AAREABQgANRcBr9iX8jTrb/jdHPmCuicO8ADWAAAAMAACBAAADxAAFOAAzAAJ7sGv2JfyNOtv+N0c+YK6Jw7wANYAAAAwAAIEAAAPEAASsbgQGB+5mMvMIsKL/CgjtKyotuDXpggnNjCfGiKXXl7gvnVSSrS1k2bf9tZ4aU2cYR3/4jmDPpULdhXa2cW2iZCbpQtTEbLE3zffzL1egA61S0H2sTL5octdh4MIr+lPz+mEaSZiNhdUceCwowTznZuGbok98J7E7XfdQxOy8+vZUimFyzB7kt5QxlrMGVL7eWtNIAoHls3Rub4rmv5gYOUDH1eCwaxN1l2pnkg3n5a7bqPdOqoC7b4np5PueFm7csVQMdoAkSQLmCo/fHzIteOQGEUmVdGlKdow3x45qs7P7hH1ZphRPB11K0Gr724AA6rj5ReRAAUYAwQAAAYMZSENTGRbeQbHaHaAABKQAAAABJSSoACAAAAAMAGgEFAAEAAAAyAAAAGwEFAAEAAAA6AAAAKAEDAAEAAAACAAAAAAAAAGAAAAABAAAAYAAAAAEAAAA=', 'base64');

module.exports = { makePdf, textsOf, notesOf, HEIC, webp, webpHeader, exifOf, turnedWebp, animatedWebp };
