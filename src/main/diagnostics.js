// ============================================================================
// DIAGNOSTIK — menyambungkan semua sumber galat ke log, dan bagian menu Bantuan yang memakainya.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const { version } = require('../../package.json');

const TITLE = 'PDF Studio Pro';
const gigabytes = (bytes) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;
const text = (value, limit) => String(value ?? '').slice(0, limit);

/** Versi program dan keadaan komputer dalam satu baris; tanpa nama akun atau nama komputer. */
function environment(app) {
  const { electron, chrome, node } = process.versions;
  return `${TITLE} ${version} (${app.isPackaged ? 'terpasang' : 'pengembangan'}), Electron ${electron}, Chromium ${chrome}, Node ${node}, ${os.version()} ${os.release()} ${process.arch}, memori ${gigabytes(os.totalmem())}`;
}

/**
 * Catat galat yang tidak ditangani siapa pun. Dipasang sebelum yang lain, supaya galat saat aplikasi dinyalakan pun tercatat.
 * @param {object} parts app, ipcMain, dan dialog dari Electron; `log` dari app-log.js; `window()` jendela utama atau null
 */
function watchErrors({ app, ipcMain, dialog, log, window }) {
  let told = false;
  process.on('uncaughtException', (err) => {
    if (err?.code === 'EPIPE') return; // terminal tempat aplikasi dijalankan sudah ditutup
    log.error('proses utama', err);
    log.flushNow();
    if (told) return;
    told = true;
    // Penangan sendiri mematikan kotak pesan bawaan Electron, jadi pengguna diberi tahu di sini.
    const message = 'Terjadi kesalahan di dalam aplikasi.';
    const detail = 'Simpan pekerjaan Anda, lalu tutup dan buka lagi PDF Studio Pro.\n\nBila terjadi lagi, pilih Bantuan > Salin Info Diagnostik dan sertakan hasilnya saat meminta bantuan.';
    if (!app.isReady()) dialog.showErrorBox(TITLE, `${message}\n\n${detail}`);
    else dialog.showMessageBox(...[window(), { type: 'error', title: TITLE, message, detail, buttons: ['OK'], noLink: true }].filter(Boolean)).catch(() => {});
  });
  process.on('unhandledRejection', (err) => log.error('proses utama, janji gagal', err));

  app.on('child-process-gone', (_event, { type, reason, exitCode, name, serviceName }) => {
    // Proses mesin PDF dicatat engine-client.js, yang tahu mana yang memang sengaja dihentikan.
    if (reason === 'clean-exit' || `${name}${serviceName}`.includes(TITLE)) return;
    log.problem('proses pendukung', `${type} berhenti: ${reason}, kode ${exitCode}`);
  });

  // Galat di balik panggilan dari jendela hanya diteruskan ke jendela; tanpa ini tidak ada jejaknya.
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, listener) =>
    handle(channel, async (event, ...args) => {
      try {
        return await listener(event, ...args);
      } catch (err) {
        log.error(channel, err, args);
        throw err;
      }
    });
  ipcMain.on('app:log-error', (_event, report) => {
    const where = text(report?.where, 40).replace(/[^\w -]/g, '');
    log.error(where || 'jendela', { name: text(report?.name, 60), message: text(report?.message, 2000), stack: text(report?.stack, 8000) });
  });
}

/** Jendela yang berhenti bekerja, macet, atau gagal menyiapkan jembatannya ke proses utama. */
function watchWindow(window, log) {
  const { webContents } = window;
  webContents.on('render-process-gone', (_event, { reason, exitCode }) => reason !== 'clean-exit' && log.problem('jendela', `berhenti: ${reason}, kode ${exitCode}`));
  webContents.on('preload-error', (_event, _file, err) => log.error('jendela, preload', err));
  window.on('unresponsive', () => log.problem('jendela', 'tidak merespons'));
}

/** Aplikasi yang gagal dinyalakan tidak boleh tertinggal diam-diam: tanpa jendela, ia hanya menghalangi percobaan berikutnya. */
function reportFailedStart({ app, dialog, log }, err) {
  log.error('menyalakan aplikasi', err);
  log.flushNow();
  const why = err?.code === 'ENOSPC' ? 'Penyimpanan komputer ini penuh. Kosongkan sebagian, lalu coba lagi.' : 'Coba buka lagi. Bila tetap gagal, mulai ulang komputer atau pasang ulang PDF Studio Pro. Dokumen Anda tidak berubah.';
  dialog.showErrorBox(TITLE, `PDF Studio Pro tidak bisa dibuka.\n\n${why}`);
  app.exit(1);
}

// ==================== MENU BANTUAN ====================
/** Teks untuk disalin: versi, keadaan komputer, dan galat terakhir dari log. */
function diagnosticsText({ app, log, screens }) {
  const errors = log.recent();
  const uptime = Math.round(process.uptime() / 60);
  return [
    environment(app),
    `Memori kosong ${gigabytes(os.freemem())}, inti prosesor ${os.cpus().length}, layar ${screens.map((d) => `${d.size.width}x${d.size.height} (${Math.round(d.scaleFactor * 100)}%)`).join(', ')}, berjalan ${uptime} menit`,
    '',
    errors.length ? `Galat terakhir (${errors.length}):` : 'Tidak ada galat sejak aplikasi dibuka.',
    ...errors.map((entry) => entry.split('\n').slice(0, 6).join('\n')),
  ].join('\n');
}

/** @param {object} parts app, dialog, shell, clipboard, screen dari Electron; `log`; `window()` jendela utama */
function createHelp({ app, dialog, shell, clipboard, screen, log, window }) {
  const show = (options) => dialog.showMessageBox(...[window(), { title: TITLE, noLink: true, buttons: ['OK'], ...options }].filter(Boolean));

  async function openLogFolder() {
    // Folder baru dibuat saat pertama kali ada yang dicatat.
    await fs.promises.mkdir(log.dir, { recursive: true }).catch((err) => log.error('folder log', err));
    log.flushNow();
    const failed = await shell.openPath(log.dir);
    if (failed) await show({ type: 'warning', message: 'Folder log tidak bisa dibuka.', detail: `Buka sendiri lewat File Explorer:\n${log.dir}` });
  }

  async function copyDiagnostics() {
    try {
      await clipboard.writeText(diagnosticsText({ app, log, screens: screen.getAllDisplays() }));
    } catch (err) {
      log.error('info diagnostik', err); // papan klip sedang dipegang program lain
      await show({ type: 'warning', message: 'Info diagnostik tidak bisa disalin.', detail: 'Papan klip mungkin sedang dipakai program lain. Coba sekali lagi, atau ambil catatannya lewat Bantuan > Buka Folder Log.' });
      return;
    }
    const { response } = await show({
      type: 'info',
      message: 'Info diagnostik sudah disalin.',
      detail:
        'Tempelkan ke email atau pesan saat meminta bantuan. Isinya versi aplikasi dan Windows, ukuran memori dan layar, serta galat terakhir. Nama file, isi dokumen, dan password tidak ikut.\n\n' +
        'Tidak ada yang dikirim otomatis. Riwayat yang lebih lengkap ada di folder log.',
      buttons: ['OK', 'Buka Folder Log'],
      defaultId: 0,
      cancelId: 0,
    });
    if (response === 1) await openLogFolder();
  }

  return { openLogFolder, copyDiagnostics };
}

module.exports = { environment, watchErrors, watchWindow, reportFailedStart, diagnosticsText, createHelp };
