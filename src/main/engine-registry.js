// ============================================================================
// ENGINE REGISTRY — satu daftar untuk semua panggilan engine.
//
// main.js memakainya untuk mendaftarkan handler IPC, preload.js untuk membentuk
// window.pdfApi, dan engine-host.js untuk membatasi modul yang boleh dimuat.
// Menambah fungsi engine cukup menambah satu baris di sini.
//
//   host 'view' : proses pembaca, harus selalu cepat menjawab
//   host 'job'  : proses pekerja; tampil di bilah progres dan bisa dibatalkan
//   host 'main' : berjalan di proses utama karena membutuhkan jendela Electron
//   internal    : hanya dipanggil proses utama, tidak dibuka untuk jendela
//
// Yang dibuka hanya yang dipakai layar. Fungsi engine lain tetap bisa dipakai antar-engine dan oleh tes.
// ============================================================================
const CALLS = [];

function group(module, host, entries) {
  for (const [api, channel, label = null, extra = {}] of entries) {
    CALLS.push({ api, channel, module, fn: api, host, label, ...extra });
  }
}

// --- Baca, periksa, buka kunci ---
group('pdf-engine', 'view', [
  ['inspectPdf', 'pdf:inspect'],
]);
group('pdf-engine', 'job', [
  ['verifyPdf', 'pdf:verify', 'Memeriksa PDF', { positional: ['filePath', 'testPassword'] }],
  ['unlockBatch', 'pdf:unlock-batch', 'Membuka kunci PDF', { fn: 'unlockBatchPdfs' }],
]);

// --- Sesi pembaca ---
group('pdf-session-engine', 'view', [
  ['probePdf', 'pdf:probe'],
  ['sessionOpen', 'session:open'],
  ['sessionClose', 'session:close'],
  ['sessionInfo', 'session:info'],
  ['sessionRender', 'session:render'],
  ['sessionThumbnails', 'session:thumbnails'],
  ['sessionTextLayer', 'session:text-layer'],
  ['sessionPageObjects', 'session:page-objects'],
  ['sessionComments', 'session:comments'],
  ['sessionSearch', 'session:search'],
  ['sessionAnnotate', 'session:annotate'],
  ['sessionCopyComment', 'session:copy-comment'],
  ['sessionPasteComment', 'session:paste-comment'],
  ['sessionSetField', 'session:set-field'],
  ['sessionResetForm', 'session:reset-form'],
  ['sessionPages', 'session:pages'],
  ['sessionExtract', 'session:extract'],
  ['sessionOutline', 'session:outline'],
  ['sessionLinks', 'session:links'],
  ['sessionEditAttachments', 'session:edit-attachments'],
  ['sessionSuggestOutline', 'session:suggest-outline'],
  ['sessionFindLinks', 'session:find-links'],
  ['sessionExportComments', 'session:export-comments'],
  ['sessionImportComments', 'session:import-comments'],
  ['sessionLayer', 'session:layer'],
  ['sessionUndo', 'session:undo'],
  ['sessionRedo', 'session:redo'],
  ['sessionSave', 'session:save'],
  ['sessionKeepVersion', 'session:keep-version'],
  ['sessionCopyRegion', 'session:copy-region'],
  ['sessionAttachment', 'session:attachment'],
  ['sessionRecoveryList', 'session:recovery-list'],
  ['sessionRecoveryDiscard', 'session:recovery-discard'],
]);

// --- Cetak ---
group('pdf-print-engine', 'view', [['printPreview', 'print:preview', null, { fn: 'renderPrintSheets' }]]);

// --- Halaman ---
group('pdf-pages-engine', 'job', [
  ['splitPdf', 'pro:split', 'Memisah PDF'],
  ['organizePages', 'pro:organize', 'Mengatur halaman'],
  ['imposePages', 'pages:impose', 'Menyusun lembar cetak'],
  ['resizePages', 'pages:resize', 'Mengubah ukuran halaman'],
  ['createBlankPdf', 'pages:blank', 'Membuat PDF kosong'],
]);
group('pdf-pages-engine', 'view', [['getPageThumbnails', 'pro:thumbnails']]);

// --- Keamanan ---
group('pdf-security-engine', 'job', [
  ['protectPdf', 'pro:protect', 'Memasang proteksi'],
  ['editMetadata', 'pro:metadata', 'Menyimpan metadata'],
  ['inspectHiddenData', 'security:hidden-inspect', 'Memeriksa data tersembunyi'],
  ['sanitizePdf', 'security:sanitize', 'Membersihkan data tersembunyi'],
  ['searchRedactMatches', 'pro:redact-search', 'Mencari teks sensitif'],
  ['applyRedaction', 'pro:redact-apply', 'Menyensor permanen', { fn: 'applyPermanentRedaction' }],
]);
group('pdf-security-engine', 'view', [['getDocumentProperties', 'security:properties']]);

// --- Optimasi & gambar ---
group('pdf-optimize-engine', 'job', [
  ['compressPdf', 'pro:compress', 'Mengompres PDF'],
  ['auditSpaceUsage', 'optimize:audit', 'Menghitung pemakaian ruang'],
  ['pdfToImages', 'pro:pdf-to-images', 'Membuat gambar dari PDF'],
  ['extractImages', 'optimize:extract-images', 'Mengekstrak gambar'],
  ['imagesToPdf', null, 'Membuat PDF dari gambar', { internal: true }],
  ['extractText', 'pro:extract-text', 'Mengekstrak teks'],
]);

// --- Stempel & perabot halaman ---
group('pdf-stamp-engine', 'view', [['listStamps', 'stamp:list']]);
group('pdf-stamp-engine', 'job', [
  ['applyWatermark', 'pro:watermark', 'Memasang watermark', { fn: 'applyWatermarkAndPageNumbers' }],
  ['applyHeaderFooter', 'acrobat:header-footer', 'Memasang header & footer'],
  ['cropPdfPages', 'acrobat:crop', 'Memotong halaman'],
  ['detectContentMargins', 'stamp:detect-margins', 'Mendeteksi margin'],
  ['removeStamps', 'stamp:remove', 'Menghapus stempel'],
  ['applyBatesNumbering', 'review:bates', 'Menomori Bates'],
  ['signPdf', 'pro:sign', 'Menempel tanda tangan'],
]);

// --- Formulir ---
group('pdf-forms-engine', 'job', [
  ['inspectFormFields', 'acrobat:forms-inspect', 'Membaca formulir'],
  ['fillAndCreateFormFields', 'acrobat:forms-save', 'Menyimpan formulir'],
  ['detectFormFields', 'forms:detect', 'Mendeteksi kolom formulir'],
  ['resetForm', 'forms:reset', 'Mengosongkan formulir'],
  ['exportFormData', 'forms:export', 'Mengekspor data formulir'],
  ['importFormData', 'forms:import', 'Mengimpor data formulir'],
  ['fillFromTable', 'forms:fill-table', 'Mengisi formulir massal'],
  ['flattenPdf', 'acrobat:flatten', 'Meratakan formulir & komentar'],
]);

// --- OCR, banding, produksi cetak ---
group('pdf-ocr-engine', 'job', [
  ['inspectOcrPages', 'ocr:inspect'],
  ['runOcrPdf', 'acrobat:ocr', 'Mengenali teks (OCR)'],
  ['correctOcrText', 'ocr:correct', 'Memperbaiki teks hasil OCR'],
  ['ocrRegion', 'ocr:region', 'Mengenali teks (OCR)'],
]);
group('pdf-compare-engine', 'job', [['comparePdfs', 'acrobat:compare', 'Membandingkan dokumen']]);
group('pdf-access-engine', 'job', [
  ['checkAccessibility', 'access:check', 'Memeriksa aksesibilitas'],
  ['fixAccessibility', 'access:fix', 'Memperbaiki aksesibilitas'],
]);
group('pdf-production-engine', 'job', [
  ['runPreflightAudit', 'acrobat:preflight', 'Memeriksa kesiapan cetak'],
  ['exportPreflightReport', 'production:preflight-report', 'Menyimpan laporan preflight'],
  ['convertColorSpace', 'acrobat:colorspace', 'Mengonversi warna'],
  ['convertToPdfA', 'acrobat:pdfa', 'Membuat PDF/A'],
  ['validatePdfA', 'production:validate-pdfa', 'Memeriksa PDF/A'],
  ['embedMissingFonts', 'production:embed-fonts', 'Menanamkan huruf'],
  ['addPrinterMarks', 'production:printer-marks', 'Menambah tanda cetak'],
]);

// --- Editor ---
group('pdf-editor-engine', 'job', [
  ['applyCanvasEdits', 'editor:apply-edits', 'Menyimpan hasil edit'],
  ['findAndReplaceText', 'editor:find-replace', 'Mengganti teks'],
]);
group('pdf-editor-engine', 'view', [
  ['getAvailableFonts', 'editor:get-fonts'],
  ['extractEditableTextLines', 'editor:extract-text-lines'],
  ['listPageImages', 'editor:list-images'],
  ['extractPageImage', 'editor:extract-image'],
]);

// --- Konversi ---
group('pdf-to-office-engine', 'job', [
  ['pdfToWord', 'convert:pdf-to-word', 'Mengonversi ke Word'],
  ['pdfToExcel', 'convert:pdf-to-excel', 'Mengonversi ke Excel'],
  ['pdfToHtml', 'convert:pdf-to-html', 'Mengonversi ke HTML'],
  ['pdfToPptx', 'convert:pdf-to-pptx', 'Mengonversi ke PowerPoint'],
]);
group('office-to-pdf-engine', 'main', [['detectOfficeEngines', 'convert:office-engines']]);
group('scan-service', 'main', [['scanPages', 'scan:pages', 'Memindai']]);
group('web-capture', 'main', [['captureWebPage', 'web:capture', 'Mengambil halaman web']]);

// --- Tanda tangan digital ---
group('pdf-digital-sign-engine', 'job', [
  ['generateSelfSignedP12', 'digisign:generate-p12', 'Membuat sertifikat digital'],
  ['signPdfWithCertificate', 'digisign:sign', 'Menandatangani dokumen'],
  ['verifyDigitalSignatures', 'digisign:verify', 'Memeriksa tanda tangan digital'],
  ['addSignatureField', 'digisign:add-field', 'Menambah kolom tanda tangan'],
  ['removeSignature', 'digisign:remove', 'Menghapus tanda tangan digital'],
  ['extractSignedRevision', 'digisign:revision', 'Mengambil versi yang ditandatangani'],
]);
group('pdf-digital-sign-engine', 'view', [
  ['inspectCertificate', 'digisign:inspect-cert'],
  ['listWindowsCertificates', 'digisign:windows-certs'],
  ['listSignatureFields', 'digisign:list-fields'],
  ['previewSeal', 'digisign:preview-seal'],
]);

// --- Banyak file ---
group('pdf-batch-engine', 'job', [['runBatch', 'batch:run', 'Menjalankan proses massal']]);
group('pdf-search-engine', 'job', [
  ['searchFiles', 'search:files', 'Mencari di banyak file'],
  ['exportSearchResults', 'search:export', 'Menyimpan daftar hasil'],
]);

const ENGINE_MODULES = new Set([...CALLS.filter((c) => c.host !== 'main').map((c) => c.module), 'pdf-print-engine']);

module.exports = { CALLS, ENGINE_MODULES };
