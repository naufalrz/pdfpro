// ============================================================================
// ENGINE HOST — titik masuk proses pekerja (Electron utilityProcess).
//
// Semua kerja MuPDF, OCR, dan konversi berjalan di sini, bukan di proses utama, sehingga
// jendela aplikasi tidak membeku pada file besar dan pekerjaan bisa dibatalkan dengan
// mematikan proses ini. Protokol: { id, module, fn, args } → { id, progress }* → { id, result }.
// Proses pembaca juga mengirim { id, progress: { working: halaman } } sebelum mulai mengerjakan sesuatu, lihat reader-watch.js.
// Di luar itu { ocrWorkers } menawar jumlah pekerja OCR, lihat ocr-workers.js.
//
// Proses yang memorinya tidak bisa dipercaya lagi atau terlanjur besar minta diganti. Proses pekerja cukup menandai jawabannya
// dengan `tired`; ia dihentikan sesudah pekerjaannya selesai. Proses pembaca memegang dokumen yang terbuka, jadi ia mengirim
// { handover } begitu tidak ada yang hilang bila ia dihentikan, dan proses penggantinya menerima { takeOver }.
// ============================================================================
const { ENGINE_MODULES } = require('./engine-registry');
const { reportError, watchRequests } = require('./error-report');
const { isWorn, memoryUsed } = require('./mupdf-stack');

const loaded = new Map();
/** id → isi permintaan yang sedang dikerjakan; teks di dalamnya tidak boleh muncul di catatan galat. */
const requests = new Map();
watchRequests(requests);

function loadModule(name) {
  if (!ENGINE_MODULES.has(name)) throw new Error(`Modul engine tidak dikenal: ${name}`);
  if (!loaded.has(name)) loaded.set(name, require(`./${name}`));
  return loaded.get(name);
}

function describeFailure(err) {
  const message = String(err?.message || err || '');
  if (require('./pdf-core').isOutOfMemory(err) || /memory|RangeError/i.test(message)) {
    return { ok: false, code: 'OUT_OF_MEMORY', error: 'Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain, atau proses per bagian halaman.' };
  }
  return { ok: false, error: message ? `Mesin PDF gagal memproses permintaan: ${message}` : 'Mesin PDF gagal memproses permintaan.' };
}

const HEAVY = 1e9; // memori sebesar ini tidak ditahan untuk pekerjaan berikutnya
const isTired = () => isWorn() || memoryUsed() > HEAVY;

const port = process.parentPort;
const IS_READER = process.argv.includes('view');
/** Halaman yang diminta; null bila permintaannya menyangkut seluruh dokumen atau beberapa halaman sekaligus. */
const pageOf = (request) => request?.pageIndex ?? (request?.pageIndexes?.length === 1 ? request.pageIndexes[0] : null);

let handoverTimer = null;
/** Ditawarkan saat pembaca sedang tidak diminta apa-apa. Bila belum bisa, dicoba lagi sesudah panggilan berikutnya. */
function offerHandover() {
  const reader = loaded.get('pdf-session-engine');
  clearTimeout(handoverTimer);
  if (!reader?.isSpent()) return;
  handoverTimer = setTimeout(async () => {
    const handover = !requests.size && (await reader.handOver());
    if (handover && !requests.size) port.postMessage({ handover });
  }, 500);
}

port.on('message', async ({ data }) => {
  if (data?.ocrWorkers) return require('./ocr-workers').setLimit(data.ocrWorkers);
  if (data?.takeOver) return loadModule('pdf-session-engine').takeOver(data.takeOver);
  const { id, module, fn, args = [] } = data || {};
  const reply = (message) => {
    try {
      port.postMessage(message);
    } catch (err) {
      reportError(`${module}.${fn}, mengirim hasil`, err);
      port.postMessage({ id, result: describeFailure(err) });
    }
  };
  let lastProgress = 0;
  const onProgress = (progress) => {
    if (progress?.working !== undefined) {
      if (IS_READER) reply({ id, progress });
      return;
    }
    // Dibatasi ±25 pesan per detik; langkah terakhir selalu dikirim.
    const now = Date.now();
    const last = progress && progress.total && progress.current >= progress.total;
    if (!last && now - lastProgress < 40) return;
    lastProgress = now;
    reply({ id, progress });
  };
  requests.set(id, args);
  onProgress({ working: pageOf(args[0]) });
  try {
    const target = loadModule(module)[fn];
    if (typeof target !== 'function') throw new Error(`Fungsi ${module}.${fn} tidak tersedia.`);
    reply({ id, result: await target(...args, onProgress), tired: isTired() });
  } catch (err) {
    reportError(`${module}.${fn}`, err);
    reply({ id, result: describeFailure(err), tired: isTired() });
  } finally {
    requests.delete(id);
  }
  offerHandover();
});

process.on('unhandledRejection', (err) => reportError('engine-host', err));
// Sama seperti tanpa penangan: prosesnya berhenti dan engine-client memberi tahu pengguna. Bedanya, sebabnya tercatat rapi.
process.on('uncaughtException', (err) => {
  reportError('engine-host', err);
  process.exit(1);
});
