// Uji layanan "Buat PDF": urutan, penamaan, kegagalan sebagian, pembatalan, dan arsip ZIP.
// Konverter Office dan mesin gambar diganti tiruan; penggabungannya memakai mesin yang sebenarnya.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/main/pdf-core');
const { createPdfBuilder, kindOf } = require('../src/main/create-service');
const pages = require('../src/main/pdf-pages-engine');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-buat-'));
const at = (...parts) => path.join(dir, ...parts);

/** PDF satu halaman berisi `text`, untuk menggantikan hasil konverter yang sebenarnya. */
async function writePdf(target, text) {
  const mupdf = await core.getMuPDF();
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font('Helvetica'));
  doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, { Font: { F1: font } }, `BT /F1 18 Tf 20 100 Td (${text}) Tj ET`));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, doc.saveToBuffer('compress').asUint8Array());
  doc.destroy();
}

async function readBack(filePath) {
  const mupdf = await core.getMuPDF();
  const doc = mupdf.Document.openDocument(fs.readFileSync(filePath), 'application/pdf');
  const out = { texts: [], outline: core.readOutline(doc).map((n) => n.title) };
  for (let i = 0; i < doc.countPages(); i++) out.texts.push(doc.loadPage(i).toStructuredText().asText().trim());
  doc.destroy();
  return out;
}

function makeBuilder(log = [], { control = null, ocrError = '' } = {}) {
  return createPdfBuilder({
    tempDir: dir,
    async convertOffice({ items, ...options }, { onProgress, signal }) {
      log.push(['office', items.map((i) => path.basename(i.filePath)), options]);
      const results = [];
      for (const [i, item] of items.entries()) {
        onProgress?.({ current: i, message: `Mengubah ${path.basename(item.filePath)}` });
        if (control?.cancelAt === i) control.abort();
        if (signal?.aborted) return { ok: false, cancelled: true, results };
        if (/rusak/.test(item.filePath)) results.push({ ok: false, error: 'Dokumen ini rusak.' });
        else if (/terkunci/.test(item.filePath) && item.password !== 'rahasia') results.push({ ok: false, code: 'PASSWORD_REQUIRED', error: 'Dokumen ini berpassword.' });
        else {
          await writePdf(item.outputPath, path.basename(item.filePath));
          results.push({ ok: true, outputPath: item.outputPath, warnings: /luring/.test(item.filePath) ? ['Huruf diganti.'] : [] });
        }
      }
      return { ok: true, results };
    },
    async callJob(api, payload, onProgress) {
      log.push([api, payload]);
      if (api === 'mergePdfs') return pages.mergePdfs(payload, onProgress);
      if (api === 'runOcrPdf') {
        if (control) control.abort();
        if (ocrError) return { ok: false, error: ocrError };
        await writePdf(payload.outputPath, `dikenali: ${(await readBack(payload.filePath)).texts.join(' + ')}`);
        return { ok: true, outputPath: payload.outputPath, warnings: ['Dua kata meragukan.'] };
      }
      await writePdf(payload.outputPath, payload.imagePaths.map((p) => path.basename(p)).join(' + '));
      return { ok: true, outputPath: payload.outputPath };
    },
  });
}

const cases = {
  async 'jenis file dikenali dari ekstensinya'() {
    assert.deepEqual(['a.PDF', 'b.Docx', 'c.JPG', 'd.exe', ''].map(kindOf), ['pdf', 'office', 'image', null, null]);
  },

  async 'satu PDF: urutan asli, judul daftar isi dari nama file, gambar digabung per halaman'() {
    await writePdf(at('lampiran.pdf'), 'lampiran');
    const log = [];
    const res = await makeBuilder(log).create({
      combine: true,
      items: ['surat.docx', 'a.png', 'b.png', 'lampiran.pdf', 'c.png'].map((n) => ({ filePath: at(n) })),
      image: { imagesPerPage: 2, pageSize: 'a4' },
      office: { pageSize: 'a4' },
      outputPath: at('satu.pdf'),
    });
    assert.ok(res.ok, res.error);
    const made = await readBack(at('satu.pdf'));
    assert.deepEqual(made.texts, ['surat.docx', 'a.png + b.png', 'lampiran', 'c.png']);
    assert.deepEqual(made.outline, ['surat', 'a', 'lampiran', 'c']);
    assert.deepEqual(log[0], ['office', ['surat.docx'], { pageSize: 'a4' }]);
    assert.equal(log[1][1].imagesPerPage, 2);
  },

  async 'satu PDF: satu gambar per halaman tetap punya judul sendiri-sendiri'() {
    const res = await makeBuilder().create({ combine: true, items: [{ filePath: at('a.png') }, { filePath: at('b.png') }], outputPath: at('foto.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('foto.pdf'))).outline, ['a', 'b']);
  },

  async 'gabungan: halaman antarfile mengikuti susunan, termasuk dokumen Office dan gambar di antaranya'() {
    const kontrak = at('kontrak.pdf');
    for (const n of [1, 2]) await writePdf(at(`k${n}.pdf`), `kontrak ${n}`);
    assert.ok((await makeBuilder().merge({ items: [1, 2].map((n) => ({ filePath: at(`k${n}.pdf`) })), outputPath: kontrak })).ok);
    const items = [{ filePath: kontrak }, { filePath: at('surat.docx') }, { filePath: at('lampiran.pdf') }];
    await writePdf(at('lampiran.pdf'), 'lampiran');
    const res = await makeBuilder().merge({ items, pageOrder: [[0, 1], [1, null], [2, 0], [0, 0]], outputPath: at('selang.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('selang.pdf'))).texts, ['kontrak 2', 'surat.docx', 'lampiran', 'kontrak 1']);
  },

  async 'satu PDF: file yang gagal menghentikan proses dan tidak meninggalkan hasil'() {
    const res = await makeBuilder().create({ combine: true, items: [{ filePath: at('baik.docx') }, { filePath: at('rusak.docx') }], outputPath: at('batal.pdf') });
    assert.equal(res.ok, false);
    assert.match(res.error, /rusak\.docx: Dokumen ini rusak/);
    assert.equal(fs.existsSync(at('batal.pdf')), false);
  },

  async 'terpisah: nama yang sudah ada tidak ditimpa, file bernama sama tidak bertabrakan'() {
    const out = at('keluar');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'surat.pdf'), 'lama');
    const res = await makeBuilder().create({
      items: [{ filePath: at('x', 'surat.docx') }, { filePath: at('y', 'surat.docx') }, { filePath: at('surat.png') }],
      outputMode: 'folder',
      outputDir: out,
    });
    assert.ok(res.ok, res.error);
    assert.deepEqual(res.results.map((r) => r.outputFileName), ['surat (2).pdf', 'surat (3).pdf', 'surat (4).pdf']);
    assert.equal(fs.readFileSync(path.join(out, 'surat.pdf'), 'utf8'), 'lama');
    assert.equal(res.outputDir, out);
  },

  async 'terpisah: sebagian gagal tetap dilaporkan per file'() {
    const res = await makeBuilder().create({ items: [{ filePath: at('p', 'luring.docx') }, { filePath: at('p', 'rusak.docx') }], outputMode: 'same' });
    assert.ok(res.ok, res.error);
    assert.deepEqual([res.createdCount, res.failedCount], [1, 1]);
    assert.equal(res.results[0].outputPath, at('p', 'luring.pdf'));
    assert.deepEqual(res.warnings, ['luring.docx: Huruf diganti.', 'rusak.docx: Dokumen ini rusak.']);
    const none = await makeBuilder().create({ items: [{ filePath: at('p', 'rusak.docx') }] });
    assert.deepEqual([none.ok, none.error], [false, 'Dokumen ini rusak.']);
  },

  async 'satu file: ditulis ke nama yang dipilih pengguna, bukan nama otomatis'() {
    const res = await makeBuilder().create({ items: [{ filePath: at('p', 'surat.docx') }], outputPath: at('pilihan saya.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual([res.outputPath, res.outputFileName], [at('pilihan saya.pdf'), 'pilihan saya.pdf']);
    assert.deepEqual((await readBack(at('pilihan saya.pdf'))).texts, ['surat.docx']);
  },

  async 'dokumen berpassword: barisnya dikenali, lalu berhasil setelah password diisi'() {
    const items = [{ filePath: at('p', 'bebas.docx') }, { filePath: at('p', 'terkunci.docx') }];
    const apart = await makeBuilder().create({ items, outputMode: 'folder', outputDir: at('kunci') });
    assert.deepEqual(apart.results.map((r) => r.code), [undefined, 'PASSWORD_REQUIRED']);
    const joined = await makeBuilder().create({ combine: true, items, outputPath: at('kunci.pdf') });
    assert.deepEqual([joined.ok, joined.code, joined.filePath], [false, 'PASSWORD_REQUIRED', items[1].filePath]);
    items[1].password = 'rahasia';
    assert.ok((await makeBuilder().create({ combine: true, items, outputPath: at('kunci.pdf') })).ok);
  },

  async 'terpisah ke ZIP berisi semua hasil'() {
    const zipPath = at('arsip.zip');
    const res = await makeBuilder().create({ items: [{ filePath: at('q', 'satu.docx') }, { filePath: at('q', 'dua.png') }], outputMode: 'zip', zipPath });
    assert.ok(res.ok, res.error);
    const zip = await require('jszip').loadAsync(fs.readFileSync(zipPath));
    assert.deepEqual(Object.keys(zip.files).sort(), ['dua.pdf', 'satu.pdf']);
    assert.match((await zip.file('satu.pdf').async('string')).slice(0, 5), /%PDF-/);
  },

  async 'pembatalan di tengah jalan'() {
    const abort = new AbortController();
    const control = { cancelAt: 1, abort: () => abort.abort() };
    const res = await makeBuilder([], { control }).create({ combine: true, items: [{ filePath: at('a.docx') }, { filePath: at('b.docx') }], outputPath: at('tidak.pdf') }, { signal: abort.signal });
    assert.deepEqual([res.ok, res.cancelled], [false, true]);
    assert.equal(fs.existsSync(at('tidak.pdf')), false);
  },

  async 'teks dikenali: satu PDF sekaligus, PDF terpisah satu per satu, dan Office tidak ikut'() {
    const log = [];
    const one = await makeBuilder(log).create({ combine: true, items: [{ filePath: at('hal1.png') }, { filePath: at('hal2.png') }], ocr: { language: 'ind' }, outputPath: at('pindaian.pdf') });
    assert.ok(one.ok, one.error);
    assert.deepEqual((await readBack(at('pindaian.pdf'))).texts, ['dikenali: hal1.png + hal2.png']);
    assert.deepEqual([one.outputPath, one.outputSize, one.warnings], [at('pindaian.pdf'), fs.statSync(at('pindaian.pdf')).size, ['Dua kata meragukan.']]);
    const asked = log.filter(([api]) => api === 'runOcrPdf');
    assert.deepEqual([asked.length, asked[0][1].language], [1, 'ind']);

    const apart = await makeBuilder(log).create({ items: ['p.png', 'q.docx', 'r.png'].map((n) => ({ filePath: at(n) })), ocr: {}, outputMode: 'folder', outputDir: at('terpisah-ocr') });
    assert.ok(apart.ok, apart.error);
    assert.deepEqual(await Promise.all(apart.results.map(async (r) => (await readBack(r.outputPath)).texts[0])), ['dikenali: p.png', 'q.docx', 'dikenali: r.png']);
    assert.deepEqual(fs.readdirSync(at('terpisah-ocr')).sort(), ['p.pdf', 'q.pdf', 'r.pdf']);
  },

  async 'teks gagal dikenali: PDF-nya tetap jadi dan sebabnya disampaikan; dibatalkan: tidak ada file'() {
    const res = await makeBuilder([], { ocrError: 'Data bahasa tidak ada.' }).create({ combine: true, items: [{ filePath: at('hal1.png') }, { filePath: at('hal2.png') }], ocr: {}, outputPath: at('tanpa-teks.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('tanpa-teks.pdf'))).texts, ['hal1.png', 'hal2.png']);
    assert.deepEqual(res.warnings, ['Teksnya tidak bisa dikenali: Data bahasa tidak ada.']);
    const control = new AbortController();
    const stopped = await makeBuilder([], { control }).create({ combine: true, items: [{ filePath: at('hal1.png') }, { filePath: at('hal2.png') }], ocr: {}, outputPath: at('dihentikan.pdf') }, { signal: control.signal });
    assert.deepEqual([stopped.ok, stopped.cancelled, fs.existsSync(at('dihentikan.pdf'))], [false, true, false]);
  },

  async 'gabung: gambar diserahkan ke mesin penggabung, Office diubah dulu'() {
    const log = [];
    await writePdf(at('isi.pdf'), 'isi');
    const res = await makeBuilder(log).merge({ items: [{ filePath: at('surat.docx') }, { filePath: at('isi.pdf'), pageRange: '1' }], addBookmarks: false, imagePageSize: 'auto', outputPath: at('gabung.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('gabung.pdf'))).texts, ['surat.docx', 'isi']);
    const sent = log.at(-1)[1];
    assert.deepEqual([sent.addBookmarks, sent.imagePageSize, sent.items[1].pageRange], [false, 'auto', '1']);
  },

  async 'jenis file asing dan daftar kosong ditolak dengan jelas'() {
    assert.match((await makeBuilder().create({ items: [{ filePath: at('a.exe') }] })).error, /a\.exe.*bukan jenis file/);
    assert.match((await makeBuilder().create({ items: [] })).error, /Tambahkan file/);
  },

  async 'folder kerja sementara selalu dibersihkan'() {
    await new Promise((done) => setTimeout(done, 200));
    assert.deepEqual(fs.readdirSync(dir).filter((n) => n.startsWith('pdfpro-buat-')), []);
  },
};

(async () => {
  let failed = 0;
  for (const [name, run] of Object.entries(cases)) {
    try {
      await run();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.error(`  GAGAL  ${name}\n${err.stack}`);
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(failed ? `${failed} uji gagal` : `Semua ${Object.keys(cases).length} uji layanan Buat PDF lolos`);
  process.exit(failed ? 1 : 0);
})();
