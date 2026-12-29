// ============================================================================
// TANDA TANGAN INSTALLER — memastikan installer dibuat oleh pemilik aplikasi sebelum dijalankan.
//
// SHA-512 di latest.yml hanya membuktikan unduhannya utuh: siapa pun yang menguasai halaman rilis
// bisa mengganti keduanya sekaligus. Tanda tangan dibuat dengan kunci yang tidak pernah ada di sana.
//
// Tanda tangannya berupa berkas teks kecil di samping installer, `<nama installer>.sig`. Yang
// ditandatangani adalah keterangan di dalamnya: versi, ukuran, dan sidik jari installer. Versinya
// ikut supaya installer lama yang sah tidak bisa ditawarkan sebagai versi baru.
//
// Berkas ini juga dipakai build/kunci-rilis.js, jadi tidak memuat Electron saat dimuat.
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');

const SIGNATURE_EXTENSION = '.sig';
const MAX_SIGNATURE_BYTES = 4096;
const FETCH_TIMEOUT_MS = 30000;
const HEADER = 'PDF Studio Pro, tanda tangan installer';

/** Penolakan yang sudah punya kalimat untuk pengguna. */
class SignatureError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'SignatureError';
    this.userMessage = message;
  }
}

// ==================== KUNCI ====================
/** @returns {crypto.KeyObject|null} null bila isinya bukan kunci publik Ed25519 */
function readPublicKey(text) {
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(text, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

const publicKeyText = (key) => crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('base64');

/** Kunci yang salah tulis tetap dihitung sebagai terisi: lebih baik semua pembaruan ditolak daripada pemeriksaannya diam-diam mati. */
const isActive = (publicKeys) => publicKeys.some((text) => String(text || '').trim());

// ==================== KETERANGAN YANG DITANDATANGANI ====================
const statementText = ({ version, size, sha512 }) => `${HEADER}\nversion: ${version}\nsize: ${size}\nsha512: ${sha512}\n`;

/** Isi berkas .sig untuk satu installer. */
function createSignature(facts, privateKey) {
  const text = statementText(facts);
  return `${text}signature: ${crypto.sign(null, Buffer.from(text), privateKey).toString('base64')}\n`;
}

/**
 * Baca berkas .sig dan pastikan ditandatangani salah satu kunci.
 * @returns {{version: string, size: number, sha512: string}|null} null bila bentuknya lain atau tanda tangannya tidak cocok
 */
function readSignature(content, publicKeys) {
  const found = String(content || '')
    .replace(/\r\n/g, '\n') // Git dan Notepad kadang mengubah akhir barisnya
    .match(/^[^\n]+\nversion: (\d[\w.+-]{0,40})\nsize: (\d{1,12})\nsha512: ([A-Za-z0-9+/]{86}==)\nsignature: ([A-Za-z0-9+/]{86}==)\n?$/);
  if (!found) return null;
  const facts = { version: found[1], size: Number(found[2]), sha512: found[3] };
  const signed = Buffer.from(statementText(facts));
  const signature = Buffer.from(found[4], 'base64');
  const valid = publicKeys.map((text) => readPublicKey(String(text || '').trim())).some((key) => key && crypto.verify(null, signed, key, signature));
  return valid ? facts : null;
}

// ==================== ISI INSTALLER ====================
/** Ukuran dan sidik jari dari file yang sudah dibuka, dibaca berurutan supaya memori tidak dipenuhi installer. */
function measure(fd) {
  const hash = crypto.createHash('sha512');
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  for (let read; (read = fs.readSync(fd, chunk, 0, chunk.length, size)); size += read) hash.update(chunk.subarray(0, read));
  return { size, sha512: hash.digest('base64') };
}

/** Sama seperti measure(), tanpa menahan jendela selama membacanya. */
async function measureFile(filePath) {
  const hash = crypto.createHash('sha512');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { size, sha512: hash.digest('base64') };
}

const matches = (facts, actual) => facts.size === actual.size && facts.sha512 === actual.sha512;

/**
 * Pemeriksaan terakhir, tepat sebelum installer dijalankan. Filenya dibuka sendirian: selama dibaca tidak ada program
 * lain yang bisa menulis, mengganti, atau menghapusnya. Pemindai virus kadang memegangnya sebentar, jadi dicoba beberapa kali.
 * @returns {boolean} false juga bila filenya hilang atau terus dipakai program lain
 */
function stillMatches(filePath, facts, { attempts = 30, waitMs = 100 } = {}) {
  const alone = process.platform === 'win32' ? 0x10000000 : 0; // UV_FS_O_EXLOCK, tidak ada di fs.constants
  for (let attempt = 1; ; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | alone);
      return matches(facts, measure(fd));
    } catch (err) {
      if (attempt >= attempts || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) return false;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
}

// ==================== UNDUHAN ====================
/**
 * Ambil berkas .sig dari halaman rilis.
 * @returns {Promise<string|null>} null bila rilis itu memang tidak membawanya
 */
async function fetchSignature(url, fetch = require('electron').net.fetch) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), cache: 'no-store' });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const parts = [];
    let size = 0;
    for await (const part of response.body) {
      size += part.length;
      if (size > MAX_SIGNATURE_BYTES) return ''; // bukan berkas tanda tangan; ditolak seperti yang tidak cocok
      parts.push(Buffer.from(part));
    }
    return Buffer.concat(parts).toString('utf8');
  } catch (err) {
    throw new SignatureError('Tanda tangan pembaruan belum bisa diunduh. Periksa koneksi internet lalu coba lagi.', err);
  }
}

module.exports = {
  SIGNATURE_EXTENSION,
  MAX_SIGNATURE_BYTES,
  SignatureError,
  readPublicKey,
  publicKeyText,
  isActive,
  createSignature,
  readSignature,
  measureFile,
  matches,
  stillMatches,
  fetchSignature,
};
