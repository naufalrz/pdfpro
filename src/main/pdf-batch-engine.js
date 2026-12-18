// ============================================================================
// PROSES BANYAK FILE — rangkaian langkah yang sama dijalankan ke banyak PDF.
//
// Setiap langkah memanggil mesin yang sama dengan alat satuannya. Hasil antara ditulis ke folder
// sementara, jadi file asli tidak pernah ditimpa dan file yang gagal tidak meninggalkan hasil
// setengah jadi. Satu file yang gagal tidak menghentikan file lainnya.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./pdf-core');
const { zipFiles } = require('./create-service');

/**
 * Langkah: { label, run(source, options, outputPath, onProgress) }
 * `source` = { filePath, password }. Langkah yang mengubah password mengembalikan password barunya di `password`.
 * Bila sebuah dokumen tidak membutuhkan langkah itu, run() mengembalikan { ok:true, skipped:'alasannya' }.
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

  ocr: {
    label: 'Kenali teks',
    async run(source, { language = 'ind+eng', deskew = true }, outputPath, onProgress) {
      const engine = require('./pdf-ocr-engine');
      const found = await engine.inspectOcrPages(source);
      if (!found.ok) return found;
      if (!found.pages.some((p) => p.kind === 'scan' && !p.ocr)) return { ok: true, skipped: 'semua halamannya sudah punya teks' };
      return engine.runOcrPdf({ ...source, language, deskew, mode: 'auto', outputType: 'pdf', outputPath }, onProgress);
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
    run: (source, { level = 'balanced' }, outputPath, onProgress) => require('./pdf-optimize-engine').compressPdf({ ...source, level, breakSignatures: true, outputPath }, onProgress),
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
  const doc = core.openAuthenticatedPdf(mupdf, filePath, password);
  try {
    return { pageCount: doc.countPages() };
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

/**
 * @param {object} payload
 *   items: [{ id?, filePath, password? }]
 *   steps: [{ action, options }] dijalankan berurutan; lihat ACTIONS
 *   format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'txt' | 'jpg' | 'png', formatOptions: { dpi, ocr, numbers: penulisan angka untuk Excel }
 *   outputMode: 'same' | 'folder' | 'zip', outputDir, zipPath, suffix
 * @returns {{ ok, results:[{ id, filePath, ok, outputPath, outputFileName, outputSize, password, warnings, notes, error, code }], succeeded, failed }}
 */
async function runBatch({ items = [], steps = [], format = 'pdf', formatOptions = {}, outputMode = 'same', outputDir = null, zipPath = null, suffix = '' } = {}, onProgress = null) {
  const files = (items || []).filter((i) => i?.filePath);
  const target = FORMATS[format];
  const refuse = (error) => ({ ok: false, error });
  if (!files.length) return refuse('Tambahkan file yang akan diproses.');
  if (!target) return refuse('Jenis hasil itu tidak dikenal.');
  if (steps.some((s) => !ACTIONS[s?.action])) return refuse('Ada langkah yang tidak dikenal di susunan ini.');
  if (!steps.length && !target.run) return refuse('Tambahkan minimal satu langkah.');
  if (outputMode === 'folder' && !outputDir) return refuse('Pilih folder tujuan dulu.');
  if (outputMode === 'zip' && !zipPath) return refuse('Pilih lokasi arsip ZIP dulu.');

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-massal-'));
  const perFile = steps.length + (target.run ? 1 : 0);
  const total = files.length * perFile;
  const taken = new Set();
  const results = [];

  /** Kemajuan keseluruhan dalam satuan langkah; kemajuan di dalam langkah menjadi pecahannya. */
  const reporter = (fileIndex, stepIndex, label) => {
    const at = fileIndex * perFile + stepIndex;
    const { filePath, id } = files[fileIndex];
    const send = (part) => onProgress?.({ current: Math.min(total - 0.01, at + part), total, itemId: id, message: `${path.basename(filePath)}: ${label.toLowerCase()}` });
    send(0);
    return (p) => send(p?.total > 0 ? Math.min(0.99, Math.max(0, p.current / p.total)) : 0);
  };

  async function process(item, fileIndex) {
    const stem = path.basename(item.filePath, path.extname(item.filePath));
    const dir = path.join(workDir, String(fileIndex + 1));
    let source = { filePath: item.filePath, password: item.password || '' };
    const warnings = [];
    const notes = [];
    for (const [k, { action, options }] of steps.entries()) {
      const { label, run } = ACTIONS[action];
      // Nama file dipertahankan karena dipakai sebagai kode {nama_file} di header dan footer.
      const outputPath = path.join(dir, String(k + 1), `${stem}.pdf`);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      const res = await run(source, options || {}, outputPath, reporter(fileIndex, k, label));
      if (!res?.ok) throw new StepError(label, res);
      if (res.skipped) notes.push(`${label} dilewati, ${res.skipped}`);
      warnings.push(...(res.warnings || []));
      if (!fs.existsSync(outputPath)) continue;
      source = { filePath: outputPath, password: res.password ?? source.password };
    }

    const base = outputMode === 'zip' ? path.join(workDir, 'zip') : outputMode === 'folder' ? outputDir : path.dirname(item.filePath);
    fs.mkdirSync(base, { recursive: true });
    const name = `${stem}${suffix || ''}`;
    const outputPath = core.buildUniquePath(path.join(base, target.ext ? `${name}.${target.ext}` : name), taken);
    if (target.run) {
      const report = reporter(fileIndex, steps.length, `Ubah ke ${target.label}`);
      if (!target.ext) fs.mkdirSync(outputPath, { recursive: true });
      const res = await target.run(source, formatOptions, outputPath, report);
      if (!res?.ok) {
        fs.rmSync(outputPath, { recursive: true, force: true });
        throw new StepError(`Ubah ke ${target.label}`, res);
      }
      warnings.push(...(res.warnings || []));
    } else core.writeFileAtomically(outputPath, fs.readFileSync(source.filePath));
    const size = target.ext ? fs.statSync(outputPath).size : fs.readdirSync(outputPath).reduce((sum, f) => sum + fs.statSync(path.join(outputPath, f)).size, 0);
    return { ok: true, outputPath, outputFileName: path.basename(outputPath), outputSize: size, password: target.run ? '' : source.password, warnings: [...new Set(warnings)], notes };
  }

  try {
    for (const [i, item] of files.entries()) {
      const base = { id: item.id, filePath: item.filePath };
      try {
        results.push({ ...base, ...(await process(item, i)) });
      } catch (err) {
        const { error, code } = core.failure(err, 'File ini gagal diproses.');
        results.push({ ...base, ok: false, error: err instanceof StepError ? err.message : error, code: err.code || code });
      }
      fs.rmSync(path.join(workDir, String(i + 1)), { recursive: true, force: true });
    }
    const made = results.filter((r) => r.ok);
    const summary = { results, succeeded: made.length, failed: results.length - made.length };
    if (!made.length) return { ok: false, error: results.length === 1 ? results[0].error : 'Semua file gagal diproses. Alasannya ada di setiap baris file.', ...summary };
    if (outputMode !== 'zip') return { ok: true, ...summary };
    onProgress?.({ current: total - 0.01, total, message: 'Menulis arsip ZIP' });
    await zipFiles(made.map((r) => r.outputPath), zipPath);
    for (const r of made) r.outputPath = null; // file lepasnya ikut terhapus bersama folder kerja
    return { ok: true, ...summary, outputPath: zipPath, outputFileName: path.basename(zipPath), outputSize: fs.statSync(zipPath).size };
  } catch (err) {
    return core.failure(err, 'File gagal diproses.');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = { runBatch, ACTIONS, FORMATS };
