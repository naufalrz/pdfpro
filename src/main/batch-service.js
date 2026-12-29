// ============================================================================
// BATCH SERVICE — pengatur "Proses Banyak File".
//
// Setiap file dikerjakan pekerjaan mesinnya sendiri, dua atau tiga sekaligus bila memorinya cukup. File yang
// membuat mesin berhenti hanya menggagalkan dirinya sendiri, dan membatalkan tidak membuang yang sudah selesai.
//
// Berjalan di proses utama, tetapi hanya mengatur: isi PDF tidak pernah dibuka di sini. Hanya berkas ini yang
// menulis ke folder pengguna, sesudah hasilnya lengkap, jadi pekerjaan yang dihentikan tidak meninggalkan sisa.
// Ketergantungannya disuntikkan supaya bisa diuji dengan Node biasa:
//   callJob(api, payload, { jobId, onProgress, background }) → hasil mesin ('runBatchFile' | 'zipBatch')
//   cancelJob(jobId)
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./pdf-core');
const { tempBeside, noteLeftover } = require('./leftovers');
const { ACTIONS, FORMATS } = require('./pdf-batch-engine');

const { promises: fsp } = fs;
const MB = 1024 * 1024;
const MAX_AT_ONCE = 3;
const SPARE_MEMORY = 1024 * MB; // disisakan untuk Windows, jendela aplikasi, dan alat lain yang dijalankan sementara itu
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });

let nextJob = 1;

/** Taksiran memori satu file: mesinnya sendiri, isi file yang diurai, dan pengenal teks bila dipakai. */
const memoryFor = (size, readsText) => (readsText ? 700 : 400) * MB + 4 * size;

/** Berapa file yang boleh dikerjakan sekaligus. Sertifikat Windows bisa menanyakan PIN, jadi pertanyaannya tidak boleh bertumpuk. */
function lanesFor(cores, steps = []) {
  if (steps.some((s) => s.action === 'sign' && s.options?.windowsCertificate)) return 1;
  return Math.max(1, Math.min(MAX_AT_ONCE, Math.floor(cores / 2)));
}

const exists = (target) => fsp.access(target).then(
  () => true,
  () => false
);

/** Pembagi nama: tidak pernah memberi nama yang sudah dipesan file lain atau sudah ada di foldernya. */
function createNames() {
  const taken = new Set();
  return async (wanted) => {
    const dir = path.dirname(wanted);
    const ext = path.extname(wanted);
    const base = path.basename(wanted, ext);
    let candidate = wanted;
    for (let n = 2; taken.has(candidate.toLowerCase()) || (await exists(candidate)); n++) candidate = path.join(dir, `${base} (${n})${ext}`);
    taken.add(candidate.toLowerCase());
    return candidate;
  };
}

/** Tempat hasil yang belum lengkap karena dihentikan. File lama yang lengkap tidak ditukar dengannya, jadi namanya dibuat berbeda. */
async function sparePath(target) {
  const name = await createNames()(target);
  return { name, warnings: name === target ? [] : [`"${path.basename(target)}" yang lama tidak diganti karena prosesnya dihentikan. Yang sudah selesai disimpan dengan nama "${path.basename(name)}".`] };
}

function describeWriteFailure(err) {
  if (err?.keptPath) return err.message;
  if (err?.code === 'ENOSPC') return 'Ruang penyimpanan penuh. Hasil file ini tidak disimpan.';
  if (['EBUSY', 'EPERM', 'EACCES', 'EROFS'].includes(err?.code)) return 'Folder tujuannya tidak bisa ditulisi. Pilih folder lain.';
  return 'Folder tujuannya tidak ditemukan atau drive-nya tidak terhubung. Pilih folder lain.';
}

/** Ambil sebuah nama dengan membuatnya; nama yang keburu dipakai program lain dilewati. */
async function claim(target, nextName, make) {
  for (;;) {
    try {
      await make(target);
      return target;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      target = await nextName();
    }
  }
}

/** Beri file sementara yang sudah lengkap namanya yang tetap, tanpa menimpa apa pun. */
async function giveName(partial, target, nextName) {
  const name = await claim(target, nextName, async (candidate) => (await fsp.open(candidate, 'wx')).close());
  try {
    core.replaceFile(partial, name);
    return name;
  } catch (err) {
    if (!err?.keptPath) await fsp.rm(name, { force: true }).catch(() => {});
    throw err;
  }
}

/** Salin hasil yang sudah lengkap ke folder pengguna. Tidak pernah menimpa: bila namanya keburu terpakai, dipilih nama berikutnya. */
async function publish(from, target, nextName) {
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  if ((await fsp.stat(from)).isDirectory()) {
    const folder = await claim(target, nextName, (name) => fsp.mkdir(name));
    try {
      await fsp.cp(from, folder, { recursive: true });
      return folder;
    } catch (err) {
      await fsp.rm(folder, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }
  // Disalin, bukan dipindah, supaya izin filenya mengikuti folder tujuan
  const partial = tempBeside(target);
  try {
    await core.copyContents(from, partial);
    return await giveName(partial, target, nextName);
  } catch (err) {
    if (!err?.keptPath) await fsp.rm(partial, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Tempatkan arsip yang sudah lengkap, menggantikan file lama yang dipilih pengguna. File lama yang sedang dibuka aplikasi lain
 * tidak bisa diganti; hasil seluruh daftar tidak boleh hilang karenanya, jadi arsipnya disimpan di sebelahnya.
 */
async function placeZip(partial, zipPath) {
  try {
    core.replaceFile(partial, zipPath);
    return zipPath;
  } catch (err) {
    if (err?.keptPath) throw err;
    const reserve = createNames();
    return giveName(partial, await reserve(zipPath), () => reserve(zipPath));
  }
}

/** Arsip ZIP dari hasil yang sudah selesai. File lama bernama sama baru diganti setelah arsipnya lengkap. */
async function writeZip(files, zipPath, callJob) {
  const partial = tempBeside(zipPath);
  const forget = noteLeftover(partial);
  let kept = false;
  try {
    const res = await callJob('zipBatch', { files, zipPath: partial }, { background: true });
    forget();
    if (!res.ok) return res;
    const outputPath = await placeZip(partial, zipPath);
    const outputFileName = path.basename(outputPath);
    const warnings = outputPath === zipPath ? [] : [`"${path.basename(zipPath)}" yang lama tidak bisa diganti, mungkin karena sedang dibuka aplikasi lain. Arsip ini disimpan dengan nama "${outputFileName}".`];
    return { ok: true, outputPath, outputFileName, outputSize: (await fsp.stat(outputPath)).size, warnings };
  } catch (err) {
    core.reportError('batch-service', err, { files, zipPath });
    kept = Boolean(err?.keptPath);
    if (kept) return { ok: false, error: err.message, code: 'WRITE_FAILED' };
    return { ok: false, error: `Arsip "${path.basename(zipPath)}" tidak bisa ditulis. Periksa folder tujuannya, atau pilih folder lain.`, code: 'WRITE_FAILED' };
  } finally {
    forget();
    if (!kept) await fsp.rm(partial, { force: true }).catch(() => {});
  }
}

/**
 * @param {object} payload
 *   items: [{ id?, filePath, password? }]
 *   steps: [{ action, options }] dijalankan berurutan; lihat ACTIONS di pdf-batch-engine.js
 *   format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'txt' | 'jpg' | 'png', formatOptions: lihat runBatchFile()
 *   outputMode: 'same' | 'folder' | 'zip', outputDir, zipPath, suffix
 * @param onProgress { current, total, message, running:[id yang sedang dikerjakan], result? }; `result` = file yang baru selesai
 * @returns {{ ok, results:[{ id, filePath, ok, outputPath, outputFileName, outputSize, password, warnings, notes, error, code }],
 *   succeeded, failed, stopped?, unfinished?, warnings? }} `stopped` = dibatalkan setelah ada yang selesai; yang belum tidak ada
 *   di results. `warnings` = tentang arsip ZIP-nya; peringatan setiap file ada di results
 */
async function runBatch({ items = [], steps = [], format = 'pdf', formatOptions = {}, outputMode = 'same', outputDir = null, zipPath = null, suffix = '' } = {}, onProgress = null, context = {}) {
  const { callJob, cancelJob = () => {}, signal = null, makeTempDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `pdfpro-${name}-`)), freeMemory = os.freemem, cores = os.availableParallelism() } = context;
  const files = (items || []).filter((i) => i?.filePath);
  const target = FORMATS[format];
  const refuse = (error) => ({ ok: false, error });
  if (!files.length) return refuse('Tambahkan file yang akan diproses.');
  if (!target) return refuse('Jenis hasil itu tidak dikenal.');
  if (steps.some((s) => !Object.hasOwn(ACTIONS, s?.action))) return refuse('Ada langkah yang tidak dikenal di susunan ini.');
  if (!steps.length && !target.run) return refuse('Tambahkan minimal satu langkah.');
  if (outputMode === 'folder' && !outputDir) return refuse('Pilih folder tujuan dulu.');
  if (outputMode === 'zip' && !zipPath) return refuse('Pilih lokasi arsip ZIP dulu.');

  const workDir = makeTempDir('massal');
  const readsText = steps.some((s) => s.action === 'ocr') || Boolean(formatOptions.ocr);
  const total = files.length * (steps.length + (target.run ? 1 : 0));
  const reserve = createNames();
  const jobs = []; // urutan daftar pengguna
  const running = new Map(); // job → { jobId, message }
  let furthest = 0;
  let message = 'Menyiapkan file';

  const report = (extra = {}) => {
    const current = jobs.reduce((sum, job) => sum + job.progress, 0);
    furthest = Math.max(furthest, Math.min(total - 0.01, current));
    const [first] = running;
    const others = running.size - 1;
    if (first) message = `${path.basename(first[0].item.filePath)}: ${first[1].message}${others > 0 ? `, bersama ${others} file lain` : ''}`;
    onProgress?.({ current: furthest, total, message, running: [...running.keys()].map((job) => job.item.id), ...extra });
  };
  const settle = (job, outcome) => {
    job.result = { id: job.item.id, filePath: job.item.filePath, ...outcome };
    job.progress = total / files.length;
  };

  async function work(job) {
    const { item } = job;
    const jobId = `massal-${nextJob++}`;
    const dir = path.join(workDir, String(jobs.indexOf(job) + 1));
    const state = { jobId, message: 'menyiapkan' };
    const alone = !running.size;
    running.set(job, state);
    try {
      const name = target.ext ? path.basename(job.target, `.${target.ext}`) : path.basename(job.target);
      const res = await callJob(
        'runBatchFile',
        { filePath: item.filePath, password: item.password || '', steps, format, formatOptions, workDir: dir, name },
        {
          jobId,
          background: true,
          onProgress(p) {
            job.progress = p.current;
            state.message = p.message;
            report();
          },
        }
      );
      if (res.cancelled) return;
      const crashed = res.code === 'ENGINE_STOPPED';
      // Dicoba sekali lagi sesudah yang lain selesai: seluruh memori untuknya, dan program yang sedang menyimpan file itu sudah selesai.
      if (!res.ok && !job.repeated && (crashed || res.code === 'READ_FAILED' || (res.code === 'OUT_OF_MEMORY' && (!alone || running.size > 1)))) {
        job.repeated = true;
        return;
      }
      if (!res.ok) {
        settle(job, { ok: false, error: crashed ? 'Mesin PDF dua kali berhenti saat mengerjakan file ini, biasanya karena isinya rusak atau terlalu besar. File aslinya tidak berubah.' : res.error, code: res.code });
        return;
      }
      const done = { ok: true, outputSize: res.size, password: res.password, warnings: res.warnings, notes: res.notes };
      if (outputMode === 'zip') {
        job.madePath = res.madePath; // dikemas di akhir
        settle(job, { ...done, outputPath: null, outputFileName: path.basename(res.madePath) });
        return;
      }
      state.message = 'menyimpan';
      try {
        const outputPath = await publish(res.madePath, job.target, () => reserve(job.wanted));
        settle(job, { ...done, outputPath, outputFileName: path.basename(outputPath) });
      } catch (err) {
        core.reportError('batch-service', err, { item, target: job.target });
        settle(job, { ok: false, error: describeWriteFailure(err), code: 'WRITE_FAILED' });
      }
    } catch (err) {
      settle(job, { ...core.failure(err, 'File ini gagal diproses.') });
    } finally {
      running.delete(job);
      if (!job.madePath) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      report(job.result ? { result: job.result } : {});
    }
  }

  const stopped = () => Boolean(signal?.aborted);
  const stopAll = () => {
    for (const { jobId } of running.values()) cancelJob(jobId);
  };
  signal?.addEventListener('abort', stopAll);
  try {
    const base = outputMode === 'zip' ? path.join(workDir, 'zip') : outputMode === 'folder' ? outputDir : null;
    const ending = String(suffix || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'); // " 12/12" jangan sampai menjadi subfolder
    for (const item of files) {
      const stem = `${path.basename(item.filePath, path.extname(item.filePath))}${ending}`;
      const wanted = path.join(base || path.dirname(item.filePath), target.ext ? `${stem}.${target.ext}` : stem);
      const size = await fsp.stat(item.filePath).then((s) => s.size, () => 0);
      jobs.push({ item, wanted, target: await reserve(wanted), need: memoryFor(size, readsText), progress: 0, repeated: false, result: null, madePath: null });
    }

    const lanes = lanesFor(cores, steps);
    const budget = freeMemory() - SPARE_MEMORY;
    const planned = () => [...running.keys()].reduce((sum, job) => sum + job.need, 0);
    const roomFor = (job) => !running.size || (running.size < lanes && planned() + job.need <= budget && job.need <= freeMemory() - SPARE_MEMORY);
    const queue = [...jobs];
    const active = new Set();
    while (active.size || (queue.length && !stopped())) {
      while (queue.length && !stopped() && roomFor(queue[0])) {
        const task = work(queue.shift()).finally(() => active.delete(task));
        active.add(task);
      }
      await Promise.race(active);
    }
    for (const job of jobs.filter((j) => j.repeated)) if (!stopped()) await work(job);

    const results = jobs.map((job) => job.result).filter(Boolean);
    const made = jobs.filter((job) => job.result?.ok);
    const summary = { results, succeeded: made.length, failed: results.length - made.length };
    const unfinished = jobs.length - results.length;
    if (stopped() && unfinished) {
      if (!made.length) return { ...CANCELLED, ...summary };
      Object.assign(summary, { stopped: true, unfinished });
    }
    if (!made.length) return { ok: false, error: results.length === 1 ? results[0].error : 'Semua file gagal diproses. Alasannya ada di setiap baris file.', ...summary };
    if (outputMode !== 'zip') return { ok: true, ...summary };
    report({ message: 'Menulis arsip ZIP' });
    const spared = summary.stopped ? await sparePath(zipPath) : { name: zipPath, warnings: [] };
    const zip = await writeZip(made.map((job) => job.madePath), spared.name, callJob);
    // Tanpa arsipnya, hasil setiap file ikut hilang bersama folder kerja; jangan disebut selesai.
    return zip.ok ? { ...summary, ...zip, warnings: [...spared.warnings, ...zip.warnings] } : { ...zip, results: results.filter((r) => !r.ok), succeeded: 0, failed: summary.failed };
  } catch (err) {
    return core.failure(err, 'File gagal diproses.');
  } finally {
    signal?.removeEventListener('abort', stopAll);
    await fsp.rm(workDir, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
  }
}

module.exports = { runBatch, memoryFor, lanesFor, createNames, publish, sparePath, describeWriteFailure };
