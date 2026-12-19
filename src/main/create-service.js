// ============================================================================
// CREATE SERVICE — membuat PDF dari dokumen Office, teks, halaman web, dan gambar,
// masing-masing menjadi PDF sendiri atau digabung bersama PDF lain menjadi satu.
//
// Berjalan di proses utama karena dokumen Office diubah lewat Microsoft Office atau jendela tersembunyi.
// Ketergantungannya disuntikkan, jadi berkas ini bisa diuji dengan Node biasa:
//   convertOffice({ items:[{ filePath, outputPath, password }], pageSize, orientation }, { onProgress, signal })
//       → { ok, results:[{ ok, outputPath, error, warnings }] } seurut items
//   callJob(api, payload, onProgress) → hasil mesin ('mergePdfs' | 'imagesToPdf')
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const core = require('./pdf-core');

const OFFICE_EXTENSIONS = ['doc', 'docx', 'rtf', 'odt', 'txt', 'md', 'html', 'htm', 'xls', 'xlsx', 'csv', 'ods', 'ppt', 'pptx', 'odp'];
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff'];

const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const extensionOf = (filePath) => path.extname(filePath || '').slice(1).toLowerCase();
const stemOf = (filePath) => path.basename(filePath, path.extname(filePath));
const kindOf = (filePath) => {
  const ext = extensionOf(filePath);
  return ext === 'pdf' ? 'pdf' : OFFICE_EXTENSIONS.includes(ext) ? 'office' : IMAGE_EXTENSIONS.includes(ext) ? 'image' : null;
};
const unique = (list) => [...new Set(list)];

class CreateError extends Error {
  /** @param details mis. { code, filePath }: file mana yang bermasalah, supaya layar bisa menandai barisnya */
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

/** Satukan file ke sebuah ZIP. Folder di daftar (gambar per halaman) menjadi folder di dalam ZIP. */
async function zipFiles(files, zipPath) {
  const JSZip = require('jszip');
  const zip = new JSZip();
  for (const file of files) {
    const inside = fs.statSync(file).isDirectory() ? fs.readdirSync(file).map((name) => [`${path.basename(file)}/${name}`, path.join(file, name)]) : [[path.basename(file), file]];
    for (const [name, from] of inside) zip.file(name, fs.createReadStream(from));
  }
  const partial = `${zipPath}.sebagian`;
  try {
    // PDF sudah terkompres; memampatkannya lagi hanya menghabiskan waktu.
    await pipeline(zip.generateNodeStream({ streamFiles: true, compression: 'STORE' }), fs.createWriteStream(partial));
    fs.renameSync(partial, zipPath);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
}

function createPdfBuilder({ convertOffice, callJob, tempDir = os.tmpdir() }) {
  async function withWorkDir(task) {
    const workDir = fs.mkdtempSync(path.join(tempDir, 'pdfpro-buat-'));
    try {
      return await task(workDir);
    } catch (err) {
      if (err?.cancelled) return { ...CANCELLED };
      if (err instanceof CreateError) return { ok: false, error: err.message, ...err.details };
      return core.failure(err, 'PDF gagal dibuat.');
    } finally {
      fs.rm(workDir, { recursive: true, force: true }, () => {});
    }
  }

  const stopIfCancelled = (signal, result = null) => {
    if (signal?.aborted || result?.cancelled) throw Object.assign(new Error('Dibatalkan.'), { cancelled: true });
  };

  /**
   * Ubah setiap butir office dan gambar menjadi PDF di `outputPath`-nya.
   * Mengembalikan hasil per butir; satu file yang gagal tidak menghentikan yang lain.
   */
  async function convertAll(parts, { image = {}, office = {}, ocr = null, onProgress, signal }) {
    const results = new Map();
    const total = parts.length;
    const documents = parts.filter((p) => p.kind === 'office');
    if (documents.length) {
      const res = await convertOffice(
        { items: documents.map(({ filePath, outputPath, password = '' }) => ({ filePath, outputPath, password })), ...office },
        { signal, onProgress: (p) => onProgress?.({ stage: 'office', current: p.current ?? 0, total, message: p.message || 'Mengubah dokumen menjadi PDF' }) }
      );
      stopIfCancelled(signal, res);
      documents.forEach((part, i) => results.set(part, res.results?.[i] || { ok: false, error: res.error || 'Dokumen ini gagal diubah menjadi PDF.' }));
    }
    let done = documents.length;
    for (const part of parts.filter((p) => p.kind === 'image')) {
      stopIfCancelled(signal);
      onProgress?.({ stage: 'image', current: done++, total, message: `Mengubah ${path.basename(part.filePath)} menjadi PDF` });
      const res = await callJob('imagesToPdf', { imagePaths: part.imagePaths || [part.filePath], ...image, outputPath: part.outputPath }, () => {});
      stopIfCancelled(signal, res);
      results.set(part, res.ok && ocr ? { ...res, warnings: [...(res.warnings || []), ...(await makeSearchable(part.outputPath, ocr, { onProgress, signal }))] } : res);
    }
    return parts.map((part) => results.get(part));
  }

  /** Kenali teks di PDF yang baru dibuat. Bila gagal, PDF-nya tetap ada tanpa teks. Mengembalikan peringatannya. */
  async function makeSearchable(pdfPath, { language = 'ind+eng' }, { onProgress, signal }) {
    const read = `${pdfPath}.ocr`;
    try {
      const res = await callJob('runOcrPdf', { filePath: pdfPath, language, outputPath: read }, (p) => onProgress?.({ ...p, message: p.message || `Mengenali teks di ${path.basename(pdfPath)}` }));
      stopIfCancelled(signal, res);
      if (!res.ok) return [`Teksnya tidak bisa dikenali: ${res.error}`];
      fs.renameSync(read, pdfPath);
      return res.warnings || [];
    } finally {
      fs.rmSync(read, { force: true });
    }
  }

  const named = (filePath, warnings) => (warnings || []).map((w) => `${path.basename(filePath)}: ${w}`);

  /** Gambar yang berurutan dijadikan satu bagian bila beberapa gambar dimuat dalam satu halaman. */
  function groupImages(items, perPage) {
    const parts = [];
    for (const item of items) {
      const kind = kindOf(item.filePath);
      if (!kind) throw new CreateError(`"${path.basename(item.filePath || '')}" bukan jenis file yang bisa dijadikan PDF.`);
      const last = parts.at(-1);
      if (kind === 'image' && perPage > 1 && last?.kind === 'image') last.imagePaths.push(item.filePath);
      else parts.push({ ...item, kind, imagePaths: kind === 'image' ? [item.filePath] : null });
    }
    return parts;
  }

  async function combine({ items, image, office, ocr = null, outputPath, addBookmarks = true, imagePageSize = null, pageOrder = null }, { onProgress, signal }) {
    return withWorkDir(async (workDir) => {
      // Tanpa pilihan gambar, mesin penggabung menata gambarnya sendiri.
      const parts = groupImages(items, image ? Math.trunc(image.imagesPerPage || 1) : 1);
      const convertible = parts.filter((p) => p.kind === 'office' || (p.kind === 'image' && image));
      // Nama file sementara mengikuti sumbernya karena dipakai sebagai judul di daftar isi.
      for (const part of convertible) {
        part.outputPath = path.join(workDir, String(parts.indexOf(part) + 1), `${stemOf(part.filePath)}.pdf`);
        fs.mkdirSync(path.dirname(part.outputPath), { recursive: true });
      }
      const results = await convertAll(convertible, { image, office, onProgress, signal });
      const failed = results.findIndex((r) => !r.ok);
      if (failed >= 0) {
        const { filePath } = convertible[failed];
        throw new CreateError(`${path.basename(filePath)}: ${results[failed].error}`, { filePath, code: results[failed].code });
      }
      const warnings = results.flatMap((r, i) => named(convertible[i].filePath, r.warnings));
      const merged = ocr ? path.join(workDir, 'gabungan.pdf') : outputPath;
      const res = await callJob(
        'mergePdfs',
        {
          items: parts.map((p) => (p.outputPath ? { filePath: p.outputPath, password: '', pageRange: '' } : { filePath: p.filePath, password: p.password || '', pageRange: p.pageRange || '' })),
          addBookmarks,
          ...(imagePageSize ? { imagePageSize } : {}),
          ...(pageOrder ? { pageOrder } : {}),
          outputPath: merged,
        },
        onProgress
      );
      stopIfCancelled(signal, res);
      if (res.ok && ocr) {
        // Seluruh dokumen dikenali sekaligus; halaman yang sudah punya teks dilewati mesinnya.
        warnings.push(...(await makeSearchable(merged, ocr, { onProgress, signal })));
        core.writeFileAtomically(outputPath, fs.readFileSync(merged));
        Object.assign(res, { outputPath, outputFileName: path.basename(outputPath), outputSize: fs.statSync(outputPath).size });
      }
      if (res.ok && warnings.length) res.warnings = unique([...warnings, ...(res.warnings || [])]);
      return res;
    });
  }

  async function separate({ items, image, office, ocr = null, outputMode = 'same', outputDir = null, outputPath = null, zipPath = null }, { onProgress, signal }) {
    return withWorkDir(async (workDir) => {
      const parts = groupImages(items, 1);
      if (outputMode === 'folder' && !outputDir) throw new CreateError('Pilih folder tujuan dulu.');
      if (outputMode === 'zip' && !zipPath) throw new CreateError('Pilih lokasi arsip ZIP dulu.');
      const taken = new Set();
      for (const part of parts) {
        const dir = outputMode === 'zip' ? path.join(workDir, 'zip') : outputMode === 'folder' ? outputDir : path.dirname(part.filePath);
        part.outputPath = core.buildUniquePath(path.join(dir, `${stemOf(part.filePath)}.pdf`), taken);
      }
      // Satu file: pengguna sudah memilih sendiri nama dan tempatnya.
      if (outputPath && parts.length === 1) parts[0].outputPath = outputPath;
      const pdfs = parts.filter((p) => p.kind === 'pdf');
      pdfs.forEach((p) => core.writeFileAtomically(p.outputPath, fs.readFileSync(p.filePath)));
      const convertible = parts.filter((p) => p.kind !== 'pdf');
      const converted = await convertAll(convertible, { image, office, ocr, onProgress, signal });
      const results = parts.map((part) => {
        const res = part.kind === 'pdf' ? { ok: true } : converted[convertible.indexOf(part)];
        const base = { filePath: part.filePath, ok: Boolean(res.ok) };
        if (!res.ok) return { ...base, error: res.error || 'Gagal diubah menjadi PDF.', ...(res.code ? { code: res.code } : {}) };
        return { ...base, outputPath: part.outputPath, outputFileName: path.basename(part.outputPath), outputSize: fs.statSync(part.outputPath).size, warnings: res.warnings || [] };
      });
      const made = results.filter((r) => r.ok);
      if (!made.length) return { ok: false, error: results.length === 1 ? results[0].error : `Semua file gagal diubah. ${path.basename(results[0].filePath)}: ${results[0].error}`, results };
      const out = { ok: true, results, createdCount: made.length, failedCount: results.length - made.length, warnings: results.flatMap((r) => (r.ok ? named(r.filePath, r.warnings) : [`${path.basename(r.filePath)}: ${r.error}`])) };
      if (outputMode === 'zip') {
        onProgress?.({ stage: 'zip', current: results.length, total: results.length, message: 'Menulis arsip ZIP' });
        await zipFiles(made.map((r) => r.outputPath), zipPath);
        for (const r of made) delete r.outputPath; // file lepasnya ikut terhapus bersama folder kerja
        return { ...out, outputPath: zipPath, outputFileName: path.basename(zipPath), outputSize: fs.statSync(zipPath).size };
      }
      if (made.length === 1) return { ...out, outputPath: made[0].outputPath, outputFileName: made[0].outputFileName, outputSize: made[0].outputSize };
      return { ...out, outputDir: path.dirname(made[0].outputPath) };
    });
  }

  return {
    /**
     * payload: { items:[{ filePath, password?, pageRange? }], combine, addBookmarks,
     *            outputPath (hasil gabungan, atau hasil satu file),
     *            outputMode:'same'|'folder'|'zip', outputDir, zipPath,
     *            image:{ pageSize, orientation, marginPt, fitMode, imagesPerPage }, office:{ pageSize, orientation },
     *            ocr:{ language } bila teks di gambarnya sekalian dikenali }
     */
    async create(payload = {}, context = {}) {
      const items = (payload.items || []).filter((i) => i?.filePath);
      if (!items.length) return { ok: false, error: 'Tambahkan file yang akan dijadikan PDF.' };
      return payload.combine ? combine({ image: {}, ...payload, items }, context) : separate({ image: {}, ...payload, items }, context);
    },
    /** Gabungkan PDF, gambar, dan dokumen Office; gambar ditata oleh mesin penggabung menurut `imagePageSize`, halaman antarfile menurut `pageOrder`. */
    async merge(payload = {}, context = {}) {
      return combine({ ...payload, items: payload.items || [], image: null }, context);
    },
  };
}

module.exports = { createPdfBuilder, zipFiles, kindOf, OFFICE_EXTENSIONS, IMAGE_EXTENSIONS };
