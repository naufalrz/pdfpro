const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('pdfApi', {
  getPathForFile(file) {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return file?.path || '';
    }
  },
  // Dialogs
  pickPdfFiles: () => ipcRenderer.invoke('dialog:pick-pdf-files'),
  pickSinglePdf: () => ipcRenderer.invoke('dialog:pick-single-pdf'),
  pickPdfFolder: () => ipcRenderer.invoke('dialog:pick-pdf-folder'),
  pickOutputFolder: () => ipcRenderer.invoke('dialog:pick-output-folder'),
  pickSaveZipPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-zip', defaultName),
  pickSavePdfPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-pdf', defaultName),
  pickSaveTxtPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-txt', defaultName),
  pickOfficeFile: () => ipcRenderer.invoke('dialog:pick-office-file'),
  pickSaveDocxPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-docx', defaultName),
  pickSaveXlsxPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-xlsx', defaultName),
  pickSaveHtmlPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-html', defaultName),
  pickSavePptxPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-pptx', defaultName),
  pickCertFile: () => ipcRenderer.invoke('dialog:pick-cert-file'),
  pickSaveP12Path: (defaultName) => ipcRenderer.invoke('dialog:pick-save-p12', defaultName),
  pickSaveReportPath: (defaultName) => ipcRenderer.invoke('dialog:pick-save-report', defaultName),
  pickImageFiles: () => ipcRenderer.invoke('dialog:pick-image-files'),
  pickSingleImage: () => ipcRenderer.invoke('dialog:pick-single-image'),
  readImageDataUrl: (filePath) => ipcRenderer.invoke('fs:read-image-dataurl', filePath),
  collectPdfsFromPaths: (paths) => ipcRenderer.invoke('fs:collect-pdfs', paths),
  savePdfCopy: (payload) => ipcRenderer.invoke('fs:save-copy', payload),

  // App & OS Default Integration + Auto-Updater
  consumePendingFiles: () => ipcRenderer.invoke('app:consume-pending-files'),
  getDefaultPdfStatus: () => ipcRenderer.invoke('os:get-default-pdf-status'),
  openDefaultAppsSettings: () => ipcRenderer.invoke('os:open-default-apps'),
  updaterGetState: () => ipcRenderer.invoke('updater:get-state'),
  updaterSaveConfig: (cfg) => ipcRenderer.invoke('updater:save-config', cfg),
  updaterCheck: () => ipcRenderer.invoke('updater:check'),
  updaterDownload: () => ipcRenderer.invoke('updater:download'),
  updaterInstall: (manualExePath = null) => ipcRenderer.invoke('updater:install', manualExePath),
  pickInstallerExe: () => ipcRenderer.invoke('dialog:pick-installer-exe'),
  onUpdaterStatus(callback) {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on('updater:status', listener);
    return () => ipcRenderer.removeListener('updater:status', listener);
  },
  onOpenPdfFile(callback) {
    const listener = (_event, filePath) => callback(filePath);
    ipcRenderer.on('app:open-pdf-file', listener);
    return () => ipcRenderer.removeListener('app:open-pdf-file', listener);
  },
  onMenuAction(callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('menu:action', listener);
    return () => ipcRenderer.removeListener('menu:action', listener);
  },

  // Multi-Tab PDF Reader APIs
  readerLoad: (payload) => ipcRenderer.invoke('reader:load', payload),
  readerRenderPage: (payload) => ipcRenderer.invoke('reader:render-page', payload),
  readerSearch: (payload) => ipcRenderer.invoke('reader:search', payload),
  listPrinters: () => ipcRenderer.invoke('reader:list-printers'),
  readerPrint: (payload) => ipcRenderer.invoke('reader:print', payload),

  // Core Unlock & Verify
  inspectPdf: (filePath) => ipcRenderer.invoke('pdf:inspect', filePath),
  verifyPdf: (filePath, testPassword = '') => ipcRenderer.invoke('pdf:verify', { filePath, testPassword }),
  renderPagePreview: (payload) => ipcRenderer.invoke('pdf:render-page', payload),
  unlockSingle: (payload) => ipcRenderer.invoke('pdf:unlock-single', payload),
  unlockBatch: (payload) => ipcRenderer.invoke('pdf:unlock-batch', payload),

  // Acrobat Pro Suite APIs
  protectPdf: (payload) => ipcRenderer.invoke('pro:protect', payload),
  mergePdfs: (payload) => ipcRenderer.invoke('pro:merge', payload),
  splitPdf: (payload) => ipcRenderer.invoke('pro:split', payload),
  getPageThumbnails: (payload) => ipcRenderer.invoke('pro:thumbnails', payload),
  organizePages: (payload) => ipcRenderer.invoke('pro:organize', payload),
  compressPdf: (payload) => ipcRenderer.invoke('pro:compress', payload),
  pdfToImages: (payload) => ipcRenderer.invoke('pro:pdf-to-images', payload),
  imagesToPdf: (payload) => ipcRenderer.invoke('pro:images-to-pdf', payload),
  extractText: (payload) => ipcRenderer.invoke('pro:extract-text', payload),
  applyWatermark: (payload) => ipcRenderer.invoke('pro:watermark', payload),
  editMetadata: (payload) => ipcRenderer.invoke('pro:metadata', payload),
  searchRedactMatches: (payload) => ipcRenderer.invoke('pro:redact-search', payload),
  applyRedaction: (payload) => ipcRenderer.invoke('pro:redact-apply', payload),
  signPdf: (payload) => ipcRenderer.invoke('pro:sign', payload),

  // Interactive Editor & Office Converter APIs
  getAvailableFonts: () => ipcRenderer.invoke('editor:get-fonts'),
  extractEditableTextLines: (payload) => ipcRenderer.invoke('editor:extract-text-lines', payload),
  applyCanvasEdits: (payload) => ipcRenderer.invoke('editor:apply-edits', payload),
  findAndReplaceText: (payload) => ipcRenderer.invoke('editor:find-replace', payload),
  printEditorCurrent: (payload) => ipcRenderer.invoke('editor:print-current', payload),
  pdfToWord: (payload) => ipcRenderer.invoke('convert:pdf-to-word', payload),
  pdfToExcel: (payload) => ipcRenderer.invoke('convert:pdf-to-excel', payload),
  pdfToHtml: (payload) => ipcRenderer.invoke('convert:pdf-to-html', payload),
  pdfToPptx: (payload) => ipcRenderer.invoke('convert:pdf-to-pptx', payload),
  officeToPdf: (payload) => ipcRenderer.invoke('convert:office-to-pdf', payload),

  // Acrobat Pro v3.0.0 APIs (OCR, Forms, Compare, Crop, H/F, Flatten, Review, DigiSign, Bates, Preflight, CMYK, PDF/A)
  runOcrPdf: (payload) => ipcRenderer.invoke('acrobat:ocr', payload),
  onOcrProgress(callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('ocr:progress', listener);
    return () => ipcRenderer.removeListener('ocr:progress', listener);
  },
  inspectFormFields: (payload) => ipcRenderer.invoke('acrobat:forms-inspect', payload),
  fillAndCreateFormFields: (payload) => ipcRenderer.invoke('acrobat:forms-save', payload),
  comparePdfs: (payload) => ipcRenderer.invoke('acrobat:compare', payload),
  cropPdfPages: (payload) => ipcRenderer.invoke('acrobat:crop', payload),
  applyHeaderFooter: (payload) => ipcRenderer.invoke('acrobat:header-footer', payload),
  flattenPdf: (payload) => ipcRenderer.invoke('acrobat:flatten', payload),
  runPreflightAudit: (payload) => ipcRenderer.invoke('acrobat:preflight', payload),
  convertColorSpace: (payload) => ipcRenderer.invoke('acrobat:colorspace', payload),
  convertToPdfA: (payload) => ipcRenderer.invoke('acrobat:pdfa', payload),

  listComments: (payload) => ipcRenderer.invoke('review:comments-list', payload),
  saveComments: (payload) => ipcRenderer.invoke('review:comments-save', payload),
  exportCommentsSummary: (payload) => ipcRenderer.invoke('review:comments-export', payload),
  getBookmarksAndLinks: (payload) => ipcRenderer.invoke('review:bookmarks-get', payload),
  saveBookmarksAndLinks: (payload) => ipcRenderer.invoke('review:bookmarks-save', payload),
  stampMeasurements: (payload) => ipcRenderer.invoke('review:measure-stamp', payload),
  applyBatesNumbering: (payload) => ipcRenderer.invoke('review:bates', payload),

  generateSelfSignedP12: (payload) => ipcRenderer.invoke('digisign:generate-p12', payload),
  inspectCertificate: (payload) => ipcRenderer.invoke('digisign:inspect-cert', payload),
  signPdfWithCertificate: (payload) => ipcRenderer.invoke('digisign:sign', payload),
  verifyDigitalSignatures: (payload) => ipcRenderer.invoke('digisign:verify', payload),

  // Shell & Events
  openPath: (targetPath) => ipcRenderer.invoke('shell:open-path', targetPath),
  showInFolder: (targetPath) => ipcRenderer.invoke('shell:show-in-folder', targetPath),
  onBatchProgress(callback) {
    const listener = (_event, data) => callback(data);
    ipcRenderer.on('batch:progress', listener);
    return () => ipcRenderer.removeListener('batch:progress', listener);
  },
});
