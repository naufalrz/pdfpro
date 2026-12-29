// ============================================================================
// PICTURE SERVICE — gambar WebP dan foto HEIC dijadikan JPG atau PNG, karena mesin PDF tidak bisa membacanya.
//
// WebP dibaca Chromium di jendela tersembunyi yang terkurung: tanpa jaringan, dan hanya menjalankan `redraw` di bawah.
// HEIC dibaca Windows lewat picture-decode.ps1, memakai pembaca yang dipasang terpisah dari Microsoft Store.
// Keduanya di luar proses utama, jadi gambar sebesar apa pun tidak membuat aplikasinya macet. Setelah lama tidak
// dipakai, jendela dan PowerShell-nya ditutup lagi.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const core = require('./pdf-core');

const PICTURE_EXTENSIONS = ['webp', 'heic', 'heif'];
const MAX_PIXELS = 100 * 1024 * 1024; // 400 MB sesudah dibuka, sama dengan batas mesin PDF
const TIME_LIMIT = 60_000;
const IDLE_LIMIT = 20_000;
const HOME = 'https://gambar.invalid/'; // alamat karangan yang dijawab sendiri; tidak pernah menyentuh jaringan
const PARTITION = 'pdfpro-gambar'; // tanpa awalan "persist:", jadi tidak pernah ditulis ke disk
const NO_HEVC = '0xC00D5212'; // Windows mengenal bungkusnya, tetapi tidak punya pembaca isinya
const MIME = { jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', bmp: 'image/bmp', tif: 'image/tiff' };

class PictureError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PictureError';
    this.code = code;
  }
}
const broken = () => new PictureError('BROKEN', 'File ini rusak atau belum selesai disalin, jadi gambarnya tidak bisa dibuka.');
const tooLarge = () => new PictureError('TOO_LARGE', 'Gambar terlalu besar untuk dibuka. Perkecil dulu ukurannya, lalu coba lagi.');
const unreadable = () => new PictureError('UNREADABLE', 'File tidak bisa dibaca karena terkunci atau Anda tidak punya izin.');
const diskFull = () => new PictureError('DISK_FULL', 'Ruang penyimpanan penuh, jadi gambarnya tidak bisa disiapkan. Kosongkan sebagian isinya, lalu coba lagi.');
const cancelled = () => Object.assign(new Error('Dibatalkan.'), { cancelled: true });
/** Kalimat untuk pengguna dengan sebab aslinya; core.failure() mencatat sebab itu ke log. */
const because = (error, cause) => Object.assign(error, { cause });

const extensionOf = (filePath) => path.extname(filePath || '').slice(1).toLowerCase();
const powershell = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// ==================== MENGENALI ISI ====================
/** Jenis menurut isinya. Namanya bisa keliru: foto iPhone bernama .jpg kadang berisi HEIC, dan sebaliknya. */
function pictureKind(head) {
  const text = (from, to) => head.toString('latin1', from, to);
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpg';
  if (text(1, 4) === 'PNG') return 'png';
  if (text(0, 4) === 'GIF8') return 'gif';
  if (text(0, 2) === 'BM') return 'bmp';
  if (['II*\0', 'MM\0*'].includes(text(0, 4))) return 'tif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp';
  const brands = text(4, 8) === 'ftyp' ? text(8, Math.min(head.length, head.readUInt32BE(0))) : '';
  return /hei[cxms]|hev[cxms]|mif1|msf1/.test(brands) && !/avi[fs]/.test(brands) ? 'heic' : null;
}

async function readKind(filePath) {
  let file = null;
  try {
    file = await fs.promises.open(filePath);
    const { buffer, bytesRead } = await file.read(Buffer.alloc(64), 0, 64, 0);
    if (!bytesRead) throw new PictureError('EMPTY', 'File kosong.');
    return bytesRead < 12 ? null : pictureKind(buffer.subarray(0, bytesRead));
  } catch (err) {
    if (err instanceof PictureError) throw err;
    throw err?.code === 'ENOENT' ? new PictureError('UNREADABLE', 'File tidak ditemukan.') : because(unreadable(), err);
  } finally {
    await file?.close().catch(() => {});
  }
}

/** Arah foto (1–8) di data EXIF, beserta tempat angkanya. */
function readOrientation(exif) {
  const start = exif.toString('latin1', 0, 4) === 'Exif' ? 6 : 0;
  const little = exif.toString('latin1', start, start + 2) === 'II';
  const u16 = (at) => (at + 2 > exif.length ? 0 : little ? exif.readUInt16LE(at) : exif.readUInt16BE(at));
  const u32 = (at) => (at + 4 > exif.length ? 0 : little ? exif.readUInt32LE(at) : exif.readUInt32BE(at));
  const table = start + u32(start + 4);
  for (let i = 0; i < u16(table); i++) {
    const entry = table + 2 + i * 12;
    if (u16(entry) === 0x0112) return { value: u16(entry + 8), at: entry + 8, little };
    if (entry > exif.length) break;
  }
  return { value: 1 };
}

/** Ukuran, arah, dan cara penyimpanan WebP tanpa membuka pikselnya. */
function readWebp(bytes) {
  const info = { width: 0, height: 0, orientation: 1, lossless: false };
  const setSize = (width, height) => {
    if (!info.width) Object.assign(info, { width, height });
  };
  const visit = (from, to) => {
    for (let at = from; at + 8 <= to; ) {
      const id = bytes.toString('latin1', at, at + 4);
      const size = bytes.readUInt32LE(at + 4);
      const data = bytes.subarray(at + 8, Math.min(to, at + 8 + size));
      if (id === 'VP8X' && data.length >= 10) setSize(data.readUIntLE(4, 3) + 1, data.readUIntLE(7, 3) + 1);
      else if (id === 'VP8 ' && data.length >= 10) setSize(data.readUInt16LE(6) & 0x3fff, data.readUInt16LE(8) & 0x3fff);
      else if (id === 'VP8L' && data.length >= 5) {
        const bits = data.readUInt32LE(1);
        setSize((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
        info.lossless = true;
      } else if (id === 'ANMF' && !info.animated) {
        info.animated = true;
        visit(at + 24, at + 8 + data.length); // isi bingkai pertama
      } else if (id === 'EXIF') {
        const { value, at: place, little } = readOrientation(data);
        if (value >= 2 && value <= 8) {
          info.orientation = value;
          // Fotonya ditegakkan di `redraw`. Tandanya dihapus supaya Chromium tidak ikut memutarnya.
          if (little) data.writeUInt16LE(1, place);
          else data.writeUInt16BE(1, place);
        }
      }
      at += 8 + size + (size & 1);
    }
  };
  visit(12, bytes.length);
  return info;
}

// ==================== WEBP LEWAT CHROMIUM ====================
/**
 * Dijalankan di jendela tersembunyi: gambar ulang gambarnya dalam posisi tegak. Dari WebP animasi yang terambil bingkai pertamanya.
 * PNG dipakai untuk yang transparan, sedikit warnanya, atau aslinya tanpa susut; foto menjadi JPG bermutu tinggi.
 */
async function redraw({ address, orientation, lossless, maxEdge }) {
  const source = await createImageBitmap(await (await fetch(address)).blob());
  const { width: w, height: h } = source;
  const [width, height] = orientation >= 5 ? [h, w] : [w, h];
  const scale = maxEdge ? Math.min(1, maxEdge / Math.max(w, h)) : 1;
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const brush = canvas.getContext('2d', { willReadFrequently: true });
  brush.imageSmoothingQuality = 'high';
  brush.scale(canvas.width / width, canvas.height / height);
  const turns = [[1, 0, 0, 1, 0, 0], [-1, 0, 0, 1, w, 0], [-1, 0, 0, -1, w, h], [1, 0, 0, -1, 0, h], [0, 1, 1, 0, 0, 0], [0, 1, -1, 0, h, 0], [0, -1, -1, 0, h, w], [0, -1, 1, 0, 0, w]];
  brush.transform(...turns[orientation - 1]);
  brush.drawImage(source, 0, 0);
  source.close();

  const colors = new Set();
  let transparent = false;
  for (let y = 0; y < canvas.height && !transparent; y += 256) {
    const pixels = new Uint32Array(brush.getImageData(0, y, canvas.width, Math.min(256, canvas.height - y)).data.buffer);
    for (let i = 0; i < pixels.length && !transparent; i++) {
      transparent = pixels[i] >>> 24 !== 255;
      if (colors.size <= 256 && pixels[i] !== pixels[i - 1]) colors.add(pixels[i]);
    }
  }
  const flat = colors.size <= 256;
  let picture = transparent || flat || lossless ? await canvas.convertToBlob({ type: 'image/png' }) : null;
  // Foto tetap foto walau disimpan tanpa susut: sebagai PNG ukurannya bisa lima kali lipat.
  const heavy = picture && !transparent && !flat && picture.size > canvas.width * canvas.height;
  if (!picture || heavy) picture = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
  return { bytes: new Uint8Array(await picture.arrayBuffer()), extension: picture.type === 'image/png' ? 'png' : 'jpg', width, height };
}

let room = null; // jendela tersembunyi: { win, ready, gone, picture }
let watched = null; // jendela utama yang ditunggu tutupnya

function openRoom({ BrowserWindow, getMainWindow }) {
  const win = new BrowserWindow({
    width: 200,
    height: 200,
    show: false,
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false, disableDialogs: true, backgroundThrottling: false },
  });
  const { webContents } = win;
  const { session } = webContents;
  if (!session.protocol.isProtocolHandled('https')) {
    const page = { 'content-type': 'text/html', 'content-security-policy': "default-src 'none'; connect-src 'self'" };
    session.protocol.handle('https', ({ url }) => {
      if (url === HOME) return new Response('<!DOCTYPE html>', { headers: page });
      return url === `${HOME}gambar` && room?.picture ? new Response(room.picture) : new Response(null, { status: 404 });
    });
    session.webRequest.onBeforeRequest(({ url }, answer) => answer({ cancel: !url.startsWith(HOME) && !url.startsWith('devtools:') }));
    session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
    session.setPermissionCheckHandler(() => false);
  }
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.on('will-navigate', (event) => event.preventDefault());
  const own = { win, picture: null };
  own.gone = new Promise((_resolve, reject) => {
    const fail = () => {
      if (room === own) room = null;
      reject(tooLarge()); // di jendela sekosong ini hanya kehabisan memori yang bisa menghentikannya
    };
    webContents.once('render-process-gone', () => {
      fail();
      // Jendelanya masih ada walau isinya sudah mati. Bila dibiarkan, aplikasi tidak selesai ditutup dan tidak bisa dibuka lagi.
      setImmediate(() => win.isDestroyed() || win.destroy());
    });
    win.once('closed', fail);
  });
  own.gone.catch(() => {});
  own.ready = win.loadURL(HOME);
  own.ready.catch(() => room === own && closeRoom()); // gambar berikutnya memakai jendela baru
  // Jendela tersembunyi yang tertinggal membuat aplikasi tidak selesai ditutup.
  const main = getMainWindow?.();
  if (main && main !== watched) main.once('closed', closePictures);
  watched = main;
  return own;
}

function closeRoom() {
  const own = room;
  room = null;
  if (own && !own.win.isDestroyed()) own.win.destroy();
}

async function decodeWebp(filePath, target, maxEdge, { signal, ...tools }) {
  const bytes = await fs.promises.readFile(filePath);
  const { width, height, orientation, lossless, animated } = readWebp(bytes);
  if (!width || !height) throw broken();
  if (width * height > MAX_PIXELS) throw tooLarge();
  room ||= openRoom(tools);
  const own = room;
  own.picture = bytes;
  // Bila jendelanya mati, Chromium menolak perintah ini lebih dulu, baru mengabarkan kematiannya: gambarnya terlalu besar, bukan rusak.
  const died = () => own.win.isDestroyed() || own.win.webContents.isCrashed();
  const refuse = (err) => Promise.reject(because(died() || /memory|allocation/i.test(err?.message) ? tooLarge() : broken(), err));
  const work = own.ready.then(() => own.win.webContents.executeJavaScript(`(${redraw})(${JSON.stringify({ address: `${HOME}gambar`, orientation, lossless, maxEdge })})`).catch(refuse));
  try {
    const made = await limited(Promise.race([work, own.gone]), signal, closeRoom);
    const outputPath = `${target}.${made.extension}`;
    await fs.promises.writeFile(outputPath, made.bytes);
    return { filePath: outputPath, width: made.width, height: made.height, ...(animated ? { warnings: ['Gambar ini bergerak, jadi hanya bingkai pertamanya yang diambil.'] } : {}) };
  } finally {
    own.picture = null;
  }
}

// ==================== HEIC LEWAT WINDOWS ====================
let reader = null; // PowerShell yang sedang siaga: { child, ask }

function openReader({ makeTempDir, spawnProcess = spawn, script = path.join(__dirname, 'picture-decode.ps1') }) {
  // PowerShell tidak bisa membaca isi arsip aplikasi, jadi skripnya disalin keluar dulu.
  const runnable = path.join(makeTempDir('skrip'), 'picture-decode.ps1');
  fs.writeFileSync(runnable, fs.readFileSync(script));
  const child = spawnProcess(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', runnable], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let waiting = null;
  let count = 0;
  const own = {
    child,
    ask: (job) =>
      new Promise((resolve, reject) => {
        waiting = { id: ++count, resolve, reject };
        child.stdin.write(`${JSON.stringify({ ...job, id: count })}\n`);
      }),
  };
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const answer = JSON.parse(line);
      if (answer.id === waiting?.id) waiting.resolve(answer);
    } catch {
      // keterangan PowerShell sendiri, bukan jawaban dari skrip
    }
  });
  const end = (cause) => {
    if (reader === own) reader = null;
    waiting?.reject(because(new PictureError('NO_READER', 'Windows di komputer ini tidak mengizinkan foto HEIC dibaca. Kirim ulang fotonya dari ponsel sebagai JPG.'), cause));
  };
  child.on('error', end);
  child.on('close', (code) => end(new Error(`PowerShell berhenti, kode ${code}`)));
  child.stdin.on('error', () => {}); // kabarnya sudah datang lewat 'close'
  return own;
}

function closeReader() {
  const own = reader;
  reader = null;
  own?.child.kill();
}

function explainPhoto({ large, code, heif, hevc }) {
  core.reportError('picture-service', `Windows tidak bisa membuka foto HEIC: kode ${code || 'tidak ada'}, HEIF ${heif ? 'ada' : 'tidak ada'}, HEVC ${hevc ? 'ada' : 'tidak ada'}`);
  if (large || code === '0x8007000E') return tooLarge();
  if (code === '0x80070070') return diskFull();
  if (code === '0x80070005' || code === '0x80070020') return unreadable();
  const missing = [!heif && '"HEIF Image Extensions"', (!hevc || code === NO_HEVC) && '"HEVC Video Extensions"'].filter(Boolean);
  if (!missing.length) return broken();
  return new PictureError('NO_DECODER', `Windows di komputer ini belum bisa membuka foto HEIC. Pasang ${missing.join(' dan ')} dari Microsoft Store, atau kirim ulang fotonya dari ponsel sebagai JPG.`);
}

/** PowerShell menolak lokasi yang panjangnya melewati batas lama Windows (260 huruf), kecuali ditulis dalam bentuk lengkapnya. */
const fullForm = (filePath) => (filePath.length > 240 ? path.toNamespacedPath(filePath) : filePath);

async function decodeHeic(filePath, target, maxEdge, { signal, ...tools }) {
  reader ||= openReader(tools);
  const answer = await limited(reader.ask({ from: fullForm(path.resolve(filePath)), to: fullForm(target), maxEdge, maxPixels: MAX_PIXELS }), signal, closeReader);
  if (!answer.path) throw explainPhoto(answer);
  return { filePath: target + path.extname(answer.path), width: answer.width, height: answer.height };
}

// ==================== ANTREAN ====================
/** Tunggu `work` sampai TIME_LIMIT. Bila terlalu lama atau dibatalkan, `stop` mematikan pembacanya. */
function limited(work, signal, stop) {
  return new Promise((resolve, reject) => {
    const giveUp = (err) => {
      stop();
      reject(err);
    };
    const onAbort = () => giveUp(cancelled());
    const relax = core.awakeTimeout(() => giveUp(new PictureError('TIMEOUT', 'Gambar ini terlalu lama dibuka, jadi dihentikan. Coba simpan ulang sebagai JPG.')), TIME_LIMIT);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    work.then(resolve, reject).finally(() => {
      relax();
      signal?.removeEventListener('abort', onAbort);
    });
  });
}

let last = Promise.resolve();
let idle = null;
/** Satu gambar setiap kali, supaya memori tidak terpakai untuk beberapa foto besar sekaligus. */
function inTurn(task) {
  const turn = last.then(() => {
    clearTimeout(idle);
    return task();
  });
  last = turn.catch(() => {}).then(() => {
    clearTimeout(idle);
    idle = setTimeout(closePictures, IDLE_LIMIT);
    idle.unref?.();
  });
  return turn;
}

function closePictures() {
  clearTimeout(idle);
  closeRoom();
  closeReader();
}

// ==================== UNTUK BAGIAN LAIN ====================
/**
 * Jadikan gambar bisa dibaca mesin PDF. Gambar yang memang sudah bisa dibaca dikembalikan apa adanya, tanpa diperiksa.
 *
 * @param context { folder: tempat hasilnya, maxEdge: sisi terpanjang bila hanya untuk dilihat, signal,
 *                  BrowserWindow, getMainWindow, makeTempDir, spawnProcess?, script? }
 * @returns {{ok, filePath, width?, height?, warnings?} | {ok:false, error, code} | {ok:false, cancelled}}
 */
async function convertPicture(filePath, { folder, maxEdge = 0, ...context } = {}) {
  const expected = PICTURE_EXTENSIONS.includes(extensionOf(filePath));
  try {
    const kind = await readKind(filePath).catch((err) => (expected ? Promise.reject(err) : null));
    const decode = { webp: decodeWebp, heic: decodeHeic }[kind];
    if (!decode && !expected) return { ok: true, filePath };
    if (!kind) throw broken();
    await fs.promises.mkdir(folder, { recursive: true });
    const target = path.join(folder, path.basename(filePath, path.extname(filePath)));
    if (!decode) {
      // Isinya JPG atau PNG biasa yang salah nama
      await fs.promises.copyFile(filePath, `${target}.${kind}`);
      return { ok: true, filePath: `${target}.${kind}` };
    }
    return { ok: true, ...(await inTurn(() => (context.signal?.aborted ? Promise.reject(cancelled()) : decode(filePath, target, maxEdge, context)))) };
  } catch (err) {
    if (err?.cancelled || context.signal?.aborted) return { ok: false, cancelled: true, error: 'Dibatalkan.' };
    return core.failure(err?.code === 'ENOSPC' ? diskFull() : err, 'Gambar ini gagal dibuka.');
  }
}

const prepared = new Map(); // lokasi file → { stamp, result }: gambar yang sama tidak diubah dua kali
/** Untuk layar: lokasi gambar yang bisa dibaca mesin PDF. Hasil ubahannya bertahan sampai aplikasi ditutup. */
async function preparePicture({ filePath = '' } = {}, _onProgress, context = {}) {
  const key = path.resolve(filePath).toLowerCase();
  const stat = await fs.promises.stat(filePath).catch(() => null);
  const stamp = stat ? `${stat.size} ${stat.mtimeMs}` : null;
  const known = prepared.get(key);
  if (stamp && known?.stamp === stamp) return known.result;
  const { signal: _signal, ...lasting } = context; // hasilnya bisa ditunggu lebih dari satu layar
  const result = await convertPicture(filePath, { ...lasting, folder: context.makeTempDir('gambar') });
  if (result.ok) prepared.set(key, { stamp, result });
  return result;
}

/** Gambar kecil untuk daftar file, beserta ukuran asli fotonya sesudah tegak. */
async function previewPicture({ filePath = '', maxEdge = 640 } = {}, _onProgress, context = {}) {
  const folder = context.makeTempDir('pratinjau');
  try {
    const made = await convertPicture(filePath, { ...context, folder, maxEdge });
    if (!made.ok || made.filePath === filePath) return { ...made, filePath };
    const bytes = await fs.promises.readFile(made.filePath);
    return { ...made, filePath, dataUrl: `data:${MIME[extensionOf(made.filePath)]};base64,${bytes.toString('base64')}` };
  } finally {
    fs.rm(folder, { recursive: true, force: true, maxRetries: 5 }, () => {});
  }
}

module.exports = { convertPicture, preparePicture, previewPicture, closePictures, pictureKind, readWebp, PICTURE_EXTENSIONS };
