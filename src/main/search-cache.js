// Kunci dan saklar untuk simpanan isi file milik "Cari di Banyak File" (isinya ditulis text-store.js di proses mesin).
//
// Kunci acaknya disimpan terenkripsi lewat safeStorage Electron, jadi catatannya tidak bisa dibuka dari akun Windows atau
// komputer lain. Tanpa enkripsi itu tidak ada yang disimpan. Kunci dan catatannya satu folder: mengosongkan berarti menghapus
// foldernya, dan pencarian yang sedang berjalan tidak bisa lagi menambah apa pun.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { sweep, EXTENSION } = require('./text-store');

const KEY_BYTES = 32;
const TIDY_EVERY_MS = 10 * 60 * 1000;

function createSearchCache({ dir, settings, safeStorage }) {
  const keyFile = path.join(dir, 'kunci.dat');
  let key = null;
  let tidiedAt = 0;
  let last = Promise.resolve();
  /** Satu per satu, supaya pencarian yang baru dimulai tidak mendahului pengosongan yang belum selesai. */
  const inTurn = (task) => {
    const result = last.then(task);
    last = result.catch(() => {});
    return result;
  };
  const isOn = () => settings.get().searchCache !== false;
  const available = () => Promise.resolve(safeStorage.isAsyncEncryptionAvailable()).catch(() => false);

  async function empty() {
    key = null;
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  async function readKey() {
    try {
      const { result } = await safeStorage.decryptStringAsync(await fs.promises.readFile(keyFile));
      return Buffer.from(result, 'base64').length === KEY_BYTES ? result : null;
    } catch {
      return null; // belum ada, atau akun Windows-nya disetel ulang: catatan lamanya tidak bisa dibuka lagi
    }
  }

  async function makeKey() {
    await empty();
    const fresh = crypto.randomBytes(KEY_BYTES).toString('base64');
    const sealed = await safeStorage.encryptStringAsync(fresh);
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(keyFile, sealed);
    return fresh;
  }

  async function sizeOf() {
    let bytes = 0;
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      if (name.endsWith(EXTENSION)) bytes += (await fs.promises.stat(path.join(dir, name)).catch(() => null))?.size || 0;
    }
    return bytes;
  }

  return {
    /** Bekal mesin untuk membuka simpanan, atau null bila dimatikan atau tidak bisa dienkripsi. */
    access: () =>
      inTurn(async () => {
        if (!isOn() || !(await available())) return null;
        if (key && !fs.existsSync(keyFile)) key = null; // foldernya dihapus dari luar
        key ||= (await readKey()) || (await makeKey());
        return { dir, key };
      }).catch(() => null),

    status: async () => ({ on: isOn(), available: await available(), bytes: await sizeOf() }),

    /** Mematikannya sekaligus menghapus yang sudah tersimpan. */
    setOn: (on) =>
      inTurn(async () => {
        settings.set({ searchCache: Boolean(on) });
        if (!on) await empty();
      }),

    clear: () => inTurn(empty),

    /** Buang yang lama tidak dipakai dan yang melewati batas. Dipanggil juga saat aplikasi dibuka, jadi berlaku walau tidak ada pencarian baru. */
    async tidy({ now = false } = {}) {
      if (!now && Date.now() - tidiedAt < TIDY_EVERY_MS) return;
      tidiedAt = Date.now();
      // Yang tersisa dari pengosongan yang gagal, misalnya karena sedang dipakai program lain, dihapus di sini.
      await (isOn() ? sweep(dir) : inTurn(() => isOn() || empty())).catch(() => {});
    },
  };
}

module.exports = { createSearchCache };
