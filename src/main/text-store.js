// ============================================================================
// SIMPANAN ISI FILE — teks PDF yang sudah pernah dibaca "Cari di Banyak File", supaya pencarian berikutnya di arsip
// yang sama hanya membaca file yang baru atau berubah.
//
// Isinya teks dokumen, jadi setiap catatan dienkripsi (AES-256-GCM) dengan kunci yang dijaga akun Windows; kunci dan
// foldernya diatur search-cache.js di proses utama. Nama filenya pun disamarkan. Catatan yang rusak, tidak cocok, atau
// tidak bisa dibuka dianggap tidak ada: PDF-nya dibaca lagi seperti biasa.
//
// Foldernya tidak pernah dibuat di sini. Begitu pengguna mengosongkannya, foldernya hilang dan pencarian yang masih
// berjalan berhenti menyimpan.
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const VERSION = 1; // naikkan bila isi catatan atau cara membaca teksnya berubah
const EXTENSION = '.isi';
const MAX_BYTES = 300 * 1024 * 1024;
const KEEP_MS = 30 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Buang catatan yang lama tidak dipakai, lalu yang paling lama bila jumlahnya masih melewati batas. */
async function sweep(dir, { maxBytes = MAX_BYTES, keepMs = KEEP_MS } = {}) {
  const entries = [];
  const remove = (name) => fs.promises.rm(path.join(dir, name), { force: true }).catch(() => {});
  for (const name of await fs.promises.readdir(dir).catch(() => [])) {
    const stat = name.endsWith(EXTENSION) && (await fs.promises.stat(path.join(dir, name)).catch(() => null));
    if (!stat) continue;
    if (Date.now() - stat.mtimeMs > keepMs) await remove(name);
    else entries.push({ name, size: stat.size, usedAt: stat.mtimeMs });
  }
  let bytes = entries.reduce((sum, { size }) => sum + size, 0);
  for (const { name, size } of entries.sort((a, b) => a.usedAt - b.usedAt)) {
    if (bytes <= maxBytes) break;
    await remove(name);
    bytes -= size;
  }
}

/**
 * @param dir  folder yang sudah ada
 * @param key  32 byte dalam base64
 */
function openTextStore({ dir, key, maxBytes = MAX_BYTES }) {
  const secret = Buffer.from(key, 'base64');
  let usedBytes = 0; // catatan yang terpakai atau ditulis pencarian ini
  let closed = false; // foldernya hilang atau disknya penuh

  const nameOf = (filePath) => `${crypto.createHmac('sha256', secret).update(path.resolve(filePath).toLowerCase()).digest('hex').slice(0, 40)}${EXTENSION}`;
  const extra = (name) => Buffer.from(`${VERSION}|${name}`);

  function seal(name, value) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv).setAAD(extra(name));
    const packed = zlib.deflateRawSync(JSON.stringify(value), { level: 1 }); // teks biasa mengecil menjadi sekitar sepertiganya
    return Buffer.concat([iv, cipher.update(packed), cipher.final(), cipher.getAuthTag()]);
  }

  function unseal(name, bytes) {
    const decipher = crypto.createDecipheriv('aes-256-gcm', secret, bytes.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES }).setAAD(extra(name));
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    const packed = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
    return JSON.parse(zlib.inflateRawSync(packed).toString('utf8'));
  }

  return {
    /** Besar catatan yang terpakai atau ditulis sejak dibuka. */
    usedBytes: () => usedBytes,

    /** Ada catatannya, walau mungkin sudah tidak cocok. */
    has: (filePath) => fs.existsSync(path.join(dir, nameOf(filePath))),

    /** Isi yang disimpan untuk file ini, atau null. `stat` = ukuran dan waktu ubahnya sekarang; yang sudah tidak cocok dibuang. */
    get(filePath, { size, mtimeMs }) {
      const name = nameOf(filePath);
      const full = path.join(dir, name);
      let bytes;
      try {
        bytes = fs.readFileSync(full);
      } catch {
        return null;
      }
      try {
        const { file, content } = unseal(name, bytes);
        if (file.size === size && file.mtimeMs === mtimeMs) {
          usedBytes += bytes.length;
          if (Date.now() - fs.statSync(full).mtimeMs > DAY_MS) fs.utimesSync(full, new Date(), new Date()); // tanda masih dipakai
          return content;
        }
      } catch {
        // rusak, atau ditulis dengan kunci lain
      }
      try {
        fs.rmSync(full, { force: true });
      } catch {
        // dibuang nanti oleh sweep()
      }
      return null;
    },

    /** Arsip yang lebih besar dari batasnya disimpan sebagian: yang sudah tersimpan tidak diganti yang berikutnya terus-menerus. */
    put(filePath, { size, mtimeMs }, content) {
      if (closed) return;
      try {
        const name = nameOf(filePath);
        const bytes = seal(name, { file: { size, mtimeMs }, content });
        if (usedBytes + bytes.length > maxBytes) return;
        fs.writeFileSync(path.join(dir, name), bytes); // yang terputus di tengah jalan ketahuan saat dibuka
        usedBytes += bytes.length;
      } catch (err) {
        closed = err.code === 'ENOENT' || err.code === 'ENOSPC'; // selain itu hanya catatan ini yang tidak bisa ditulis
      }
    },
  };
}

module.exports = { openTextStore, sweep, EXTENSION, MAX_BYTES };
