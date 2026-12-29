const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard, ClipboardItem, nativeImage, nativeTheme, safeStorage, screen, session, utilityProcess } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { CALLS } = require('./engine-registry');
const { createEngineClient } = require('./engine-client');
const { clearLeftovers } = require('./leftovers');
const { watchReader } = require('./reader-watch');
const { createSettingsStore, createVault } = require('./settings-store');
const { createSearchCache } = require('./search-cache');
const { createDraftStore } = require('./draft-store');
const { buildMenuTemplate } = require('./app-menu');
const { createUpdaterController } = require('./updater');
const printService = require('./print-service');
const { createPdfBuilder, OFFICE_EXTENSIONS, IMAGE_EXTENSIONS } = require('./create-service');
const { windowBounds, smallestSize } = require('./window-bounds');
const { scalesFor, scaleFor, themeOf, backgroundOf } = require('./appearance');
const { pdfPathsFrom, combinePathsFrom, createInbox } = require('./launch-files');
const { createShellMenu } = require('./shell-menu');
const { readClipboardImage, writeClipboardImage } = require('./clipboard-image');
const { createDialogFolders, openKind } = require('./dialog-folders');
const { isOpenable } = require('./openable');
const { createAppLog } = require('./app-log');
const { reportError, setReportSink } = require('./error-report');
const { environment, watchErrors, watchWindow, reportFailedStart, createHelp } = require('./diagnostics');
const { createDiskCheck, QUICK_MS, PATIENT_MS } = require('./disk-check');
const { findPdfs } = require('./folder-scan');

const APP_VERSION = require('../../package.json').version;
// Alamat kode sumber dari kolom `repository`; bagian `build` tidak ikut terbawa ke package.json di dalam paket aplikasi.
const SOURCE_URL = String(require('../../package.json').repository?.url || '').replace(/^git\+/, '').replace(/\.git$/, '');

let mainWindow = null;
let updaterController = null;
let shellMenu = null;
let settings = null;
let folders = null; // folder terakhir untuk dialog file
let searchCache = null; // isi file yang diingat "Cari di Banyak File"
let engines = null;
const disk = createDiskCheck();
let closeApproved = false;
let closing = null; // pertanyaan sebelum menutup yang sedang berjalan
let onBeforeCloseStep = null;
let unsavedDocuments = [];
let unprotected = []; // sebagian dari unsavedDocuments: yang tidak bisa dipulihkan bila tampilannya berhenti sekarang
let drafts = null; // pekerjaan di alat yang belum disimpan
let pickedInstallerPath = null;
let afterClose = null; // pemasang pembaruan: baru dijalankan setelah jendela tertutup dan semua pekerjaan berhenti
const runningJobs = new Map(); // jobId → nama pekerjaan

const send = (channel, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
};

// ==================== FILE DARI WINDOWS & INSTANCE TUNGGAL ====================
const inbox = createInbox(send);
const filesFrom = (argv, workingDirectory) => ({ open: pdfPathsFrom(argv, workingDirectory), combine: combinePathsFrom(argv) });

// Klik ganda PDF lain di Explorer membuka tab baru di jendela yang sudah ada.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
const log = createAppLog({ dir: path.join(app.getPath('userData'), 'logs'), echo: app.isPackaged ? null : (text) => console.error(text) });
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  setReportSink(log.problem);
  watchErrors({ app, ipcMain, dialog, log, window: () => mainWindow });
  inbox.receive(filesFrom(process.argv.slice(1)));
  app.on('second-instance', (_event, commandLine, workingDirectory) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    inbox.receive(filesFrom(commandLine.slice(1), workingDirectory));
  });
}

// ==================== JENDELA ====================
/** Bidang kerja semua layar, layar utama paling depan. */
function workAreas() {
  const primary = screen.getPrimaryDisplay();
  return [primary, ...screen.getAllDisplays().filter((d) => d.id !== primary.id)].map((d) => d.workArea);
}

/** Layar dipasang, dicabut, atau skalanya diubah selagi aplikasi terbuka. */
function followDisplays() {
  const { minWidth, minHeight } = smallestSize(workAreas());
  mainWindow?.setMinimumSize(minWidth, minHeight);
  applyScale();
}

/** Bidang kerja layar tempat jendela ini berada. */
const currentArea = () => screen.getDisplayMatching(mainWindow.getBounds()).workArea;

/** Perbesar seluruh antarmuka sesuai pilihan di Preferensi, sejauh layarnya cukup. Pilihannya sendiri tidak diubah: di layar lain bisa muat. */
function applyScale() {
  if (!mainWindow) return;
  const scale = scaleFor(settings.get().uiScale, currentArea());
  if (Math.abs(mainWindow.webContents.getZoomFactor() - scale) > 0.001) mainWindow.webContents.setZoomFactor(scale);
}

/** Tema dari Preferensi. Bilah judul dan menu ikut berganti; halamannya membaca hasilnya lewat prefers-color-scheme (lihat theme.js). */
const applyTheme = () => (nativeTheme.themeSource = themeOf(settings.get().theme));
const windowBackground = () => backgroundOf(nativeTheme.shouldUseDarkColors);

function createWindow() {
  const iconPath = ['icon.ico', 'icon.png'].map((f) => path.join(__dirname, '..', '..', 'assets', f)).find((f) => fs.existsSync(f));
  closeApproved = false;
  const { maximized, ...bounds } = windowBounds(settings.get().window, workAreas());
  mainWindow = new BrowserWindow({
    ...bounds,
    title: 'PDF Studio Pro',
    backgroundColor: windowBackground(),
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  if (maximized) mainWindow.maximize();

  Menu.setApplicationMenu(Menu.buildFromTemplate(buildMenuTemplate({ sendMenuAction, showAbout, ...help })));
  watchWindow(mainWindow, log);
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.webContents.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    inbox.pause();
    unsavedDocuments = unprotected = [];
    drafts.release(); // alat yang memakainya hilang bersama halaman lama, jadi drafnya ditawarkan di halaman yang baru
  });
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  // webPreferences.zoomFactor kalah oleh perbesaran yang dicatat Chromium dari pemakaian sebelumnya, jadi dipasang setiap kali halamannya dimuat.
  mainWindow.webContents.on('did-navigate', applyScale);
  // 'moved' hanya datang sesudah jendela diseret. Pintasan Windows (Win+Shift+Panah) hanya mengirim 'move', yang selama diseret datang terus-menerus.
  let moving = null;
  mainWindow.on('move', () => {
    clearTimeout(moving);
    moving = setTimeout(applyScale, 200);
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || !mainWindow) return;
    dialog.showMessageBoxSync(mainWindow, {
      type: 'error',
      title: 'PDF Studio Pro',
      message: 'Tampilan aplikasi berhenti bekerja dan akan dimuat ulang.',
      detail: whatSurvives(),
    });
    mainWindow.reload();
  });

  mainWindow.on('close', (event) => {
    const maximized = mainWindow.isMaximized();
    settings.set({ window: { ...mainWindow.getNormalBounds(), maximized } });
    if (closeApproved) return;
    event.preventDefault();
    closing ||= decideClose().finally(() => (closing = null));
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    inbox.pause();
    stopJobs();
    jobsStopped().then(runAfterClose); // tidak menunggu window-all-closed: jendela cetak yang tersembunyi bisa masih terbuka
  });
}

const listed = (names) => `${names.slice(0, 5).map((n) => `• ${n}`).join('\n')}${names.length > 5 ? `\n…dan ${names.length - 5} lainnya` : ''}`;

/** Nasib perubahan yang belum disimpan saat tampilannya berhenti. Yang tidak punya catatan disebut, bukan ikut dijanjikan. */
function whatSurvives() {
  if (!unsavedDocuments.length) return 'Dokumen yang sudah disimpan tidak terpengaruh.';
  const back = 'Perubahan yang belum disimpan bisa dipulihkan setelah aplikasi terbuka lagi. Yang dikerjakan sesaat sebelum ini mungkin tidak ikut.';
  if (!unprotected.length) return back;
  const lost = `tidak bisa dipulihkan, dan perlu dikerjakan lagi:\n${listed(unprotected)}`;
  return unprotected.length < unsavedDocuments.length ? `${back}\n\nYang berikut ${lost}` : `Perubahan berikut belum disimpan dan ${lost}`;
}

/**
 * Minta jendela menyelesaikan ketikan yang masih terbuka, supaya ikut dihitung sebagai perubahan yang belum disimpan.
 * Jendela yang menjawab ditunggu sampai selesai; yang macet tidak.
 */
function finishTyping() {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 1500);
    onBeforeCloseStep = ({ done }) => {
      clearTimeout(timer);
      if (done) resolve();
    };
    send('app:before-close');
  });
}

async function decideClose() {
  await finishTyping();
  if (!mainWindow) return;
  if (runningJobs.size && !confirmStopJobs()) {
    afterClose = null;
    return;
  }
  if (unsavedDocuments.length) {
    const choice = dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'Perubahan belum disimpan',
      message: `Simpan perubahan sebelum keluar?`,
      detail: listed(unsavedDocuments),
      buttons: ['Simpan', 'Jangan Simpan', 'Batal'],
      defaultId: 0,
      cancelId: 2,
      noLink: true,
    });
    if (choice === 2) afterClose = null;
    if (choice === 0) send('app:save-all-and-close');
    if (choice !== 1) return;
    // Jendela membuang berkas pemulihannya dulu, lalu meminta tutup. Batas waktunya menjaga bila mesin sedang macet.
    closeApproved = true;
    const window = mainWindow;
    setTimeout(() => !window.isDestroyed() && window.close(), 3000);
    await drafts.discardActive();
    send('app:discard-and-close');
    return;
  }
  await closeWindow();
}

/** Tutup sesudah draf pekerjaan yang baru saja disimpan benar-benar terhapus, supaya tidak ditawarkan lagi. Disk yang macet tidak ditunggu terus. */
async function closeWindow() {
  closeApproved = true;
  const window = mainWindow;
  await Promise.race([drafts.idle(), new Promise((resolve) => setTimeout(resolve, 2000))]);
  if (window && !window.isDestroyed()) window.close();
}

/** Menutup aplikasi menghentikan pekerjaan yang sedang berjalan, jadi tanyakan dulu. */
function confirmStopJobs() {
  const labels = [...new Set(runningJobs.values())];
  return (
    dialog.showMessageBoxSync(mainWindow, {
      type: 'warning',
      title: 'Pekerjaan masih berjalan',
      message: 'Hentikan pekerjaan dan keluar?',
      detail: `${labels.map((label) => `• ${label}`).join('\n')}\n\nHasil yang belum selesai tidak akan disimpan.`,
      buttons: ['Hentikan & Keluar', 'Batal'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }) === 0
  );
}

/**
 * Jendelanya sudah tertutup, jadi semua pekerjaan dihentikan. Tanpa ini jendela tersembunyi milik konversi menahan aplikasinya tanpa
 * terlihat, dan jendela untuk dokumen berikutnya dibuka selagi aplikasinya berakhir.
 */
function stopJobs() {
  for (const task of mainJobs.values()) task.abort();
  for (const jobId of engines.activeJobs()) engines.cancelJob(jobId);
}

/** Beri pekerjaan yang dihentikan waktu untuk membuang file sementaranya; Office yang macet tidak ditunggu lebih lama dari ini. */
async function jobsStopped(limit = 5000) {
  for (const end = Date.now() + limit; (mainJobs.size || engines.activeJobs().length) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 50));
}

/** Pemasangnya menutup aplikasi begitu saja, jadi sebelum itu file sementara pekerjaannya harus sudah dibuang. */
function runAfterClose() {
  const task = afterClose;
  afterClose = null;
  task?.();
}

function sendMenuAction(action, payload = null) {
  send('menu:action', { action, payload });
}

/** Salinan lisensi yang ikut terpasang di samping aplikasi (lihat build.extraFiles). */
function licenseFile() {
  return app.isPackaged ? path.join(path.dirname(process.execPath), 'LICENSE.txt') : path.join(__dirname, '..', '..', 'LICENSE');
}

function showAbout() {
  dialog
    .showMessageBox(mainWindow, {
      type: 'info',
      title: 'Tentang PDF Studio Pro',
      message: `PDF Studio Pro v${APP_VERSION}`,
      detail:
        'Baca, komentari, edit, susun, amankan, tanda tangani, dan konversi PDF sepenuhnya di komputer Anda. Dokumen tidak pernah dikirim ke internet.\n\n' +
        'PDF Studio Pro adalah perangkat lunak bebas berlisensi GNU Affero General Public License versi 3 atau yang lebih baru, dan diberikan tanpa jaminan apa pun. ' +
        'Anda boleh memakai, menyalin, dan mengubahnya. Siapa pun yang menyebarkannya wajib ikut menyediakan kode sumbernya.\n\n' +
        'Mesin PDF: MuPDF (Artifex Software, AGPL-3.0).\nOCR: Tesseract (Apache-2.0).\nKode QR: ZXing-C++ (Apache-2.0), Zint (BSD-3-Clause), dan zxing-wasm (MIT).',
      buttons: ['OK', 'Baca Lisensi', 'Kode Sumber'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    })
    .then(({ response }) => {
      if (response === 1) shell.openPath(licenseFile());
      else if (response === 2 && SOURCE_URL) shell.openExternal(SOURCE_URL);
    });
}

const help = createHelp({ app, dialog, shell, clipboard, screen, log, window: () => mainWindow });

/** Folder kerja sementara dari proses yang dulu berhenti mendadak. */
function cleanOldTempFiles() {
  fs.readdir(os.tmpdir(), (err, names) => {
    if (err) return;
    for (const name of names.filter((n) => /^(pdfpro-|pdf-studio-print-)/.test(n))) {
      const full = path.join(os.tmpdir(), name);
      fs.stat(full, (e, st) => {
        if (!e && Date.now() - st.mtimeMs > 24 * 3600 * 1000) fs.rm(full, { recursive: true, force: true }, () => {});
      });
    }
  });
}

if (gotSingleInstanceLock) {
  const start = () => {
    log.info(`Mulai: ${environment(app)}`);
    const userData = app.getPath('userData');
    settings = createSettingsStore(path.join(userData, 'settings.json'));
    folders = createDialogFolders({ settings, fallback: () => app.getPath('documents') });
    searchCache = createSearchCache({ dir: path.join(userData, 'search-cache'), settings, safeStorage });
    const dirs = { PDFPRO_CACHE_DIR: path.join(userData, 'engine-cache'), PDFPRO_RECOVERY_DIR: path.join(userData, 'recovery'), PDFPRO_ISSUERS_DIR: path.join(userData, 'penerbit'), PDFPRO_OCR_DIR: path.join(userData, 'ocr-progress'), PDFPRO_LEFTOVERS_DIR: path.join(userData, 'sisa') };
    Object.values(dirs).forEach((dir) => fs.mkdirSync(dir, { recursive: true }));
    Object.assign(process.env, dirs);
    engines = createEngineClient({
      fork: (...args) => utilityProcess.fork(...args),
      env: { ...dirs, PDFPRO_OWNER: String(process.pid) },
      log: log.engine,
    });
    watchReader(engines, { onStuck: (info) => send('reader:stuck', info), log: log.engine });
    // Aplikasi ini tidak memakai kamera, mikrofon, lokasi, atau notifikasi web.
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(['fullscreen', 'clipboard-sanitized-write'].includes(permission)));

    // Hanya yang dipasang installer (pencopotnya ada di sebelah aplikasi). Versi portable berjalan dari folder sementara,
    // jadi pendaftarannya akan menunjuk program yang hilang begitu aplikasinya ditutup.
    const installed = app.isPackaged && fs.existsSync(path.join(path.dirname(process.execPath), `Uninstall ${path.basename(process.execPath)}`));
    shellMenu = createShellMenu({ folder: path.join(process.resourcesPath, 'menu'), isPackaged: installed, settings });
    shellMenu.repair().catch((err) => reportError('menu klik kanan', err));
    updaterController = createUpdaterController(app, () => mainWindow);
    drafts = createDraftStore({ dir: path.join(dirs.PDFPRO_RECOVERY_DIR, 'alat'), safeStorage, makeTempDir });
    applyTheme(); // sebelum jendelanya ada, supaya tidak tampil sekejap dengan warna lain
    nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(windowBackground()));
    createWindow();
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) screen.on(event, followDisplays);
    updaterController.scheduleStartupCheck();
    cleanOldTempFiles();
    clearLeftovers();
    require('./ocr-checkpoint').sweepCheckpoints();
    setTimeout(() => searchCache.tidy(), 60000).unref();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  };
  app.whenReady().then(start).catch((err) => reportFailedStart({ app, dialog, log }, err));
  app.on('window-all-closed', async () => {
    await jobsStopped();
    runAfterClose();
    app.quit();
  });
  app.on('will-quit', () => {
    settings?.flush();
    engines?.dispose();
    for (const dir of [...tempDirs, ...engineDirs()]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
      } catch (err) {
        reportError('folder sementara', err); // dipegang program lain; folder lainnya tetap dihapus, yang ini oleh cleanOldTempFiles
      }
    }
    app.once('quit', () => log.flushNow()); // didaftarkan paling akhir, sesudah pembaruan yang menunggu aplikasi ditutup
  });
}

// ==================== PANGGILAN ENGINE ====================
let nextJob = 1;

/** Kabari UI tentang pekerjaan yang berjalan (bilah progres global + tombol Batal). */
function trackJob(entry, jobId) {
  const base = { jobId, api: entry.api, label: entry.label };
  if (entry.label) runningJobs.set(jobId, entry.label);
  send('engine:job', { ...base, type: 'start' });
  return {
    onProgress(progress) {
      send('engine:job', { ...base, type: 'progress', ...progress });
    },
    end(result) {
      runningJobs.delete(jobId);
      // Sebab aslinya dicatat mesinnya sendiri; di sini cukup pekerjaan mana yang gagal, tanpa kalimatnya yang bisa menyebut nama file.
      const code = result?.code ?? '';
      if (!result?.ok && !result?.cancelled && !/^PASSWORD/.test(code)) log.info(`Pekerjaan gagal: ${entry.api}${/^\w+$/.test(code) ? ` (${code})` : ''}`);
      send('engine:job', { ...base, type: 'end', ok: Boolean(result?.ok), cancelled: Boolean(result?.cancelled) });
      return result;
    },
  };
}

const MERGE = { api: 'mergePdfs', module: 'pdf-pages-engine', fn: 'mergePdfs', label: 'Menggabungkan PDF' };
const entryFor = (api) => (api === MERGE.api ? MERGE : CALLS.find((c) => c.api === api));

async function runJob(api, payload, requestedId) {
  const entry = entryFor(api);
  const jobId = requestedId || `main-${nextJob++}`;
  const job = trackJob(entry, jobId);
  return job.end(await engines.callJob(entry, [payload], { jobId, onProgress: job.onProgress }));
}

/** Folder untuk gambar dari scanner dan papan klip; isinya sering rahasia, jadi dihapus saat aplikasi ditutup. */
const tempDirs = [];
function makeTempDir(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pdfpro-${name}-`));
  tempDirs.push(dir);
  return dir;
}

/**
 * Folder yang dibuat proses mesin (makeWorkDir di pdf-core.js), berisi salinan dokumen. Tertinggal bila pekerjaannya dibatalkan, atau
 * bila aplikasi ditutup sebelum pertanyaannya dijawab (Kompres). Namanya memuat nomor proses ini, jadi milik aplikasi lain dibiarkan.
 */
function engineDirs() {
  try {
    return fs.readdirSync(os.tmpdir()).filter((name) => /^pdfpro-[a-z]+-(\d+)-/.exec(name)?.[1] === String(process.pid)).map((name) => path.join(os.tmpdir(), name));
  } catch {
    return [];
  }
}

const mainModuleContext = () => ({ getMainWindow: () => mainWindow, BrowserWindow, makeTempDir, searchCache });

/** Pekerjaan yang memakai jendela atau Microsoft Office berjalan di proses ini; membatalkannya lewat AbortSignal. */
const mainJobs = new Map(); // jobId → AbortController
async function runMainJob(entry, jobId, task, request = null) {
  const job = entry.label ? trackJob(entry, jobId) : null;
  const controller = new AbortController();
  mainJobs.set(jobId, controller);
  let result;
  try {
    result = await task({ onProgress: job?.onProgress, signal: controller.signal });
  } catch (err) {
    reportError(entry.api, err, request);
    result = { ok: false, error: 'Proses gagal dijalankan.', detail: err?.message };
  } finally {
    mainJobs.delete(jobId);
  }
  return job ? job.end(result) : result;
}

for (const entry of CALLS.filter((c) => !c.internal)) {
  ipcMain.handle(entry.channel, async (_event, payload, requestedId) => {
    const args = entry.positional ? entry.positional.map((key) => payload?.[key] ?? '') : [payload];
    if (entry.host === 'view') return engines.callView(entry, args);
    const jobId = requestedId || `main-${nextJob++}`;
    if (entry.host === 'main') {
      const callJob = (api, request, options) => engines.callJob(entryFor(api), [request], { jobId, ...options });
      const callView = (api, request) => engines.callView(entryFor(api), [request]);
      return runMainJob(payload?.previewOnly ? { ...entry, label: null } : entry, jobId, ({ onProgress, signal }) => require(`./${entry.module}`)[entry.fn](...args, onProgress, { ...mainModuleContext(), callJob, callView, cancelJob: engines.cancelJob, signal }), args);
    }
    // Pratinjau datang bertubi-tubi saat pilihan diubah; tidak perlu muncul di bilah pekerjaan.
    const job = trackJob(payload?.previewOnly ? { ...entry, label: null } : entry, jobId);
    return job.end(await engines.callJob(entry, args, { jobId, onProgress: job.onProgress }));
  });
}

// Preload yang terkurung tidak bisa memuat engine-registry.js, jadi daftarnya diminta sekali saat jendela dimuat.
ipcMain.on('engine:calls', (event) => {
  event.returnValue = CALLS.filter((c) => !c.internal).map(({ api, channel, host }) => ({ api, channel, host }));
});

ipcMain.handle('reader:keep-waiting', () => engines.keepWaiting());
ipcMain.handle('reader:restart', () => engines.restartReader());
ipcMain.handle('reader:retry-page', (_event, request) => engines.retryPage(request));

ipcMain.handle('engine:cancel-job', (_event, jobId) => {
  const task = mainJobs.get(jobId);
  task?.abort();
  // Pekerjaan di proses ini bisa sedang menunggu mesin yang memakai id yang sama.
  return engines.cancelJob(jobId) || Boolean(task);
});

// Dokumen Office diubah di proses ini, sisanya di proses mesin; keduanya berbagi satu id pekerjaan.
for (const [channel, task, label] of [
  ['pro:merge', 'merge', MERGE.label],
  ['create:pdf', 'create', 'Membuat PDF'],
]) {
  ipcMain.handle(channel, (_event, payload, requestedId) => {
    const jobId = requestedId || `main-${nextJob++}`;
    const callJob = (api, request, onProgress) => engines.callJob(entryFor(api), [request], { jobId, onProgress });
    const builder = createPdfBuilder({
      convertOffice: (request, { onProgress, signal }) => require('./office-to-pdf-engine').batchOfficeToPdf(request, onProgress, { ...mainModuleContext(), callJob, signal }),
      callJob,
      convertPicture: (filePath, options) => require('./picture-service').convertPicture(filePath, { ...mainModuleContext(), ...options }),
    });
    return runMainJob({ api: channel, label }, jobId, (context) => builder[task](payload, context), payload);
  });
}

// ==================== CETAK ====================
/** Dokumen dengan perubahan belum disimpan hanya ada di proses pembaca; sisanya memakai proses kerja. */
async function print(payload, requestedId) {
  const entry = { api: 'readerPrint', module: 'pdf-print-engine', fn: 'renderPrintSheets', label: 'Mencetak' };
  const jobId = requestedId || `main-${nextJob++}`;
  const renderSheets = (p, onProgress) =>
    p.sessionId && p.dirty ? engines.callView(entry, [p], onProgress) : engines.callJob(entry, [{ ...p, sessionId: null }], { jobId, onProgress });
  return runMainJob(entry, jobId, ({ onProgress, signal }) => printService.printDocument(payload, { renderSheets, onProgress, signal }), payload);
}

ipcMain.handle('reader:list-printers', () => printService.listSystemPrinters(mainWindow));
ipcMain.handle('reader:offline-printers', () => printService.listOfflinePrinters());
ipcMain.handle('reader:print', async (_event, payload, requestedId) => print(payload || {}, requestedId));

// Hasil edit yang belum disimpan dijadikan PDF sementara, supaya pratinjau dan cetakannya sama persis.
const editorPrintDirs = new Map(); // filePath sementara → folder kerjanya
ipcMain.handle('editor:prepare-print', async (_event, { filePath, password = '', edits = [] } = {}) => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `pdfpro-editor-${process.pid}-`));
  const built = await runJob('applyCanvasEdits', { filePath, password, edits, outputPath: path.join(workDir, 'cetak.pdf') });
  if (!built.ok) {
    fs.rm(workDir, { recursive: true, force: true, maxRetries: 5 }, () => {});
    return { ok: false, error: built.error || 'Gagal menyiapkan PDF untuk dicetak.' };
  }
  editorPrintDirs.set(built.outputPath, workDir);
  return { ok: true, filePath: built.outputPath };
});
ipcMain.handle('editor:release-print', (_event, filePath) => {
  const workDir = editorPrintDirs.get(filePath);
  editorPrintDirs.delete(filePath);
  if (workDir) fs.rm(workDir, { recursive: true, force: true, maxRetries: 5 }, () => {});
});

// ==================== APLIKASI, PENGATURAN, FILE TERAKHIR ====================
/** Nama akun Windows; hanya dipakai di komputer ini sebagai isian awal penulis komentar. */
function readUserName() {
  try {
    return os.userInfo().username;
  } catch {
    return '';
  }
}

ipcMain.handle('app:consume-pending-files', () => inbox.take());
ipcMain.handle('app:info', () => ({ version: APP_VERSION, isPackaged: app.isPackaged, documents: app.getPath('documents'), userName: readUserName(), officeExtensions: OFFICE_EXTENSIONS, imageExtensions: IMAGE_EXTENSIONS }));
ipcMain.handle('app:set-unsaved', (_event, names, withoutDraft) => {
  unsavedDocuments = Array.isArray(names) ? names.map(String) : [];
  unprotected = Array.isArray(withoutDraft) ? withoutDraft.map(String) : [];
  mainWindow?.setDocumentEdited?.(unsavedDocuments.length > 0);
});
ipcMain.handle('app:set-title', (_event, title) => mainWindow?.setTitle(title ? `${title} — PDF Studio Pro` : 'PDF Studio Pro'));
ipcMain.handle('app:before-close-step', (_event, step) => onBeforeCloseStep?.(step));
ipcMain.handle('app:close-cancelled', () => {
  afterClose = null;
});
ipcMain.handle('app:close-now', () => closeWindow());
ipcMain.handle('app:set-fullscreen', (_event, on) => mainWindow?.setFullScreen(Boolean(on)));
ipcMain.handle('settings:get', () => {
  const { recent, window: bounds, folders: lastUsed, ...rest } = settings.get();
  return rest;
});
ipcMain.handle('settings:set', (_event, patch) => {
  settings.set(patch);
  if (patch && 'uiScale' in patch) applyScale();
  if (patch && 'theme' in patch) applyTheme();
});
ipcMain.handle('app:ui-scales', () => ({ choices: scalesFor(currentArea()), now: scaleFor(settings.get().uiScale, currentArea()) }));
let vault = null;
const signatureVault = () => (vault ||= createVault(path.join(app.getPath('userData'), 'tanda-tangan.dat'), safeStorage));
ipcMain.handle('signatures:get', () => signatureVault().read());
ipcMain.handle('signatures:set', (_event, items) => signatureVault().write(Array.isArray(items) ? items : []));
ipcMain.handle('search:cache-status', () => searchCache.status());
ipcMain.handle('search:cache-set', (_event, on) => searchCache.setOn(on));
ipcMain.handle('search:cache-clear', () => searchCache.clear());
ipcMain.handle('recent:list', () => disk.checkAll(settings.listRecent()));
ipcMain.handle('recent:last-page', (_event, filePath) => settings.listRecent().find((r) => r.path.toLowerCase() === String(filePath).toLowerCase())?.lastPage ?? null);
for (const task of ['save', 'list', 'open', 'trying', 'settled', 'release', 'discard']) ipcMain.handle(`drafts:${task}`, (_event, request) => drafts[task](request));
ipcMain.handle('recent:add', (_event, filePath, extra) => {
  settings.addRecent(filePath, extra);
  if (filePath) app.addRecentDocument(path.resolve(filePath));
});
ipcMain.handle('recent:update', (_event, filePath, patch) => settings.updateRecent(filePath, patch));
ipcMain.handle('recent:remove', (_event, filePath) => settings.removeRecent(filePath || null));

ipcMain.handle('os:get-default-pdf-status', () => queryDefaultPdfStatus());
ipcMain.handle('os:open-default-apps', async () => {
  try {
    await shell.openExternal('ms-settings:defaultapps');
    return { ok: true };
  } catch (err) {
    reportError('pengaturan Windows', err);
    return { ok: false, error: 'Pengaturan Windows tidak bisa dibuka. Buka manual: Pengaturan > Aplikasi > Aplikasi default.' };
  }
});

ipcMain.handle('os:shell-menu-status', () => shellMenu.status());
ipcMain.handle('os:shell-menu-set', (_event, on) => (on ? shellMenu.enable() : shellMenu.disable()));
ipcMain.handle('os:open-menu-settings', () => shell.openExternal('ms-settings:personalization-contextmenu-extensions').catch((err) => reportError('pengaturan Windows', err)));

function queryDefaultPdfStatus() {
  return new Promise((resolve) => {
    const none = { isPackaged: app.isPackaged, isDefault: false, currentProgId: null };
    if (process.platform !== 'win32') return resolve(none);
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice', '/v', 'ProgId'],
      { windowsHide: true },
      (err, stdout) => {
        const progId = !err && stdout ? stdout.match(/ProgId\s+REG_SZ\s+(.+)/i)?.[1].trim() || null : null;
        resolve({ ...none, currentProgId: progId, isDefault: Boolean(progId && /pdfstudiopro|pdf\.studio\.pro/i.test(progId)) });
      }
    );
  });
}

// ==================== PEMBARUAN ====================
ipcMain.handle('updater:get-state', () => updaterController.getState());
ipcMain.handle('updater:save-config', (_event, cfg) => updaterController.saveConfig(cfg));
ipcMain.handle('updater:check', () => updaterController.checkForUpdates({ silent: false }));
ipcMain.handle('updater:download', () => updaterController.downloadUpdate());
ipcMain.handle('updater:install', async (_event, manualExePath, acceptUnsigned) => {
  // Hanya installer yang baru saja dipilih pengguna lewat dialog yang boleh dijalankan.
  if (manualExePath && manualExePath !== pickedInstallerPath) return { ok: false, error: 'Pilih file installer lewat tombol "Pasang dari File" terlebih dahulu.' };
  const plan = await updaterController.prepareInstall(manualExePath || null, { acceptUnsigned: acceptUnsigned === true });
  if (!plan.ok) return plan;
  // Tutup lewat jalur biasa supaya dokumen yang belum disimpan ditanyakan sebelum pemasang berjalan.
  afterClose = () => {
    let problem;
    try {
      problem = plan.run();
    } catch (err) {
      reportError('pembaruan, menjalankan installer', err);
      problem = 'Windows tidak bisa menjalankan installer itu. Filenya mungkin rusak saat diunduh atau disalin. Versi yang sekarang tetap bisa dipakai: buka lagi PDF Studio Pro, lalu coba dengan file yang baru.';
    }
    if (problem) dialog.showErrorBox('Pembaruan tidak dipasang', problem); // jendelanya sudah tertutup, jadi tidak ada tempat lain
  };
  mainWindow?.close();
  return { ok: true };
});
ipcMain.handle('dialog:pick-installer-exe', async () => {
  pickedInstallerPath = (await pickFiles({ title: 'Pilih File Installer PDF Studio Pro (.exe)', filters: [{ name: 'Windows Installer', extensions: ['exe'] }] }, null))[0] || null;
  return pickedInstallerPath;
});

// ==================== DIALOG FILE ====================
/** @param use folder terakhir mana yang dipakai dan diingat: 'open', 'save', 'side'; null = biarkan Windows membuka Unduhan */
async function pickFiles({ title, filters = [], multi = false, folder = false, defaultPath }, use = openKind(filters)) {
  const properties = folder ? ['openDirectory', 'createDirectory'] : ['openFile', ...(multi ? ['multiSelections'] : [])];
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, { title, properties, filters, defaultPath: use ? await folders.start(use, defaultPath) : defaultPath });
  if (canceled || !filePaths.length) return [];
  if (use) folders.remember(use, folder ? filePaths[0] : path.dirname(filePaths[0]));
  return filePaths;
}

/** @param defaultName nama file saja, atau lengkap dengan folder dokumen asalnya */
async function pickSave({ title, defaultName, filters }) {
  // Gambar dari scanner dan papan klip ada di folder sementara; hasilnya jangan ikut disimpan, lalu terhapus, di sana.
  const inTemp = defaultName && tempDirs.some((dir) => defaultName.toLowerCase().startsWith(dir.toLowerCase()));
  const folder = await folders.start('save', defaultName && !inTemp && path.isAbsolute(defaultName) ? path.dirname(defaultName) : null);
  const name = path.basename(defaultName || '');
  const defaultPath = folder ? path.join(folder, name) : name || undefined;
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, { title, defaultPath, filters });
  if (canceled || !filePath) return null;
  folders.remember('save', path.dirname(filePath));
  return filePath;
}

const PDF_FILTER = [{ name: 'Dokumen PDF', extensions: ['pdf'] }];

const first = async (promise) => (await promise)[0] || null;
ipcMain.handle('dialog:pick-pdf-files', () => pickFiles({ title: 'Pilih File PDF', filters: PDF_FILTER, multi: true }));
ipcMain.handle('dialog:pick-single-pdf', () => first(pickFiles({ title: 'Pilih File PDF', filters: PDF_FILTER })));
ipcMain.handle('dialog:pick-output-folder', () => first(pickFiles({ title: 'Pilih Folder Tujuan', folder: true }, 'save')));
ipcMain.handle('dialog:pick-single-image', () => first(pickFiles({ title: 'Pilih Gambar', filters: [{ name: 'Gambar (PNG, JPG, WebP, HEIC)', extensions: ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif'] }] })));
ipcMain.handle('dialog:pick-files', (_event, options) => pickFiles({ title: 'Pilih File', ...options }));
ipcMain.handle('dialog:pick-save', (_event, options) => pickSave({ title: 'Simpan', ...options }));

ipcMain.handle('dialog:pick-save-zip', (_event, defaultName) => pickSave({ title: 'Simpan Arsip ZIP', defaultName: defaultName || 'hasil-pdf.zip', filters: [{ name: 'Arsip ZIP', extensions: ['zip'] }] }));
ipcMain.handle('dialog:pick-save-pdf', (_event, defaultName) => pickSave({ title: 'Simpan File PDF', defaultName: defaultName || 'dokumen-hasil.pdf', filters: PDF_FILTER }));
ipcMain.handle('dialog:confirm', async (_event, { title = 'PDF Studio Pro', message, detail = '', buttons = ['OK', 'Batal'], type = 'question', defaultId = 0 }) => {
  const { response } = await dialog.showMessageBox(mainWindow, { type, title, message, detail, buttons, defaultId, cancelId: buttons.length - 1, noLink: true });
  return response;
});

// ==================== BERKAS ====================
function sniffImageMime(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (bytes.subarray(0, 2).toString('latin1') === 'BM') return 'image/bmp';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF') return 'image/webp';
  return 'image/png';
}

ipcMain.handle('fs:read-image-dataurl', (_event, filePath) => {
  try {
    const bytes = fs.readFileSync(filePath);
    return `data:${sniffImageMime(bytes)};base64,${bytes.toString('base64')}`;
  } catch (err) {
    reportError('membaca gambar', err);
    return null;
  }
});
// Baru muncul sebagai pekerjaan dengan tombol Batal bila mencarinya lama.
ipcMain.handle('fs:collect-pdfs', (_event, places, requestedId) =>
  runMainJob({ api: 'collectPdfs', label: 'Mencari PDF di folder' }, requestedId || `main-${nextJob++}`, (context) => findPdfs(places, { ...context, check: disk.check }))
);
/** @param quick untuk daftar: yang tidak segera menjawab dianggap sedang tidak terjangkau */
ipcMain.handle('fs:stat', (_event, filePath, { quick = false } = {}) => disk.check(filePath, quick ? QUICK_MS : PATIENT_MS));
// ==================== SHELL & PAPAN KLIP ====================
ipcMain.handle('shell:open-path', async (_event, targetPath) => {
  const stat = await fs.promises.stat(String(targetPath || '')).catch(() => null);
  if (!stat) return { ok: false, error: 'File atau folder tidak ditemukan.' };
  if (!isOpenable(targetPath, stat)) return { ok: false, error: 'File jenis ini tidak dibuka langsung dari sini demi keamanan. Pakai "Tampilkan di Folder" bila Anda memang memerlukannya.' };
  const err = await shell.openPath(targetPath);
  if (err) reportError('membuka file', err, targetPath);
  return err ? { ok: false, error: 'Windows tidak bisa membuka file ini. Pastikan ada aplikasi yang cocok.' } : { ok: true };
});
ipcMain.handle('shell:show-in-folder', async (_event, targetPath) => {
  const stat = await disk.check(targetPath);
  if (!stat.ok) return stat;
  shell.showItemInFolder(targetPath);
  return { ok: true };
});
/**
 * Alamat yang akan dibuka, didahului nama situsnya. Di alamat seperti https://bank.co.id…@situs-lain/ nama yang sebenarnya ada
 * di belakang, dan pada alamat panjang bagian itu terpotong.
 */
function describeAddress({ href, host }) {
  const shown = href.length > 400 ? `${href.slice(0, 400)}…\n\nMasih ada ${href.length - 400} huruf lagi yang tidak muat di sini.` : href;
  return host ? `Situs: ${host}\n\n${shown}` : shown;
}

/** Tautan di dalam PDF berasal dari pihak lain, jadi alamatnya selalu ditunjukkan dulu. */
ipcMain.handle('shell:open-link', async (_event, uri) => {
  let url;
  try {
    url = new URL(String(uri || ''));
  } catch {
    return { ok: false, error: 'Alamat tautan tidak valid.' };
  }
  if (!['http:', 'https:', 'mailto:'].includes(url.protocol)) return { ok: false, error: `Tautan jenis "${url.protocol}" tidak dibuka demi keamanan.` };
  const { response } = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Buka tautan dari dokumen',
    message: url.protocol === 'mailto:' ? 'Kirim email ke alamat ini?' : 'Buka alamat ini di browser?',
    detail: describeAddress(url),
    buttons: ['Buka', 'Batal'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) return { ok: false, cancelled: true, error: 'Dibatalkan.' };
  await shell.openExternal(url.href);
  return { ok: true };
});
/** Gambar di papan klip (misalnya tangkapan layar) dijadikan file sementara supaya bisa diperlakukan seperti file lain. */
ipcMain.handle('clipboard:image-file', async () => {
  const image = await readClipboardImage(clipboard);
  if (!image) return { ok: false, error: 'Tidak ada gambar di papan klip. Salin gambar atau tangkapan layar dulu.' };
  if (image.broken) return { ok: false, error: 'Gambar di papan klip tidak bisa dibaca. Salin ulang gambarnya, atau simpan dulu sebagai file lalu tambahkan filenya.' };
  const filePath = path.join(makeTempDir('klip'), `Papan klip.${image.extension}`);
  fs.writeFileSync(filePath, image.bytes);
  return { ok: true, filePath };
});
ipcMain.handle('clipboard:write-text', (_event, text) => clipboard.writeText(String(text ?? '')));
ipcMain.handle('clipboard:write-image', async (_event, { width, height, data }) => {
  const bgra = Buffer.from(data);
  for (let i = 0; i < bgra.length; i += 4) [bgra[i], bgra[i + 2]] = [bgra[i + 2], bgra[i]];
  await writeClipboardImage(clipboard, ClipboardItem, nativeImage.createFromBitmap(bgra, { width, height }).toPNG());
  return { ok: true };
});
ipcMain.handle('fs:save-image', (_event, { width, height, data, outputPath }) => {
  try {
    const bgra = Buffer.from(data);
    for (let i = 0; i < bgra.length; i += 4) [bgra[i], bgra[i + 2]] = [bgra[i + 2], bgra[i]];
    const image = nativeImage.createFromBitmap(bgra, { width, height });
    fs.writeFileSync(outputPath, /\.jpe?g$/i.test(outputPath) ? image.toJPEG(92) : image.toPNG());
    return { ok: true, outputPath, outputFileName: path.basename(outputPath) };
  } catch (err) {
    reportError('menyimpan gambar', err, outputPath);
    return { ok: false, error: 'Gambar gagal disimpan.' };
  }
});
