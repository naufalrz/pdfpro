// ============================================================================
// JATAH PEKERJA OCR — berapa halaman yang boleh dikenali sekaligus.
//
// Setiap pekerja memakai satu inti prosesor penuh dan sekitar 300 MB memori. Pengenalan teks bisa berjalan di beberapa
// proses mesin sekaligus (proses massal, atau dua alat bersamaan), jadi jatahnya dihitung sekali di proses utama lalu
// dibagi: setiap proses meminta sebanyak yang dibutuhkan, dan diberi tahu berapa yang boleh dipakai saat itu.
// ============================================================================
const os = require('node:os');

const MB = 1024 * 1024;
const WORKER_MEMORY = 300 * MB;
const SPARE_MEMORY = 1024 * MB; // untuk Windows, jendela aplikasi, dan gambar halamannya
const MAX_WORKERS = 8; // di atas ini menggambar halamannya yang menjadi antrean, jadi tidak bertambah cepat
const SETTLE_MS = 5000; // pekerja baru belum memakai memorinya, jadi memori bebas sesudahnya belum bisa dipercaya

/** @param running pekerja yang sudah berjalan; memorinya sudah tidak terhitung di memori bebas */
function workerBudget({ freeMemory = os.freemem(), cores = os.availableParallelism(), running = 0 } = {}) {
  const byMemory = Math.floor((freeMemory - SPARE_MEMORY) / WORKER_MEMORY) + running;
  // Sisanya untuk pengguna. Di prosesor biasa separuh intinya hanya inti bayangan, jadi memakai semuanya pun hampir tidak menambah kecepatan.
  const byCores = Math.max(Math.min(3, cores - 1), Math.floor(cores * 0.6));
  return Math.max(1, Math.min(MAX_WORKERS, byMemory, byCores));
}

// ---------------------------------------------------------------------------
// Proses utama
// ---------------------------------------------------------------------------
/** Pembagi jatah. `want(proses, jumlah, beriTahu)` dipanggil setiap kali kebutuhannya berubah; 0 = selesai. */
function createWorkerShares({ budget = workerBudget, now = Date.now } = {}) {
  const jobs = new Map(); // proses mesin → { wanted, granted, tell }
  let most = 0;
  let lastGrant = -Infinity;

  function divide() {
    const all = [...jobs.values()];
    if (!all.length) return;
    const fresh = budget({ running: all.reduce((sum, job) => sum + job.granted, 0) });
    most = now() - lastGrant > SETTLE_MS ? fresh : Math.min(most, fresh);
    // Setiap proses selalu mendapat satu, supaya tidak ada yang berhenti; sisanya dibagi bergiliran.
    const shares = all.map(() => 1);
    let left = most - all.length;
    for (let given = true; left > 0 && given; ) {
      given = false;
      all.forEach((job, i) => {
        if (left <= 0 || shares[i] >= job.wanted) return;
        shares[i]++;
        left--;
        given = true;
      });
    }
    all.forEach((job, i) => {
      if (shares[i] === job.granted) return;
      if (shares[i] > job.granted) lastGrant = now();
      job.granted = shares[i];
      job.tell(job.granted);
    });
  }

  return {
    want(owner, wanted, tell) {
      if (!wanted) return this.leave(owner);
      jobs.set(owner, { granted: 0, ...jobs.get(owner), wanted, tell });
      divide();
    },
    leave(owner) {
      if (jobs.delete(owner)) divide();
    },
  };
}

// ---------------------------------------------------------------------------
// Proses mesin
// ---------------------------------------------------------------------------
let limit = 1;
let asked = 0;
const listeners = new Set();

/** Sampaikan berapa pekerja yang bisa dipakai saat ini. Tanpa proses utama (tes, skrip) jatahnya dihitung sendiri. */
function want(count) {
  const wanted = Math.min(count, MAX_WORKERS);
  if (wanted === asked) return;
  const before = asked;
  asked = wanted;
  if (process.parentPort) {
    if (!wanted) limit = 1;
    process.parentPort.postMessage({ ocrWorkers: wanted });
  } else if (!before) limit = workerBudget();
}

function setLimit(count) {
  limit = count;
  for (const changed of listeners) changed();
}

const currentLimit = () => limit;
/** Panggil `changed` setiap kali jatahnya berubah. Mengembalikan fungsi untuk berhenti. */
function onLimit(changed) {
  listeners.add(changed);
  return () => listeners.delete(changed);
}

module.exports = { workerBudget, createWorkerShares, want, setLimit, currentLimit, onLimit };
