// ============================================================================
// PRINT SERVICE — mengirim lembar yang sudah dirender ke printer Windows lewat jendela
// tersembunyi. Berjalan di proses utama karena membutuhkan BrowserWindow.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const MICRONS_PER_PT = 25400 / 72;

async function listSystemPrinters(parentWindow) {
  try {
    if (!parentWindow || parentWindow.isDestroyed()) return { ok: true, printers: [] };
    const printers = ((await parentWindow.webContents.getPrintersAsync()) || []).map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault),
      status: Number(p.status) || 0,
      isOffline: Boolean((Number(p.status) || 0) & 128),
      description: p.description || '',
    }));
    printers.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.displayName.localeCompare(b.displayName));
    return { ok: true, printers };
  } catch (err) {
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

/**
 * Cetak file atau sesi pembaca.
 * @param {(payload, onProgress) => Promise<object>} renderSheets  renderPrintSheets lewat proses pembaca
 */
async function printDocument(payload = {}, { renderSheets, onProgress } = {}) {
  const { BrowserWindow } = require('electron');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-cetak-'));
  let win = null;
  try {
    const sheets = await renderSheets({ ...payload, outputDir: workDir }, onProgress);
    if (!sheets.ok) return sheets;

    const short = Math.round(sheets.paper.width * MICRONS_PER_PT);
    const long = Math.round(sheets.paper.height * MICRONS_PER_PT);
    const mm = (v) => (v / 1000).toFixed(2);
    const htmlPath = path.join(workDir, 'cetak.html');
    fs.writeFileSync(htmlPath, buildPrintHtml(sheets.files, mm(sheets.landscape ? long : short), mm(sheets.landscape ? short : long)), 'utf8');

    // Jangan pakai `parent`: jendela tersembunyi ber-induk membuat dialog cetak Windows macet.
    win = new BrowserWindow({ show: false, width: 900, height: 1100, webPreferences: { sandbox: true, javascript: false } });
    await win.loadFile(htmlPath);
    await new Promise((r) => setTimeout(r, 250));

    const options = {
      silent: Boolean(payload.silent),
      printBackground: true,
      color: payload.color !== false,
      copies: Math.max(1, Math.min(999, Math.trunc(Number(payload.copies) || 1))),
      collate: payload.collate !== false,
      landscape: sheets.landscape,
      // Electron mengharapkan ukuran potret; arah diatur lewat `landscape`.
      pageSize: { width: short, height: long },
      margins: { marginType: 'none' },
    };
    if (['simplex', 'shortEdge', 'longEdge'].includes(payload.duplex)) options.duplexMode = payload.duplex;
    if (payload.deviceName) options.deviceName = String(payload.deviceName);

    const { success, reason } = await new Promise((resolve) => {
      win.webContents.print(options, (ok, failureReason) => resolve({ success: ok, reason: String(failureReason || '') }));
    });
    if (success) {
      const result = { ok: true, printedPages: sheets.pageCount, sheetCount: sheets.sheetCount, deviceName: payload.deviceName || 'Default' };
      if (sheets.warnings) result.warnings = sheets.warnings;
      return result;
    }
    if (/cancel/i.test(reason)) return { ok: false, canceled: true, error: 'Pencetakan dibatalkan.' };
    if (/invalid/i.test(reason)) {
      return { ok: false, error: 'Printer ini menolak pengaturan cetak atau sedang offline. Nyalakan printernya, atau pilih printer dan ukuran kertas lain.' };
    }
    return { ok: false, error: reason ? `Printer gagal mencetak (${reason}).` : 'Printer tidak merespons.' };
  } catch (err) {
    return { ok: false, error: 'Dokumen gagal dicetak. Coba lagi atau pilih printer lain.', detail: err?.message };
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
}

module.exports = { listSystemPrinters, printDocument, buildPrintHtml };
