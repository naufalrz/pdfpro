// "Cari di Banyak File" dari sisi proses utama: menitipkan kunci simpanan isi file ke mesin, dan meminta satu atau dua proses
// lain ikut membaca file yang belum tersimpan.
//
// Pencariannya sendiri tetap satu proses dan berurutan dari file pertama. Pembantunya mengisi simpanan dari file terakhir ke
// depan, jadi begitu pencarian sampai di sana isinya tinggal diambil. Hasil, urutan, dan pembatalannya tidak berubah, dan
// pembantu yang gagal tidak merugikan apa pun. Tanpa simpanan tidak ada pembantu.
const os = require('node:os');
const { MAX_BYTES } = require('./text-store');

const FEW_FILES = 6; // sampai sebanyak ini, menyalakan proses baru tidak sepadan
const FILES_PER_TURN = 3; // sedikit saja, supaya pekerjaan lain yang menunggu proses segera mendapat giliran
const FREE_MEMORY = 2e9; // setiap pembantu memakai sekitar 200 MB

const helperCount = () => (os.freemem() > FREE_MEMORY ? Math.max(0, Math.min(2, os.cpus().length - 2)) : 0);
let nextHelper = 1;
const CANCELLED = { ok: false, cancelled: true, error: 'Dibatalkan.' };

/** @param context.helpers jumlah pembantu; hanya diisi oleh tes */
async function searchFiles(payload, onProgress, { callJob, cancelJob, searchCache, signal, helpers = helperCount() }) {
  const cache = await searchCache.access();
  if (signal?.aborted) return { ...CANCELLED };
  const helping = [];
  let done = false;
  let room = MAX_BYTES; // batas simpanan berlaku untuk semua giliran bersama, bukan untuk setiap giliran

  async function help(files, jobId) {
    while (!done && files.length && room > 0) {
      const { bytes = 0 } = await callJob('readAhead', { files: files.splice(-FILES_PER_TURN), cache: { ...cache, maxBytes: room } }, { jobId, background: true });
      room -= bytes;
    }
  }
  const search = (resume) =>
    callJob(
      'searchInFiles',
      { ...payload, cache, resume },
      {
        onProgress({ missing = [], ...progress }) {
          if (missing.length > FEW_FILES) {
            const files = [...missing];
            for (let i = 0; i < helpers; i++) {
              helping.push(`bantu-cari-${nextHelper++}`);
              help(files, helping.at(-1)).catch(() => {}); // yang belum terbaca dibaca pencariannya sendiri
            }
          }
          onProgress?.(progress);
        },
      }
    );
  let result = await search(null);
  while (result.resume && !signal?.aborted) result = await search(result.resume); // prosesnya diganti, pencariannya berlanjut
  if (result.resume) result = { ...CANCELLED };
  done = true;
  helping.forEach(cancelJob);
  if (cache) searchCache.tidy({ now: helping.length > 0 }); // banyak file baru: periksa batasnya sekarang juga
  return result;
}

module.exports = { searchFiles };
