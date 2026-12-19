const { contextBridge, ipcRenderer, webUtils } = require('electron');
const { CALLS } = require('./engine-registry');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const listen = (channel) => (callback) => {
  const listener = (_event, data) => callback(data);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

// Setiap panggilan berat diberi id agar bisa dilacak bilah progres dan dibatalkan.
let nextJob = 1;
const job = (channel) => (payload) => ipcRenderer.invoke(channel, payload, `ui-${nextJob++}`);
/** Id pekerjaan yang baru saja dimulai; dibaca tepat setelah memanggil fungsi engine. */
const lastJobId = () => `ui-${nextJob - 1}`;

const engineApi = {};
for (const entry of CALLS) if (!entry.internal) engineApi[entry.api] = entry.host === 'view' ? invoke(entry.channel) : job(entry.channel);

contextBridge.exposeInMainWorld('pdfApi', {
  ...engineApi,
  verifyPdf: (filePath, testPassword = '') => engineApi.verifyPdf({ filePath, testPassword }),
  mergePdfs: job('pro:merge'),
  createPdfs: job('create:pdf'),
  listPrinters: invoke('reader:list-printers'),
  readerPrint: job('reader:print'),
  prepareEditorPrint: invoke('editor:prepare-print'),
  releaseEditorPrint: invoke('editor:release-print'),
  lastJobId,
  cancelJob: invoke('engine:cancel-job'),
  onEngineJob: listen('engine:job'),

  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file?.path || '';
    }
  },

  // Dialog
  pickPdfFiles: invoke('dialog:pick-pdf-files'),
  pickSinglePdf: invoke('dialog:pick-single-pdf'),
  pickPdfFolder: invoke('dialog:pick-pdf-folder'),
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
  collectPdfsFromPaths: invoke('fs:collect-pdfs'),
  statFile: invoke('fs:stat'),
  saveImage: invoke('fs:save-image'),
  clipboardImageFile: invoke('clipboard:image-file'),
  copyText: invoke('clipboard:write-text'),
  copyImage: invoke('clipboard:write-image'),
  openPath: invoke('shell:open-path'),
  showInFolder: invoke('shell:show-in-folder'),
  openLink: invoke('shell:open-link'),

  // Aplikasi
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
  getSettings: invoke('settings:get'),
  setSettings: invoke('settings:set'),
  getSignatures: invoke('signatures:get'),
  setSignatures: invoke('signatures:set'),
  listRecent: invoke('recent:list'),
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
  updaterInstall: (manualExePath = null) => ipcRenderer.invoke('updater:install', manualExePath),
  onUpdaterStatus: listen('updater:status'),
});
