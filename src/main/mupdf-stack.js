// ============================================================================
// TUMPUKAN MUPDF — galat dari MuPDF tidak boleh memakan memorinya.
//
// MuPDF berjalan di WebAssembly dengan tumpukan 64 KB. Galatnya dilempar lewat fungsi JavaScript, dan penunjuk tumpukannya
// tidak pernah dikembalikan: sesudah sekitar 570 galat dalam satu proses, tumpukan itu habis, data lain tertimpa, dan dokumen
// yang sehat terbaca kosong atau dianggap rusak. Modulnya tidak memberi akses ke penunjuk itu, jadi aksesnya ditambahkan
// ke salinan modul di memori (file di node_modules tidak disentuh), lalu penunjuknya dikembalikan setiap kali galat lewat.
//
// Yang tersisa hanya galat WebAssembly sendiri (alamat di luar memori, dan sejenisnya). Sesudah itu isi memori MuPDF tidak
// bisa dipercaya lagi, dan prosesnya perlu diganti: lihat isWorn().
// ============================================================================
const EXPORT_NAME = '__stack_pointer';
const GLOBALS = 6;
const EXPORTS = 7;
const I32 = 0x7f;
const MAX_ERRORS = 200; // dipakai hanya bila penunjuknya tidak terjangkau: jauh di bawah batas 570 tadi

const health = { pointer: null, top: 0, errors: 0, memory: null };

/** Angka LEB128, satu-satunya bentuk angka di dalam file .wasm. */
function varint(value) {
  const out = [];
  let rest = value;
  do {
    out.push((rest & 127) | (rest > 127 ? 128 : 0));
    rest >>>= 7;
  } while (rest);
  return Buffer.from(out);
}

/** Salinan modul yang juga mengekspor penunjuk tumpukannya; null bila susunannya tidak seperti yang dikenal. */
function withStackPointer(bytes) {
  let at = 8; // sesudah tanda pengenal dan versi
  const read = () => {
    let value = 0;
    let shift = 0;
    let byte;
    do {
      byte = bytes[at++];
      value |= (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    return value >>> 0;
  };
  let known = false;
  while (at < bytes.length) {
    const start = at;
    const id = bytes[at++];
    const size = read();
    const end = at + size;
    // Penunjuk tumpukan adalah satu-satunya variabel global yang dibuat Emscripten. Bila ada yang lain, tidak ditebak-tebak.
    if (id === GLOBALS) known = read() === 1 && bytes[at] === I32 && bytes[at + 1] === 1;
    if (id === EXPORTS) {
      if (!known) return null;
      const count = read();
      const entry = Buffer.from([EXPORT_NAME.length, ...Buffer.from(EXPORT_NAME), 3, 0]); // 3 = jenis global, 0 = nomor urutnya
      const body = Buffer.concat([varint(count + 1), bytes.subarray(at, end), entry]);
      return Buffer.concat([bytes.subarray(0, start), Buffer.from([EXPORTS]), varint(body.length), body, bytes.subarray(end)]);
    }
    at = end;
  }
  return null;
}

/**
 * Pasang penjaga tumpukan pada modul yang akan dimuat pengikat mupdf.
 * @param {object} module objek yang dipakai mupdf sebagai tempat memuat modulnya
 * @param {Buffer} bytes isi mupdf-wasm.wasm
 * @param {(err) => any} translate dipanggil dengan setiap galat yang lewat; hasilnya yang dilempar
 */
async function guardStack(module, bytes, translate = (err) => err) {
  const compiled = await WebAssembly.compile(withStackPointer(bytes) || bytes);
  module.instantiateWasm = (imports, done) => {
    // Nilai penunjuk saat JavaScript terakhir kali masuk ke MuPDF: MuPDF bisa memanggil JavaScript yang memanggil MuPDF lagi.
    let entered = 0;
    const guarded = (call) =>
      function fromMuPDF(...args) {
        const outer = entered;
        if (health.pointer) entered = health.pointer.value;
        try {
          return call(...args);
        } catch (err) {
          health.errors++;
          if (health.pointer) health.pointer.value = outer;
          throw translate(err);
        } finally {
          entered = outer;
        }
      };
    for (const set of Object.values(imports)) for (const [key, value] of Object.entries(set)) if (typeof value === 'function') set[key] = guarded(value);
    const instance = new WebAssembly.Instance(compiled, imports);
    health.pointer = instance.exports[EXPORT_NAME] || null;
    health.top = entered = health.pointer?.value ?? 0;
    health.memory = Object.values(instance.exports).find((value) => value instanceof WebAssembly.Memory) || null;
    done(instance, compiled);
    return {};
  };
}

/**
 * True bila proses ini tidak boleh dipakai lagi untuk membaca dokumen. Hanya berarti di luar panggilan MuPDF, saat penunjuknya
 * harus kembali di atas; bila tidak, ada galat WebAssembly yang memutus MuPDF di tengah jalan.
 */
const isWorn = () => (health.pointer ? health.pointer.value !== health.top : health.errors >= MAX_ERRORS);

/** Memori yang sudah diambil MuPDF, dalam byte. Tidak pernah mengecil lagi selama prosesnya hidup. */
const memoryUsed = () => health.memory?.buffer.byteLength ?? 0;

module.exports = { guardStack, isWorn, memoryUsed, withStackPointer, health };
