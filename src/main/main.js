const { app, BrowserWindow, ipcMain, dialog, shell, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFile } = require('node:child_process');
const pdfEngine = require('./pdf-engine');
const proEngine = require('./pdf-pro-engine');
const editorEngine = require('./pdf-editor-engine');
const convertEngine = require('./pdf-convert-engine');
const readerEngine = require('./pdf-reader-engine');
const acrobatEngine = require('./pdf-acrobat-engine');
const reviewEngine = require('./pdf-review-engine');
const digitalSignEngine = require('./pdf-digital-sign-engine');
const { createUpdaterController } = require('./updater');

let mainWindow = null;
let updaterController = null;
const pendingOpenPdfFiles = [];

function extractPdfPathsFromArgv(argv) {
  const found = [];
  for (const rawArg of argv || []) {
    if (!rawArg || rawArg.startsWith('-')) continue;
    const cleaned = rawArg.replace(/^"+|"+$/g, '');
    if (cleaned.toLowerCase().endsWith('.pdf')) {
      try {
        const resolved = path.resolve(cleaned);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          found.push(resolved);
        }
      } catch {
        // ignore invalid path args
      }
    }
  }
  return found;
}

// Capture any PDFs passed on cold launch (e.g., double-clicked in Windows Explorer!)
pendingOpenPdfFiles.push(...extractPdfPathsFromArgv(process.argv.slice(1)));

// Enforce single instance (just like Adobe Acrobat / Foxit / Nitro: double-clicking another PDF opens a new tab in the active window!)
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const incomingPdfs = extractPdfPathsFromArgv(commandLine.slice(1));
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      for (const pdfPath of incomingPdfs) {
        mainWindow.webContents.send('app:open-pdf-file', pdfPath);
      }
    } else {
      pendingOpenPdfFiles.push(...incomingPdfs);
    }
  });
}

function sendMenuAction(action, payload = null) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('menu:action', { action, payload });
  }
}

function buildAppMenu() {
  const template = [
    {
      label: '&File',
      submenu: [
        {
          label: 'Buka PDF...',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuAction('open-pdf'),
        },
        {
          label: 'Simpan',
          accelerator: 'CmdOrCtrl+S',
          click: () => sendMenuAction('save-pdf'),
        },
        {
          label: 'Simpan Sebagai... (Save As)',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendMenuAction('save-pdf-as'),
        },
        {
          label: 'Tutup Tab Aktif',
          accelerator: 'CmdOrCtrl+W',
          click: () => sendMenuAction('close-tab'),
        },
        { type: 'separator' },
        {
          label: 'Cetak PDF...',
          accelerator: 'CmdOrCtrl+P',
          click: () => sendMenuAction('print-pdf'),
        },
        {
          label: 'Properti & Keamanan Dokumen',
          accelerator: 'CmdOrCtrl+D',
          click: () => sendMenuAction('inspect-active'),
        },
        { type: 'separator' },
        {
          label: 'Jadikan Aplikasi PDF Default Windows...',
          click: () => sendMenuAction('set-default-pdf'),
        },
        { type: 'separator' },
        {
          label: 'Keluar',
          accelerator: 'Alt+F4',
          role: 'quit',
        },
      ],
    },
    {
      label: '&Edit',
      submenu: [
        { label: 'Potong', role: 'cut' },
        { label: 'Salin', role: 'copy' },
        { label: 'Tempel', role: 'paste' },
        { label: 'Pilih Semua', role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Cari Teks di PDF...',
          accelerator: 'CmdOrCtrl+F',
          click: () => sendMenuAction('find-text'),
        },
        {
          label: 'Cari & Ganti Teks (Edit PDF)...',
          accelerator: 'CmdOrCtrl+H',
          click: () => sendMenuAction('find-replace'),
        },
        { type: 'separator' },
        {
          label: 'Edit PDF Ini (Editor Visual)',
          accelerator: 'CmdOrCtrl+E',
          click: () => sendMenuAction('send-to-editor'),
        },
        {
          label: 'Tanda Tangan PDF',
          click: () => sendMenuAction('send-to-sign'),
        },
        {
          label: 'Sensor / Redaksi Permanen',
          click: () => sendMenuAction('switch-view', 'redact'),
        },
      ],
    },
    {
      label: '&Tampilan',
      submenu: [
        {
          label: 'Perbesar (Zoom In)',
          accelerator: 'CmdOrCtrl+=',
          click: () => sendMenuAction('zoom-in'),
        },
        {
          label: 'Perkecil (Zoom Out)',
          accelerator: 'CmdOrCtrl+-',
          click: () => sendMenuAction('zoom-out'),
        },
        {
          label: 'Ukuran Asli (100%)',
          accelerator: 'CmdOrCtrl+0',
          click: () => sendMenuAction('zoom-reset'),
        },
        {
          label: 'Putar Tampilan +90°',
          accelerator: 'CmdOrCtrl+R',
          click: () => sendMenuAction('rotate-cw'),
        },
        { type: 'separator' },
        {
          label: 'Ganti Mode Terang / Gelap',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => sendMenuAction('toggle-theme'),
        },
        {
          label: 'Layar Penuh',
          accelerator: 'F11',
          role: 'togglefullscreen',
        },
      ],
    },
    {
      label: '&Alat Pro',
      submenu: [
        { label: 'Beranda (Semua Alat)', click: () => sendMenuAction('switch-view', 'home') },
        { label: 'Pembaca PDF (Multi-Tab)', click: () => sendMenuAction('switch-view', 'reader') },
        { type: 'separator' },
        { label: 'Buka Kunci PDF (Batch & ZIP)', click: () => sendMenuAction('switch-view', 'unlock') },
        { label: 'Proteksi & Enkripsi PDF', click: () => sendMenuAction('switch-view', 'protect') },
        { label: 'Cek & Verifikasi 6-Poin', click: () => sendMenuAction('switch-view', 'verify') },
        { type: 'separator' },
        { label: 'Gabung PDF (Merge)', click: () => sendMenuAction('switch-view', 'merge') },
        { label: 'Pisah & Ekstrak Halaman', click: () => sendMenuAction('switch-view', 'split') },
        { label: 'Atur Halaman Visual', click: () => sendMenuAction('switch-view', 'organize') },
        { type: 'separator' },
        { label: 'Kompres & Optimasi PDF', click: () => sendMenuAction('switch-view', 'compress') },
        { label: 'Konversi Dokumen (Word/Excel/PPTX/HTML/Gambar)', click: () => sendMenuAction('switch-view', 'convert') },
        { label: 'OCR PDF Scan (Cari & Edit Teks Scan)', click: () => sendMenuAction('switch-view', 'ocr') },
        { label: 'Formulir PDF Interaktif (AcroForm)', click: () => sendMenuAction('switch-view', 'forms') },
        { label: 'Bandingkan 2 PDF (Compare)', click: () => sendMenuAction('switch-view', 'compare') },
        { type: 'separator' },
        { label: 'Potong Halaman, Header/Footer & Flatten', click: () => sendMenuAction('switch-view', 'page-tools') },
        { label: 'Komentar, Daftar Isi (Bookmarks) & Ukur', click: () => sendMenuAction('switch-view', 'review') },
        { label: 'Tanda Tangan Digital Sertifikat (.pfx/.p12)', click: () => sendMenuAction('switch-view', 'digisign') },
        { label: 'Bates Numbering, Preflight, CMYK & PDF/A', click: () => sendMenuAction('switch-view', 'production') },
        { type: 'separator' },
        { label: 'Watermark & Nomor Halaman', click: () => sendMenuAction('switch-view', 'watermark') },
        { label: 'Edit & Sanitasi Metadata', click: () => sendMenuAction('switch-view', 'metadata') },
      ],
    },
    {
      label: '&Bantuan',
      submenu: [
        {
          label: 'Pintasan Keyboard...',
          accelerator: 'F1',
          click: () => sendMenuAction('show-shortcuts'),
        },
        {
          label: 'Periksa Pembaruan...',
          click: () => sendMenuAction('open-updater'),
        },
        {
          label: 'Panduan Jadikan PDF Default Windows',
          click: () => sendMenuAction('set-default-pdf'),
        },
        { type: 'separator' },
        {
          label: 'Tentang PDF Studio Pro',
          click: () => {
            dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'Tentang PDF Studio Pro',
              message: `PDF Studio Pro v${(() => { try { return require('../../package.json').version; } catch { return app.getVersion(); } })()}`,
              detail:
                'Suite PDF Desktop Windows Lengkap & 100% Offline ala Adobe Acrobat Pro.\n\nPembaca Multi-Tab, Edit PDF Interaktif (Font Windows Lengkap), OCR Offline (ID+EN), Formulir AcroForm, Bandingkan 2 PDF, Konversi Word/Excel/PowerPoint/HTML/Gambar, Potong Halaman, Header & Footer, Flatten, Komentar & Sticky Notes, Bookmarks & Hyperlink, Alat Ukur, Tanda Tangan Digital Sertifikat (.p12/.pfx), Bates Numbering, Preflight, CMYK/Grayscale & Arsip PDF/A.',
              buttons: ['OK'],
            });
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function collectPdfFilesFromPaths(inputPaths) {
  const results = [];
  const seen = new Set();

  function walk(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) return;
    let stat;
    try {
      stat = fs.statSync(targetPath);
    } catch {
      return;
    }

    if (stat.isDirectory()) {
      let entries = [];
      try {
        entries = fs.readdirSync(targetPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(targetPath, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
          const normalized = path.resolve(full);
          if (!seen.has(normalized.toLowerCase())) {
            seen.add(normalized.toLowerCase());
            results.push(normalized);
          }
        }
      }
    } else if (stat.isFile() && targetPath.toLowerCase().endsWith('.pdf')) {
      const normalized = path.resolve(targetPath);
      if (!seen.has(normalized.toLowerCase())) {
        seen.add(normalized.toLowerCase());
        results.push(normalized);
      }
    }
  }

  for (const p of inputPaths || []) {
    walk(p);
  }
  return results;
}

function queryDefaultPdfStatus() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve({ isPackaged: app.isPackaged, isDefault: false, currentProgId: null });
    }
    execFile(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice', '/v', 'ProgId'],
      { windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) {
          return resolve({ isPackaged: app.isPackaged, isDefault: false, currentProgId: null });
        }
        const match = stdout.match(/ProgId\s+REG_SZ\s+(.+)/i);
        const progId = match ? match[1].trim() : null;
        const isDefault = Boolean(progId && /pdfstudiopro|pdf\.studio\.pro/i.test(progId));
        resolve({ isPackaged: app.isPackaged, isDefault, currentProgId: progId });
      }
    );
  });
}

function createWindow() {
  const iconIco = path.join(__dirname, '..', '..', 'assets', 'icon.ico');
  const iconPng = path.join(__dirname, '..', '..', 'assets', 'icon.png');
  const iconPath = fs.existsSync(iconIco) ? iconIco : fs.existsSync(iconPng) ? iconPng : undefined;

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 660,
    title: 'PDF Studio Pro',
    backgroundColor: '#f4f6fb',
    autoHideMenuBar: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  buildAppMenu();
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

if (gotSingleInstanceLock) {
  app.whenReady().then(() => {
    updaterController = createUpdaterController(app, () => mainWindow);
    createWindow();
    updaterController.scheduleStartupCheck();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

// ==================== APP & OS DEFAULT INTEGRATION ====================
ipcMain.handle('app:consume-pending-files', async () => {
  const copy = [...pendingOpenPdfFiles];
  pendingOpenPdfFiles.length = 0;
  return copy;
});

ipcMain.handle('os:get-default-pdf-status', async () => queryDefaultPdfStatus());

ipcMain.handle('os:open-default-apps', async () => {
  try {
    await shell.openExternal('ms-settings:defaultapps');
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal membuka Pengaturan Windows.' };
  }
});

// ==================== AUTO-UPDATER IPC ====================
ipcMain.handle('updater:get-state', async () => updaterController.getState());
ipcMain.handle('updater:save-config', async (_event, cfg) => updaterController.saveConfig(cfg));
ipcMain.handle('updater:check', async () => updaterController.checkForUpdates({ silent: false }));
ipcMain.handle('updater:download', async () => updaterController.downloadUpdate());
ipcMain.handle('updater:install', async (_event, manualExePath) => updaterController.installUpdate(manualExePath || null));
ipcMain.handle('dialog:pick-installer-exe', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih File Installer PDF Studio Pro (.exe)',
    properties: ['openFile'],
    filters: [{ name: 'Windows Installer (.exe)', extensions: ['exe'] }],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

// ==================== FILE & SAVE DIALOGS ====================
ipcMain.handle('dialog:pick-pdf-files', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih File PDF',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }],
  });
  return canceled ? [] : filePaths;
});

ipcMain.handle('dialog:pick-single-pdf', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih File PDF',
    properties: ['openFile'],
    filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('dialog:pick-pdf-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih Folder Berisi PDF',
    properties: ['openDirectory'],
  });
  if (canceled || filePaths.length === 0) return [];
  return collectPdfFilesFromPaths(filePaths);
});

ipcMain.handle('dialog:pick-output-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih Folder Tujuan Penyimpanan',
    properties: ['openDirectory', 'createDirectory'],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('dialog:pick-save-zip', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Arsip ZIP',
    defaultPath: defaultName || 'hasil-pdf.zip',
    filters: [{ name: 'Arsip ZIP', extensions: ['zip'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-pdf', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan File PDF',
    defaultPath: defaultName || 'dokumen-hasil.pdf',
    filters: [{ name: 'Dokumen PDF', extensions: ['pdf'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-txt', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan File Teks',
    defaultPath: defaultName || 'ekstrak-teks.txt',
    filters: [{ name: 'File Teks', extensions: ['txt'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-office-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih Dokumen Word, Excel, HTML, atau Teks',
    properties: ['openFile'],
    filters: [
      { name: 'Dokumen Office & Web (DOCX, XLSX, CSV, HTML, TXT)', extensions: ['docx', 'xlsx', 'csv', 'html', 'htm', 'txt', 'md'] },
      { name: 'Word (.docx)', extensions: ['docx'] },
      { name: 'Excel / CSV (.xlsx, .csv)', extensions: ['xlsx', 'csv'] },
      { name: 'HTML / Teks (.html, .txt)', extensions: ['html', 'htm', 'txt', 'md'] },
    ],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('dialog:pick-save-docx', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Dokumen Word (.docx)',
    defaultPath: defaultName || 'dokumen.docx',
    filters: [{ name: 'Microsoft Word', extensions: ['docx'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-xlsx', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Workbook Excel (.xlsx)',
    defaultPath: defaultName || 'tabel.xlsx',
    filters: [{ name: 'Microsoft Excel', extensions: ['xlsx'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-html', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Halaman Web (.html)',
    defaultPath: defaultName || 'dokumen.html',
    filters: [{ name: 'Dokumen HTML', extensions: ['html'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-pptx', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Presentasi PowerPoint (.pptx)',
    defaultPath: defaultName || 'presentasi.pptx',
    filters: [{ name: 'Microsoft PowerPoint', extensions: ['pptx'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-cert-file', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih Sertifikat Digital (.pfx / .p12)',
    properties: ['openFile'],
    filters: [{ name: 'Sertifikat Digital PKCS#12 (.pfx, .p12)', extensions: ['pfx', 'p12'] }],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('dialog:pick-save-p12', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Sertifikat Digital (.p12)',
    defaultPath: defaultName || 'sertifikat-digital.p12',
    filters: [{ name: 'Sertifikat PKCS#12 (.p12)', extensions: ['p12', 'pfx'] }],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-save-report', async (_event, defaultName) => {
  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: 'Simpan Laporan',
    defaultPath: defaultName || 'laporan.html',
    filters: [
      { name: 'Laporan Web (.html)', extensions: ['html'] },
      { name: 'File Teks (.txt)', extensions: ['txt'] },
    ],
  });
  return canceled ? null : filePath;
});

ipcMain.handle('dialog:pick-image-files', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih File Gambar',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Gambar (PNG, JPG, BMP, GIF)', extensions: ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'] }],
  });
  return canceled ? [] : filePaths;
});

ipcMain.handle('dialog:pick-single-image', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Pilih Gambar Tanda Tangan / Logo (PNG / JPG)',
    properties: ['openFile'],
    filters: [{ name: 'Gambar (PNG, JPG)', extensions: ['png', 'jpg', 'jpeg'] }],
  });
  return canceled || filePaths.length === 0 ? null : filePaths[0];
});

ipcMain.handle('fs:read-image-dataurl', async (_event, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const ext = path.extname(filePath).toLowerCase();
  const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
  const bytes = fs.readFileSync(filePath);
  return `data:${mime};base64,${bytes.toString('base64')}`;
});

ipcMain.handle('fs:collect-pdfs', async (_event, inputPaths) => collectPdfFilesFromPaths(inputPaths));

ipcMain.handle('fs:save-copy', async (_event, { sourcePath, outputPath }) => {
  try {
    if (!sourcePath || !fs.existsSync(sourcePath)) {
      return { ok: false, error: 'File sumber PDF tidak ditemukan.' };
    }
    if (!outputPath) {
      return { ok: false, error: 'Lokasi simpan tidak valid.' };
    }
    const srcAbs = path.resolve(sourcePath);
    const dstAbs = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
    if (srcAbs.toLowerCase() !== dstAbs.toLowerCase()) {
      fs.copyFileSync(srcAbs, dstAbs);
    }
    const stat = fs.statSync(dstAbs);
    return {
      ok: true,
      outputPath: dstAbs,
      outputFileName: path.basename(dstAbs),
      outputSize: stat.size,
    };
  } catch (err) {
    return { ok: false, error: err?.message || 'Gagal menyimpan salinan PDF.' };
  }
});

// ==================== READER IPC HANDLERS ====================
ipcMain.handle('reader:load', async (_event, payload) => readerEngine.loadReaderDocument(payload));
ipcMain.handle('reader:render-page', async (_event, payload) => readerEngine.renderReaderPage(payload));
ipcMain.handle('reader:search', async (_event, payload) => readerEngine.searchReaderDocument(payload));
ipcMain.handle('reader:list-printers', async () => readerEngine.listSystemPrinters(mainWindow));
ipcMain.handle('reader:print', async (_event, payload) => readerEngine.printPdfNative(payload, mainWindow));

// ==================== CORE UNLOCK & VERIFY ====================
ipcMain.handle('pdf:inspect', async (_event, filePath) => pdfEngine.inspectPdf(filePath));
ipcMain.handle('pdf:verify', async (_event, { filePath, testPassword }) =>
  pdfEngine.verifyPdf(filePath, testPassword || '')
);
ipcMain.handle('pdf:render-page', async (_event, payload) => pdfEngine.renderPagePreview(payload));
ipcMain.handle('pdf:unlock-single', async (_event, payload) => pdfEngine.unlockSinglePdf(payload));
ipcMain.handle('pdf:unlock-batch', async (event, payload) =>
  pdfEngine.unlockBatchPdfs(payload, (progress) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('batch:progress', progress);
    }
  })
);

// ==================== PRO ACROBAT SUITE HANDLERS ====================
ipcMain.handle('pro:protect', async (_event, payload) => proEngine.protectPdf(payload));
ipcMain.handle('pro:merge', async (_event, payload) => proEngine.mergePdfs(payload));
ipcMain.handle('pro:split', async (_event, payload) => proEngine.splitPdf(payload));
ipcMain.handle('pro:thumbnails', async (_event, payload) => proEngine.getPageThumbnails(payload));
ipcMain.handle('pro:organize', async (_event, payload) => proEngine.organizePages(payload));
ipcMain.handle('pro:compress', async (_event, payload) => proEngine.compressPdf(payload));
ipcMain.handle('pro:pdf-to-images', async (_event, payload) => proEngine.pdfToImages(payload));
ipcMain.handle('pro:images-to-pdf', async (_event, payload) => proEngine.imagesToPdf(payload));
ipcMain.handle('pro:extract-text', async (_event, payload) => proEngine.extractText(payload));
ipcMain.handle('pro:watermark', async (_event, payload) => proEngine.applyWatermarkAndPageNumbers(payload));
ipcMain.handle('pro:metadata', async (_event, payload) => proEngine.editMetadata(payload));
ipcMain.handle('pro:redact-search', async (_event, payload) => proEngine.searchRedactMatches(payload));
ipcMain.handle('pro:redact-apply', async (_event, payload) => proEngine.applyPermanentRedaction(payload));
ipcMain.handle('pro:sign', async (_event, payload) => proEngine.signPdf(payload));

// ==================== EDITOR & OFFICE CONVERTER HANDLERS ====================
ipcMain.handle('editor:get-fonts', async () => editorEngine.getAvailableFonts());
ipcMain.handle('editor:extract-text-lines', async (_event, payload) => editorEngine.extractEditableTextLines(payload));
ipcMain.handle('editor:apply-edits', async (_event, payload) => editorEngine.applyCanvasEdits(payload));
ipcMain.handle('editor:find-replace', async (_event, payload) => editorEngine.findAndReplaceText(payload));
ipcMain.handle('editor:print-current', async (_event, payload) => {
  const { filePath, password = '', edits = [], ...printOptions } = payload || {};
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'File PDF tidak ditemukan.' };
  }
  if (!edits || edits.length === 0) {
    return readerEngine.printPdfNative({ filePath, password, ...printOptions }, mainWindow);
  }
  const tmpPath = path.join(os.tmpdir(), `pdfpro-print-${process.pid}-${Date.now()}.pdf`);
  try {
    const built = await editorEngine.applyCanvasEdits({ filePath, password, edits, outputPath: tmpPath });
    if (!built.ok) return { ok: false, error: built.error || 'Gagal menyiapkan PDF untuk dicetak.' };
    return await readerEngine.printPdfNative({ filePath: tmpPath, password: '', ...printOptions }, mainWindow);
  } finally {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
});
ipcMain.handle('convert:pdf-to-word', async (_event, payload) => convertEngine.pdfToWord(payload));
ipcMain.handle('convert:pdf-to-excel', async (_event, payload) => convertEngine.pdfToExcel(payload));
ipcMain.handle('convert:pdf-to-html', async (_event, payload) => convertEngine.pdfToHtml(payload));
ipcMain.handle('convert:pdf-to-pptx', async (_event, payload) => convertEngine.pdfToPptx(payload));
ipcMain.handle('convert:office-to-pdf', async (_event, payload) => convertEngine.officeToPdf(payload));

// ==================== ACROBAT PRO v3.0.0 HANDLERS ====================
ipcMain.handle('acrobat:ocr', async (event, payload) =>
  acrobatEngine.runOcrPdf(payload, (progress) => {
    if (!event.sender.isDestroyed()) {
      event.sender.send('ocr:progress', progress);
    }
  })
);
ipcMain.handle('acrobat:forms-inspect', async (_event, payload) => acrobatEngine.inspectFormFields(payload));
ipcMain.handle('acrobat:forms-save', async (_event, payload) => acrobatEngine.fillAndCreateFormFields(payload));
ipcMain.handle('acrobat:compare', async (_event, payload) => acrobatEngine.comparePdfs(payload));
ipcMain.handle('acrobat:crop', async (_event, payload) => acrobatEngine.cropPdfPages(payload));
ipcMain.handle('acrobat:header-footer', async (_event, payload) => acrobatEngine.applyHeaderFooter(payload));
ipcMain.handle('acrobat:flatten', async (_event, payload) => acrobatEngine.flattenPdf(payload));
ipcMain.handle('acrobat:preflight', async (_event, payload) => acrobatEngine.runPreflightAudit(payload));
ipcMain.handle('acrobat:colorspace', async (_event, payload) => acrobatEngine.convertColorSpace(payload));
ipcMain.handle('acrobat:pdfa', async (_event, payload) => acrobatEngine.convertToPdfA(payload));

ipcMain.handle('review:comments-list', async (_event, payload) => reviewEngine.listComments(payload));
ipcMain.handle('review:comments-save', async (_event, payload) => reviewEngine.saveComments(payload));
ipcMain.handle('review:comments-export', async (_event, payload) => reviewEngine.exportCommentsSummary(payload));
ipcMain.handle('review:bookmarks-get', async (_event, payload) => reviewEngine.getBookmarksAndLinks(payload));
ipcMain.handle('review:bookmarks-save', async (_event, payload) => reviewEngine.saveBookmarksAndLinks(payload));
ipcMain.handle('review:measure-stamp', async (_event, payload) => reviewEngine.stampMeasurements(payload));
ipcMain.handle('review:bates', async (_event, payload) => reviewEngine.applyBatesNumbering(payload));

ipcMain.handle('digisign:generate-p12', async (_event, payload) => digitalSignEngine.generateSelfSignedP12(payload));
ipcMain.handle('digisign:inspect-cert', async (_event, payload) => digitalSignEngine.inspectCertificate(payload));
ipcMain.handle('digisign:sign', async (_event, payload) => digitalSignEngine.signPdfWithCertificate(payload));
ipcMain.handle('digisign:verify', async (_event, payload) => digitalSignEngine.verifyDigitalSignatures(payload));

// ==================== SHELL ====================
ipcMain.handle('shell:open-path', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { ok: false, error: 'File atau folder tidak ditemukan.' };
  }
  const err = await shell.openPath(targetPath);
  return { ok: !err, error: err || null };
});

ipcMain.handle('shell:show-in-folder', async (_event, targetPath) => {
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { ok: false, error: 'File tidak ditemukan.' };
  }
  shell.showItemInFolder(targetPath);
  return { ok: true };
});
