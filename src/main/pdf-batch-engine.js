// ============================================================================
// PROSES BANYAK FILE — rangkaian langkah untuk satu file. Banyak filenya diatur batch-service.js.
//
// Setiap langkah memanggil mesin yang sama dengan alat satuannya. Semua hasil, termasuk yang terakhir, ditulis ke
// folder sementara, jadi file asli tidak pernah ditimpa dan file yang gagal tidak meninggalkan hasil setengah jadi.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');
const { zipFiles } = require('./create-service');

/**
 * Langkah: { label, run(source, options, outputPath, onProgress) }
 * `source` = { filePath, password }. Langkah yang mengubah password mengembalikan password barunya di `password`.
 * Bila sebuah dokumen tidak membutuhkan langkah itu, run() mengembalikan { ok:true, skipped:'alasannya' }.
 * `note` pada hasil = keterangan biasa, bukan peringatan.
 */
const ACTIONS = {
  unlock: {
    label: 'Hapus password dan batasan',
    async run({ filePath, password }, _options, outputPath) {
      const res = await require('./pdf-engine').decryptPdfToBuffer(filePath, password);
      if (!res.ok) return res;
      if (!res.wasEncrypted) return { ok: true, skipped: 'dokumennya tidak terkunci' };
      core.writeFileAtomically(outputPath, res.outputBytes);
      return { ok: true, password: '', warnings: res.warnings };
    },
  },

  tidy: {
    label: 'Rapikan hasil scan',
    async run(source, { whiten = 'normal', straighten = true, edges = true, dropBlank = false }, outputPath, onProgress) {
      const engine = require('./pdf-scan-engine');
      const res = await engine.tidyScan({ ...source, whiten: whiten === 'none' ? null : whiten, straighten, edges, dropBlank, outputPath }, onProgress);
      if (res.code === 'NOTHING_TO_TIDY') return { ok: true, skipped: 'tidak ada halaman yang perlu dirapikan' };
      return res.ok ? { ...res, note: engine.describeTidy(res) } : res;
    },
  },

  ocr: {
    label: 'Kenali teks',
    async run(source, { language = 'ind+eng', deskew = true }, outputPath, onProgress) {
      const engine = require('./pdf-ocr-engine');
      const found = await engine.inspectOcrPages(source);
      if (!found.ok) return found;
      if (!found.pages.some((p) => p.needed)) {
        const empty = found.pages.filter((p) => p.kind === 'blank').length;
        return { ok: true, skipped: empty === found.pageCount ? 'halamannya kosong' : `semua halamannya sudah punya teks${empty ? ' atau kosong' : ''}` };
      }
      const res = await engine.runOcrPdf({ ...source, language, deskew, mode: 'auto', outputType: 'pdf', outputPath }, onProgress);
      return res.resumedCount ? { ...res, note: `${res.resumedCount} halaman sudah dikenali sebelumnya` } : res;
    },
  },

  resize: {
    label: 'Ubah ukuran halaman',
    run: (source, { size = 'A4', mode = 'fit' }, outputPath, onProgress) => require('./pdf-pages-engine').resizePages({ ...source, size, mode, orientation: 'auto', pageRange: '', outputPath }, onProgress),
  },

  rotate: {
    label: 'Putar halaman',
    async run(source, { angle = 90 }, outputPath, onProgress) {
      const { pageCount } = await countPages(source);
      const operations = Array.from({ length: pageCount }, (_, sourceIndex) => ({ sourceIndex, extraRotation: Number(angle) }));
      return require('./pdf-pages-engine').organizePages({ ...source, operations, outputPath }, onProgress);
    },
  },

  watermark: {
    label: 'Watermark',
    run: (source, { text = '', color = '#dc2626', opacity = 22, angle = 45, size = 54 }, outputPath, onProgress) =>
      require('./pdf-stamp-engine').applyWatermarkAndPageNumbers(
        { ...source, replaceExisting: true, watermark: { enabled: true, type: 'text', text, color, fontSize: size, bold: true, position: 'center', angle, opacity: opacity / 100, layer: 'over', pageRange: '' }, outputPath },
        onProgress
      ),
  },

  header: {
    label: 'Header, footer & nomor',
    run: (source, { header = {}, footer = {}, fontSize = 10, color = '#334155' }, outputPath, onProgress) =>
      require('./pdf-stamp-engine').applyHeaderFooter({ ...source, header, footer, fontSize, color, startNumber: 1, units: 'mm', marginX: 13, marginY: 9, replaceExisting: true, pageRange: '', outputPath }, onProgress),
  },

  qr: {
    label: 'Kode QR',
    run: (source, { text = '', caption = '', position = 'bottom-right', sizeMm = null, pages = '1' }, outputPath, onProgress) =>
      require('./pdf-stamp-engine').applyQrCode({ ...source, text, caption, position, sizeMm, pageRange: pages, replaceExisting: true, outputPath }, onProgress),
  },

  flatten: {
    label: 'Ratakan formulir dan komentar',
    async run(source, { forms = true, comments = true }, outputPath, onProgress) {
      const res = await require('./pdf-forms-engine').flattenPdf({ ...source, flattenForms: forms, flattenAnnots: comments, pageRange: '', outputPath }, onProgress);
      const same = res.ok && res.beforeAnnots === res.afterAnnots && res.beforeWidgets === res.afterWidgets;
      return same ? { ok: true, skipped: 'tidak ada yang perlu diratakan' } : res;
    },
  },

  clean: {
    label: 'Hapus data tersembunyi',
    async run(source, _options, outputPath, onProgress) {
      const res = await require('./pdf-security-engine').sanitizePdf({ ...source, categories: 'hidden', outputPath }, onProgress);
      // Yang terlihat di dokumen (komentar, daftar isi) memang sengaja dibiarkan, jadi tidak perlu diperingatkan per file.
      return res.ok ? { ...res, warnings: (res.warnings || []).filter((w) => !w.startsWith('Tidak ikut dibersihkan')) } : res;
    },
  },

  grayscale: {
    label: 'Jadikan abu-abu',
    run: (source, _options, outputPath, onProgress) => require('./pdf-production-engine').convertColorSpace({ ...source, mode: 'grayscale', pageRange: '', outputPath }, onProgress),
  },

  compress: {
    label: 'Kompres',
    async run(source, { level = 'balanced', targetBytes = 0 }, outputPath, onProgress) {
      const res = await require('./pdf-optimize-engine').compressPdf({ ...source, level, targetBytes, allowLarger: true, breakSignatures: true, outputPath }, onProgress);
      return res.alreadySmall ? { ...res, note: 'sudah di bawah ukuran yang diminta, jadi hanya dirapikan' } : res;
    },
  },

  pdfa: {
    label: 'Jadikan arsip PDF/A',
    async run(source, { conformance = '2b' }, outputPath, onProgress) {
      const res = await require('./pdf-production-engine').convertToPdfA({ ...source, conformance, outputPath }, onProgress);
      if (!res.ok) return res;
      const broken = res.compliant === false ? [`Belum sepenuhnya memenuhi PDF/A-${conformance}: ${(res.violations || []).slice(0, 3).map((v) => v.message).join(' ')}`] : [];
      return { ...res, password: '', warnings: [...broken, ...res.losses, ...(res.warnings || [])] };
    },
  },

  protect: {
    label: 'Pasang password',
    async run({ filePath, password }, { userPassword = '' }, outputPath, onProgress) {
      const res = await require('./pdf-security-engine').protectPdf({ filePath, openPassword: password, userPassword, outputPath }, onProgress);
      return res.ok ? { ...res, password: userPassword } : res;
    },
  },

  sign: {
    label: 'Tanda tangan digital',
    run: (source, { certPath = '', certPassword = '', windowsCertificate = '', reason = '' }, outputPath, onProgress) =>
      require('./pdf-digital-sign-engine').signPdfWithCertificate({ ...source, certPath, certPassword, windowsCertificate, reason, visibleSeal: false, outputPath }, onProgress),
  },
};

/** Jenis hasil selain PDF: { ext, run(source, options, outputPath) }. Gambar menghasilkan satu folder per dokumen. */
const FORMATS = {
  pdf: { ext: 'pdf' },
  docx: { ext: 'docx', label: 'Word', run: (source, { ocr }, outputPath, onProgress) => require('./pdf-to-office-engine').pdfToWord({ ...source, ocr, outputPath }, onProgress) },
  xlsx: { ext: 'xlsx', label: 'Excel', run: (source, { ocr, numbers }, outputPath, onProgress) => require('./pdf-to-office-engine').pdfToExcel({ ...source, ocr, numbers, outputPath }, onProgress) },
  pptx: { ext: 'pptx', label: 'PowerPoint', run: (source, { ocr }, outputPath, onProgress) => require('./pdf-to-office-engine').pdfToPptx({ ...source, ocr, outputPath }, onProgress) },
  txt: { ext: 'txt', label: 'teks', run: (source, _options, outputPath, onProgress) => require('./pdf-optimize-engine').extractText({ ...source, includePageHeaders: false, bom: true, saveTxtPath: outputPath }, onProgress) },
  jpg: { ext: '', label: 'gambar', run: (source, { dpi = 150 }, outputPath, onProgress) => require('./pdf-optimize-engine').pdfToImages({ ...source, format: 'jpeg', dpi, outputMode: 'folder', outputDir: outputPath }, onProgress) },
  png: { ext: '', label: 'gambar', run: (source, { dpi = 150 }, outputPath, onProgress) => require('./pdf-optimize-engine').pdfToImages({ ...source, format: 'png', dpi, outputMode: 'folder', outputDir: outputPath }, onProgress) },
};

async function countPages({ filePath, password }) {
  const mupdf = await core.getMuPDF();
  const doc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
  try {
    const pageCount = doc.countPages();
    core.confirmRead(doc);
    return { pageCount, lostNote: core.lostPagesNote(doc) };
  } finally {
    core.destroyQuietly(doc);
  }
}

/** Kesalahan satu file, dengan langkah yang menyebabkannya. */
class StepError extends Error {
  constructor(label, res) {
    super(`${label}: ${res?.error || 'gagal.'}`);
    Object.assign(this, { code: res?.code });
  }
}

/** Ukuran file, atau jumlah ukuran isi sebuah folder gambar. */
function sizeOf(target) {
  const stat = fs.statSync(target);
  return stat.isDirectory() ? fs.readdirSync(target).reduce((sum, name) => sum + fs.statSync(path.join(target, name)).size, 0) : stat.size;
}

/** Langkah sesudah Kompres (password, tanda tangan, PDF/A) menambah isi file, jadi batas ukurannya diperiksa lagi di akhir. */
function overTarget(steps, size) {
  const { targetBytes = 0 } = steps.find((s) => s.action === 'compress' && s.options?.level === 'target')?.options || {};
  if (!targetBytes || size <= targetBytes) return [];
  const kb = (bytes) => `${(bytes / 1024).toLocaleString('id-ID', { maximumFractionDigits: 0 })} KB`;
  return [`Langkah sesudah Kompres menambah isi filenya, jadi ukurannya menjadi ${kb(size)}, lebih dari ${kb(targetBytes)}.`];
}

/**
 * Jalankan semua langkah untuk satu file.
 * @param {object} payload { filePath, password, steps:[{ action, options }], format, formatOptions, workDir, name }
 *   steps dijalankan berurutan, lihat ACTIONS; formatOptions: { dpi, ocr, numbers: penulisan angka untuk Excel }
 *   Hasilnya ditulis ke `workDir` dengan nama `name` (tanpa ekstensi).
 * @returns {{ ok, madePath, size, password, warnings, notes } | { ok: false, error, code }}
 */
async function runBatchFile({ filePath, password = '', steps = [], format = 'pdf', formatOptions = {}, workDir, name }, onProgress = null) {
  const target = FORMATS[format];
  const total = steps.length + (target.run ? 1 : 0);
  /** Kemajuan dalam satuan langkah; kemajuan di dalam langkah menjadi pecahannya. */
  const reporter = (at, label) => {
    const send = (part) => onProgress?.({ current: at + part, total, message: label.toLowerCase() });
    send(0);
    return (p) => send(p?.total > 0 ? Math.min(0.99, Math.max(0, p.current / p.total)) : 0);
  };
  try {
    let source = { filePath, password };
    // File yang unduhannya terputus: tanpa ini hasilnya tampak lengkap. Yang tidak bisa dibuka dijelaskan langkah pertamanya.
    const { pageCount, lostNote } = await countPages(source).catch(() => ({}));
    if (pageCount === 0) throw core.noPages();
    const warnings = lostNote ? [lostNote] : [];
    const notes = [];
    let targetMissed = false; // Kompres sudah memperingatkan sendiri bahwa ukurannya tidak tercapai
    for (const [k, { action, options }] of steps.entries()) {
      const { label, run } = ACTIONS[action];
      // Nama file dipertahankan karena dipakai sebagai kode {nama_file} di header dan footer.
      const outputPath = path.join(workDir, String(k + 1), `${path.basename(filePath, path.extname(filePath))}.pdf`);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      const res = await run(source, options || {}, outputPath, reporter(k, label));
      if (!res?.ok) throw new StepError(label, res);
      if (res.skipped) notes.push(`${label} dilewati, ${res.skipped}`);
      if (res.note) notes.push(`${label}: ${res.note}`);
      warnings.push(...(res.warnings || []));
      targetMissed ||= Boolean(res.targetMissed);
      if (!fs.existsSync(outputPath)) continue;
      source = { filePath: outputPath, password: res.password ?? source.password };
    }

    const madePath = path.join(workDir, 'hasil', target.ext ? `${name}.${target.ext}` : name);
    fs.mkdirSync(target.ext ? path.dirname(madePath) : madePath, { recursive: true });
    if (target.run) {
      const label = `Ubah ke ${target.label}`;
      const res = await target.run(source, formatOptions, madePath, reporter(steps.length, label));
      if (!res?.ok) throw new StepError(label, res);
      warnings.push(...(res.warnings || []));
    } else await core.copyContents(source.filePath, madePath); // tanpa memuat seluruh isinya, dan tanpa tanda "hanya baca" dari file aslinya
    const size = sizeOf(madePath);
    if (format === 'pdf' && !targetMissed) warnings.push(...overTarget(steps, size));
    return { ok: true, madePath, size, password: target.run ? '' : source.password, warnings: [...new Set(warnings)], notes };
  } catch (err) {
    const { error, code } = core.failure(err, 'File ini gagal diproses.');
    return { ok: false, error: err instanceof StepError ? err.message : error, code: err.code || code };
  }
}

/** Satukan hasil yang sudah selesai ke arsip ZIP di lokasi pilihan pengguna. */
async function zipBatch({ files, zipPath }) {
  try {
    await zipFiles(files, zipPath);
    return { ok: true, outputPath: zipPath, outputFileName: path.basename(zipPath), outputSize: fs.statSync(zipPath).size };
  } catch (err) {
    return core.failure(err, 'Arsip ZIP gagal ditulis. Periksa ruang penyimpanan dan folder tujuannya, lalu coba lagi.');
  }
}

module.exports = { runBatchFile, zipBatch, ACTIONS, FORMATS };
