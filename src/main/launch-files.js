// ============================================================================
// File yang dikirim Windows ke aplikasi:
//   "PDF Studio Pro.exe" "C:\a.pdf"                    klik dua kali → dibuka di pembaca
//   "PDF Studio Pro.exe" --gabungkan=<daftar.txt>      klik kanan → Gabungkan di PDF Studio Pro
// Daftarnya ditulis pembantu menu (build/menu/PdfStudioMenu.cs): satu path per baris, UTF-8.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const COMBINE = '--gabungkan=';
const LIST_NAME = /^pdfpro-gabung-[0-9a-f]{32}\.txt$/i;

const isFile = (filePath) => {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
};

/** Folder yang sama bisa ditulis dengan nama pendek (C:\Users\NAMAPE~1) atau nama lengkapnya. */
const sameFolder = (a, b) => fs.realpathSync.native(a).toLowerCase() === fs.realpathSync.native(b).toLowerCase();

/** PDF yang diminta dibuka. */
function pdfPathsFrom(argv, workingDirectory = process.cwd()) {
  return (argv || [])
    .filter((arg) => arg && !arg.startsWith('-'))
    .map((arg) => arg.replace(/^"+|"+$/g, ''))
    .filter((arg) => arg.toLowerCase().endsWith('.pdf'))
    .map((arg) => path.resolve(workingDirectory, arg))
    .filter(isFile);
}

/**
 * File yang diminta digabungkan, urut menurut nama ("Bab 2" sebelum "Bab 10"): urutan dari Explorer dimulai dari file
 * yang kebetulan diklik kanan. Daftarnya dihapus setelah dibaca, jadi hanya boleh dibaca proses yang akan memakainya.
 */
function combinePathsFrom(argv) {
  const list = (argv || []).find((arg) => arg?.startsWith(COMBINE))?.slice(COMBINE.length).replace(/^"+|"+$/g, '');
  if (!list) return [];
  let lines = [];
  try {
    lines = fs.readFileSync(list, 'utf8').replace(/^\ufeff/, '').split(/\r?\n/).filter(Boolean);
  } catch {
    return []; // daftarnya sudah tidak ada
  }
  try {
    if (LIST_NAME.test(path.basename(list)) && sameFolder(path.dirname(list), os.tmpdir())) fs.rmSync(list, { force: true });
  } catch {
    // sedang dipegang program lain, misalnya antivirus; nanti ikut dibersihkan bersama file sementara yang lama
  }
  const name = (filePath) => path.basename(filePath);
  return [...new Map(lines.filter(isFile).map((p) => [p.toLowerCase(), p])).values()].sort((a, b) => name(a).localeCompare(name(b), 'id', { numeric: true }) || a.localeCompare(b));
}

/**
 * Antrean file untuk jendela. Yang datang selagi jendela masih dimuat disimpan sampai jendela mengambilnya dengan take();
 * sesudah itu langsung dikirim. Tanpa ini, membuka beberapa PDF sekaligus dari Explorer kehilangan yang datang belakangan.
 * @param send (saluran, isi) ke jendela
 */
function createInbox(send) {
  let waiting = { open: [], combine: [] };
  let listening = false;
  return {
    receive({ open = [], combine = [] }) {
      if (!listening) {
        waiting.open.push(...open);
        waiting.combine.push(...combine);
        return;
      }
      open.forEach((filePath) => send('app:open-pdf-file', filePath));
      if (combine.length) send('app:combine-files', combine);
    },
    /** Jendela sudah mendengarkan; serahkan yang menunggu. */
    take() {
      listening = true;
      const files = waiting;
      waiting = { open: [], combine: [] };
      return files;
    },
    /** Jendela ditutup atau dimuat ulang. */
    pause() {
      listening = false;
    },
  };
}

module.exports = { pdfPathsFrom, combinePathsFrom, createInbox };
