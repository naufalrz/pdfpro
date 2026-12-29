// ============================================================================
// KUNCI PUBLIK RILIS — satu-satunya tempat kunci untuk memeriksa tanda tangan installer.
//
// Selama keduanya kosong, tanda tangan tidak diperiksa dan pembaruan berjalan seperti biasa.
// Begitu salah satunya diisi, installer yang tidak ditandatangani dengan kunci itu tidak dipasang.
//
// Isinya diberikan oleh `node build/kunci-rilis.js buat …`; langkah lengkapnya ada di berkas itu.
// Yang ditulis di sini hanya kunci PUBLIK. Kunci rahasianya tidak boleh masuk ke folder proyek.
// ============================================================================
const PUBLIC_KEYS = [
  '', // kunci utama
  '', // kunci cadangan, dipakai bila kunci utama hilang atau dicuri
];

module.exports = { PUBLIC_KEYS };
