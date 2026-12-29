// ============================================================================
// CREATE SERVICE — membuat PDF dari dokumen Office, teks, halaman web, dan gambar,
// masing-masing menjadi PDF sendiri atau digabung bersama PDF lain menjadi satu.
//
// Berjalan di proses utama karena dokumen Office diubah lewat Microsoft Office atau jendela tersembunyi.
// Ketergantungannya disuntikkan, jadi berkas ini bisa diuji dengan Node biasa:
//   convertOffice({ items:[{ filePath, outputPath, password }], pageSize, orientation }, { onProgress, signal })
//       → { ok, results:[{ ok, outputPath, error, warnings }] } seurut items; dibatalkan: { cancelled, results }, yang belum selesai null
//   callJob(api, payload, onProgress) → hasil mesin ('mergePdfs' | 'imagesToPdf')
//   convertPicture(filePath, { folder, signal }) → { ok, filePath, warnings? }: gambar WebP dan HEIC yang sudah bisa dibaca mesin
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const core = require('./pdf-core');
const { tempBeside, noteLeftover } = require('./leftovers');

const OFFICE_EXTENSIONS = ['doc', 'docx', 'rtf', 'odt', 'txt', 'md', 'html', 'htm', 'xls', 'xlsx', 'csv', 'ods', 'ppt', 'pptx', 'odp'];
const IMAGE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'bmp', 'gif', 'tif', 'tiff', 'webp', 'heic', 'heif'];

const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const extensionOf = (filePath) => path.extname(filePath || '').slice(1).toLowerCase();
const stemOf = (filePath) => path.basename(filePath, path.extname(filePath));
const kindOf = (filePath) => {
  const ext = extensionOf(filePath);
  return ext === 'pdf' ? 'pdf' : OFFICE_EXTENSIONS.includes(ext) ? 'office' : IMAGE_EXTENSIONS.includes(ext) ? 'image' : null;
};
// Program yang baru dihentikan masih memegang filenya sesaat, jadi penghapusannya diulang; tanpa itu salinan foto pengguna tertinggal.
const SWEEP = { recursive: true, force: true, maxRetries: 5 };
const unique = (list) => [...new Set(list)];
/** Pesan yang selalu menyebut filenya, tetapi tidak dua kali bila pesannya sendiri sudah menyebutnya. */
const about = (filePath, message) => (String(message).includes(path.basename(filePath)) ? message : `${path.basename(filePath)}: ${message}`);

/** File yang gagal beserta sebabnya; yang sebabnya sama disebut sekaligus. */
function describeFailures(failed) {
  const reasons = new Map();
  for (const { filePath, error } of failed) reasons.set(error, [...(reasons.get(error) || []), path.basename(filePath)]);
  const lines = [...reasons].map(([error, names]) => (names.length === 1 ? about(names[0], error) : `${names.slice(0, 3).join(', ')}${names.length > 3 ? `, dan ${names.length - 3} lainnya` : ''}: ${error}`));
  return `${lines.slice(0, 5).join(' ')}${lines.length > 5 ? ' Sisanya ditandai di daftar.' : ''}`;
}

class CreateError extends Error {
  /** @param details mis. { code, filePath, failed }: file mana yang bermasalah, supaya layar bisa menandai barisnya */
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
  const partial = tempBeside(zipPath);
  const forget = noteLeftover(partial);
  try {
    // PDF sudah terkompres; memampatkannya lagi hanya menghabiskan waktu.
    await pipeline(zip.generateNodeStream({ streamFiles: true, compression: 'STORE' }), fs.createWriteStream(partial));
    forget();
    core.replaceFile(partial, zipPath);
  } catch (err) {
    forget();
    if (!err?.keptPath) fs.rmSync(partial, { force: true });
    throw err;
  }
}

function createPdfBuilder({ convertOffice, callJob, convertPicture = async (filePath) => ({ ok: true, filePath }), tempDir = os.tmpdir() }) {
  async function withWorkDir(task) {
    const workDir = fs.mkdtempSync(path.join(tempDir, 'pdfpro-buat-'));
    try {
      return await task(workDir);
    } catch (err) {
      if (err?.cancelled) return { ...CANCELLED };
      if (err instanceof CreateError) return { ok: false, error: err.message, ...err.details };
      return core.failure(err, 'PDF gagal dibuat.');
    } finally {
      // Ditunggu: aplikasi yang sedang ditutup menganggap pekerjaannya selesai sesudah ini, dan isinya salinan dokumen pengguna.
      await fs.promises.rm(workDir, SWEEP).catch(() => {});
    }
  }

  const stopIfCancelled = (signal, result = null) => {
    // Dihentikan saat menimpa file lama: letak versi yang utuh harus sampai ke pengguna, juga bila ia sendiri yang menekan Batal.
    if (result?.keptPath) throw Object.assign(new core.PdfOpenError('WRITE_FAILED', result.error), { keptPath: result.keptPath });
    if (signal?.aborted || result?.cancelled) throw Object.assign(new Error('Dibatalkan.'), { cancelled: true });
  };

  /** Gambar yang tidak dibaca mesin PDF diubah dulu ke `folder`. Yang gagal tidak menghentikan yang lain. */
  async function readPictures(imagePaths, folder, { onProgress, signal }) {
    const pictures = []; // { filePath, readable: yang dibaca mesin }
    const failed = [];
    const warnings = [];
    const total = imagePaths.length;
    for (const [i, filePath] of imagePaths.entries()) {
      stopIfCancelled(signal);
      if (total > 1) onProgress?.({ stage: 'image', current: i, total, message: `Menyiapkan ${path.basename(filePath)}` });
      const res = await convertPicture(filePath, { folder: path.join(folder, String(i)), signal });
      stopIfCancelled(signal, res);
      if (res.ok) pictures.push({ filePath, readable: res.filePath });
      else failed.push({ filePath, error: res.error, code: res.code });
      warnings.push(...(res.warnings || []).map((w) => about(filePath, w)));
    }
    return { pictures, failed, warnings };
  }

  /** Satu atau beberapa gambar menjadi satu PDF. Yang tidak terbaca ada di `failed` (gagal semua) atau `skipped` (sisanya jadi). */
  async function convertImages(part, image, workDir, { onProgress, signal }) {
    const folder = fs.mkdtempSync(path.join(workDir, 'gambar-'));
    try {
      const { pictures, failed, warnings } = await readPictures(part.imagePaths, folder, { onProgress, signal });
      const res = pictures.length ? await callJob('imagesToPdf', { imagePaths: pictures.map((p) => p.readable), ...image, outputPath: part.outputPath }, () => {}) : { ok: false };
      stopIfCancelled(signal, res);
      const refused = (res.skipped || []).map((s) => ({ ...s, filePath: pictures.find((p) => p.readable === s.filePath)?.filePath || s.filePath }));
      if (!res.ok) {
        const all = [...failed, ...refused].map(({ filePath, error, code }) => ({ filePath, error, code }));
        return { ...res, failed: all, error: all[0]?.error || res.error, code: res.code || all[0]?.code };
      }
      // TIFF yang hanya sebagian halamannya rusak tetap jadi, jadi filenya tidak ditandai gagal.
      const skipped = [...failed, ...refused.filter((s) => !/ \(halaman \d+\)$/.test(s.fileName)).map(({ filePath, error }) => ({ filePath, error }))];
      if (failed.length) warnings.unshift(`${failed.length} gambar dilewati. ${describeFailures(failed)}`);
      return { ...res, skipped, warnings: [...warnings, ...(res.warnings || [])] };
    } finally {
      // Ratusan foto jangan sampai memenuhi disk. Ditunggu, karena bila bertabrakan dengan penghapusan folder induknya, Windows menolak keduanya dan sisanya tertinggal.
      await fs.promises.rm(folder, SWEEP).catch(() => {});
    }
  }

  /**
   * Ubah setiap butir office dan gambar menjadi PDF di `outputPath`-nya.
   * Mengembalikan hasil per butir; satu file yang gagal tidak menghentikan yang lain.
   * @param {Map} results butir → hasilnya, terisi satu per satu, jadi bila dibatalkan pemanggilnya tahu mana yang sudah jadi
   */
  async function convertAll(parts, workDir, { image = {}, office = {}, tidy = false, ocr = null, results = new Map(), onProgress, signal }) {
    const total = parts.length;
    const documents = parts.filter((p) => p.kind === 'office');
    if (documents.length) {
      const res = await convertOffice(
        { items: documents.map(({ filePath, outputPath, password = '' }) => ({ filePath, outputPath, password })), ...office },
        { signal, onProgress: (p) => onProgress?.({ stage: 'office', current: p.current ?? 0, total, message: p.message || 'Mengubah dokumen menjadi PDF' }) }
      );
      documents.forEach((part, i) => (res.results?.[i] || !res.cancelled) && results.set(part, res.results?.[i] || { ok: false, error: res.error || 'Dokumen ini gagal diubah menjadi PDF.' }));
      stopIfCancelled(signal, res);
    }
    let done = documents.length;
    for (const part of parts.filter((p) => p.kind === 'image')) {
      stopIfCancelled(signal);
      onProgress?.({ stage: 'image', current: done++, total, message: `Mengubah ${path.basename(part.filePath)} menjadi PDF` });
      // Yang masih akan dirapikan atau dikenali dibuat di folder kerja: bila dibatalkan, pengguna tidak mendapat PDF yang setengah jadi.
      const staged = (tidy || ocr) && !part.outputPath.startsWith(workDir + path.sep);
      const made = staged ? path.join(workDir, `jadi-${done}`, path.basename(part.outputPath)) : part.outputPath;
      const res = await convertImages({ ...part, outputPath: made }, image, workDir, { onProgress, signal });
      if (res.ok) res.warnings = [...(res.warnings || [])];
      if (res.ok && tidy) {
        const cleaned = await tidyPictures(made, { onProgress, signal });
        res.tidied = cleaned.count;
        res.warnings.push(...cleaned.warnings);
      }
      if (res.ok && ocr) res.warnings.push(...(await makeSearchable(made, ocr, { onProgress, signal }))); // sesudah lurus dan bersih, tulisannya lebih mudah dibaca
      results.set(part, res.ok && staged ? await place(made, part.outputPath, res) : res);
    }
    return parts.map((part) => results.get(part));
  }

  /** Pindahkan PDF yang sudah lengkap dari folder kerja ke tempat pilihan pengguna. */
  async function place(made, outputPath, res) {
    try {
      await core.copyFileAtomically(made, outputPath);
      return res;
    } catch (err) {
      return core.failure(err, 'PDF-nya tidak bisa disimpan di folder itu.');
    } finally {
      await fs.promises.rm(made, SWEEP).catch(() => {}); // ratusan hasil jangan sampai tersimpan dua kali
    }
  }

  /** Rapikan foto dokumen di PDF yang baru dibuat. Bila gagal, PDF-nya tetap ada dengan gambar aslinya. */
  async function tidyPictures(pdfPath, { onProgress, signal }) {
    const clean = `${pdfPath}.rapi`;
    try {
      const res = await callJob('tidyScan', { filePath: pdfPath, outputPath: clean }, (p) => onProgress?.({ ...p, message: `Merapikan ${path.basename(pdfPath, '.pdf')}` }));
      stopIfCancelled(signal, res);
      if (res.code === 'NOTHING_TO_TIDY') return { count: 0, warnings: res.warnings || [] };
      if (!res.ok) return { count: 0, warnings: [`Gambarnya tidak bisa dirapikan: ${res.error}`] };
      core.replaceFile(clean, pdfPath);
      return { count: new Set([...res.cleaned, ...res.straightened]).size, warnings: res.warnings || [] };
    } catch (err) {
      if (err?.cancelled || err?.keptPath) throw err;
      // PDF yang baru jadi sering masih dipegang antivirus; hasil yang sudah ada tidak digagalkan karenanya.
      return { count: 0, warnings: [`Gambarnya tidak bisa dirapikan: ${core.failure(err, 'file hasilnya sedang dipakai program lain.').error}`] };
    } finally {
      fs.rmSync(clean, { force: true });
    }
  }

  /** Kenali teks di PDF yang baru dibuat. Bila gagal, PDF-nya tetap ada tanpa teks. Mengembalikan peringatannya. */
  async function makeSearchable(pdfPath, { language = 'ind+eng' }, { onProgress, signal }) {
    const read = `${pdfPath}.ocr`;
    try {
      const res = await callJob('runOcrPdf', { filePath: pdfPath, language, outputPath: read }, (p) => onProgress?.({ ...p, message: p.message || `Mengenali teks di ${path.basename(pdfPath)}` }));
      stopIfCancelled(signal, res);
      if (!res.ok) return [`Teksnya tidak bisa dikenali: ${res.error}`];
      core.replaceFile(read, pdfPath);
      return res.warnings || [];
    } catch (err) {
      if (err?.cancelled || err?.keptPath) throw err;
      return [`Teksnya tidak bisa dikenali: ${core.failure(err, 'file hasilnya sedang dipakai program lain.').error}`]; // sama dengan tidyPictures()
    } finally {
      fs.rmSync(read, { force: true });
    }
  }

  /** Peringatan dengan nama filenya; peringatan untuk beberapa gambar sekaligus sudah menyebut nama gambarnya sendiri. */
  const named = ({ filePath, imagePaths }, warnings) => (warnings || []).map((w) => (imagePaths?.length > 1 ? w : about(filePath, w)));

  /** Gambar yang berurutan dijadikan satu bagian bila beberapa gambar dimuat dalam satu halaman. */
  function groupImages(items, perPage) {
    const parts = [];
    for (const item of items) {
      const kind = kindOf(item.filePath);
      const last = parts.at(-1);
      if (kind === 'image' && perPage > 1 && last?.kind === 'image') last.imagePaths.push(item.filePath);
      else parts.push({ ...item, kind, imagePaths: kind === 'image' ? [item.filePath] : null });
    }
    return parts;
  }

  const unknownFile = (filePath) => ({ ok: false, filePath, error: `"${path.basename(filePath)}" bukan jenis file yang bisa dijadikan PDF.` });

  /** Hentikan dengan menyebut semua file yang bermasalah sekaligus, supaya tidak perlu dicoba berkali-kali. */
  function stopIfFailed(failed) {
    if (failed.length) throw new CreateError(`${failed.length > 1 ? `${failed.length} file tidak bisa dipakai. ` : ''}${describeFailures(failed)}`, { filePath: failed[0].filePath, code: failed[0].code, failed });
  }

  async function combine({ items, image, office, tidy = false, ocr = null, outputPath, addBookmarks = true, imagePageSize = null, pageOrder = null }, { onProgress, signal }) {
    return withWorkDir(async (workDir) => {
      // Tanpa pilihan gambar, mesin penggabung menata gambarnya sendiri.
      const parts = groupImages(items, image ? Math.trunc(image.imagesPerPage || 1) : 1);
      stopIfFailed(parts.filter((p) => !p.kind).map((p) => unknownFile(p.filePath)));
      const convertible = parts.filter((p) => p.kind === 'office' || (p.kind === 'image' && image));
      // Nama file sementara mengikuti sumbernya karena dipakai sebagai judul di daftar isi.
      for (const part of convertible) {
        part.outputPath = path.join(workDir, String(parts.indexOf(part) + 1), `${stemOf(part.filePath)}.pdf`);
        fs.mkdirSync(path.dirname(part.outputPath), { recursive: true });
      }
      const raw = await readPictures(image ? [] : unique(parts.filter((p) => p.kind === 'image').map((p) => p.filePath)), path.join(workDir, 'gambar'), { onProgress, signal });
      const readable = new Map(raw.pictures.map((p) => [p.filePath, p.readable]));
      const results = await convertAll(convertible, workDir, { image, office, tidy, onProgress, signal });
      const refused = results.flatMap((r, i) => (r.ok ? [] : r.failed?.length ? r.failed : [{ filePath: convertible[i].filePath, error: r.error, code: r.code }]));
      stopIfFailed([...raw.failed, ...refused]);
      const warnings = [...raw.warnings, ...results.flatMap((r, i) => named(convertible[i], r.warnings))];
      const skipped = results.flatMap((r) => r.skipped || []);
      const merged = ocr ? path.join(workDir, 'gabungan.pdf') : outputPath;
      const res = await callJob(
        'mergePdfs',
        {
          items: parts.map((p) => (p.outputPath ? { filePath: p.outputPath, password: '', pageRange: '' } : { filePath: readable.get(p.filePath) || p.filePath, password: p.password || '', pageRange: p.pageRange || '' })),
          addBookmarks,
          ...(imagePageSize ? { imagePageSize } : {}),
          ...(pageOrder ? { pageOrder } : {}),
          outputPath: merged,
        },
        onProgress
      );
      stopIfCancelled(signal, res);
      // Mesinnya hanya mengenal file sementara; layar perlu tahu baris yang mana.
      if (!res.ok && parts[res.itemIndex]) {
        const { filePath, outputPath: made = readable.get(filePath) || filePath } = parts[res.itemIndex];
        Object.assign(res, { filePath, error: String(res.error).replace(path.basename(made), () => path.basename(filePath)) });
      }
      if (res.ok && ocr) {
        // Seluruh dokumen dikenali sekaligus; halaman yang sudah punya teks dilewati mesinnya.
        warnings.push(...(await makeSearchable(merged, ocr, { onProgress, signal })));
        await core.copyFileAtomically(merged, outputPath);
        Object.assign(res, { outputPath, outputFileName: path.basename(outputPath), outputSize: fs.statSync(outputPath).size });
      }
      if (res.ok && warnings.length) res.warnings = unique([...warnings, ...(res.warnings || [])]);
      if (res.ok && tidy) res.tidied = results.reduce((sum, r) => sum + (r.tidied || 0), 0);
      return skipped.length ? { ...res, skipped } : res;
    });
  }

  async function copyPdf({ filePath, outputPath }) {
    if (!fs.existsSync(filePath)) return { ok: false, error: 'File tidak ditemukan.' };
    try {
      await core.copyFileAtomically(filePath, outputPath);
      return { ok: true };
    } catch (err) {
      return core.failure(err, 'File ini tidak bisa disalin.');
    }
  }

  async function separate({ items, image, office, tidy = false, ocr = null, outputMode = 'same', outputDir = null, outputPath = null, zipPath = null }, { onProgress, signal }) {
    return withWorkDir(async (workDir) => {
      const parts = groupImages(items, 1);
      if (outputMode === 'folder' && !outputDir) throw new CreateError('Pilih folder tujuan dulu.');
      if (outputMode === 'zip' && !zipPath) throw new CreateError('Pilih lokasi arsip ZIP dulu.');
      const taken = new Set();
      for (const part of parts.filter((p) => p.kind)) {
        const dir = outputMode === 'zip' ? path.join(workDir, 'zip') : outputMode === 'folder' ? outputDir : path.dirname(part.filePath);
        part.outputPath = core.buildUniquePath(path.join(dir, `${stemOf(part.filePath)}.pdf`), taken);
      }
      // Satu file: pengguna sudah memilih sendiri nama dan tempatnya.
      if (outputPath && parts.length === 1) parts[0].outputPath = outputPath;
      const convertible = parts.filter((p) => ['office', 'image'].includes(p.kind));
      const converted = new Map();
      try {
        await convertAll(convertible, workDir, { image, office, tidy, ocr, results: converted, onProgress, signal });
        for (const part of parts.filter((p) => p.kind === 'pdf')) {
          stopIfCancelled(signal);
          converted.set(part, await copyPdf(part));
        }
      } catch (err) {
        // Yang sudah jadi ada di folder pengguna, jadi disebut; arsip ZIP belum ada sebelum semuanya selesai.
        if (!err?.cancelled || outputMode === 'zip' || ![...converted.values()].some((r) => r.ok)) throw err;
      }
      const results = parts.map((part) => {
        const res = part.kind ? converted.get(part) : unknownFile(part.filePath);
        if (!res) return { filePath: part.filePath, ok: false, unfinished: true };
        const base = { filePath: part.filePath, ok: Boolean(res.ok) };
        if (!res.ok) return { ...base, error: res.error || 'Gagal diubah menjadi PDF.', ...(res.code ? { code: res.code } : {}) };
        return { ...base, outputPath: part.outputPath, outputFileName: path.basename(part.outputPath), outputSize: fs.statSync(part.outputPath).size, warnings: res.warnings || [] };
      });
      const made = results.filter((r) => r.ok);
      if (!made.length) return { ok: false, error: results.length === 1 ? results[0].error : `Semua file gagal diubah. ${describeFailures(results)}`, results };
      const unfinished = results.filter((r) => r.unfinished).length;
      const out = { ok: true, results, createdCount: made.length, failedCount: results.length - made.length - unfinished, warnings: results.flatMap((r) => (r.ok ? named(r, r.warnings) : r.error ? [about(r.filePath, r.error)] : [])) };
      if (unfinished) Object.assign(out, { stopped: true, unfinished });
      if (tidy) out.tidied = [...converted.values()].reduce((sum, r) => sum + (r.tidied || 0), 0);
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
     *            tidy: true bila gambarnya foto atau pindaian kertas yang sekalian diputihkan dan diluruskan (hasil: `tidied`, jumlah halaman),
     *            ocr:{ language } bila teks di gambarnya sekalian dikenali }
     * Dibatalkan sesudah sebagian PDF terpisah jadi: { ok, stopped: true, unfinished }, dan butir yang belum dikerjakan `unfinished`.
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
