// ============================================================================
// Yang boleh dibuka dengan aplikasi bawaan Windows atas permintaan jendela: folder, dan jenis file yang dibuat atau dibaca
// aplikasi ini. Program, skrip, dan pintasan tidak termasuk, supaya tidak ada jalan dari jendela untuk menjalankannya.
// ============================================================================
const path = require('node:path');
const { OFFICE_EXTENSIONS, IMAGE_EXTENSIONS } = require('./create-service');

// Sertifikat (.p12, .pfx, .crt, .cer, .p7b) sengaja tidak ada: membukanya memulai pemasangan ke penyimpanan sertifikat Windows.
const OPENABLE = new Set(['pdf', ...OFFICE_EXTENSIONS, ...IMAGE_EXTENSIONS, 'webp', 'zip', 'json', 'xml', 'fdf', 'xfdf', 'tsv']);

/** @param stat fs.Stats dari `target` */
function isOpenable(target, stat) {
  if (stat.isDirectory()) return true;
  // "surat.txt:program" menunjuk aliran tersembunyi di dalam file, bukan file .txt itu.
  const name = path.basename(target);
  return !name.includes(':') && OPENABLE.has(path.extname(name).slice(1).toLowerCase());
}

module.exports = { isOpenable, OPENABLE };