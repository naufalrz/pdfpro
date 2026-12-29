// ============================================================================
// CATATAN OCR — halaman yang sudah dikenali, supaya pekerjaan yang dihentikan bisa dilanjutkan.
//
// Isinya teks dokumen pengguna, jadi:
//   - hanya ditulis di folder data aplikasi (PDFPRO_OCR_DIR), tidak pernah di sebelah filenya; tanpa folder itu tidak ada catatan
//   - dienkripsi dengan kunci dari isi dan password dokumennya, jadi tidak terbaca tanpa dokumen itu
//   - dihapus begitu hasilnya tersimpan, atau sesudah MAX_AGE_MS
// Nama foldernya berasal dari isi dokumen, pilihan pengenalan, dan versi aplikasi. Bila salah satunya berbeda, catatannya
// tidak ketemu, jadi hasil dari dokumen atau pilihan lain tidak mungkin terpakai.
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { deflateRawSync, inflateRawSync } = require('node:zlib');
const core = require('./pdf-core');

const FORMAT = 1; // naikkan bila bentuk hasil pengenalan di pdf-ocr-engine.js berubah
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const IV = 12;
const TAG = 16;

const folder = () => process.env.PDFPRO_OCR_DIR || null;
const versions = () => [FORMAT, require('../../package.json').version]; // pengenal teksnya dibungkus bersama aplikasi, jadi versinya ikut terwakili

async function digestOf(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 })) hash.update(chunk);
  return hash.digest();
}

/** Penanda isi file saat dibuka, untuk melihat apakah catatannya memang milik isi yang dikerjakan. */
function stampOf(filePath) {
  try {
    const { size, mtimeMs } = fs.statSync(filePath);
    return `${size}|${mtimeMs}`;
  } catch {
    return '';
  }
}

function remove(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // sedang dipakai: ikut terhapus oleh pembersihan berikutnya
  }
}

/** Hapus catatan yang sudah lama tidak ditambah. */
function sweepCheckpoints(root = folder(), now = Date.now()) {
  let names = [];
  try {
    names = root ? fs.readdirSync(root) : [];
  } catch {
    return; // foldernya belum ada
  }
  for (const name of names) {
    const dir = path.join(root, name);
    try {
      if (now - fs.statSync(dir).mtimeMs > MAX_AGE_MS) remove(dir);
    } catch {
      // keburu dihapus proses lain
    }
  }
}

/**
 * Catatan untuk satu dokumen dan satu pilihan pengenalan.
 * @param stamp stampOf() saat dokumennya dibuka; bila sejak itu filenya diganti, tidak ada catatan
 * @param settings semua yang memengaruhi hasil pengenalan sebuah halaman
 * @returns {Promise<null | { load(pageIndex), save(pageIndex, result), clear() }>} null bila catatan tidak bisa dipakai
 */
async function openCheckpoint({ filePath, password = '', stamp, settings }) {
  const root = folder();
  if (!root) return null;
  let key;
  let dir;
  try {
    sweepCheckpoints(root);
    const digest = await digestOf(filePath);
    if (!stamp || stampOf(filePath) !== stamp) return null;
    key = crypto.scryptSync(String(password), digest, 32);
    const id = crypto.createHmac('sha256', key).update(JSON.stringify([versions(), settings])).digest('hex').slice(0, 40);
    dir = path.join(root, id);
  } catch {
    return null; // tanpa catatan pengenalannya tetap bisa berjalan
  }
  const fileOf = (pageIndex) => path.join(dir, `${pageIndex + 1}.bin`);
  const bind = (cipher, pageIndex) => cipher.setAAD(Buffer.from(`${path.basename(dir)}/${pageIndex}`));

  return {
    /** Hasil sebuah halaman, atau null bila belum ada atau catatannya rusak. */
    load(pageIndex) {
      try {
        const bytes = fs.readFileSync(fileOf(pageIndex));
        const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV));
        bind(cipher, pageIndex).setAuthTag(bytes.subarray(IV, IV + TAG));
        return JSON.parse(inflateRawSync(Buffer.concat([cipher.update(bytes.subarray(IV + TAG)), cipher.final()])).toString('utf8'));
      } catch {
        return null;
      }
    },
    save(pageIndex, result) {
      try {
        const iv = crypto.randomBytes(IV);
        const cipher = bind(crypto.createCipheriv('aes-256-gcm', key, iv), pageIndex);
        const body = Buffer.concat([cipher.update(deflateRawSync(JSON.stringify(result))), cipher.final()]);
        core.writeFileAtomically(fileOf(pageIndex), Buffer.concat([iv, cipher.getAuthTag(), body]), { flush: false });
      } catch {
        // disk penuh, misalnya: pengenalannya diteruskan tanpa catatan halaman ini
      }
    },
    clear: () => remove(dir),
  };
}

module.exports = { openCheckpoint, sweepCheckpoints, stampOf };
