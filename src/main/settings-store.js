// Pengaturan aplikasi & daftar file terakhir, disimpan sebagai JSON di folder userData.
const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  authorName: '',
  reopenTabs: true,
  openTabs: [],
  recent: [],
  window: null,
};
const MAX_RECENT = 40;

/** Tulis lewat file sementara supaya file lama tidak rusak bila aplikasi berhenti di tengah jalan. */
function writeWhole(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(`${filePath}.tmp`, content);
  fs.renameSync(`${filePath}.tmp`, filePath);
}

/**
 * Data pribadi (gambar tanda tangan) yang dienkripsi dengan kunci akun Windows lewat safeStorage Electron:
 * file-nya tidak bisa dibuka di akun atau komputer lain.
 */
function createVault(filePath, safeStorage) {
  return {
    read() {
      try {
        return JSON.parse(safeStorage.decryptString(fs.readFileSync(filePath)));
      } catch {
        return [];
      }
    },
    write(items) {
      try {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('enkripsi tidak tersedia');
        writeWhole(filePath, safeStorage.encryptString(JSON.stringify(items)));
        return { ok: true };
      } catch {
        return { ok: false, error: 'Tanda tangan tidak bisa disimpan di komputer ini. Tetap bisa dipakai selama aplikasi terbuka.' };
      }
    },
  };
}

function createSettingsStore(filePath) {
  let data = { ...DEFAULTS };
  try {
    data = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch {
    // belum ada atau rusak: mulai dari bawaan
  }
  for (const key of ['recent', 'openTabs']) data[key] = Array.isArray(data[key]) ? data[key].filter((item) => typeof item?.path === 'string') : [];
  let timer = null;

  const flush = () => {
    clearTimeout(timer);
    timer = null;
    try {
      writeWhole(filePath, JSON.stringify(data, null, 2));
    } catch {
      // pengaturan gagal ditulis tidak boleh menghentikan aplikasi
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
    listRecent() {
      return data.recent.map((r) => {
        let exists = false;
        let size = r.size || 0;
        try {
          size = fs.statSync(r.path).size;
          exists = true;
        } catch {
          exists = false;
        }
        return { ...r, fileName: path.basename(r.path), folder: path.dirname(r.path), exists, size };
      });
    },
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
