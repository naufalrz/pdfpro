// ============================================================================
// SUMBER DI DISK — PDF yang dibaca sedikit demi sedikit dari filenya, bukan disalin seluruhnya ke memori.
//
// MuPDF meminta bagian yang diperlukannya lewat read(). Yang dijaga di sini:
//   - Pegangan filenya dilepas begitu tidak dipakai sebentar, supaya file itu tetap bisa ditimpa, dipindah, atau dihapus dan
//     flashdisk-nya bisa dicabut selagi dokumennya terbuka. Pembacaan berikutnya membukanya lagi.
//   - Isi file yang berbeda versi tidak boleh tercampur. Ukuran dan waktu ubahnya dicocokkan setiap kali file dibuka lagi;
//     begitu berbeda, tidak ada lagi yang dibaca darinya.
//   - read() tidak pernah melempar: galat JavaScript memutus MuPDF di tengah jalan. Ia mengembalikan -1, MuPDF melempar
//     "TRYLATER", dan sebabnya dicatat di `trouble`. Sebagian alat menelan galat itu dan meneruskan dengan isi yang kurang,
//     jadi hasilnya baru boleh dipakai sesudah check().
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');

const BLOCK = 64 * 1024; // MuPDF meminta 8 KB sekali baca; sepotong sebesar ini jauh mengurangi jumlah pembacaan
const MAX_BLOCKS = 32;
const COPY_CHUNK = 4 * 1024 * 1024;
const LINGER_MS = 250;
const MAX_SIZE = 2 ** 31 - 1; // MuPDF menghitung letak di dalam file dengan angka 32 bit

const opened = new Set(); // sumber yang belum ditutup di proses ini

/** Bukan lagi file yang sama. Waktu ubah di sebagian drive dibulatkan, jadi selisih satu milidetik diabaikan. */
const differs = (now, stat) => now.size !== stat.size || Math.abs(now.mtimeMs - stat.mtimeMs) > 1;
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

class DiskSource {
  /**
   * Melempar galat fs bila filenya tidak bisa dibuka.
   * @param options.stat  ukuran dan waktu ubah yang diharapkan, untuk melanjutkan membaca file yang sudah pernah dibuka
   */
  constructor(filePath, { lingerMs = LINGER_MS, stat = null } = {}) {
    this.filePath = path.resolve(filePath);
    this.lingerMs = lingerMs;
    this.fd = null;
    this.stat = stat;
    this.blocks = new Map(); // nomor potongan → isinya, yang terakhir dipakai di belakang
    /** null | 'away' (tidak bisa dibaca, mungkin sementara) | 'changed' (isinya bukan lagi yang dibuka) */
    this.trouble = null;
    this.cause = null;
    this.closed = false;
    this.open();
    opened.add(this);
  }

  open() {
    const fd = fs.openSync(this.filePath, 'r');
    try {
      const { size, mtimeMs } = fs.fstatSync(fd);
      this.stat ||= { size, mtimeMs };
      if (differs({ size, mtimeMs }, this.stat)) throw Object.assign(new Error('isinya sudah berubah'), { changed: true });
    } catch (err) {
      fs.closeSync(fd);
      throw err;
    }
    this.fd = fd;
    this.letGoLater();
  }

  letGoLater() {
    this.used = false;
    this.timer = setTimeout(() => (this.used ? this.letGoLater() : this.letGo()), this.lingerMs);
    this.timer.unref?.();
  }

  /** Dicocokkan sekali lagi sebelum dilepas: yang dibaca lewat pegangan ini benar bila sampai di sini filenya belum disentuh. */
  letGo() {
    if (this.fd !== null) this.check();
    this.release();
  }

  fail(err) {
    this.trouble = err.changed ? 'changed' : 'away';
    this.cause = err;
    if (err.changed) this.blocks.clear();
    this.release();
  }

  /** Lepas pegangan filenya sekarang juga. Dibuka lagi saat dibaca. */
  release() {
    clearTimeout(this.timer);
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }

  block(index) {
    let data = this.blocks.get(index);
    if (data) this.blocks.delete(index);
    else {
      if (this.fd === null) this.open();
      const start = index * BLOCK;
      const wanted = Math.min(BLOCK, this.stat.size - start);
      data = Buffer.allocUnsafeSlow(wanted);
      for (let got = 0; got < wanted; ) {
        const count = fs.readSync(this.fd, data, got, wanted - got, start + got);
        if (!count) throw Object.assign(new Error('filenya menjadi lebih pendek'), { changed: true });
        got += count;
      }
      if (this.blocks.size >= MAX_BLOCKS) this.blocks.delete(this.blocks.keys().next().value);
    }
    this.blocks.set(index, data);
    this.used = true;
    return data;
  }

  // ---------- Dipanggil MuPDF ----------
  fileSize() {
    return this.stat.size;
  }
  read(memory, address, length, position) {
    if (this.trouble || this.closed) return -1;
    if (position >= this.stat.size) return 0;
    try {
      const data = this.block(Math.floor(position / BLOCK));
      const from = position % BLOCK;
      const count = Math.min(length, data.length - from);
      memory.set(data.subarray(from, from + count), address);
      return count;
    } catch (err) {
      this.fail(err);
      return -1;
    }
  }
  close() {
    this.release();
    this.closed = true;
    this.blocks.clear();
    opened.delete(this);
  }

  // ---------- Dipanggil alat ----------
  /**
   * Apakah semua yang dibaca sampai sekarang benar, dan filenya masih yang dibuka?
   * @returns {null | 'away' | 'changed'}
   */
  check() {
    if (this.trouble || this.closed) return this.trouble;
    try {
      if (this.fd === null) this.open();
      else if (differs(fs.fstatSync(this.fd), this.stat)) throw Object.assign(new Error('isinya sudah berubah'), { changed: true });
      return null;
    } catch (err) {
      this.fail(err);
      return this.trouble;
    }
  }

  /** Coba lagi sesudah 'away': drive-nya mungkin sudah tersambung. File yang berubah tidak pernah kembali menjadi yang dibuka. */
  retry() {
    if (this.trouble === 'away') this.trouble = this.cause = null;
    return this.check();
  }

  /** Isi yang sama kini ada di `filePath`, karena kita sendiri yang memindahkannya ke sana. */
  moved(filePath) {
    this.release();
    this.filePath = path.resolve(filePath);
    try {
      const { size, mtimeMs } = fs.statSync(this.filePath);
      this.stat = { size, mtimeMs };
    } catch {
      // mengganti nama tidak mengubah waktu ubahnya, jadi yang lama tetap berlaku
    }
  }

  /**
   * Salin seluruh isinya ke `filePath`. Tanpa copyFile(), yang membawa tanda "hanya baca" dan bisa mencampur dua versi.
   * @param {(fd:number) => void} flush  memastikan salinannya sampai di disk, lihat flushToDisk() di pdf-core.js
   */
  copyTo(filePath, flush) {
    const out = fs.openSync(filePath, 'w');
    try {
      const chunk = Buffer.allocUnsafeSlow(Math.min(COPY_CHUNK, this.stat.size));
      for (let at = 0; at < this.stat.size; ) {
        const count = this.part(chunk, at);
        fs.writeFileSync(out, chunk.subarray(0, count));
        at += count;
      }
      if (this.check()) throw this.cause;
      flush(out);
    } finally {
      fs.closeSync(out);
    }
  }
  part(chunk, at) {
    try {
      if (this.trouble) throw this.cause;
      if (this.fd === null) this.open();
      const count = fs.readSync(this.fd, chunk, 0, Math.min(chunk.length, this.stat.size - at), at);
      if (!count) throw Object.assign(new Error('filenya menjadi lebih pendek'), { changed: true });
      return count;
    } catch (err) {
      this.fail(err);
      throw err;
    }
  }

  /** Beberapa byte pertama, paling banyak sepotong. */
  head(length) {
    return this.stat.size ? this.block(0).subarray(0, length) : Buffer.alloc(0);
  }

  /** Apakah kata itu ada di dalam filenya? Berhenti di tempat pertama yang cocok. Melempar bila filenya tidak terbaca. */
  includes(word) {
    let tail = '';
    for (let index = 0; index * BLOCK < this.stat.size; index++) {
      const text = tail + this.block(index).toString('latin1');
      if (text.includes(word)) return true;
      tail = text.slice(1 - word.length);
    }
    return false;
  }
}

/**
 * Lepas pegangan proses ini pada `filePath`, supaya filenya bisa diganti. Yang masih membacanya akan mengenali perubahannya.
 * Tanpa `filePath`: semuanya, karena lewat folder tautan atau huruf drive jaringan satu file bisa punya dua nama.
 */
function releaseFile(filePath = null) {
  for (const source of opened) if (!filePath || samePath(source.filePath, filePath)) source.letGo();
}

module.exports = { DiskSource, releaseFile, differs, samePath, openedSources: () => [...opened], MAX_SIZE, LINGER_MS };
