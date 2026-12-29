// ============================================================================
// DRAF ALAT — pekerjaan yang belum disimpan di sebuah alat, supaya bisa dipulihkan bila aplikasinya berhenti mendadak.
// (Perubahan di pembaca punya catatannya sendiri di pdf-session-engine.js.)
//
// Isinya tanda tangan, teks yang mau disensor, dan rancangan pengguna, jadi:
//   - semuanya dienkripsi dengan kunci acak per draf, dan kuncinya dikunci lewat safeStorage (akun Windows ini saja)
//   - bila enkripsi tidak tersedia, tidak ada yang ditulis sama sekali
//   - password dokumen tidak pernah ikut; hanya dicatat bahwa dokumennya memerlukannya
//   - dihapus begitu pekerjaannya disimpan atau dibuang, atau sesudah KEEP_MS
//
// Satu folder untuk setiap draf:
//   kunci       kunci yang sudah dikunci safeStorage
//   catatan     alat, dokumen, dan data alatnya; ditulis ulang setiap kali berubah
//   gambar-<k>  salinan gambar yang dipakai, ditulis sekali saja
//   pemilik     nomor proses yang sedang memakainya, diperbarui berkala
//   dicoba      ada selama draf ini sedang dipulihkan; yang tertinggal berarti aplikasinya berhenti di tengah pemulihan.
//               Yang masih menunggu password belum dihitung: menutup aplikasi saat itu bukan kesalahan drafnya
// ============================================================================
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const core = require('./pdf-core');
const { reportError } = require('./error-report');

const FORMAT = 1; // naikkan bila bentuk catatannya berubah
const KEEP_MS = 14 * 24 * 3600 * 1000;
const BEAT_MS = 60 * 1000;
const IV = 12;
const TAG = 16;
const SOURCE = 'draf alat';
// Tidak di utas utama: ribuan kata hasil pengenalan teks tidak boleh membuat jendelanya tersendat.
const deflate = promisify(zlib.deflateRaw);
const inflate = promisify(zlib.inflateRaw);

const isRunning = (pid) => {
  try {
    process.kill(pid, 0); // sinyal 0 hanya bertanya
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
};
const removeFile = (filePath) => {
  try {
    fs.rmSync(filePath, { force: true });
  } catch (err) {
    reportError(SOURCE, err); // sedang dipegang program lain
  }
};
const nameOf = (value) => {
  if (!/^[\w-]{1,64}$/.test(String(value))) throw new Error('nama draf tidak sah');
  return String(value);
};

/**
 * @param dir folder semua draf
 * @param makeTempDir folder sementara yang dihapus saat aplikasi ditutup, untuk gambar yang harus kembali berupa file
 */
function createDraftStore({ dir, safeStorage, makeTempDir, now = Date.now }) {
  const active = new Map(); // id → { key, pictures, waiting } yang sedang dipakai jendela ini; waiting = isinya belum terpasang di alatnya
  let closed = false; // jendelanya sedang ditutup dan pekerjaannya dibuang
  let beat = null;
  let last = Promise.resolve();
  /** Satu per satu: menyimpan dan menghapus draf yang sama tidak boleh saling mendahului. */
  const inTurn = (task) => {
    const result = last.then(task);
    last = result.catch(() => {});
    return result;
  };
  const at = (id, name = '') => path.join(dir, nameOf(id), name);

  // ---------- Isi file ----------
  function writeSealed(id, key, name, bytes) {
    const iv = crypto.randomBytes(IV);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(`${id}/${name}`));
    const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
    core.writeFileAtomically(at(id, name), Buffer.concat([iv, cipher.getAuthTag(), body]), { flush: false }); // sering ditulis ulang, dan hanya catatan cadangan
  }
  async function readSealed(id, key, name) {
    const bytes = await fs.promises.readFile(at(id, name));
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV)).setAAD(Buffer.from(`${id}/${name}`));
    cipher.setAuthTag(bytes.subarray(IV, IV + TAG));
    return Buffer.concat([cipher.update(bytes.subarray(IV + TAG)), cipher.final()]);
  }
  async function readDraft(id) {
    const { result } = await safeStorage.decryptStringAsync(await fs.promises.readFile(at(id, 'kunci')));
    const key = Buffer.from(result, 'base64');
    const record = JSON.parse((await inflate(await readSealed(id, key, 'catatan'))).toString('utf8'));
    if (record.version !== FORMAT || !record.tool || !record.filePath) throw new Error('bentuk catatannya tidak dikenal');
    return { key, record };
  }

  // ---------- Kepemilikan ----------
  /** Jendela lain yang masih berjalan memakai draf ini. Nomor proses bisa dipakai ulang Windows, jadi waktunya juga dilihat. Disk penuh bisa meninggalkannya kosong. */
  function usedElsewhere(id) {
    try {
      const pid = Number(fs.readFileSync(at(id, 'pemilik'), 'utf8'));
      return pid > 0 && pid !== process.pid && now() - fs.statSync(at(id, 'pemilik')).mtimeMs < 3 * BEAT_MS && isRunning(pid);
    } catch {
      return false;
    }
  }
  /** Tanda yang tidak bisa ditulis (folder hanya-baca, disk penuh) tidak boleh menghalangi drafnya dipulihkan. */
  function mark(id, name, text = '') {
    try {
      fs.writeFileSync(at(id, name), text);
    } catch (err) {
      reportError(SOURCE, err);
    }
  }
  function own(id, entry) {
    active.set(id, entry);
    mark(id, 'pemilik', String(process.pid));
    if (beat) return;
    beat = setInterval(() => {
      const time = new Date(now());
      for (const name of active.keys()) fs.utimes(at(name, 'pemilik'), time, time, () => {});
    }, BEAT_MS);
    beat.unref?.();
  }
  function disown(id) {
    active.delete(id);
    removeFile(path.join(dir, id, 'pemilik'));
    if (active.size) return;
    clearInterval(beat);
    beat = null;
  }
  /** Kuncinya dihapus paling dulu: sisanya tidak terbaca lagi walau foldernya sedang dipegang program lain. */
  function remove(id) {
    removeFile(at(id, 'kunci'));
    try {
      fs.rmSync(at(id), { recursive: true, force: true });
    } catch (err) {
      reportError(SOURCE, err); // dihapus lagi saat daftarnya dibaca
    }
  }

  /** Semua folder draf. Folder induknya yang tidak bisa dibaca tidak boleh menghentikan pembukaan aplikasi. */
  function folders() {
    try {
      return fs.readdirSync(dir).filter((name) => /^[\w-]{1,64}$/.test(name));
    } catch (err) {
      if (err.code !== 'ENOENT') reportError(SOURCE, err);
      return [];
    }
  }

  async function create(id) {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('enkripsi tidak tersedia');
    const key = crypto.randomBytes(32);
    const sealed = await safeStorage.encryptStringAsync(key.toString('base64'));
    core.writeFileAtomically(at(id, 'kunci'), sealed);
    const entry = { key, pictures: {} };
    own(id, entry);
    return entry;
  }

  /** Salin gambar ke dalam draf. Aslinya bisa hanya ada di memori atau di folder sementara. */
  async function keepPicture(id, entry, { key, path: filePath, dataUrl }) {
    const name = nameOf(key);
    const bytes = filePath ? await fs.promises.readFile(filePath) : Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
    writeSealed(id, entry.key, `gambar-${name}`, bytes);
    entry.pictures[name] = filePath ? { file: path.basename(filePath) } : { type: dataUrl.slice('data:'.length, dataUrl.indexOf(',')) };
  }

  /** Keadaan dokumennya sekarang. Drive jaringan yang mati bisa lama sekali menjawab, dan jendelanya menunggu daftar ini. */
  async function stateOf({ filePath, size, mtimeMs }) {
    let timer;
    const slow = new Promise((resolve) => (timer = setTimeout(resolve, 2000, 'away')));
    const look = fs.promises.stat(filePath).then(
      (stat) => (stat.size === size && Math.abs(stat.mtimeMs - mtimeMs) <= 1 ? 'same' : 'changed'),
      () => 'missing'
    );
    try {
      return await Promise.race([look, slow]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    /**
     * Tulis atau perbarui draf.
     * @param pictures gambar yang belum pernah dikirim: [{ key, dataUrl } | { key, path }]
     * @param uses kunci semua gambar yang dipakai `data`
     * @returns {{ ok, missing? }} `missing` = gambar yang tidak bisa disalin
     */
    save: ({ id, tool, mode = null, filePath, size, mtimeMs, needsPassword = false, data, pictures = [], uses = [] }) =>
      inTurn(async () => {
        if (closed) return { ok: false };
        try {
          const entry = active.get(nameOf(id)) || (await create(id));
          entry.waiting = false;
          const missing = [];
          for (const picture of pictures) {
            try {
              await keepPicture(id, entry, picture);
            } catch (err) {
              reportError(SOURCE, err);
              missing.push(picture.key);
            }
          }
          const record = { version: FORMAT, tool, mode, filePath, size, mtimeMs, needsPassword: Boolean(needsPassword), savedAt: new Date(now()).toISOString(), data, pictures: Object.fromEntries(uses.filter((key) => entry.pictures[key]).map((key) => [key, entry.pictures[key]])) };
          writeSealed(id, entry.key, 'catatan', await deflate(JSON.stringify(record), { level: 1 }));
          return { ok: true, ...(missing.length ? { missing } : {}) };
        } catch (err) {
          reportError(SOURCE, err, filePath);
          return { ok: false };
        }
      }),

    /** Draf yang tertinggal, terbaru di depan. Yang rusak dilewati, yang sudah lama dihapus. */
    list: () =>
      inTurn(async () => {
        const items = [];
        for (const id of folders().filter((name) => !active.has(name) && !usedElsewhere(name))) {
          try {
            const age = now() - fs.statSync(at(id)).mtimeMs;
            // Berhenti sebelum catatan pertamanya selesai ditulis, atau penghapusannya dulu tidak tuntas.
            if (!fs.existsSync(at(id, 'kunci')) || !fs.existsSync(at(id, 'catatan')) || age > KEEP_MS) {
              remove(id);
              continue;
            }
            const { record } = await readDraft(id);
            if (now() - Date.parse(record.savedAt) > KEEP_MS) {
              remove(id);
              continue;
            }
            const { tool, filePath, savedAt, needsPassword } = record;
            items.push({ id, tool, filePath, fileName: path.basename(filePath), savedAt, needsPassword, state: stateOf(record), tried: fs.existsSync(at(id, 'dicoba')) });
          } catch (err) {
            reportError(SOURCE, err);
          }
        }
        for (const item of items) item.state = await item.state; // ditanyakan bersamaan
        return { ok: true, items: items.sort((a, b) => b.savedAt.localeCompare(a.savedAt)) };
      }),

    /**
     * Baca draf untuk dipulihkan. Sejak saat ini draf itu milik jendela ini, dan ditandai "dicoba" sampai settled() atau release().
     * @returns {{ ok, tool, mode, filePath, needsPassword, state, data, pictures: { [key]: { dataUrl } | { path } } }}
     */
    open: (id) =>
      inTurn(async () => {
        try {
          if (active.has(nameOf(id)) || usedElsewhere(id)) return { ok: false, error: 'Catatan ini sedang dipakai di jendela lain.' };
          const { key, record } = await readDraft(id);
          if (!record.needsPassword) mark(id, 'dicoba');
          const entry = { key, pictures: {}, waiting: true };
          own(id, entry);
          const pictures = {};
          let folder = null;
          for (const [name, about] of Object.entries(record.pictures)) {
            try {
              const bytes = await readSealed(id, key, `gambar-${nameOf(name)}`);
              if (about.file) {
                folder ||= makeTempDir('draf');
                const filePath = path.join(folder, `${name}${path.extname(about.file)}`);
                await fs.promises.writeFile(filePath, bytes);
                pictures[name] = { path: filePath };
              } else pictures[name] = { dataUrl: `data:${about.type},${bytes.toString('base64')}` };
              entry.pictures[name] = about;
            } catch (err) {
              reportError(SOURCE, err); // alatnya menyebut bagian mana yang tidak bisa dipulihkan
            }
          }
          const { tool, mode, filePath, needsPassword, data } = record;
          return { ok: true, tool, mode, filePath, needsPassword, state: await stateOf(record), data, pictures };
        } catch (err) {
          reportError(SOURCE, err);
          return { ok: false, error: 'Catatan pemulihannya tidak bisa dibaca.' };
        }
      }),

    /** Dokumennya sudah terbuka, dan isi drafnya dipasang sekarang. */
    trying: (id) =>
      inTurn(() => {
        if (!active.has(id)) return;
        active.get(id).waiting = false;
        mark(id, 'dicoba');
      }),

    /** Pemulihannya berhasil dan alatnya tetap hidup. */
    settled: (id) => inTurn(() => removeFile(at(id, 'dicoba'))),

    /** Lepaskan tanpa menghapus, supaya ditawarkan lagi: satu draf, atau semuanya bila halaman jendelanya diganti. */
    release: (id = null) =>
      inTurn(() => {
        if (id) removeFile(at(id, 'dicoba'));
        else closed = false;
        for (const name of id ? [id] : [...active.keys()]) disown(name);
      }),

    discard: (id) =>
      inTurn(() => {
        disown(nameOf(id));
        remove(id);
      }),

    /** Pengguna menutup aplikasi tanpa menyimpan. Draf yang belum dipulihkan, atau masih menunggu password-nya, tetap ada. */
    discardActive() {
      closed = true;
      return inTurn(() => {
        for (const [id, { waiting }] of [...active]) {
          disown(id);
          if (waiting) removeFile(at(id, 'dicoba'));
          else remove(id);
        }
      });
    },

    /** Selesai begitu semua yang sudah diminta sampai sekarang selesai dikerjakan. */
    idle: () => inTurn(() => {}),
  };
}

module.exports = { createDraftStore, KEEP_MS };
