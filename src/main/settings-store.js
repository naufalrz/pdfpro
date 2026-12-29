// Pengaturan aplikasi & daftar file terakhir, disimpan sebagai JSON di folder userData.
const fs = require('node:fs');
const path = require('node:path');
const { writeFlushed, reportError } = require('./pdf-core');

const DEFAULTS = {
  authorName: '',
  reopenTabs: true,
  openTabs: [],
  recent: [],
  window: null,
};
const MAX_RECENT = 40;

/** Tulis lewat file sementara yang sudah pasti sampai di disk, supaya file lama tidak rusak bila aplikasi atau listriknya mati di tengah jalan. */
function writeWhole(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeFlushed(`${filePath}.tmp`, content);
  fs.renameSync(`${filePath}.tmp`, filePath);
}

/**
 * Data pribadi (gambar tanda tangan) yang dienkripsi dengan kunci akun Windows lewat safeStorage Electron:
 * file-nya tidak bisa dibuka di akun atau komputer lain.
 *
 * File yang ada tetapi tidak terbaca (akun Windows disetel ulang, folder data disalin dari komputer lain) tidak pernah
 * ditimpa begitu saja: salinannya disimpan di sebelahnya dan namanya dikembalikan sebagai `kept`.
 */
function createVault(filePath, safeStorage) {
  let readable = null; // hasil pembacaan terakhir yang diserahkan ke jendela; null = belum pernah dibaca
  let last = Promise.resolve();
  /** Satu per satu, supaya dua simpanan yang berdekatan tidak saling mendahului. */
  const inTurn = (task) => {
    const result = last.then(task);
    last = result.catch(() => {});
    return result;
  };

  async function load() {
    readable = true;
    try {
      const { result } = await safeStorage.decryptStringAsync(fs.readFileSync(filePath));
      const items = JSON.parse(result);
      if (!Array.isArray(items)) throw new Error('isinya bukan daftar');
      return { ok: true, items };
    } catch (err) {
      if (err.code === 'ENOENT') return { ok: true, items: [] };
      readable = false;
      reportError('tanda tangan tersimpan', err);
      return { ok: false, items: [], error: 'Tanda tangan yang tersimpan tidak bisa dibuka, misalnya karena akun Windows-nya disetel ulang. Filenya tidak dihapus. Untuk sekarang, buat tanda tangannya lagi.' };
    }
  }

  function setAside() {
    const { dir, name, ext } = path.parse(filePath);
    const copy = path.join(dir, `${name} (tidak terbaca ${new Date().toISOString().slice(0, 19).replace(/:/g, '.')})${ext}`);
    fs.copyFileSync(filePath, copy, fs.constants.COPYFILE_EXCL);
    return copy;
  }

  return {
    read: () => inTurn(load),
    write: (items) =>
      inTurn(async () => {
        try {
          if (readable === null) await load();
          if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('enkripsi tidak tersedia');
          const sealed = await safeStorage.encryptStringAsync(JSON.stringify(items));
          const kept = readable ? null : setAside();
          writeWhole(filePath, sealed);
          readable = true;
          return { ok: true, ...(kept ? { kept } : {}) };
        } catch (err) {
          reportError('tanda tangan tersimpan', err);
          return { ok: false, error: 'Tanda tangan tidak bisa disimpan di komputer ini. Tetap bisa dipakai selama aplikasi terbuka.' };
        }
      }),
  };
}

function createSettingsStore(filePath) {
  let data = { ...DEFAULTS };
  try {
    data = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (err) {
    if (err.code !== 'ENOENT') reportError('pengaturan', err); // rusak: mulai dari bawaan
  }
  for (const key of ['recent', 'openTabs']) data[key] = Array.isArray(data[key]) ? data[key].filter((item) => typeof item?.path === 'string') : [];
  let timer = null;

  const flush = () => {
    clearTimeout(timer);
    timer = null;
    try {
      writeWhole(filePath, JSON.stringify(data, null, 2));
    } catch (err) {
      reportError('pengaturan', err); // gagal menulisnya tidak boleh menghentikan aplikasi
    }
  };
  const save = () => {
    if (!timer) timer = setTimeout(flush, 400);
  };
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

  return {
    get: () => data,
    set(patch) {
      for (const [key, value] of Object.entries(patch || {})) {
        if (key !== 'recent') data[key] = value;
      }
      save();
      return data;
    },
    /** Tanpa melihat disk; ada atau tidaknya file diperiksa disk-check.js. */
    listRecent: () => data.recent.map((r) => ({ ...r, fileName: path.basename(r.path), folder: path.dirname(r.path), size: r.size || 0 })),
    addRecent(filePathToAdd, extra = {}) {
      if (!filePathToAdd) return;
      const old = data.recent.find((r) => same(r.path, filePathToAdd));
      const entry = { pinned: false, ...old, ...extra, path: path.resolve(filePathToAdd), openedAt: new Date().toISOString() };
      const rest = data.recent.filter((r) => !same(r.path, filePathToAdd));
      data.recent = [entry, ...rest];
      const unpinned = data.recent.filter((r) => !r.pinned).slice(0, MAX_RECENT);
      data.recent = data.recent.filter((r) => r.pinned || unpinned.includes(r));
      save();
    },
    updateRecent(filePathToUpdate, patch) {
      const item = data.recent.find((r) => same(r.path, filePathToUpdate));
      if (item) {
        Object.assign(item, patch);
        save();
      }
    },
    removeRecent(filePathToRemove) {
      data.recent = filePathToRemove ? data.recent.filter((r) => !same(r.path, filePathToRemove)) : data.recent.filter((r) => r.pinned);
      save();
    },
    flush,
  };
}

module.exports = { createSettingsStore, createVault };
