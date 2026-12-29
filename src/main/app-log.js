// ============================================================================
// LOG APLIKASI — catatan kecil di userData/logs untuk mencari sebab masalah di komputer pengguna.
//
// Dua berkas bergantian (aplikasi.log dan aplikasi.1.log), masing-masing paling besar 1 MB. Tidak ada
// yang dikirim ke mana pun. Menulisnya ditunda dan digabung supaya tidak pernah menahan jendela;
// bila disknya penuh atau foldernya tidak bisa ditulis, catatannya dibuang dan aplikasi jalan terus.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const { describeError, scrubLine, createLimiter } = require('./error-report');

const FILE = 'aplikasi.log';
const OLDER = 'aplikasi.1.log';
const MAX_BYTES = 1024 * 1024;
const WRITE_DELAY_MS = 400;
const RETRY_AFTER_MS = 60000; // setelah gagal menulis
const MAX_WAITING = 256 * 1024; // huruf yang boleh menunggu giliran tulis
const REMEMBER = 20; // galat terakhir untuk "Salin Info Diagnostik"

const two = (n) => String(n).padStart(2, '0');
const stamp = (d) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;

/**
 * @param {object} options
 * @param {string} options.dir folder log
 * @param {(text: string) => void} [options.echo] ikut menampilkan galat, misalnya di terminal selama pengembangan
 */
function createAppLog({ dir, echo = null, maxBytes = MAX_BYTES, now = Date.now }) {
  const file = path.join(dir, FILE);
  const recent = [];
  // Jatahnya terpisah: satu PDF rusak bisa mengeluarkan ratusan peringatan tepat sebelum galat yang sebenarnya dicari.
  const limiters = { GALAT: createLimiter({ perKey: 5, total: 200, now }), 'INFO ': createLimiter({ perKey: 5, total: 200, now }) };
  const flood = createLimiter({ perKey: 200, total: 1000, now }); // membersihkan pesannya pun butuh waktu bila galatnya tidak ada habisnya
  let waiting = '';
  let writing = ''; // sedang ditulis; ditulis ulang bila aplikasi keburu ditutup
  let size = null; // belum diketahui
  let timer = null;
  let pausedUntil = 0;

  const failed = () => {
    waiting = '';
    size = null;
    pausedUntil = now() + RETRY_AFTER_MS;
  };

  async function flush() {
    timer = null;
    if (writing || !waiting) return;
    writing = waiting;
    waiting = '';
    try {
      await fs.promises.mkdir(dir, { recursive: true });
      const bytes = Buffer.byteLength(writing);
      size ??= await fs.promises.stat(file).then((st) => st.size, () => 0);
      if (size && size + bytes > maxBytes) {
        await fs.promises.rename(file, path.join(dir, OLDER));
        size = 0;
      }
      await fs.promises.appendFile(file, writing);
      size += bytes;
    } catch {
      failed();
    }
    writing = '';
    if (waiting) schedule();
  }

  function schedule() {
    if (timer || writing) return;
    timer = setTimeout(flush, WRITE_DELAY_MS);
    timer.unref?.();
  }

  /** Tulis yang masih menunggu sekarang juga; hanya untuk saat aplikasi ditutup atau mungkin segera mati. */
  function flushNow() {
    clearTimeout(timer);
    timer = null;
    const text = writing + waiting;
    waiting = '';
    if (!text || now() < pausedUntil) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(file, text);
      size = null;
    } catch {
      failed();
    }
  }

  function add(level, text) {
    const line = `${stamp(new Date(now()))} ${level} ${text.replace(/\n(?! )/g, '\n  ')}\n`;
    if (now() < pausedUntil || waiting.length + line.length > MAX_WAITING) return;
    waiting += line;
    schedule();
  }

  /** @param text sudah aman ditulis; lihat error-report.js */
  function write(level, text) {
    try {
      const limiter = limiters[level];
      if (!limiter.allow(text.split('\n', 1)[0])) return;
      const missed = limiter.skipped();
      if (missed) add('INFO ', `${missed} catatan berulang sebelumnya dilewati`);
      add(level, text);
      if (level !== 'GALAT') return;
      recent.push(`${stamp(new Date(now()))} ${text}`);
      if (recent.length > REMEMBER) recent.shift();
      echo?.(text);
    } catch {
      // mencatat tidak boleh menambah galat
    }
  }

  return {
    dir,
    info: (text) => write('INFO ', text),
    /** Dari engine-client.js. Pustaka seperti MuPDF juga menulis peringatan biasa ke sana; itu bukan galat aplikasi. */
    engine: (text) => write(/^\[\w+\] (?:\[|proses )/.test(text) ? 'GALAT' : 'INFO ', text),
    problem: (source, text) => write('GALAT', `[${source}] ${text}`),
    error(source, err, request = null) {
      if (flood.allow(source)) write('GALAT', `[${source}] ${describeError(err, request)}`);
    },
    recent: () => [...recent],
    flushNow,
  };
}

/**
 * Kumpulkan keluaran stderr sebuah proses menjadi catatan utuh. Potongannya bisa terputus di tengah nama file,
 * jadi baris baru diolah setelah lengkap, dan jejak galat digabung dengan pesannya.
 * @param write dipanggil dengan teks yang sudah aman ditulis
 */
function collectOutput(write, { waitMs = 200, maxLines = 40, now = Date.now } = {}) {
  const decoder = new StringDecoder('utf8');
  // Membersihkan baris butuh waktu di proses utama, sedangkan pustaka bisa menulis ribuan peringatan untuk satu file.
  // Catatan dari error-report.js sudah dibatasi di proses mesinnya, jadi jatahnya jauh lebih longgar dan tidak ikut habis.
  const fromLibrary = createLimiter({ perKey: 500, total: 500, now });
  const fromEngine = createLimiter({ perKey: 5000, total: 5000, now });
  let rest = '';
  let block = [];
  let timer = null;

  const end = () => {
    clearTimeout(timer);
    timer = null;
    const text = block.join('\n');
    block = [];
    if (text.trim()) write(text);
  };
  const take = (line) => {
    if (!(/^(?:\s|\[(?!xmldom))/.test(line) ? fromEngine : fromLibrary).allow('')) return;
    // Baris yang menjorok melanjutkan catatan di atasnya.
    if (block.length && !/^\s/.test(line)) end();
    if (block.length < maxLines) {
      const clean = scrubLine(line);
      if (clean.trim()) block.push(clean);
    }
  };

  return {
    add(chunk) {
      rest += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      const lines = rest.split(/\r?\n/);
      rest = lines.pop();
      // Baris tanpa akhir bukan catatan galat.
      if (rest.length > 16384) rest = rest.slice(0, 2000);
      lines.forEach(take);
      clearTimeout(timer);
      timer = setTimeout(end, waitMs);
      timer.unref?.();
    },
    /** Prosesnya berhenti: yang belum lengkap pun dicatat. */
    end() {
      if (rest) take(rest);
      rest = '';
      end();
    },
  };
}

module.exports = { createAppLog, collectOutput, FILE, OLDER };
