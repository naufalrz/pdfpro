// Uji layanan "Buat PDF": urutan, penamaan, kegagalan sebagian, pembatalan, dan arsip ZIP.
// Konverter Office dan mesin gambar diganti tiruan; penggabungannya memakai mesin yang sebenarnya.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const core = require('../src/main/pdf-core');
const { createPdfBuilder, kindOf } = require('../src/main/create-service');
const pages = require('../src/main/pdf-pages-engine');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'uji-buat-'));
const at = (...parts) => path.join(dir, ...parts);
const PHOTO = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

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
    async convertPicture(filePath, { folder }) {
      if (!/\.(webp|heic)$/.test(filePath)) return { ok: true, filePath };
      if (/rusak/.test(filePath)) return { ok: false, code: 'BROKEN', error: 'File ini rusak.' };
      if (/ponsel\d/.test(filePath)) return { ok: false, code: 'NO_DECODER', error: 'Windows belum bisa membuka foto HEIC.' };
      fs.mkdirSync(folder, { recursive: true });
      if (/dipegang/.test(filePath)) {
        // Dibatalkan, tetapi program pembacanya baru melepas foldernya sesaat kemudian
        const holder = spawn(process.execPath, ['-e', 'console.log(1); setTimeout(() => {}, 250)'], { cwd: folder, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
        await new Promise((ready) => holder.stdout.once('data', ready));
        return { ok: false, cancelled: true, error: 'Dibatalkan.' };
      }
      const made = path.join(folder, `${path.basename(filePath, path.extname(filePath))}.png`);
      fs.writeFileSync(made, /cacat/.test(filePath) ? 'isi cacat' : PHOTO);
      return { ok: true, filePath: made, ...(/gerak/.test(filePath) ? { warnings: ['Hanya bingkai pertama.'] } : {}) };
    },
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
      if (api === 'tidyScan') {
        const { texts } = await readBack(payload.filePath);
        if (/rapi/.test(texts[0])) return { ok: false, code: 'NOTHING_TO_TIDY', error: 'Tidak ada yang perlu dirapikan.' };
        if (/gagal/.test(texts[0])) return { ok: false, error: 'Memori komputer tidak cukup.' };
        if (/ditahan/.test(texts[0])) return { ok: true, cleaned: [0], straightened: [], warnings: [] }; // antivirus menahan filenya, jadi tidak bisa dipindahkan
        await writePdf(payload.outputPath, `bersih: ${texts.join(' + ')}`);
        return { ok: true, cleaned: [0], straightened: [0], warnings: [] };
      }
      if (api === 'runOcrPdf') {
        if (control) control.abort();
        if (ocrError) return { ok: false, error: ocrError };
        await writePdf(payload.outputPath, `dikenali: ${(await readBack(payload.filePath)).texts.join(' + ')}`);
        return { ok: true, outputPath: payload.outputPath, warnings: ['Dua kata meragukan.'] };
      }
      const [bad, good] = [/hancur/, null].map((mark) => payload.imagePaths.filter((p) => /hancur/.test(p) === Boolean(mark)));
      const skipped = bad.map((filePath) => ({ filePath, fileName: path.basename(filePath), error: 'File PNG rusak.' }));
      if (!good.length) return { ok: false, error: `Tidak ada gambar valid yang berhasil dikonversi. ${skipped[0].fileName}: ${skipped[0].error}`, skipped };
      await writePdf(payload.outputPath, good.map((p) => path.basename(p)).join(' + '));
      return { ok: true, outputPath: payload.outputPath, skipped, ...(skipped.length ? { warnings: [`${skipped.length} gambar dilewati: ${skipped[0].fileName}`] } : {}) };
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

  async 'hasil lama yang sebentar masih dipegang pembacanya tetap bisa diganti'() {
    const zipPath = at('dipakai.zip');
    fs.writeFileSync(zipPath, 'arsip lama');
    const { renameSync } = fs;
    const refused = new Map();
    fs.renameSync = (from, to) => {
      refused.set(to, (refused.get(to) || 0) + 1);
      if (refused.get(to) <= 2) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return renameSync(from, to);
    };
    try {
      const zipped = await makeBuilder().create({ items: [{ filePath: at('q', 'satu.docx') }], outputMode: 'zip', zipPath });
      assert.ok(zipped.ok, zipped.error);
      const read = await makeBuilder().create({ items: [{ filePath: at('foto.png') }], ocr: { language: 'ind' }, outputPath: at('dipakai.pdf') });
      assert.deepEqual([read.ok, read.warnings], [true, ['foto.png: Dua kata meragukan.']], read.error);
    } finally {
      fs.renameSync = renameSync;
    }
    const mine = [...refused].filter(([to]) => !to.includes('pdfpro-buat-')); // tanpa yang diganti di folder kerja
    assert.deepEqual(mine, [[zipPath, 3], [at('dipakai.pdf'), 3]]);
    assert.equal(fs.readFileSync(zipPath).subarray(0, 2).toString(), 'PK');
    assert.deepEqual((await readBack(at('dipakai.pdf'))).texts, ['dikenali: foto.png']);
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

  async 'foto dokumen dirapikan sebelum teksnya dikenali; Office dan PDF di daftar tidak ikut, dan yang gagal tetap jadi'() {
    const log = [];
    await writePdf(at('isi.pdf'), 'isi');
    const items = ['kuning.png', 'surat.docx', 'isi.pdf', 'rapi.png', 'gagal.png'].map((n) => ({ filePath: at(n) }));
    const one = await makeBuilder(log).create({ combine: true, items, tidy: true, outputPath: at('dirapikan.pdf') });
    assert.ok(one.ok, one.error);
    assert.deepEqual((await readBack(at('dirapikan.pdf'))).texts, ['bersih: kuning.png', 'surat.docx', 'isi', 'rapi.png', 'gagal.png']);
    assert.deepEqual([one.tidied, one.warnings], [1, ['gagal.png: Gambarnya tidak bisa dirapikan: Memori komputer tidak cukup.']]);
    assert.equal(log.filter(([api]) => api === 'tidyScan').length, 3);
    const held = await makeBuilder().create({ combine: true, items: [{ filePath: at('kuning.png') }, { filePath: at('ditahan.png') }], tidy: true, outputPath: at('ditahan.pdf') });
    assert.ok(held.ok, held.error);
    assert.deepEqual([(await readBack(at('ditahan.pdf'))).texts, held.tidied], [['bersih: kuning.png', 'ditahan.png'], 1]);
    assert.match(held.warnings.join(), /^ditahan\.png: Gambarnya tidak bisa dirapikan: /);

    const apart = await makeBuilder().create({ items: items.slice(0, 2), tidy: true, ocr: {}, outputMode: 'folder', outputDir: at('rapi-terpisah') });
    assert.deepEqual(await Promise.all(apart.results.map(async (r) => (await readBack(r.outputPath)).texts[0])), ['dikenali: bersih: kuning.png', 'surat.docx']);
    assert.deepEqual([apart.tidied, fs.readdirSync(at('rapi-terpisah')).sort()], [1, ['kuning.pdf', 'surat.pdf']]);
    const plain = [];
    await makeBuilder(plain).create({ items: items.slice(0, 1), outputMode: 'folder', outputDir: at('rapi-terpisah') });
    assert.ok(!plain.some(([api]) => api === 'tidyScan'), 'tanpa diminta, gambarnya tidak diubah');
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

  async 'PDF terpisah dibatalkan: yang sudah jadi disebut, dan yang belum selesai dikenali tidak ada di folder pengguna'() {
    const names = ['surat.docx', 'p.png', 'isi.pdf'];
    await writePdf(at('isi.pdf'), 'isi');
    const items = names.map((n) => ({ filePath: at(n) }));
    const run = (extra, of = items) => {
      const control = new AbortController(); // menekan Batalkan selagi teksnya dikenali
      return makeBuilder([], { control }).create({ items: of, tidy: true, ocr: {}, outputMode: 'folder', outputDir: at('batal-terpisah'), ...extra }, { signal: control.signal });
    };
    const res = await run();
    assert.deepEqual([res.ok, res.stopped, res.unfinished, res.createdCount, res.failedCount], [true, true, 2, 1, 0]);
    assert.deepEqual(res.results.map((r) => [r.filePath, r.ok, Boolean(r.unfinished)]), [[items[0].filePath, true, false], [items[1].filePath, false, true], [items[2].filePath, false, true]]);
    assert.deepEqual([res.warnings, fs.readdirSync(at('batal-terpisah'))], [[], ['surat.pdf']]);
    assert.equal((await run({}, items.slice(1))).cancelled, true);
    assert.equal((await run({ outputMode: 'zip', zipPath: at('batal.zip') })).cancelled, true, 'tanpa arsipnya tidak ada yang jadi');
    fs.writeFileSync(at('foto-lama.pdf'), 'isi lama');
    assert.equal((await run({ outputPath: at('foto-lama.pdf') }, items.slice(1, 2))).cancelled, true);
    assert.equal(fs.readFileSync(at('foto-lama.pdf'), 'utf8'), 'isi lama', 'file yang akan diganti baru diganti sesudah semuanya selesai');
    assert.deepEqual([fs.readdirSync(at('batal-terpisah')), fs.existsSync(at('batal.zip'))], [['surat.pdf'], false]);

    const control = new AbortController();
    const office = await makeBuilder([], { control: { cancelAt: 1, abort: () => control.abort() } }).create({ items: ['a.docx', 'b.docx'].map((n) => ({ filePath: at('batal', n) })) }, { signal: control.signal });
    assert.deepEqual([office.stopped, office.results.map((r) => r.outputFileName)], [true, ['a.pdf', undefined]]);
  },

  async 'hasil yang tidak bisa ditempatkan disebut sebabnya, dan yang lain tetap jadi'() {
    fs.mkdirSync(at('tempat'));
    fs.mkdirSync(at('tempat', 'x.pdf'));
    const res = await makeBuilder().create({ items: [{ filePath: at('x.png') }], ocr: {}, outputPath: at('tempat', 'x.pdf') });
    assert.equal(res.ok, false);
    assert.match(res.error, /"x\.pdf" tidak bisa ditulis karena sudah ada folder dengan nama itu/);
    assert.deepEqual(fs.readdirSync(at('tempat')), ['x.pdf']);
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

  async 'WebP dan HEIC: diubah dulu, urutan dan judulnya tetap, dan gambar yang sama boleh dipakai dua kali'() {
    const log = [];
    const items = ['a.webp', 'b.heic', 'a.webp', 'c.png'].map((n) => ({ filePath: at(n) }));
    const res = await makeBuilder(log).create({ combine: true, items, image: { imagesPerPage: 3 }, outputPath: at('ponsel.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('ponsel.pdf'))).texts, ['a.png + b.png + a.png + c.png']);
    const apart = await makeBuilder().create({ items: items.slice(0, 2), outputMode: 'folder', outputDir: at('webp-terpisah') });
    assert.deepEqual(apart.results.map((r) => [r.filePath, r.outputFileName]), [[at('a.webp'), 'a.pdf'], [at('b.heic'), 'b.pdf']]);
    const moving = [{ filePath: at('a.png') }, { filePath: at('gerak.webp') }];
    const note = 'gerak.webp: Hanya bingkai pertama.';
    for (const perPage of [1, 2]) assert.deepEqual((await makeBuilder().create({ combine: true, items: moving, image: { imagesPerPage: perPage }, outputPath: at('gerak.pdf') })).warnings, [note]);
    assert.deepEqual((await makeBuilder().merge({ items: moving.slice(1), outputPath: at('gerak.pdf') })).warnings, [note]);
    assert.deepEqual((await makeBuilder().create({ items: moving, outputMode: 'folder', outputDir: at('gerak') })).warnings, [note]);
    await writePdf(at('isi.pdf'), 'isi');
    const merged = await makeBuilder(log).merge({ items: [{ filePath: at('a.webp') }, { filePath: at('isi.pdf') }, { filePath: at('a.webp') }], outputPath: at('gabung-webp.pdf') });
    assert.ok(merged.ok, merged.error);
    const made = await readBack(at('gabung-webp.pdf'));
    assert.deepEqual([made.texts, made.outline], [['', 'isi', ''], ['a', 'isi', 'a']]);
  },

  async 'gambar yang tidak terbaca: disebut namanya, ditandai barisnya, dan yang lain tetap dibuat'() {
    const items = ['baik.png', 'rusak.webp', 'hancur.png', 'ponsel1.heic', 'ponsel2.heic', 'program.exe', 'hilang.pdf'].map((n) => ({ filePath: at('s', n) }));
    const apart = await makeBuilder().create({ items, outputMode: 'folder', outputDir: at('sebagian') });
    assert.ok(apart.ok, apart.error);
    assert.deepEqual(fs.readdirSync(at('sebagian')), ['baik.pdf']);
    assert.deepEqual([apart.createdCount, apart.failedCount], [1, 6]);
    assert.deepEqual(apart.results.map((r) => r.error), [undefined, 'File ini rusak.', 'File PNG rusak.', 'Windows belum bisa membuka foto HEIC.', 'Windows belum bisa membuka foto HEIC.', '"program.exe" bukan jenis file yang bisa dijadikan PDF.', 'File tidak ditemukan.']);

    const joined = await makeBuilder().create({ combine: true, items: items.slice(0, 5), outputPath: at('tidak-jadi.pdf') });
    assert.equal(joined.ok, false);
    assert.equal(joined.error, '4 file tidak bisa dipakai. rusak.webp: File ini rusak. hancur.png: File PNG rusak. ponsel1.heic, ponsel2.heic: Windows belum bisa membuka foto HEIC.');
    assert.deepEqual(joined.failed.map((f) => f.filePath), items.slice(1, 5).map((i) => i.filePath));
    assert.equal(fs.existsSync(at('tidak-jadi.pdf')), false);

    const merged = await makeBuilder().merge({ items: [items[0], items[1]], outputPath: at('tidak-jadi.pdf') });
    assert.deepEqual([merged.ok, merged.error, merged.filePath, merged.code], [false, 'rusak.webp: File ini rusak.', items[1].filePath, 'BROKEN']);
    const refused = await makeBuilder().merge({ items: [{ filePath: at('a.webp') }, { filePath: at('cacat.webp') }], outputPath: at('tidak-jadi.pdf') });
    assert.deepEqual([refused.ok, refused.filePath], [false, at('cacat.webp')]);
    assert.match(refused.error, /cacat\.webp/, 'yang disebut nama aslinya, bukan file sementaranya');
    const odd = await makeBuilder().merge({ items: [{ filePath: at('a.webp') }, { filePath: at('cacat $& $1.webp') }], outputPath: at('tidak-jadi.pdf') });
    assert.ok(odd.error.startsWith('"cacat $& $1.webp": '), odd.error);
  },

  async 'beberapa gambar per halaman: yang tidak terbaca dilewati, disebut, dan ditandai barisnya'() {
    const items = ['a.png', 'rusak.webp', 'hancur.png', 'b.webp'].map((n) => ({ filePath: at(n) }));
    const res = await makeBuilder().create({ combine: true, items, image: { imagesPerPage: 4 }, outputPath: at('lembar.pdf') });
    assert.ok(res.ok, res.error);
    assert.deepEqual((await readBack(at('lembar.pdf'))).texts, ['a.png + b.png']);
    assert.deepEqual(res.skipped, [{ filePath: at('rusak.webp'), error: 'File ini rusak.', code: 'BROKEN' }, { filePath: at('hancur.png'), error: 'File PNG rusak.' }]);
    assert.match(res.warnings.join(' '), /1 gambar dilewati\. rusak\.webp: File ini rusak\./);
  },

  async 'jenis file asing dan daftar kosong ditolak dengan jelas'() {
    assert.match((await makeBuilder().create({ items: [{ filePath: at('a.exe') }] })).error, /a\.exe.*bukan jenis file/);
    assert.match((await makeBuilder().create({ items: [] })).error, /Tambahkan file/);
  },

  async 'folder kerja sementara selalu dibersihkan'() {
    // berkali-kali, karena dua penghapusan yang bertabrakan hanya kadang-kadang meninggalkan sisa
    const items = ['a.webp', 'b.heic', 'a.png'].map((n) => ({ filePath: at(n) }));
    for (let i = 0; i < 40; i++) assert.ok((await makeBuilder().create({ combine: true, items, image: { imagesPerPage: 4 }, outputPath: at('bersih.pdf') })).ok);
    assert.equal((await makeBuilder().create({ combine: true, items: [{ filePath: at('dipegang.heic') }], outputPath: at('batal.pdf') })).cancelled, true);
    // Tanpa jeda: aplikasi yang ditutup atau diperbarui berhenti begitu pekerjaannya dilaporkan selesai.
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
