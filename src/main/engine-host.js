// ============================================================================
// ENGINE HOST — titik masuk proses pekerja (Electron utilityProcess).
//
// Semua kerja MuPDF, OCR, dan konversi berjalan di sini, bukan di proses utama, sehingga
// jendela aplikasi tidak membeku pada file besar dan pekerjaan bisa dibatalkan dengan
// mematikan proses ini. Protokol: { id, module, fn, args } → { id, progress }* → { id, result }.
// ============================================================================
const { ENGINE_MODULES } = require('./engine-registry');

const loaded = new Map();

function loadModule(name) {
  if (!ENGINE_MODULES.has(name)) throw new Error(`Modul engine tidak dikenal: ${name}`);
  if (!loaded.has(name)) loaded.set(name, require(`./${name}`));
  return loaded.get(name);
}

function describeFailure(err) {
  const message = String(err?.message || err || '');
  if (/memory|allocation failed|out of memory|RangeError/i.test(message)) {
    return 'Memori tidak cukup untuk memproses dokumen ini. Tutup dokumen lain, atau proses per bagian halaman.';
  }
  return message ? `Mesin PDF gagal memproses permintaan: ${message}` : 'Mesin PDF gagal memproses permintaan.';
}

const port = process.parentPort;

port.on('message', async ({ data }) => {
  const { id, module, fn, args = [] } = data || {};
  const reply = (message) => {
    try {
      port.postMessage(message);
    } catch (err) {
      port.postMessage({ id, result: { ok: false, error: describeFailure(err) } });
    }
  };
  let lastProgress = 0;
  const onProgress = (progress) => {
    // Dibatasi ±25 pesan per detik; langkah terakhir selalu dikirim.
    const now = Date.now();
    const last = progress && progress.total && progress.current >= progress.total;
    if (!last && now - lastProgress < 40) return;
    lastProgress = now;
    reply({ id, progress });
  };
  try {
    const target = loadModule(module)[fn];
    if (typeof target !== 'function') throw new Error(`Fungsi ${module}.${fn} tidak tersedia.`);
    reply({ id, result: await target(...args, onProgress) });
  } catch (err) {
    reply({ id, result: { ok: false, error: describeFailure(err) } });
  }
});

process.on('unhandledRejection', (err) => {
  console.error('[engine-host]', err);
});
