// ============================================================================
// Mengumpulkan semua PDF di dalam folder yang dipilih atau diseret, tanpa menahan jendela.
//
// Urutannya bagian dari hasil: Gabungkan File menyatukan file menurut urutan ini. Isi setiap folder diurutkan menurut nama
// ("Bab 2" sebelum "Bab 10"), dan folder di dalamnya dibaca di tempat namanya berada, bukan dikumpulkan di belakang.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');

const MAX_FILES = 5000; // lebih dari ini daftarnya tidak lagi bisa dipakai, dan biasanya foldernya salah pilih
const MAX_DEPTH = 12;
const REPORT_EVERY_MS = 150;
const SKIPPED_FOLDERS = new Set(['$recycle.bin', 'system volume information', 'node_modules', '.git']);
const { compare } = new Intl.Collator('id', { numeric: true }); // sama dengan localeCompare('id', { numeric: true }), jauh lebih cepat

/**
 * @param places   folder dan file; yang bukan PDF dilewati
 * @param options
 *   check        pemeriksa file dari disk-check.js
 *   onProgress   ({ message }) selama mencari
 *   signal       pembatalan
 * @returns {Promise<{ ok:true, files:string[], tooMany:boolean, away:string[] } | { ok:false, cancelled:true, error:string }>}
 *   tooMany: berhenti di batasnya; away: tempat yang sedang tidak terjangkau
 */
async function findPdfs(places, { check, onProgress = () => {}, signal, maxFiles = MAX_FILES }) {
  const files = new Map(); // huruf kecil → lokasi sebenarnya
  const away = [];
  let tooMany = false;
  let reportedAt = performance.now();
  const stopped = () => tooMany || signal?.aborted;

  function add(filePath) {
    const full = path.resolve(filePath);
    const key = full.toLowerCase();
    if (!key.endsWith('.pdf') || files.has(key)) return;
    if (files.size >= maxFiles) tooMany = true;
    else files.set(key, full);
  }

  /** Tautan folder tidak diikuti, jadi tautan ke folder induknya sendiri tidak membuatnya berputar-putar. */
  async function walk(folder, depth) {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => []); // folder tanpa izin baca dilewati
    if (performance.now() - reportedAt >= REPORT_EVERY_MS) {
      reportedAt = performance.now();
      onProgress({ message: `${files.size.toLocaleString('id-ID')} PDF ditemukan. Sekarang di ${path.basename(folder) || folder}` });
    }
    for (const entry of entries.sort((a, b) => compare(a.name, b.name))) {
      if (stopped()) return;
      if (entry.isFile()) add(path.join(folder, entry.name));
      else if (entry.isDirectory() && depth < MAX_DEPTH && !SKIPPED_FOLDERS.has(entry.name.toLowerCase())) await walk(path.join(folder, entry.name), depth + 1);
    }
  }

  async function run() {
    for (const place of (places || []).filter(Boolean)) {
      if (stopped()) return;
      const stat = await check(place);
      if (stat.away) away.push(place);
      else if (stat.isDirectory) await walk(path.resolve(place), 0);
      else if (stat.ok) add(place);
    }
  }

  // Folder jaringan yang mendadak mati bisa lama menjawab; Batal tidak menunggunya.
  await Promise.race([run(), new Promise((resolve) => signal?.addEventListener('abort', resolve, { once: true }))]);
  if (signal?.aborted) return { ok: false, cancelled: true, error: 'Dibatalkan.' };
  return { ok: true, files: [...files.values()], tooMany, away };
}

module.exports = { findPdfs, SKIPPED_FOLDERS };
