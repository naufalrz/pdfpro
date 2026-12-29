// ============================================================================
// SCAN SERVICE — mengambil halaman dari scanner lewat Windows Image Acquisition. Jendela pengaturannya milik Windows;
// semua percakapan dengan scanner ada di scan-acquire.ps1, di sini hanya menjalankan, membatalkan, dan menerjemahkannya.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { reportError } = require('./error-report');

const CANCELLED = '0x80210064';
const PROBLEMS = {
  '0x80210001': 'Scanner melaporkan kesalahan umum. Matikan lalu nyalakan scanner-nya, kemudian coba lagi.',
  '0x80210002': 'Kertas macet di scanner.',
  '0x80210003': 'Tidak ada kertas di pengumpan scanner.',
  '0x80210004': 'Kertas di pengumpan scanner bermasalah. Rapikan kertasnya, lalu coba lagi.',
  '0x80210005': 'Scanner tidak aktif. Nyalakan dan periksa sambungannya.',
  '0x80210006': 'Scanner sedang dipakai program lain.',
  '0x80210007': 'Scanner belum siap. Tunggu sebentar, lalu coba lagi.',
  '0x80210008': 'Scanner butuh perhatian. Periksa pesan di panelnya.',
  '0x8021000A': 'Scanner tidak menjawab. Periksa kabel atau jaringannya.',
  '0x8021000D': 'Scanner sedang dipakai program lain.',
  '0x80210015': 'Windows tidak menemukan scanner. Nyalakan dan sambungkan scanner-nya, lalu pastikan driver-nya terpasang.',
  '0x80210016': 'Tutup scanner masih terbuka.',
  '0x80210017': 'Lampu scanner mati.',
  '0x80210020': 'Beberapa lembar tertarik bersamaan. Rapikan kertasnya, lalu coba lagi.',
  '0x80070422': 'Layanan Windows Image Acquisition dimatikan di komputer ini, jadi scanner tidak bisa dipakai.',
  '0x80040154': 'Fitur pemindaian Windows tidak tersedia di komputer ini.',
};
const explain = (code) => PROBLEMS[code] || `Scanner melaporkan kesalahan${code ? ` ${code}` : ''}. Coba pindai lewat aplikasi bawaan Windows untuk memastikan scanner-nya berfungsi.`;

const powershell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/**
 * Buka jendela pemindaian Windows dan ambil semua halamannya.
 * @param payload { first } nomor halaman pertama, untuk pindaian lanjutan
 * @param context { signal, makeTempDir(nama) → folder sementara, spawnProcess, script }
 * @returns { ok, files: [lokasi gambar], warnings? } | { ok: false, error, code } | { ok: false, cancelled }
 */
async function scanPages({ first = 1 } = {}, onProgress, { signal, makeTempDir, spawnProcess = spawn, script = path.join(__dirname, 'scan-acquire.ps1') } = {}) {
  const folder = makeTempDir('pindai');
  // PowerShell tidak bisa membaca isi arsip aplikasi, jadi skripnya disalin keluar dulu.
  const runnable = path.join(makeTempDir('skrip'), 'scan-acquire.ps1');
  fs.writeFileSync(runnable, fs.readFileSync(script));
  const files = [];
  let code = null;
  let finished = false;
  onProgress?.({ message: 'Atur dan mulai pemindaian di jendela Windows yang muncul' });

  await new Promise((resolve) => {
    const child = spawnProcess(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', runnable, '-OutDir', folder, '-First', String(Math.max(1, Math.trunc(first) || 1))], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const stop = () => child.kill();
    if (signal?.aborted) stop();
    signal?.addEventListener('abort', stop, { once: true });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return; // keterangan PowerShell sendiri, bukan kabar dari skrip
      }
      if (event.event === 'page') {
        files.push(event.path);
        onProgress?.({ message: `${files.length} halaman dipindai` });
      } else if (event.event === 'error') code = event.code;
      else if (event.event === 'done') finished = true;
    });
    const end = () => {
      signal?.removeEventListener('abort', stop);
      resolve();
    };
    child.on('error', (err) => {
      reportError('scan-service', err);
      end();
    });
    child.on('close', end);
  });

  if (signal?.aborted || (code === CANCELLED && !files.length)) return { ok: false, cancelled: true, error: 'Dibatalkan.' };
  if (!finished && code !== CANCELLED) reportError('scan-service', `pemindaian berhenti, kode ${code || 'tidak ada'}, ${files.length} halaman`);
  if (!files.length) return { ok: false, error: finished ? 'Scanner tidak mengirim halaman apa pun.' : explain(code), code: code === '0x80210015' ? 'NO_SCANNER' : 'SCAN_FAILED' };
  const broken = !finished && code !== CANCELLED;
  return { ok: true, files, ...(broken ? { warnings: [`Pemindaian berhenti setelah ${files.length} halaman. ${explain(code)}`] } : {}) };
}

module.exports = { scanPages };
