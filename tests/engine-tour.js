// Berkeliling ke semua pustaka yang dipakai aplikasi: memuat setiap mesin dan paket npm-nya, mengenali tulisan di satu halaman
// hasil pindai, memasang kode QR dan membacanya lagi, lalu membuat dan membaca lagi satu file Word, Excel, dan PowerPoint.
// Gagal bila ada file yang kurang.
//
// Dipakai package.test.js, dan untuk memeriksa hasil electron-builder sebelum diterbitkan (tidak ada jendela yang dibuka):
//   node tests/engine-tour.js dist/win-unpacked
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const { builtinModules, createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');

const REPO = path.join(__dirname, '..');

/** Yang dipanggil kode di src/main milik aplikasi di `root` (folder proyek atau app.asar): 'mupdf', 'zxing-wasm/reader'. */
function usedModules(root) {
  const main = path.join(root, 'src', 'main');
  const names = new Set();
  for (const file of fs.readdirSync(main).filter((f) => f.endsWith('.js'))) {
    for (const [, name] of fs.readFileSync(path.join(main, file), 'utf8').matchAll(/\b(?:require|import)\('([^'./][^':]*)'\)/g)) names.add(name);
  }
  return [...names].filter((name) => name !== 'electron' && !builtinModules.includes(name)).sort();
}

/** Nama paket npm-nya saja, tanpa bagian di dalamnya. */
const usedPackages = (root) => [...new Set(usedModules(root).map((name) => name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/')))];

async function tour(root) {
  const load = createRequire(path.join(root, 'package.json'));
  const engine = (name) => load(`./src/main/${name}`);
  const must = (res) => {
    assert.equal(res.ok, true, res.error);
    return res;
  };
  for (const name of engine('engine-registry').ENGINE_MODULES) engine(name);
  for (const name of usedModules(root)) await import(require('node:url').pathToFileURL(load.resolve(name)));

  // MuPDF milik aplikasi yang diperiksa. Salinan kedua di proses yang sama merebut pembacaan file langsung dari disk.
  const mupdf = await engine('pdf-core').getMuPDF();
  const { writeScan } = require('./scan-page');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-keliling-'));
  try {
    const scan = path.join(tmp, 'pindaian.pdf');
    writeScan(mupdf, scan, [{ text: 'Laporan Keuangan Tahunan', x: 60, y: 80, size: 20 }, { text: 'Jakarta, Oktober 2026', x: 60, y: 130, size: 16 }]);
    const ocr = engine('pdf-ocr-engine');
    const read = must(await ocr.ocrRegion({ filePath: scan, pageIndex: 0, xNorm: 0, yNorm: 0, wNorm: 1, hNorm: 1 }));
    await ocr.releaseOcrWorkers();
    assert.match(read.text, /Laporan Keuangan Tahunan/);

    const source = path.join(tmp, 'tabel.pdf');
    const doc = new mupdf.PDFDocument();
    const rows = [['Barang', 'Jumlah', 'Harga'], ['Kertas', '12', '50000'], ['Tinta', '3', '275000'], ['Map', '40', '3500']];
    const ops = rows.map((row, i) => row.map((text, j) => `BT /F1 12 Tf ${70 + j * 140} ${740 - i * 22} Td (${text}) Tj ET`).join('\n')).join('\n');
    const page = doc.addPage([0, 0, 595, 842], 0, { Font: { F1: doc.addSimpleFont(new mupdf.Font('Helvetica')) } }, ops);
    doc.insertPage(-1, page);
    fs.writeFileSync(source, doc.saveToBuffer('compress').asUint8Array());
    doc.destroy();

    const stamped = must(await engine('pdf-stamp-engine').applyQrCode({ filePath: source, text: 'https://contoh.go.id/cek?no=12', outputPath: path.join(tmp, 'kode.pdf') }));
    assert.deepEqual([stamped.qr.checked, stamped.qr.unreadable, stamped.warnings], [1, [], undefined], 'kode QR tidak terbaca lagi');

    const office = engine('pdf-to-office-engine');
    const { buildHtmlFromOfficeFile } = engine('office-to-pdf-engine');
    for (const [make, ext] of [['pdfToWord', 'docx'], ['pdfToExcel', 'xlsx'], ['pdfToPptx', 'pptx']]) {
      const outputPath = path.join(tmp, `hasil.${ext}`);
      must(await office[make]({ filePath: source, outputPath }));
      const html = JSON.stringify(await buildHtmlFromOfficeFile(outputPath));
      assert.ok(html.includes('Kertas') && html.includes('Tinta'), `isi ${ext} tidak terbaca lagi`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** Jalankan keliling yang sama dengan program hasil electron-builder, memakai isi app.asar-nya. */
function tourPackaged(folder) {
  const { productName } = require('../package.json').build;
  const asar = path.join(folder, 'resources', 'app.asar');
  const run = spawnSync(path.join(folder, `${productName}.exe`), [__filename, asar], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', windowsHide: true });
  if (run.error) console.error(run.error.message);
  return run.status ?? 1;
}

module.exports = { usedPackages, REPO };

if (require.main === module) {
  const target = path.resolve(process.argv[2] || REPO);
  if (fs.existsSync(path.join(target, 'resources', 'app.asar'))) {
    process.exitCode = tourPackaged(target);
  } else {
    process.exitCode = 1; // tetap gagal bila berhenti di tengah jalan tanpa galat
    tour(target).then(() => {
      process.exitCode = 0;
      console.log(`Semua mesin dan pustaka di ${path.basename(target)} lengkap.`);
    }, console.error);
  }
}
