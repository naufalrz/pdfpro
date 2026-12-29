// ============================================================================
// Memeriksa file tanpa pernah menahan jendela.
//
// Folder jaringan yang mati baru menjawab setengah menit kemudian. Bila ditanya langsung, seluruh aplikasi ikut diam; bila
// ditanya serentak untuk puluhan file, keempat utas baca-tulis proses utama habis dan file di komputer sendiri ikut tertahan.
// Karena itu tempatnya (drive atau folder berbagi) ditanya dulu, satu pertanyaan untuk semua file di sana, dan yang tidak
// menjawab tepat waktu disebut `away`: sedang tidak terjangkau, belum tentu hilang.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');

const QUICK_MS = 400; // untuk daftar: pengguna tidak sedang menunggu file tertentu
const PATIENT_MS = 5000; // untuk file yang diminta pengguna; drive yang tertidur perlu beberapa detik
const FRESH_MS = 5000; // selama ini jawaban sebuah tempat masih dipercaya
const MAX_SILENT_SHARES = 2;
const LATE = Symbol('belum menjawab');
const AWAY = Object.freeze({ ok: false, away: true, error: 'Lokasinya sedang tidak terjangkau. Periksa jaringan atau drive-nya, lalu coba lagi.' });
const MISSING = Object.freeze({ ok: false, error: 'File tidak ditemukan.' });

/** Sesudah batasnya lewat, jawaban yang sudah tiba selagi prosesnya sendiri sibuk masih diambil dulu; karena itu lewat setImmediate. */
function within(promise, ms) {
  let timer = null;
  const late = new Promise((resolve) => (timer = setTimeout(() => setImmediate(resolve, LATE), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

function createDiskCheck({ stat = fs.promises.stat } = {}) {
  const places = new Map(); // drive atau folder berbagi → { up: janji ada atau tidak, waiting, at }
  const stuck = new Map(); // file yang belum menjawab sesudah batasnya → janji jawabannya; masing-masing menahan satu utas

  function watch(root, up) {
    const place = { up, waiting: true, at: 0 };
    places.set(root, place);
    up.then(() => Object.assign(place, { waiting: false, at: Date.now() }));
    return up;
  }

  // Yang menolak aksesnya tetap ada; foldernya di dalam mungkin boleh dibuka.
  const ask = (root) => stat(root).then(() => true, (err) => err?.code === 'EPERM' || err?.code === 'EACCES');

  function isUp(root) {
    const known = places.get(root);
    if (known && (known.waiting || Date.now() - known.at < FRESH_MS)) return known.up;
    const silent = [...places].filter(([name, place]) => place.waiting && name.startsWith('\\\\')).map(([, place]) => place.up);
    if (root.startsWith('\\\\') && silent.length >= MAX_SILENT_SHARES) return Promise.race(silent).then(() => isUp(root));
    return watch(root, ask(root));
  }

  /** @returns {Promise<{ ok:true, size:number, mtimeMs:number, isDirectory:boolean } | { ok:false, away?:true, error:string }>} */
  async function check(filePath, ms = PATIENT_MS) {
    if (!filePath) return { ...MISSING };
    const full = path.resolve(String(filePath));
    const root = path.parse(full).root.toLowerCase();
    const end = Date.now() + ms;
    if ((await within(isUp(root), ms)) !== true) return { ...AWAY };
    const answer =
      stuck.get(full) ||
      stat(full).then(
        (st) => ({ ok: true, size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() }),
        () => ({ ...MISSING })
      );
    const result = await within(answer, Math.max(50, end - Date.now()));
    if (result !== LATE) return result;
    if (!stuck.has(full)) {
      stuck.set(full, answer);
      answer.then(() => stuck.delete(full));
    }
    // Tempatnya mungkin baru saja mati, mungkin juga hanya file ini yang macet (tautan ke server mati). Drive-nya ditanya lagi saat itu
    // juga, supaya file lain di sana tetap bisa dibuka; bila sudah ada yang macet, jawaban ini ditunggu dulu supaya utasnya tidak habis.
    if (!places.get(root)?.waiting) watch(root, stuck.size > 1 ? answer.then(() => ask(root)) : ask(root));
    return { ...AWAY };
  }

  return {
    check,
    /** Lengkapi daftar file terakhir dengan keadaannya sekarang. */
    checkAll: (items) =>
      Promise.all(
        items.map(async (item) => {
          const { ok, away = false, size = item.size } = await check(item.path, QUICK_MS);
          return { ...item, exists: ok, away, size };
        })
      ),
  };
}

module.exports = { createDiskCheck, QUICK_MS, PATIENT_MS };
