// ============================================================================
// COLLECT SERVICE — pengatur "Kumpulkan Data ke Excel".
//
// Setiap file dibaca pekerjaan mesinnya sendiri, dua atau tiga sekaligus bila memorinya cukup. File yang membuat mesin
// berhenti hanya menggagalkan barisnya sendiri, dan membatalkan tidak membuang yang sudah dibaca: tabelnya tetap ditulis,
// dengan keterangan di baris file yang belum sempat dibaca.
//
// Berjalan di proses utama, tetapi hanya mengatur: isi PDF tidak pernah dibuka di sini. Ketergantungannya disuntikkan
// supaya bisa diuji dengan Node biasa; lihat batch-service.js.
// ============================================================================
const { promises: fsp } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('./pdf-core');
const { memoryFor, lanesFor, createNames, publish, sparePath, describeWriteFailure } = require('./batch-service');

const SPARE_MEMORY = 1024 ** 3; // disisakan untuk Windows, jendela aplikasi, dan alat lain
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const TWICE = 'Mesin PDF dua kali berhenti saat membaca file ini, biasanya karena isinya rusak atau terlalu besar.';
const NOT_READ = 'Belum dibaca karena prosesnya dihentikan.';

let nextJob = 1;

/**
 * Jalankan satu pekerjaan mesin untuk setiap file.
 * @param requestOf  item → isi permintaannya; null bila file ini tidak perlu dibuka
 * @returns hasil seurut items; tempat file yang belum selesai saat dibatalkan tetap kosong
 */
async function readEach(items, { api, requestOf, readsText = false, foreground = false, message, onProgress, context }) {
  const { callJob, cancelJob = () => {}, signal = null, freeMemory = os.freemem, cores = os.availableParallelism() } = context;
  const running = new Map(); // urutan file → { jobId, doing }
  const results = new Array(items.length);
  const stopped = () => Boolean(signal?.aborted);
  let done = 0;
  const report = (extra = {}) => {
    const [first] = running;
    const doing = first && `${path.basename(items[first[0]].filePath)}${first[1].doing ? `: ${first[1].doing}` : ''}`;
    const count = items.length > 1 ? `${done} dari ${items.length} file` : '';
    onProgress?.({ current: done, total: items.length, message: [count, doing || message].filter(Boolean).join('. '), running: [...running.keys()].map((i) => items[i].id), ...extra });
  };

  const again = [];
  async function work(i, repeated = false) {
    const request = requestOf(items[i]);
    const state = { jobId: `kumpul-${nextJob++}`, doing: '' };
    const alone = !running.size;
    running.set(i, state);
    report();
    const res = await callJob(api, request, {
      jobId: state.jobId,
      background: !foreground,
      onProgress(p) {
        state.doing = p.message || '';
        report();
      },
    });
    running.delete(i);
    if (res.cancelled) return;
    const crashed = res.code === 'ENGINE_STOPPED';
    // Dicoba sekali lagi sesudah yang lain selesai: seluruh memori untuknya, dan program yang sedang menyimpan file itu sudah selesai.
    if (!res.ok && !repeated && (crashed || res.code === 'READ_FAILED' || (res.code === 'OUT_OF_MEMORY' && (!alone || running.size)))) {
      again.push(i);
      return;
    }
    results[i] = crashed ? { ok: false, code: res.code, error: TWICE } : res;
    done++;
    report({ finished: items[i].id });
  }

  const stopAll = () => {
    for (const { jobId } of running.values()) cancelJob(jobId);
  };
  signal?.addEventListener('abort', stopAll);
  try {
    const queue = [];
    for (const [i, item] of items.entries()) {
      if (!requestOf(item)) {
        results[i] = { ok: false, ...item.problem };
        done++;
      } else queue.push(i);
    }
    const need = memoryFor(0, readsText); // file dibaca seperlunya dari disk, jadi besarnya tidak ikut memakan memori
    const lanes = lanesFor(cores);
    const budget = freeMemory() - SPARE_MEMORY;
    const active = new Set();
    const roomForMore = () => !active.size || (active.size < lanes && (active.size + 1) * need <= budget && need <= freeMemory() - SPARE_MEMORY);
    while (active.size || (queue.length && !stopped())) {
      while (queue.length && !stopped() && roomForMore()) {
        const task = work(queue.shift()).finally(() => active.delete(task));
        active.add(task);
      }
      if (active.size) await Promise.race(active);
    }
    for (const i of again) if (!stopped()) await work(i, true);
    return results;
  } finally {
    signal?.removeEventListener('abort', stopAll);
  }
}

const usable = (items) => (items || []).filter((i) => i?.filePath);
/** File yang masih terkunci atau sudah diketahui rusak tidak dibuka lagi; alasannya langsung masuk ke barisnya. */
const opened = (item, request) => (item.problem?.error ? null : { filePath: item.filePath, password: item.password || '', ...request });

/**
 * Kolom isian yang ada di file-file ini, beserta berapa file yang memilikinya.
 * @returns {{ ok, fields:[{ name, label, type, count }], files, withForm, failed, stopped? }}
 */
async function collectFields({ items = [] } = {}, onProgress = null, context = {}) {
  const files = usable(items);
  if (!files.length) return { ok: false, error: 'Tambahkan file PDF dulu.' };
  const results = await readEach(files, { api: 'listFormFields', requestOf: (item) => opened(item, {}), message: 'Mencari kolom isian', onProgress, context });
  const read = results.filter((r) => r?.ok);
  const unfinished = files.length - results.filter(Boolean).length;
  if (unfinished && !read.length) return { ...CANCELLED };
  const fields = new Map();
  for (const { fields: found } of read) {
    for (const f of found) {
      const known = fields.get(f.name);
      if (!known) fields.set(f.name, { ...f, count: 1 });
      else {
        known.count++;
        known.label ||= f.label;
      }
    }
  }
  return {
    ok: true,
    fields: [...fields.values()],
    files: files.length,
    withForm: read.filter((r) => r.fields.length).length,
    failed: results.filter((r) => r && !r.ok).length,
    ...(unfinished ? { stopped: true, unfinished } : {}),
  };
}

/** Isi kolom "Perlu diperiksa": alasan per kolom tabel, dengan kata-kata biasa. */
function reviewOf(columns, { error, note, lostPages = 0, cells = [] }) {
  if (error) return error;
  const parts = lostPages ? [`${lostPages} halaman dokumen ini tidak ada di dalam filenya, jadi nilainya mungkin tidak lengkap atau diambil dari halaman yang salah.`] : [];
  if (note) return [...parts, `${note}.`].join(' ');
  cells.forEach((cell, i) => {
    if (cell.state === 'empty' || cell.state === 'unsure') parts.push(`${columns[i].name}: ${cell.reason}.`);
  });
  const pictured = columns.filter((_, i) => cells[i]?.state === 'ocr').map((c) => c.name);
  if (pictured.length) parts.push(`Dibaca dari gambar, bandingkan dengan dokumennya: ${pictured.join(', ')}.`);
  return parts.join(' ');
}

function countCells(rows) {
  const count = (state) => rows.reduce((sum, r) => sum + r.cells.filter((c) => c.state === state).length, 0);
  return {
    files: rows.length,
    clean: rows.filter((r) => !r.review).length,
    review: rows.filter((r) => r.review).length,
    failed: rows.filter((r) => r.error).length,
    empty: count('empty'),
    unsure: count('unsure'),
    ocr: count('ocr'),
    scans: rows.filter((r) => r.cells.some((c) => c.scan)).length,
  };
}

const KINDS = ['text', 'number', 'date'];

/** Alasan aturan ini belum bisa dipakai; '' bila sudah lengkap. */
function problemOf(columns, source) {
  if (!columns.length) return 'Tambahkan minimal satu kolom.';
  const names = new Set();
  for (const { name, kind, from } of columns) {
    if (!String(name || '').trim()) return 'Ada kolom yang belum diberi nama.';
    const key = name.trim().toLowerCase();
    if (names.has(key)) return `Ada dua kolom bernama "${name.trim()}". Beri nama yang berbeda.`;
    names.add(key);
    const complete =
      from?.type === 'field' ? source === 'form' && from.name : from?.type === 'label' ? source === 'text' && /[\p{L}\p{N}]/u.test(from.text || '') : from?.type === 'box' && source === 'text' && from.box?.length === 4 && from.size?.length === 2;
    if (!KINDS.includes(kind) || !complete) return `Kolom "${name.trim()}" belum punya tempat mengambil nilainya.`;
  }
  return '';
}

/**
 * Baca nilai semua kolom dari setiap file, lalu tulis tabelnya.
 * @param {object} payload
 *   items [{ id?, filePath, password?, problem?:{ error, code } }]  problem = sudah diketahui tidak bisa dibuka
 *   source, columns, ocr, language: lihat collectFile() di pdf-collect-engine.js
 *   outputPath, format:'xlsx'|'csv'; tanpa outputPath hanya mencoba, tidak ada yang ditulis
 *   previewOnly  dicoba diam-diam pada dokumen contoh selagi aturannya disusun; tidak tampil di bilah pekerjaan
 * @param onProgress { current, total, message, running:[id], finished?:id }
 * @returns {{ ok, rows:[{ id, filePath, cells, review, error?, code? }], counts, outputPath?, warnings?, stopped?, unfinished? }}
 */
async function collectData({ items = [], source = 'text', columns = [], ocr = false, language = 'ind+eng', outputPath = null, format = 'xlsx', previewOnly = false } = {}, onProgress = null, context = {}) {
  const files = usable(items);
  const wrong = files.length ? problemOf(columns, source) : 'Tambahkan file PDF dulu.';
  if (wrong) return { ok: false, error: wrong };
  const rules = columns.map((c) => ({ name: c.name.trim(), kind: c.kind, from: c.from }));
  const results = await readEach(files, {
    api: 'collectFile',
    requestOf: (item) => opened(item, { source, columns: rules, ocr, language, suggest: previewOnly }),
    readsText: ocr && source === 'text',
    foreground: !outputPath,
    message: 'Membaca file',
    onProgress,
    context,
  });
  const unfinished = results.length - results.filter(Boolean).length;
  if (unfinished && !results.some((r) => r?.ok)) return { ...CANCELLED };
  const rows = files.map(({ id, filePath }, i) => {
    const res = results[i] || { ok: false, error: NOT_READ };
    const row = { id, filePath, cells: res.ok ? res.cells : [], ...(res.ok ? {} : { error: res.error, code: res.code }) };
    return { ...row, review: reviewOf(rules, { ...row, note: res.note, lostPages: res.lostPages }) };
  });
  const summary = { rows, counts: countCells(rows), ...(unfinished ? { stopped: true, unfinished } : {}) };
  if (!outputPath) return { ok: true, ...summary };
  if (rows.every((r) => r.error)) return { ok: false, error: rows.length === 1 ? rows[0].error : 'Tidak ada file yang bisa dibaca. Alasannya ada di setiap baris.', ...summary };
  // `saved`: tabelnya tetap ditulis walau dibatalkan, jadi sejak ini tidak ada lagi yang bisa dibatalkan.
  onProgress?.({ current: files.length - 0.01, total: files.length, message: 'Menulis tabel', running: [], saved: true });
  const spared = unfinished ? await sparePath(outputPath) : { name: outputPath, warnings: [] };
  const written = await context.callJob('writeCollected', { rows, columns: rules, source, outputPath: spared.name, format }, { jobId: `kumpul-${nextJob++}` });
  if (written.ok) written.warnings = [...spared.warnings, ...(written.warnings || [])];
  return { ...summary, ...written };
}

// ---------------------------------------------------------------------------
// Salinan file yang namanya diambil dari kolom tabel
// ---------------------------------------------------------------------------
const PLACE = /\{([^{}]*)\}/g;
const FILE_NAME = 'file'; // {File} = nama asli filenya
const sameTitle = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

function patternProblem(pattern, columns) {
  const used = [...pattern.matchAll(PLACE)].map((m) => m[1]);
  if (!used.some((title) => columns.some((name) => sameTitle(name, title)))) return `Masukkan minimal satu kolom dalam kurung kurawal, misalnya {${columns[0] ?? 'Nomor'}}.`;
  const unknown = used.find((title) => !sameTitle(title, FILE_NAME) && !columns.some((name) => sameTitle(name, title)));
  return unknown === undefined ? '' : `Tidak ada kolom bernama "${unknown.trim()}".`;
}

/** Nama salinan sebuah file, atau alasan namanya tidak dibuat. Nilai yang kosong atau diragukan tidak pernah menjadi nama. */
function nameFor(pattern, columns, { filePath, error, cells = [] }) {
  if (error) return { why: 'File ini tidak bisa dibaca' };
  let why = '';
  const name = pattern.replace(PLACE, (_, title) => {
    const i = columns.findIndex((column) => sameTitle(column, title));
    if (i < 0) return path.basename(filePath, path.extname(filePath));
    const cell = cells[i];
    if (!['ok', 'ocr'].includes(cell?.state) || !cell.text.trim()) why ||= `Kolom "${columns[i]}" ${cell?.text ? 'perlu diperiksa' : 'kosong'}`;
    return cell?.date || cell?.text || ''; // 2026-12-22, supaya urutan namanya sama dengan urutan tanggalnya
  });
  return why ? { why } : { name: `${core.safeFileName(name)}.pdf` };
}

/**
 * Salin file-file yang sudah dibaca dengan nama dari kolom tabelnya, misalnya "{Tanggal}_{Nomor}". Aslinya tidak disentuh, dan
 * tidak ada file yang ditimpa.
 * @param {object} payload
 *   rows [{ id, filePath, error?, cells:[{ text, state, date? }] }], columns [nama], pattern, outputDir
 *   previewOnly  hanya nama-namanya, untuk diperlihatkan sebelum disalin
 * @returns {{ ok, names:[{ id, filePath, name? , why? }], copied?, skipped, outputDir?, warnings?, stopped? }}
 */
async function copyNamed({ rows = [], columns = [], pattern = '', outputDir = null, previewOnly = false } = {}, onProgress = null, { signal = null } = {}) {
  const wrong = patternProblem(pattern, columns);
  if (wrong) return { ok: false, error: wrong };
  const names = rows.map((row) => ({ id: row.id, filePath: row.filePath, ...nameFor(pattern, columns, row) }));
  const ready = names.filter((n) => n.name);
  const skipped = names.length - ready.length;
  if (previewOnly) return { ok: true, names, skipped };
  if (!ready.length) return { ok: false, error: 'Belum ada file yang namanya bisa dibuat, karena kolomnya kosong atau perlu diperiksa.' };
  if (!outputDir) return { ok: false, error: 'Pilih folder tujuannya dulu.' };

  const reserve = createNames();
  const missing = [];
  const busy = [];
  let copied = 0;
  let trouble = '';
  for (const [i, { filePath, name }] of ready.entries()) {
    if (signal?.aborted) break;
    onProgress?.({ current: i, total: ready.length, message: `${i} dari ${ready.length} file. ${name}` });
    // Dibuka dulu: file asal yang dikunci program lain bukan salah folder tujuannya, dan tidak menghentikan file berikutnya.
    const refused = await fsp.open(filePath).then((file) => file.close(), (err) => err);
    if (refused) {
      (refused.code === 'ENOENT' ? missing : busy).push(path.basename(filePath));
      continue;
    }
    try {
      const wanted = path.join(outputDir, name);
      await publish(filePath, await reserve(wanted), () => reserve(wanted));
      copied++;
    } catch (err) {
      if (err?.path === filePath || err?.syscall === 'read') {
        (err.code === 'ENOENT' ? missing : busy).push(path.basename(filePath)); // hilang atau terputus selagi disalin
        continue;
      }
      core.reportError('collect-service', err, { outputDir });
      trouble = describeWriteFailure(err).replace('Hasil file ini tidak disimpan.', 'File berikutnya tidak disalin.');
      break; // folder yang sama akan menolak file berikutnya juga
    }
  }
  if (!copied) return signal?.aborted ? { ...CANCELLED } : { ok: false, error: trouble || (busy.length ? 'File aslinya sedang dikunci program lain atau tidak boleh dibuka.' : 'File aslinya tidak ditemukan lagi.') };
  const some = (names) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''}`;
  const warnings = [
    trouble,
    skipped && `${skipped} file tidak disalin karena kolom untuk namanya kosong atau perlu diperiksa.`,
    missing.length && `${missing.length} file aslinya tidak ditemukan lagi: ${some(missing)}.`,
    busy.length && `${busy.length} file aslinya sedang dikunci program lain atau tidak boleh dibuka: ${some(busy)}.`,
  ].filter(Boolean);
  return { ok: true, outputDir, names, copied, skipped, total: ready.length, warnings, ...(signal?.aborted ? { stopped: true } : {}) };
}

module.exports = { collectFields, collectData, copyNamed, reviewOf };
