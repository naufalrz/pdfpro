// ============================================================================
// LEFTOVERS — file sementara yang sedang ditulis di folder pengguna, dan pembuangannya bila penulisannya terputus.
//
// Hasil ditulis dulu ke `.pdfpro-….tmp` di sebelah tujuannya, baru diganti namanya. Proses yang dihentikan di tengahnya
// tidak sempat membuang file itu, dan bila listriknya padam tidak ada yang tahu letaknya. Karena itu letaknya dicatat selama
// ditulis. Yang dihapus hanya file yang disebut catatan, dengan nama yang persis sama; folder pengguna tidak pernah disisir.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');

const NAME = /^\.pdfpro-(\d+)-(\d+)-\w+\.tmp$/;
const NOTE = '.sisa';
const WHOLE = ' (versi lengkap)'; // tambahan nama untuk hasil yang sedang disalin ke atas file lamanya, lihat setAside() di pdf-core.js
const KEEP_MS = 30 * 24 * 3600 * 1000; // drive yang selama ini tidak dipasang lagi tidak ditunggu terus
const notesDir = () => process.env.PDFPRO_LEFTOVERS_DIR || null; // kosong: tidak dicatat, menyimpannya tetap berjalan

/** Nama untuk file sementara di sebelah `targetPath`, memuat nomor proses yang menulisnya dan waktunya. */
const tempBeside = (targetPath) => path.join(path.dirname(targetPath), `.pdfpro-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.tmp`);

/** Proses dan waktu pembuatan menurut nama dari tempBeside(); null bila bukan buatan aplikasi ini. */
function writerOf(name) {
  const [, pid, made] = NAME.exec(name) || [];
  return pid ? { pid: Number(pid), made: Number(made) } : null;
}

/**
 * Catat `tmpPath` sebelum mulai ditulis.
 * @returns {() => void} pencabut catatannya. Panggil SEBELUM filenya menggantikan tujuannya: sejak itu ia bisa menjadi
 *   satu-satunya versi yang utuh (lihat replaceFile di pdf-core.js), jadi tidak boleh dibuang lagi.
 */
function noteLeftover(tmpPath) {
  const name = path.basename(tmpPath);
  if (!notesDir() || !writerOf(name)) return () => {};
  const note = path.join(notesDir(), `${name}${NOTE}`);
  try {
    fs.mkdirSync(notesDir(), { recursive: true });
    fs.writeFileSync(note, path.resolve(tmpPath));
  } catch {
    return () => {};
  }
  return () => {
    try {
      fs.rmSync(note, { force: true });
    } catch {
      emptyQuietly(note); // sedang dipindai antivirus: catatan yang kosong tidak menunjuk ke mana pun
    }
  };
}

function emptyQuietly(filePath) {
  try {
    fs.truncateSync(filePath);
  } catch {
    // nanti dibaca sebagai catatan biasa
  }
}

/**
 * Buang file sementara yang penulisnya sudah berhenti: milik proses `pid`, atau semua yang dibuat sebelum saat ini.
 * Dipanggil saat sebuah mesin berhenti, dan saat aplikasi dibuka sesudah berhenti mendadak.
 */
async function clearLeftovers({ pid = null, before = Date.now() } = {}) {
  const dir = notesDir();
  const notes = dir ? await fs.promises.readdir(dir).catch(() => []) : [];
  for (const file of notes.filter((name) => name.endsWith(NOTE))) {
    const name = file.slice(0, -NOTE.length);
    const writer = writerOf(name);
    if (!writer || (pid ? writer.pid !== pid : writer.made >= before)) continue;
    const note = path.join(dir, file);
    try {
      const tmpPath = await fs.promises.readFile(note, 'utf8');
      if (path.isAbsolute(tmpPath) && path.basename(tmpPath) === name) {
        await fs.promises.access(path.dirname(tmpPath));
        await fs.promises.rm(tmpPath, { force: true });
      }
      await fs.promises.rm(note, { force: true });
    } catch {
      // drive-nya sedang tidak terpasang, atau filenya masih dipegang: dicoba lagi lain kali
      if (Date.now() - writer.made > KEEP_MS) await fs.promises.rm(note, { force: true }).catch(() => {});
    }
  }
}

module.exports = { WHOLE, tempBeside, writerOf, noteLeftover, clearLeftovers };
