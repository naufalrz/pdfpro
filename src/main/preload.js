const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

// Preload berjalan di dalam sandbox: hanya 'electron' yang bisa dimuat, jadi daftar panggilan mesin datang dari proses utama.
const CALLS = ipcRenderer.sendSync('engine:calls');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const listen = (channel) => (callback) => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// Setiap panggilan berat diberi id agar bisa dilacak bilah progres dan dibatalkan. Waktu halaman ini dimuat ikut di dalamnya: sesudah
// jendelanya berhenti dan dimuat ulang, pekerjaan dari halaman sebelumnya masih berjalan dan tidak boleh ikut dibatalkan.
const LOADED = Date.now().toString(36);
let nextJob = 1;
const job = (channel) => (payload) => ipcRenderer.invoke(channel, payload, `ui-${LOADED}-${nextJob++}`);
/** Id pekerjaan yang baru saja dimulai; dibaca tepat setelah memanggil fungsi engine. */
const lastJobId = () => `ui-${LOADED}-${nextJob - 1}`;

const engineApi = {};
for (const { api, channel, host } of CALLS) engineApi[api] = host === 'view' ? invoke(channel) : job(channel);

contextBridge.exposeInMainWorld('pdfApi', {
  ...engineApi,
  verifyPdf: (filePath, testPassword = '') => engineApi.verifyPdf({ filePath, testPassword }),
  mergePdfs: job('pro:merge'),
  createPdfs: job('create:pdf'),
  listPrinters: invoke('reader:list-printers'),
  listOfflinePrinters: invoke('reader:offline-printers'),
  readerPrint: job('reader:print'),
  prepareEditorPrint: invoke('editor:prepare-print'),
  releaseEditorPrint: invoke('editor:release-print'),
  lastJobId,
  cancelJob: invoke('engine:cancel-job'),
  onEngineJob: listen('engine:job'),
  // Pembaca yang lama tidak menjawab, lihat reader-watch.js.
  onReaderStuck: listen('reader:stuck'),
  keepWaiting: invoke('reader:keep-waiting'),
  restartReader: invoke('reader:restart'),
  retryPage: invoke('reader:retry-page'),

  /** Kosong bila file itu tidak berasal dari disk, misalnya gambar di papan klip. */
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },

  // Dialog
  pickPdfFiles: invoke('dialog:pick-pdf-files'),
  pickSinglePdf: invoke('dialog:pick-single-pdf'),
  pickOutputFolder: invoke('dialog:pick-output-folder'),
  pickSingleImage: invoke('dialog:pick-single-image'),
  pickInstallerExe: invoke('dialog:pick-installer-exe'),
  pickFiles: invoke('dialog:pick-files'),
  pickSave: invoke('dialog:pick-save'),
  pickSaveZipPath: invoke('dialog:pick-save-zip'),
  pickSavePdfPath: invoke('dialog:pick-save-pdf'),
  confirm: invoke('dialog:confirm'),

  // Berkas, papan klip, shell
  readImageDataUrl: invoke('fs:read-image-dataurl'),
  collectPdfsFromPaths: job('fs:collect-pdfs'),
  statFile: invoke('fs:stat'),
  saveImage: invoke('fs:save-image'),
  clipboardImageFile: invoke('clipboard:image-file'),
  copyText: invoke('clipboard:write-text'),
  copyImage: invoke('clipboard:write-image'),
  openPath: invoke('shell:open-path'),
  showInFolder: invoke('shell:show-in-folder'),
  openLink: invoke('shell:open-link'),

  // Aplikasi
  logError: (report) => ipcRenderer.send('app:log-error', report),
  getAppInfo: invoke('app:info'),
  consumePendingFiles: invoke('app:consume-pending-files'),
  onOpenPdfFile: listen('app:open-pdf-file'),
  onCombineFiles: listen('app:combine-files'),
  onMenuAction: listen('menu:action'),
  onBeforeClose: listen('app:before-close'),
  beforeCloseStep: invoke('app:before-close-step'),
  onSaveAllAndClose: listen('app:save-all-and-close'),
  onDiscardAndClose: listen('app:discard-and-close'),
  setUnsavedDocuments: invoke('app:set-unsaved'),
  setWindowTitle: invoke('app:set-title'),
  setFullScreen: invoke('app:set-fullscreen'),
  closeNow: invoke('app:close-now'),
  closeCancelled: invoke('app:close-cancelled'),
  saveDraft: invoke('drafts:save'),
  listDrafts: invoke('drafts:list'),
  openDraft: invoke('drafts:open'),
  tryingDraft: invoke('drafts:trying'),
  draftSettled: invoke('drafts:settled'),
  releaseDraft: invoke('drafts:release'),
  discardDraft: invoke('drafts:discard'),
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  /** Perbesaran antarmuka yang sedang berlaku, 1 = 100%. */
  getUiScale: () => Math.round(webFrame.getZoomFactor() * 100) / 100,
  /** { choices, now }: ukuran tampilan yang masih muat di layar ini, dan yang sedang dipakai. */
  getUiScales: invoke('app:ui-scales'),
  getSignatures: invoke('signatures:get'),
  setSignatures: invoke('signatures:set'),
  getSearchCache: invoke('search:cache-status'),
  setSearchCache: invoke('search:cache-set'),
  clearSearchCache: invoke('search:cache-clear'),
  listRecent: invoke('recent:list'),
  lastPageOf: invoke('recent:last-page'),
  addRecent: invoke('recent:add'),
  updateRecent: invoke('recent:update'),
  removeRecent: invoke('recent:remove'),
  getDefaultPdfStatus: invoke('os:get-default-pdf-status'),
  openDefaultAppsSettings: invoke('os:open-default-apps'),
  getShellMenuStatus: invoke('os:shell-menu-status'),
  setShellMenu: invoke('os:shell-menu-set'),
  openMenuSettings: invoke('os:open-menu-settings'),

  // Pembaruan
  updaterGetState: invoke('updater:get-state'),
  updaterSaveConfig: invoke('updater:save-config'),
  updaterCheck: invoke('updater:check'),
  updaterDownload: invoke('updater:download'),
  updaterInstall: (manualExePath = null, acceptUnsigned = false) => ipcRenderer.invoke('updater:install', manualExePath, acceptUnsigned),
  onUpdaterStatus: listen('updater:status'),
});
