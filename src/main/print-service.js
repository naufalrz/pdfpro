// ============================================================================
// PRINT SERVICE — mengirim lembar yang sudah disiapkan mesin cetak ke printer Windows lewat jendela tersembunyi: sebagai
// gambar di halaman HTML, atau sebagai PDF berisi teks aslinya di penampil PDF bawaan. Berjalan di proses utama karena
// membutuhkan BrowserWindow.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { reportError } = require('./error-report');

const MICRONS_PER_PT = 25400 / 72;

// Sejak Electron 36 daftar printernya tidak lagi menyebut mana yang bawaan dan mana yang offline, jadi ditanyakan ke Windows.
const system32 = (...parts) => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', ...parts);
/** Keluaran program Windows; kosong bila gagal, terlalu lama, atau dilarang admin kantor (yang terakhir langsung melempar galat). */
const outputOf = (exe, args, { timeout, encoding }) =>
  new Promise((resolve) => execFile(exe, args, { windowsHide: true, timeout, encoding }, (err, stdout) => resolve(err ? '' : String(stdout)))).catch(() => '');

const askDefaultPrinter = () => outputOf(system32('reg.exe'), ['query', 'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows', '/v', 'Device'], { timeout: 2000, encoding: 'latin1' });

/** Printer bawaan menurut keluaran reg.exe: "Device    REG_SZ    <nama>,winspool,Ne00:". null bila tidak diketahui. */
function defaultPrinterIn(output, names) {
  const name = /^\s*Device\s+REG_SZ\s+(.+?),[^,\r\n]*,[^,\r\n]*$/im.exec(output)?.[1];
  if (!name) return null;
  if (names.includes(name)) return name;
  // reg.exe menulis huruf di luar ASCII dengan kode halaman DOS, jadi bagian itu tidak ikut dibandingkan.
  const plain = (text) => text.replace(/[^\x20-\x3e\x40-\x7e]+/g, '?');
  const alike = names.filter((n) => plain(n) === plain(name));
  return alike.length === 1 ? alike[0] : null;
}

/** Printer yang menurut Windows sedang offline. Bertanya lewat WMI butuh sekitar satu detik, jadi dipanggil setelah dialognya tampil. */
const OFFLINE_SCRIPT = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Printer | Where-Object { $_.WorkOffline -or $_.PrinterStatus -eq 7 -or ($_.PrinterState -band 128) } | ForEach-Object { $_.Name }`;
async function listOfflinePrinters(ask = () => outputOf(system32('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', OFFLINE_SCRIPT], { timeout: 15000, encoding: 'utf8' })) {
  return (await ask()).split(/\r?\n/).filter(Boolean);
}

async function listSystemPrinters(parentWindow, askDefault = askDefaultPrinter) {
  try {
    if (!parentWindow || parentWindow.isDestroyed()) return { ok: true, printers: [] };
    const [found, answer] = await Promise.all([parentWindow.webContents.getPrintersAsync(), askDefault().catch(() => '')]);
    const main = defaultPrinterIn(answer, (found || []).map((p) => p.name));
    const printers = (found || []).map((p) => ({ name: p.name, displayName: p.displayName || p.name, isDefault: p.name === main, description: p.description || '' }));
    printers.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.displayName.localeCompare(b.displayName));
    // Tanpa nama, Windows sendiri yang memilih printer bawaannya. Lebih baik daripada printer pertama menurut abjad.
    if (printers.length && !main) printers.unshift({ name: '', displayName: 'Printer bawaan Windows', isDefault: false, description: '' });
    return { ok: true, printers };
  } catch (err) {
    reportError('print-service', err);
    return { ok: false, printers: [], error: 'Daftar printer tidak bisa dibaca. Periksa layanan Print Spooler Windows.', detail: err?.message };
  }
}

function buildPrintHtml(files, widthMm, heightMm) {
  const pages = files.map((f) => `<div class="p"><img src="${pathToFileURL(f).href.replace(/&/g, '&amp;')}"></div>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>PDF Studio Pro</title><style>
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0 }
html, body { margin: 0; padding: 0; background: #fff }
.p { width: ${widthMm}mm; height: ${heightMm}mm; overflow: hidden; break-after: page }
.p:last-child { break-after: auto }
.p img { display: block; width: 100%; height: 100% }
</style></head><body>${pages}</body></html>`;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Penampil PDF bawaan tidak punya acara "selesai dimuat" untuk proses utama, jadi keadaannya ditanyakan ke halamannya.
const VIEWER_STATE = `(() => { const v = document.querySelector('pdf-viewer'); return v && v.loadProgress_ === 100 ? v.docLength_ : null; })()`;

/**
 * Tunggu sampai jendela benar-benar memuat semua lembar di PDF-nya. loadFile() selesai lebih dulu, dan mencetak saat itu
 * menghasilkan satu halaman kosong tanpa galat apa pun.
 * @returns {Promise<boolean>} false bila jumlahnya lain, terlalu lama, atau jendelanya mati
 */
async function waitForPdf(win, sheetCount, { signal, timeout = 60000 } = {}) {
  const end = Date.now() + timeout;
  let dead = false;
  win.webContents.once('render-process-gone', () => (dead = true));
  while (!dead && !win.isDestroyed() && !signal?.aborted && Date.now() < end) {
    const viewer = win.webContents.mainFrame.framesInSubtree.find((frame) => frame.url.startsWith('chrome-extension://'));
    // Bingkai yang sedang dimuat bisa menelan pertanyaannya, jadi jawabannya tidak ditunggu selamanya.
    const count = viewer ? await Promise.race([viewer.executeJavaScript(VIEWER_STATE).catch(() => null), sleep(2000)]) : null;
    if (count > 0) return count === sheetCount;
    await sleep(50);
  }
  return false;
}

/**
 * Serahkan isi jendela ke Windows. Begitu dipanggil, lembarnya mungkin sudah keluar dari printer: hasil apa pun sesudah
 * ini tidak boleh berujung pada mencetak ulang sendiri. Jawabannya tidak pernah datang bila jendelanya mati.
 */
function handToWindows(win, options) {
  return new Promise((resolve) => {
    const lost = () => resolve({ success: false, lost: true, reason: '' });
    win.webContents.once('render-process-gone', lost);
    win.once('closed', lost);
    win.webContents.print(options, (success, failureReason) => resolve({ success, reason: String(failureReason || '') }));
  });
}

function printOptions(payload, sheets) {
  const options = {
    silent: Boolean(payload.silent),
    printBackground: true,
    color: payload.color !== false,
    copies: Math.max(1, Math.min(999, Math.trunc(Number(payload.copies) || 1))),
    collate: payload.collate !== false,
    landscape: sheets.landscape,
    // Electron mengharapkan ukuran potret; arah diatur lewat `landscape`.
    pageSize: { width: Math.round(sheets.paper.width * MICRONS_PER_PT), height: Math.round(sheets.paper.height * MICRONS_PER_PT) },
    margins: { marginType: 'none' },
  };
  if (['simplex', 'shortEdge', 'longEdge'].includes(payload.duplex)) options.duplexMode = payload.duplex;
  if (payload.deviceName) options.deviceName = String(payload.deviceName);
  return options;
}

const CANCELED = { ok: false, canceled: true, cancelled: true, error: 'Pencetakan dibatalkan.' };

function explainFailure({ lost, reason }) {
  if (lost) return { ok: false, error: 'Pengiriman ke printer terputus. Periksa dulu antrean printer dan kertas yang sudah keluar, baru cetak lagi bagian yang kurang.' };
  if (/cancel/i.test(reason)) return CANCELED;
  if (/invalid/i.test(reason)) {
    return { ok: false, error: 'Printer ini menolak pengaturan cetak atau sedang offline. Nyalakan printernya, atau pilih printer dan ukuran kertas lain.' };
  }
  return { ok: false, error: reason ? `Printer gagal mencetak (${reason}).` : 'Printer tidak merespons.' };
}

/**
 * Cetak file atau sesi pembaca. Dengan quality 'text' lembarnya satu PDF berisi teks asli; bila itu gagal disiapkan,
 * dan belum ada yang diserahkan ke Windows, lembarnya disiapkan ulang sebagai gambar.
 * @param {(payload, onProgress) => Promise<object>} renderSheets  renderPrintSheets lewat proses pembaca
 * @param {AbortSignal} signal  tombol Batal
 * @param {number} letGo  milidetik menunggu Windows sesudah Batal ditekan
 */
async function printDocument(payload = {}, { renderSheets, onProgress, signal, BrowserWindow = require('electron').BrowserWindow, viewerTimeout, letGo = 120000 } = {}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-cetak-'));
  let win = null;
  let done = Promise.resolve(); // saat jendela dan file sementaranya tidak dipakai lagi
  const open = async (file, webPreferences) => {
    if (win && !win.isDestroyed()) win.destroy();
    // Jangan pakai `parent`: jendela tersembunyi ber-induk membuat dialog cetak Windows macet.
    win = new BrowserWindow({ show: false, width: 900, height: 1100, webPreferences: { sandbox: true, ...webPreferences } });
    await win.loadFile(file);
  };
  const stopped = new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ stopped: true }), { once: true }));
  const prepare = async (quality) => {
    // Proses pembaca tidak bisa dimatikan karena memegang dokumen yang belum disimpan, jadi berhentinya diminta lewat file ini.
    const stopFile = path.join(workDir, 'batal');
    const work = renderSheets({ ...payload, quality, outputDir: path.join(workDir, quality), stopFile }, onProgress);
    done = work;
    const sheets = await Promise.race([work, stopped]);
    if (!sheets.stopped) return sheets;
    try {
      fs.writeFileSync(stopFile, '');
    } catch {
      // disk penuh: lembarnya tetap disiapkan sampai selesai, lalu dibuang
    }
    return CANCELED;
  };

  try {
    let sheets = await (payload.quality === 'text' ? prepare('text').catch((err) => ({ ok: false, error: err?.message })) : prepare('picture'));
    let shown = !sheets.pdf;
    if (sheets.ok && sheets.pdf && !signal?.aborted) {
      // Penampil PDF butuh JavaScript; tanpa itu yang tercetak hanya halaman kosong.
      shown = await open(sheets.pdf, {}).then(() => waitForPdf(win, sheets.sheetCount, { signal, timeout: viewerTimeout })).catch(() => false);
    }
    // Dokumen yang diubah selagi disiapkan tidak dicetak ulang sendiri: rentang halamannya mungkin sudah menunjuk halaman lain.
    if (payload.quality === 'text' && !signal?.aborted && !sheets.cancelled && sheets.code !== 'DOCUMENT_CHANGED' && (!sheets.ok || !shown)) {
      reportError('print-service', `cara teks asli gagal: ${sheets.error || 'penampil PDF tidak siap'}`, payload);
      sheets = await prepare('picture');
      if (sheets.ok) sheets.warnings = ['Cara teks asli gagal disiapkan, jadi dokumen ini dicetak sebagai gambar seperti biasa.', ...(sheets.warnings || [])];
    }
    if (signal?.aborted) return CANCELED;
    if (!sheets.ok) return sheets;

    const options = printOptions(payload, sheets);
    if (!sheets.pdf) {
      const { width: short, height: long } = options.pageSize;
      const mm = (v) => (v / 1000).toFixed(2);
      const htmlPath = path.join(workDir, 'cetak.html');
      fs.writeFileSync(htmlPath, buildPrintHtml(sheets.files, mm(sheets.landscape ? long : short), mm(sheets.landscape ? short : long)), 'utf8');
      await open(htmlPath, { javascript: false });
      await sleep(250);
    }
    if (signal?.aborted) return CANCELED;
    if (win.isDestroyed() || win.webContents.isCrashed()) throw new Error('jendela cetak tertutup sebelum dikirim');

    onProgress?.({ message: 'Mengirim ke printer' });
    const sent = handToWindows(win, options);
    done = sent;
    const answer = await Promise.race([sent, stopped]);
    if (answer.stopped) {
      // Jendela yang jawabannya tidak pernah datang menahan aplikasi tetap hidup tanpa layar sesudah ditutup.
      done = Promise.race([sent, sleep(letGo)]);
      return { ok: false, error: 'Cetakan sudah diserahkan ke Windows, jadi tidak bisa dihentikan dari sini. Batalkan lewat dialog cetak atau antrean printer di Windows.' };
    }
    if (!answer.success) {
      if (!/cancel/i.test(answer.reason)) reportError('print-service', `printer menolak: ${answer.lost ? 'jendela cetak mati' : answer.reason || 'tanpa keterangan'}`, payload);
      return explainFailure(answer);
    }
    const result = { ok: true, printedPages: sheets.pageCount, sheetCount: sheets.sheetCount, deviceName: payload.deviceName || 'Default', asText: Boolean(sheets.pdf) };
    if (sheets.warnings) result.warnings = sheets.warnings;
    return result;
  } catch (err) {
    reportError('print-service', err, payload);
    return { ok: false, error: 'Dokumen gagal dicetak. Coba lagi atau pilih printer lain.', detail: err?.message };
  } finally {
    const clean = () => {
      if (win && !win.isDestroyed()) win.destroy();
      // Isinya gambar dokumen pengguna, jadi penghapusannya diulang bila antivirus masih menahan salah satu filenya.
      fs.rm(workDir, { recursive: true, force: true, maxRetries: 5 }, () => {});
    };
    done.then(clean, clean);
  }
}

module.exports = { listSystemPrinters, listOfflinePrinters, printDocument, buildPrintHtml };
