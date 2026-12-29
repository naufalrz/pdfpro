// ============================================================================
// TEKS DOKUMEN TERBUKA — teks halaman yang sudah pernah dibaca, supaya pencarian berikutnya langsung menjawab.
//
// Teksnya kecil, jadi disimpan untuk semua halaman, sekali apa adanya dan sekali tanpa aksen. Letak hurufnya sepuluh kali
// lebih besar dan hanya diperlukan untuk halaman yang tampil atau berisi temuan, jadi jumlahnya dibatasi.
// ============================================================================
const { foldAccents } = require('./pdf-text-layer');

/** Isi halaman, dan tulisan di atasnya: isian formulir, kotak teks, dan stempel. */
const KINDS = ['content', 'overlay'];
/** Batas letak huruf per dokumen: 300 halaman yang penuh tulisan, atau lebih banyak halaman biasa. */
const MAX_POSITION_BYTES = 12e6;
/** Tanda untuk letak huruf yang diminta karena halamannya tampil, bukan oleh sebuah pencarian. */
const SHOWN = -1;

/**
 * Setiap `read` di bawah adalah fungsi (kind, pageIndex) yang membaca halamannya lewat pdf-text-layer; dipanggil hanya bila
 * halaman itu belum tersimpan.
 */
function createPageText({ maxPositionBytes = MAX_POSITION_BYTES } = {}) {
  let pages = []; // pages[i] = { content, overlay }, masing-masing { text, plain }
  const positions = new Map(); // catatan di `pages` → { layer, size, run }, yang terakhir dipakai paling belakang
  let spare = []; // catatan yang letaknya disimpan hanya karena masih ada tempat; belum pernah diperlukan
  let latest = {}; // halaman yang terakhir dibaca: letaknya biasanya langsung diperlukan
  let bytes = 0;

  const release = (entry) => {
    bytes -= positions.get(entry)?.size || 0;
    positions.delete(entry);
  };

  const sizeOf = ({ edges, words }) => edges.byteLength + words.byteLength;

  /**
   * Beri tempat untuk letak huruf berukuran `size`; false bila tidak ada yang pantas mengalah. Yang dipakai pencarian ini atau
   * pencarian sebelumnya tidak dilepas: kata yang ada di setiap halaman akan mengusir semuanya bergantian, sehingga tidak satu
   * pun masih tersimpan saat pencarian berikutnya sampai di sana.
   */
  function makeRoom(size, run) {
    while (bytes + size > maxPositionBytes && spare.length) {
      const entry = spare.pop();
      if (positions.get(entry)?.run === 0) release(entry);
    }
    for (const [oldest, held] of positions) {
      if (bytes + size <= maxPositionBytes) break;
      if (run !== SHOWN && held.run >= run - 1) return false;
      release(oldest);
    }
    return bytes + size <= maxPositionBytes;
  }

  function keep(entry, layer, run) {
    release(entry);
    const size = sizeOf(layer);
    if (!makeRoom(size, run)) return;
    positions.set(entry, { layer, size, run });
    bytes += size;
  }

  /** @returns {{ text:string, plain:string }} */
  function textOf(kind, pageIndex, read) {
    const page = (pages[pageIndex] ||= {});
    if (!page[kind]) {
      const layer = read(kind, pageIndex);
      page[kind] = { text: layer.text, plain: foldAccents(layer.text) };
      latest = { entry: page[kind], layer };
      if (bytes + sizeOf(layer) <= maxPositionBytes) {
        keep(page[kind], layer, 0);
        spare.push(page[kind]);
      }
    }
    return page[kind];
  }

  /** Teks beserta letak hurufnya, lihat readTextLayer(). `run` = nomor pencarian yang memakainya, mulai dari 1. */
  function layerOf(kind, pageIndex, read, run = SHOWN) {
    const entry = textOf(kind, pageIndex, read);
    const layer = positions.get(entry)?.layer || (latest.entry === entry ? latest.layer : read(kind, pageIndex));
    keep(entry, layer, run);
    return layer;
  }

  /** Lepas rujukan ke catatan yang sudah dilupakan. */
  function tidy() {
    spare = spare.filter((entry) => positions.get(entry)?.run === 0);
    latest = {};
  }

  /** Lupakan satu jenis teks di halaman tertentu, atau di semua halaman bila `pageIndexes` null. */
  function forget(kind, pageIndexes = null) {
    for (const i of pageIndexes || pages.keys()) {
      if (!pages[i]?.[kind]) continue;
      release(pages[i][kind]);
      delete pages[i][kind];
    }
    tidy();
  }

  /** Ikuti susunan halaman yang baru: `from[i]` = nomor lama halaman ke-i, atau -1 bila isinya baru atau berubah. */
  function arrange(from) {
    pages = from.map((i) => pages[i]);
    const kept = new Set(pages.flatMap((page) => (page ? KINDS.map((kind) => page[kind]) : [])));
    for (const entry of [...positions.keys()]) if (!kept.has(entry)) release(entry);
    tidy();
  }

  return {
    textOf,
    layerOf,
    forget,
    arrange,
    clear: () => arrange([]),
    /** Untuk pengujian. */
    usage: () => ({ bytes, positions: positions.size, texts: Object.fromEntries(KINDS.map((kind) => [kind, pages.flatMap((page, i) => (page?.[kind] ? [i] : []))])) }),
  };
}

/** Kebalikan `from` untuk mengurungkan: nomor baru setiap halaman lama, atau -1 bila halaman itu tidak ikut. */
function reverseArrangement(from, total) {
  const back = Array(total).fill(-1);
  from.forEach((old, i) => {
    if (old >= 0) back[old] = i;
  });
  return back;
}

module.exports = { KINDS, createPageText, reverseArrangement };
