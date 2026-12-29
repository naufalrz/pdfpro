// ============================================================================
// Folder awal dialog file.
//
// Sejak Electron 43 Windows tidak lagi mengingatnya sendiri: dialog tanpa folder awal selalu dibuka di Unduhan. Folder
// terakhir diingat terpisah untuk membuka dokumen, menyimpan hasil, dan mengambil gambar atau sertifikat.
// ============================================================================
const fs = require('node:fs');

const LIMIT = 2000;
const SIDE_FILES = new Set(['png', 'jpg', 'jpeg', 'bmp', 'gif', 'webp', 'heic', 'heif', 'tif', 'tiff', 'p12', 'pfx', 'crt', 'cer', 'pem', 'p7b']);

/** 'side' bila dialognya hanya untuk gambar atau sertifikat, selain itu 'open'. */
const openKind = (filters = []) => (filters.length && filters.every((f) => f.extensions?.every((ext) => SIDE_FILES.has(ext))) ? 'side' : 'open');

/**
 * @param settings  createSettingsStore()
 * @param fallback  () => folder bila belum ada yang diingat
 */
function createDialogFolders({ settings, fallback, stat = fs.promises.stat, limit = LIMIT }) {
  const asking = new Map(); // folder → jawaban yang masih ditunggu; drive jaringan yang mati bisa baru menjawab setengah menit kemudian

  /** Folder itu ada dan menjawab cukup cepat. Dialog Windows sendiri akan macet bila diberi folder jaringan yang mati. */
  function reachable(folder) {
    if (!asking.has(folder)) {
      const answer = stat(folder).then((st) => st.isDirectory(), () => false);
      asking.set(folder, answer);
      answer.then(() => asking.delete(folder));
    }
    let timer = null;
    const late = new Promise((resolve) => (timer = setTimeout(resolve, limit, false)));
    return Promise.race([asking.get(folder), late]).finally(() => clearTimeout(timer));
  }

  /** Folder Dokumen yang dipindah ke server kantor tidak bisa ditanyakan selama servernya tidak terjangkau; dialognya tetap harus terbuka. */
  function spare() {
    try {
      return fallback();
    } catch {
      return null;
    }
  }

  return {
    /** Folder untuk memulai: yang diminta pemanggil, yang terakhir dipakai, lalu cadangannya. undefined = serahkan ke Windows. */
    async start(kind, wanted) {
      const folders = [wanted, settings.get().folders?.[kind], spare()].filter((folder) => folder && typeof folder === 'string');
      const answers = folders.map(reachable); // bersamaan, supaya dua folder yang mati tidak menggandakan waktu tunggunya
      for (const [i, answer] of answers.entries()) if (await answer) return folders[i];
      return undefined;
    },
    remember(kind, folder) {
      settings.set({ folders: { ...settings.get().folders, [kind]: folder } });
    },
  };
}

module.exports = { createDialogFolders, openKind };