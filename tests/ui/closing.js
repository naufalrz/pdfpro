// Menutup aplikasi selagi beberapa pekerjaan berjalan: semuanya berhenti, aplikasinya benar-benar berakhir, dan tidak ada sisanya.
//   npm run test:ui
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

// Folder sementara sendiri: yang diperiksa di sini adalah sisanya, dan uji lain bisa sedang berjalan.
const own = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-tutup-'));
process.env.TEMP = process.env.TMP = own;

const { start } = require('./app');
const { makePdf } = require('./files');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-tutup-'));
const at = (...names) => path.join(tmp, ...names);
const q = JSON.stringify;
const WORK = /^pdfpro-(?!uji-)/;
const other = path.join(os.tmpdir(), 'pdfpro-sesi-1-milik-lain'); // dokumen yang sedang dibuka aplikasi lain
fs.mkdirSync(other);
const before = new Set(fs.readdirSync(os.tmpdir()));
const leftovers = () => fs.readdirSync(os.tmpdir()).filter((name) => WORK.test(name) && !before.has(name));

async function run() {
  fs.mkdirSync(at('hasil'));
  const pages = Array.from({ length: 30 }, (_, i) => at(`halaman-${i}.html`));
  for (const file of pages) fs.writeFileSync(file, `<!doctype html><title>Laporan</title>${'<p>Hasil kebun naik dibanding tahun lalu karena hujan merata.</p>'.repeat(3000)}`);
  const code = (page, line) => crypto.createHash('sha256').update(`${page}-${line}`).digest('hex'); // teks yang tidak bisa dimampatkan
  const letter = await makePdf(at('Surat.pdf'), Array.from({ length: 120 }, (_, page) => Array.from({ length: 40 }, (_x, line) => code(page, line))), undefined, '');
  const silent = http.createServer(() => {}).listen(0, '127.0.0.1'); // situs yang tidak pernah menjawab
  await new Promise((resolve) => silent.once('listening', resolve));
  // Listriknya padam selagi dua hasil ditulis: satu masih ditulis, satu sudah lengkap dan sedang menggantikan tujuannya
  const [cut, complete] = [1, 2].map((n) => at(`.pdfpro-1-${Date.now() - n * 1000}-abc.tmp`));
  for (const file of [cut, complete]) fs.writeFileSync(file, 'isi');
  const notes = path.join(electron.app.getPath('userData'), 'sisa');
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, `${path.basename(cut)}.sisa`), cut);

  const { win, page, step, finish, sleep, asked, clipboard, problems } = await start();
  const wait = async (done, what, ms = 20000) => {
    for (const end = Date.now() + ms; !done(); await sleep(50)) if (Date.now() > end) throw new Error(`Terlalu lama menunggu: ${what}`);
  };

  await step('Aplikasi yang dibuka lagi sesudah mati mendadak membuang hasil yang baru setengah tertulis', async () => {
    await wait(() => !fs.readdirSync(notes).length, 'catatan sisanya habis');
    assert.deepEqual([cut, complete].map((file) => fs.existsSync(file)), [false, true]);
  });

  const made = () => fs.readdirSync(at('hasil')).length;

  await step('Menutup aplikasi selagi dokumen diubah dan halaman web ditunggu: berhenti saat itu juga, tanpa sisa', async () => {
    const picture = electron.nativeImage.createFromBitmap(Buffer.alloc(60 * 40 * 4, 150), { width: 60, height: 40 }).toPNG();
    await clipboard.write([new electron.ClipboardItem({ 'image/png': new Blob([picture]) })]);
    const pasted = [];
    for (let i = 0; i < 3; i++) pasted.push(await page('return window.pdfApi.clipboardImageFile()'));
    assert.ok(pasted.every((p) => p.ok));
    page(`window.uji = window.pdfApi.fixAccessibility({ filePath: ${q(letter)}, autoTag: true, outputPath: ${q(at('bertag.pdf'))} }); null`);
    await wait(() => leftovers().some((name) => /-akses-/.test(name)), 'perbaikan aksesibilitas dimulai');
    await page('await window.pdfApi.cancelJob(window.pdfApi.lastJobId()); await window.uji');
    assert.deepEqual(leftovers().filter((name) => /-akses-/.test(name)), [], 'salinan dokumen pekerjaan yang dibatalkan langsung dibuang');
    // Sisa dari proses mesin yang baru dibuang saat ditutup: hasil Kompres yang masih menunggu jawaban pengguna
    const small = await page(`return window.pdfApi.compressPdf({ filePath: ${q(letter)}, level: 'target', targetBytes: 20480, outputPath: ${q(at('kecil.pdf'))} })`);
    assert.equal(small.code, 'TARGET_MISSED');
    page(`window.pdfApi.captureWebPage({ url: 'http://127.0.0.1:${silent.address().port}/' }); null`);
    page(`window.pdfApi.createPdfs({ items: ${q(pages.map((filePath) => ({ filePath })))}, outputMode: 'folder', outputDir: ${q(at('hasil'))}, office: { engine: 'builtin' } }); null`);
    await wait(() => made() >= 2, 'dokumen pertama');
    assert.deepEqual([...new Set(leftovers().map((name) => name.split('-')[1]))].sort(), ['buat', 'kecil', 'klip', 'office', 'web']);

    const held = fs.openSync(pasted[0].filePath, fs.constants.O_RDWR | 0x10000000); // satu file dipegang program lain, misalnya antivirus
    let quitting = false;
    electron.app.once('will-quit', (event) => {
      event.preventDefault(); // pemeriksaannya masih perlu berjalan
      quitting = true;
    });
    win.close();
    await wait(() => win.isDestroyed(), 'jendela tertutup');
    const finished = made();
    await wait(() => quitting, 'aplikasi berakhir', 8000);
    assert.match(asked[0].detail, /Membuat PDF[^]*Hasil yang belum selesai tidak akan disimpan/);
    assert.equal(asked.length, 1, 'tidak ada kotak pesan galat sesudahnya');
    assert.deepEqual(electron.BrowserWindow.getAllWindows(), []);
    assert.ok(made() <= finished, 'dokumen berikutnya masih diubah sesudah jendelanya tertutup');
    assert.deepEqual(leftovers(), [path.basename(path.dirname(pasted[0].filePath))], 'hanya yang sedang dipegang yang tertinggal');
    assert.ok(fs.existsSync(other), 'folder milik aplikasi lain ikut dihapus');
    fs.closeSync(held);
    problems.length = 0; // file yang dipegang program lain dicatat, dan itu memang diharapkan
  });

  silent.closeAllConnections();
  silent.close();
  for (const name of leftovers()) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  finish();
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
