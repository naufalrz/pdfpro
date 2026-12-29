// ============================================================================
// OCR — mengenali tulisan pada halaman hasil pindai, sepenuhnya di komputer ini.
//
//   inspectOcrPages   halaman mana yang butuh OCR
//   runOcrPdf         PDF yang bisa dicari, atau teks / Word
//   correctOcrText    perbaiki kata hasil OCR
//   ocrRegion         teks di satu area halaman
//   recognizePage     kata + posisinya, untuk mesin lain; recognizeRegion untuk satu areanya saja
//
// Lapisan teks buatan aplikasi ini memakai font khusus (OCR_FONT) dan setiap katanya dibungkus penanda
// /PSPOcrW … EMC. Karena itu lapisan itu selalu bisa dibedakan dari teks asli, diganti utuh, dan dikoreksi per kata.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const core = require('./pdf-core');
const shares = require('./ocr-workers');
const { openCheckpoint, stampOf } = require('./ocr-checkpoint');

const { destroyQuietly, clamp, finiteOr, num } = core;

const OCR_FONT = 'PSPOcr';
const LAYER_KEY = 'PSPOcrLayer';
const LEGACY_FONT_KEY = 'PDFOcrF'; // lapisan OCR buatan versi 3.0 dan sebelumnya
const LANGUAGES = { ind: ['ind'], eng: ['eng'], 'ind+eng': ['ind', 'eng'], 'eng+ind': ['eng', 'ind'] };
const MAX_PIXELS = 40e6;
const LOW_CONFIDENCE = 75;
const MAX_LOW_CONFIDENCE = 500;
const MAX_TEXT = 200000;

const breathe = () => new Promise(setImmediate);
const round1 = (v) => Math.round(v * 10) / 10;

// ============================================================================
// 1. PEKERJA TESSERACT
//
// Skrip pekerja tesseract.js dijalankan langsung, tanpa createWorker(): versi itu melempar galat di dalam penangan
// pesan (seluruh proses mesin ikut mati), menggantung bila WASM gagal dimuat, dan mengunduh data bahasa dari internet
// bila tidak ketemu. Di sini data bahasa dibaca dari aplikasi lalu dikirim sebagai byte, jadi tidak ada jalan ke jaringan.
// ============================================================================
/** Berkas di dalam app.asar tidak bisa dipakai oleh thread pekerja; salinannya ada di app.asar.unpacked. */
const unpacked = (p) => p.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked');

function workerScriptPath() {
  const root = path.dirname(require.resolve('tesseract.js/package.json'));
  return unpacked(path.join(root, 'src', 'worker-script', 'node', 'index.js'));
}

function readLanguageData(code) {
  const candidates = [
    unpacked(path.join(__dirname, '..', '..', 'assets', 'tessdata')),
    process.resourcesPath ? path.join(process.resourcesPath, 'tessdata') : '',
  ].filter(Boolean);
  for (const dir of candidates) {
    const file = path.join(dir, `${code}.traineddata.gz`);
    if (fs.existsSync(file)) return new Uint8Array(fs.readFileSync(file));
  }
  throw new Error(`Data bahasa OCR "${code}" tidak ada di folder aplikasi. Pasang ulang PDF Studio Pro.`);
}

class OcrWorker {
  constructor(language) {
    this.language = language;
    this.busy = true;
    this.dead = false;
    this.pending = null;
    this.serial = 0;
    const script = workerScriptPath();
    if (!fs.existsSync(script)) throw new Error('Mesin OCR tidak lengkap. Pasang ulang PDF Studio Pro.');
    this.thread = new Worker(script, { stdout: true, stderr: true });
    this.thread.stdout.resume();
    this.thread.stderr.resume();
    this.thread.on('message', (m) => {
      if (!this.pending || m.jobId !== this.pending.jobId || m.status === 'progress') return;
      if (m.status === 'resolve') this.settle(null, m.data);
      else this.settle(new Error(String(m.data)));
    });
    this.thread.on('error', (err) => this.fail(err));
    this.thread.on('exit', () => this.fail(new Error('pekerja berhenti')));
  }

  settle(err, data) {
    const job = this.pending;
    this.pending = null;
    if (!job) return;
    job.relax();
    if (err) job.reject(err);
    else job.resolve(data);
  }

  fail(err) {
    this.dead = true;
    this.settle(err);
  }

  call(action, payload, timeoutMs) {
    if (this.dead) return Promise.reject(new Error('pekerja berhenti'));
    return new Promise((resolve, reject) => {
      const jobId = `${action}-${++this.serial}`;
      const relax = core.awakeTimeout(() => {
        this.fail(new Error('waktu habis'));
        this.terminate();
      }, timeoutMs);
      this.pending = { jobId, resolve, reject, relax };
      this.thread.postMessage({ workerId: 'ocr', jobId, action, payload });
    });
  }

  async start() {
    const codes = LANGUAGES[this.language];
    const langs = codes.map((code) => ({ code, data: readLanguageData(code) }));
    try {
      await this.call('load', { options: { lstmOnly: true } }, 60000);
      await this.call('loadLanguage', { langs, options: { cacheMethod: 'none', lstmOnly: true } }, 60000);
      await this.call('initialize', { langs: codes.join('+'), oem: 1, config: {} }, 60000);
    } catch (err) {
      const wrapped = new Error('Mesin OCR gagal dimulai. Tutup aplikasi lain lalu coba lagi; bila tetap gagal, pasang ulang PDF Studio Pro.');
      wrapped.cause = err;
      throw wrapped;
    }
  }

  terminate() {
    this.dead = true;
    return this.thread.terminate().catch(() => {});
  }
}

// pages: halaman dokumen yang masih akan dikenali; most: batas dari pengalaman, bila pekerja tambahan ternyata gagal dimulai
const pool = { workers: [], queue: [], idleTimer: null, pages: 0, most: Infinity };

/** Jatahnya diminta sebanyak halaman yang tersisa; pengenalan satu per satu cukup satu pekerja. */
function askWorkers() {
  shares.want(pool.pages || (pool.queue.length || pool.workers.length ? 1 : 0));
}

function dropWorker(worker) {
  const i = pool.workers.indexOf(worker);
  if (i >= 0) pool.workers.splice(i, 1);
  return worker.terminate();
}

async function runJob(worker, job, isNew) {
  try {
    if (isNew) await worker.start();
    const pixels = job.image.width * job.image.height;
    const image = new Uint8Array(Buffer.concat([Buffer.from(`P5\n${job.image.width} ${job.image.height}\n255\n`), job.image.gray]));
    const result = await worker.call('recognize', { image, options: job.params, output: { blocks: true, text: false } }, 120000 + pixels / 50);
    job.resolve(result.blocks || []);
  } catch (err) {
    // Setelah galat WASM keadaan pekerja tidak bisa dipercaya: buang, pekerjaan berikutnya memakai yang baru.
    dropWorker(worker);
    if (/^Mesin OCR gagal dimulai/.test(err?.message) && pool.workers.length) {
      // Memorinya ternyata tidak cukup untuk sebanyak itu: halamannya dikerjakan pekerja yang sudah berjalan.
      pool.most = pool.workers.length;
      pool.queue.unshift(job);
    } else if (/^Mesin OCR|^Data bahasa/.test(err?.message)) job.reject(err);
    else if (job.retried || job.cancelled || err?.message === 'waktu habis') job.reject(new Error('Halaman ini gagal dibaca mesin OCR.', { cause: err }));
    else {
      job.retried = true;
      pool.queue.unshift(job);
    }
  } finally {
    worker.busy = false;
    pump();
  }
}

function pump() {
  clearTimeout(pool.idleTimer);
  askWorkers();
  // Jatahnya bisa berkurang di tengah jalan, misalnya karena alat lain ikut mengenali teks.
  const limit = Math.min(shares.currentLimit(), pool.most);
  for (const extra of pool.workers.filter((w) => !w.busy).slice(0, Math.max(0, pool.workers.length - limit))) dropWorker(extra);
  while (pool.queue.length) {
    const job = pool.queue[0];
    let worker = pool.workers.find((w) => !w.busy && !w.dead && w.language === job.language);
    const isNew = !worker;
    if (!worker) {
      if (pool.workers.length >= limit) {
        const other = pool.workers.find((w) => !w.busy);
        if (!other) return;
        dropWorker(other);
      }
      try {
        worker = new OcrWorker(job.language);
      } catch (err) {
        pool.queue.shift();
        job.reject(err);
        continue;
      }
      pool.workers.push(worker);
    }
    pool.queue.shift();
    worker.busy = true;
    worker.job = job;
    runJob(worker, job, isNew);
  }
  // Satu pekerja memakan sampai 300 MB; jangan ditahan bila tidak ada pekerjaan lagi.
  if (pool.workers.length) {
    pool.idleTimer = setTimeout(releaseIdleWorkers, 30000);
    pool.idleTimer.unref?.();
  }
}

/** image: { width, height, gray: Buffer } */
function recognizeImage(language, image, params) {
  return new Promise((resolve, reject) => {
    pool.queue.push({ language, image, params, resolve, reject });
    pump();
  });
}

async function releaseIdleWorkers() {
  await Promise.all(pool.workers.filter((w) => !w.busy).map(dropWorker));
  askWorkers();
}

/** Hentikan semua pekerja OCR. Pengenalan yang masih berjalan digagalkan. */
async function releaseOcrWorkers() {
  clearTimeout(pool.idleTimer);
  pool.queue.splice(0).forEach((job) => job.reject(new Error('Pengenalan teks dihentikan.')));
  pool.workers.forEach((w) => w.job && (w.job.cancelled = true));
  await Promise.all([...pool.workers].map(dropWorker));
  askWorkers();
}

/** Kenali halaman-halaman ini sebanyak jatahnya, ditambah satu yang sudah digambar supaya pekerja tidak menunggu. */
async function recognizeAll(pages, recognize) {
  const active = new Set();
  let next = 0;
  let wake = () => {};
  const stop = shares.onLimit(() => {
    wake();
    pump();
  });
  try {
    while (next < pages.length || active.size) {
      pool.pages = pages.length - next + active.size;
      askWorkers();
      const changed = new Promise((resolve) => (wake = resolve));
      while (next < pages.length && active.size <= shares.currentLimit()) {
        const task = recognize(pages[next++]).finally(() => active.delete(task));
        active.add(task);
        await breathe(); // menggambar halaman menahan proses ini; progres dan pesan lain diberi giliran
      }
      if (active.size) await Promise.race([...active, changed]);
    }
  } finally {
    stop();
    Object.assign(pool, { pages: 0, most: Infinity });
    await releaseIdleWorkers();
  }
}

function requireLanguage(language) {
  const key = String(language || 'ind+eng').trim().toLowerCase();
  if (!LANGUAGES[key]) throw new Error(`Bahasa OCR "${key}" tidak tersedia. Pilih Indonesia (ind), Inggris (eng), atau keduanya (ind+eng).`);
  return key;
}

// ============================================================================
// 2. GAMBAR HALAMAN & KEMIRINGAN
// ============================================================================
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const hullOf = (points) => {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};
const rectPoints = ([x0, y0, x1, y1]) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const hullThrough = (m, rect) => hullOf(rectPoints(rect).map(([x, y]) => apply(m, x, y)));

/** Putaran yang membuat tulisan miring `angle` derajat (searah jarum jam di layar) menjadi mendatar. */
function uprightMatrix(angle, cx = 0, cy = 0) {
  const r = (angle * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [c, -s, s, c, cx - cx * c - cy * s, cy + cx * s - cy * c];
}

/**
 * Gambar `area` (ruang tampilan halaman) menjadi bitmap abu-abu yang sudah ditegakkan.
 * @returns {{ width, height, gray: Buffer, toPage: number[] }}  toPage: piksel → ruang tampilan halaman
 */
function renderGray(mupdf, page, { area, angle = 0, scale, annotations = false }) {
  const turn = uprightMatrix(angle);
  const box = hullThrough(turn, area);
  const matrix = mupdf.Matrix.concat(turn, [scale, 0, 0, scale, -box[0] * scale, -box[1] * scale]);
  const width = Math.max(1, Math.round((box[2] - box[0]) * scale));
  const height = Math.max(1, Math.round((box[3] - box[1]) * scale));
  let pixmap = null;
  let device = null;
  try {
    pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, width, height], false);
    pixmap.clear(255);
    device = new mupdf.DrawDevice(matrix, pixmap);
    core.drawPage(mupdf, page, device, mupdf.Matrix.identity, { annotations, fields: annotations });
    device.close();
    const stride = pixmap.getStride();
    const pixels = pixmap.getPixels();
    const gray = Buffer.allocUnsafe(width * height);
    for (let y = 0; y < height; y++) gray.set(pixels.subarray(y * stride, y * stride + width), y * width);
    const image = { width, height, gray, toPage: mupdf.Matrix.invert(matrix) };
    flattenBackground(image, scale);
    return image;
  } finally {
    destroyQuietly(device, pixmap);
  }
}

/**
 * Ratakan latar foto/pindaian yang kelabu atau gelap sebelah. Tesseract memakai satu batas gelap/terang untuk seluruh
 * halaman, jadi tanpa ini bayangan di satu sisi membuat halaman yang jelas terbaca dianggap kosong.
 * Bidang gelap sungguhan (tulisan putih di atas warna tua) tidak disentuh.
 */
function flattenBackground({ width, height, gray }, scale) {
  const tile = Math.max(8, Math.round(scale * 18)); // seperempat inci: selalu memuat sedikit kertas kosong di antara baris
  const cols = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const raw = new Float64Array(cols * rows);
  const hist = new Uint32Array(256);
  let uneven = false;
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      hist.fill(0);
      let n = 0;
      const x1 = Math.min(width, (c + 1) * tile);
      const y1 = Math.min(height, (r + 1) * tile);
      for (let y = r * tile; y < y1; y += 2)
        for (let x = c * tile; x < x1; x += 2) {
          hist[gray[y * width + x]]++;
          n++;
        }
      let v = 255;
      for (let seen = hist[255]; v > 0 && seen < n * 0.3; ) seen += hist[--v];
      raw[r * cols + c] = v;
      if (v < 248 && v >= 110) uneven = true;
    }
  if (!uneven) return;
  const gain = new Float64Array(cols * rows);
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      let sum = 0;
      let n = 0;
      for (let y = Math.max(0, r - 1); y <= Math.min(rows - 1, r + 1); y++)
        for (let x = Math.max(0, c - 1); x <= Math.min(cols - 1, c + 1); x++)
          if (raw[y * cols + x] >= 110) {
            sum += raw[y * cols + x];
            n++;
          }
      gain[r * cols + c] = raw[r * cols + c] >= 110 ? (255 * n) / sum : 1;
    }
  for (let y = 0; y < height; y++) {
    const fy = clamp(y / tile - 0.5, 0, rows - 1);
    const r0 = Math.floor(fy);
    const r1 = Math.min(rows - 1, r0 + 1);
    const ty = fy - r0;
    for (let x = 0; x < width; x++) {
      const fx = clamp(x / tile - 0.5, 0, cols - 1);
      const c0 = Math.floor(fx);
      const c1 = Math.min(cols - 1, c0 + 1);
      const tx = fx - c0;
      const k = (gain[r0 * cols + c0] * (1 - tx) + gain[r0 * cols + c1] * tx) * (1 - ty) + (gain[r1 * cols + c0] * (1 - tx) + gain[r1 * cols + c1] * tx) * ty;
      const i = y * width + x;
      gray[i] = Math.min(255, gray[i] * k);
    }
  }
}

/** Batas gelap/terang menurut Otsu; null bila gambarnya praktis satu warna. */
function inkThreshold(gray) {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++; // jauh lebih cepat daripada for..of untuk jutaan piksel
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let below = 0;
  let sumBelow = 0;
  let best = 0;
  let threshold = null;
  for (let i = 0; i < 255; i++) {
    below += hist[i];
    sumBelow += i * hist[i];
    const above = gray.length - below;
    if (!below || !above) continue;
    const gap = sumBelow / below - (sum - sumBelow) / above;
    const between = below * above * gap * gap;
    if (between > best && Math.abs(gap) > 25) {
      best = between;
      threshold = i;
    }
  }
  return threshold;
}

/**
 * Kemiringan tulisan dalam derajat (-8..8). Baris yang tepat mendatar membuat jumlah tinta per baris piksel
 * paling kontras; cukup dicari sudut dengan kontras tertinggi.
 */
function estimateSkew({ width, height, gray }) {
  const threshold = inkThreshold(gray);
  if (threshold === null) return 0;
  const mx = Math.round(width * 0.04); // tepi pindaian sering berisi bayangan hitam
  const my = Math.round(height * 0.04);
  const xs = [];
  const ys = [];
  for (let y = my; y < height - my; y++)
    for (let x = mx; x < width - mx; x++)
      if (gray[y * width + x] <= threshold) {
        xs.push(x);
        ys.push(y);
      }
  if (xs.length < 60) return 0;
  const step = Math.max(1, Math.floor(xs.length / 60000));
  const pad = Math.ceil(width * 0.16);
  const rows = new Float64Array(height + 2 * pad);
  const contrast = (angle) => {
    const t = Math.tan((angle * Math.PI) / 180);
    rows.fill(0);
    for (let i = 0; i < xs.length; i += step) rows[Math.round(ys[i] - xs[i] * t) + pad]++;
    let sum = 0;
    for (let i = 1; i < rows.length; i++) sum += (rows[i] - rows[i - 1]) ** 2;
    return sum;
  };
  const search = (from, to, by) => {
    let best = { angle: 0, score: -1 };
    for (let a = from; a <= to + 1e-9; a += by) {
      const score = contrast(a);
      if (score > best.score) best = { angle: a, score };
    }
    return best;
  };
  const rough = search(-8, 8, 0.5);
  const fine = search(rough.angle - 0.5, rough.angle + 0.5, 0.05);
  return Math.abs(fine.angle) >= 0.15 && fine.score > contrast(0) * 1.05 ? Math.round(fine.angle * 100) / 100 : 0;
}

// ============================================================================
// 3. PENGENALAN SATU HALAMAN / AREA
// ============================================================================
const letters = (text) => (String(text).match(/[\p{L}\p{N}]/gu) || []).length;

/** Tinggi garis dasar sebuah baris di posisi x. */
function baselineAt({ base, bbox }, x) {
  const inkHeight = bbox[3] - bbox[1];
  return base ? clamp(base.y + base.slope * (x - base.x), bbox[1] + inkHeight * 0.4, bbox[3]) : bbox[3] - inkHeight * 0.2;
}

/** Blok Tesseract → baris datar, berisi data saja karena disimpan di catatan OCR. Koordinat dalam piksel gambar yang dikenali. */
function flattenBlocks(blocks) {
  const lines = [];
  let paragraph = -1;
  for (const block of blocks || []) {
    for (const para of block.paragraphs || []) {
      paragraph++;
      for (const line of para.lines || []) {
        const words = [];
        for (const w of line.words || []) {
          const text = String(w.text || '').normalize('NFC').replace(/[\s\u0000-\u001f\u007f\u200b\ufeff]+/g, '');
          const box = [w.bbox.x0, w.bbox.y0, w.bbox.x1, w.bbox.y1];
          if (!text || box[2] <= box[0] || box[3] <= box[1]) continue;
          // Garis tabel dan bintik sering terbaca sebagai "|" atau "~" dengan keyakinan rendah.
          if (!letters(text) && w.confidence < 60) continue;
          words.push({ text, confidence: clamp(finiteOr(w.confidence, 0), 0, 100), box });
        }
        if (!words.length) continue;
        const bbox = hullOf(words.flatMap((w) => rectPoints(w.box)));
        const base = line.baseline || {};
        const long = base.x1 - base.x0 > 0;
        const slope = long ? (base.y1 - base.y0) / (base.x1 - base.x0) : 0;
        const steady = long && Math.abs(slope) < 0.12;
        const inkHeight = bbox[3] - bbox[1];
        const rowHeight = finiteOr(line.rowAttributes?.rowHeight, 0);
        // Tesseract juga membaca baris tegak (kepala tabel, cap di tepi). Arah bacanya terlihat dari urutan katanya.
        const upright = words.filter((w) => letters(w.text) >= 3 && w.box[3] - w.box[1] > (w.box[2] - w.box[0]) * 1.4).length;
        const vertical = upright > 0 && upright >= words.filter((w) => letters(w.text) >= 3).length / 2;
        if (vertical) {
          const down = words.length > 1 && words[words.length - 1].box[1] > words[0].box[1];
          lines.push({ paragraph, words, bbox, turn: down ? 90 : -90, slope: 0, rowHeight: bbox[2] - bbox[0] });
          continue;
        }
        lines.push({
          paragraph,
          words,
          bbox,
          turn: 0,
          slope: steady && words.length > 2 ? slope : 0,
          base: steady ? { x: base.x0, y: base.y0, slope } : null,
          rowHeight: rowHeight > inkHeight * 0.6 && rowHeight < inkHeight * 2 ? rowHeight : inkHeight,
        });
      }
    }
  }
  return lines;
}

const averageConfidence = (words) => (words.length ? words.reduce((a, w) => a + w.confidence, 0) / words.length : 0);
/** Jumlah huruf dalam kata yang terbaca meyakinkan; pembanding antar-arah halaman. */
const readable = (lines) => lines.filter((l) => !l.turn).flatMap((l) => l.words).reduce((a, w) => a + (w.confidence >= 70 && letters(w.text) >= 3 ? letters(w.text) : 0), 0);

/**
 * Kenali tulisan di `area` halaman.
 * @returns {{ lines, angle, toPage, scale, reduced:boolean, skewImage }}
 */
async function recognizeArea(mupdf, page, { area, language, dpi = 300, annotations = false, segmentation = '3', deskew = true }) {
  const [w, h] = [Math.max(1, area[2] - area[0]), Math.max(1, area[3] - area[1])];
  const wanted = clamp(finiteOr(dpi, 300), 100, 600) / 72;
  const cap = Math.min(Math.sqrt(MAX_PIXELS / (w * h)), 12000 / Math.max(w, h));
  const scale = Math.min(wanted, cap);
  const small = Math.min(scale, 100 / 72 * Math.max(1, Math.min(3, 400 / Math.max(w, h))));

  const tilt = (base) => {
    if (!deskew) return base;
    return base + estimateSkew(renderGray(mupdf, page, { area, angle: base, scale: small, annotations }));
  };
  const read = async (angle, atScale) => {
    const image = renderGray(mupdf, page, { area, angle, scale: atScale, annotations });
    if (inkThreshold(image.gray) === null) return { lines: [], angle, scale: atScale, toPage: image.toPage };
    const params = { tessedit_pageseg_mode: segmentation, user_defined_dpi: String(Math.round(atScale * 72)) };
    return { lines: flattenBlocks(await recognizeImage(language, image, params)), angle, scale: atScale, toPage: image.toPage };
  };

  let result = await read(tilt(0), scale);
  const words = result.lines.flatMap((l) => l.words);
  const standing = result.lines.filter((l) => l.turn).reduce((a, l) => a + l.words.length, 0);
  if (words.length && (averageConfidence(words) < 60 || standing > words.length / 2)) {
    // Lembar yang dipindai miring 90° atau terbalik terbaca sebagai huruf acak. Coba tiga arah lain dengan resolusi rendah.
    const trial = Math.min(scale, 150 / 72);
    let best = { score: Math.max(readable(result.lines) * 1.5, 20), angle: null };
    for (const turn of [90, 180, 270]) {
      const angle = tilt(turn);
      const score = readable((await read(angle, trial)).lines);
      if (score > best.score) best = { score, angle };
    }
    if (best.angle !== null) result = await read(best.angle, scale);
  }
  return { ...result, reduced: scale < wanted * 0.98 };
}

/** Kotak piksel → kotak norm halaman, setelah transform opsional `after` di ruang tampilan. */
function normBox(box, toPage, bounds, after = null) {
  const pts = rectPoints(box).map(([x, y]) => apply(toPage, x, y)).map(([x, y]) => (after ? apply(after, x, y) : [x, y]));
  const r = hullOf(pts);
  const [w, h] = [Math.max(1, bounds[2] - bounds[0]), Math.max(1, bounds[3] - bounds[1])];
  return { xNorm: (r[0] - bounds[0]) / w, yNorm: (r[1] - bounds[1]) / h, wNorm: (r[2] - r[0]) / w, hNorm: (r[3] - r[1]) / h };
}

const lineText = (line) => line.words.map((w) => w.text).join(' ');

function toPublicLines(rec, bounds, after = null) {
  return rec.lines.map((line) => ({
    text: lineText(line),
    confidence: round1(averageConfidence(line.words)),
    paragraph: line.paragraph,
    ...normBox(line.bbox, rec.toPage, bounds, after),
    words: line.words.map((w) => ({ text: w.text, confidence: round1(w.confidence), ...normBox(w.box, rec.toPage, bounds, after) })),
  }));
}

/**
 * Tulisan pada gambar sebuah halaman, tanpa komentar dan isi formulir.
 * Panggil releaseOcrWorkers() setelah selesai. Melempar Error berbahasa Indonesia bila gagal.
 *
 * @returns {Promise<{ lines, angle:number, confidence:number }>}  angle: kemiringan tulisan (derajat, searah jarum jam)
 */
async function recognizePage(mupdf, page, { language = 'ind+eng', dpi = 300 } = {}) {
  const bounds = page.getBounds();
  const rec = await recognizeArea(mupdf, page, { area: bounds, language: requireLanguage(language), dpi });
  return { lines: toPublicLines(rec, bounds), angle: rec.angle, confidence: round1(averageConfidence(rec.lines.flatMap((l) => l.words))) };
}

async function readRegion(mupdf, page, { xNorm, yNorm, wNorm, hNorm }, options) {
  const x0 = core.normOr(xNorm, 0);
  const y0 = core.normOr(yNorm, 0);
  const x1 = clamp(x0 + finiteOr(wNorm, 1), 0, 1);
  const y1 = clamp(y0 + finiteOr(hNorm, 1), 0, 1);
  const area = core.getPageFrame(mupdf, page).fitzRectFromNorm({ xNorm: x0, yNorm: y0, wNorm: x1 - x0, hNorm: y1 - y0 });
  if (area[2] - area[0] < 3 || area[3] - area[1] < 3) throw new Error('Area yang dipilih terlalu kecil. Tarik kotak yang lebih besar di atas tulisannya.');
  const rec = await recognizeArea(mupdf, page, { area, ...options });
  return rec.lines.length ? rec : recognizeArea(mupdf, page, { area, ...options, segmentation: '6', deskew: false });
}

/** Seperti recognizePage(), tetapi hanya satu area ({ xNorm, yNorm, wNorm, hNorm }); letak hasilnya tetap terhadap seluruh halaman. */
async function recognizeRegion(mupdf, page, area, { language = 'ind+eng' } = {}) {
  const rec = await readRegion(mupdf, page, area, { language: requireLanguage(language) });
  return { lines: toPublicLines(rec, page.getBounds()), angle: rec.angle };
}

/** Teks di satu area halaman seperti yang tampil di layar, termasuk cap dan komentar. */
async function ocrRegion({ filePath, password = '', pageIndex = 0, xNorm, yNorm, wNorm, hNorm, language = 'ind+eng' } = {}) {
  let pdfDoc = null;
  let page = null;
  try {
    const lang = requireLanguage(language);
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const index = finiteOr(pageIndex, 0);
    if (!Number.isInteger(index) || index < 0 || index >= pdfDoc.countPages()) throw new Error(`Halaman ${index + 1} tidak ada di dokumen ini.`);
    page = pdfDoc.loadPage(index);
    const rec = await readRegion(mupdf, page, { xNorm, yNorm, wNorm, hNorm }, { language: lang, annotations: true });
    core.confirmRead(pdfDoc);
    const text = [];
    rec.lines.forEach((line, i) => {
      if (i && line.paragraph !== rec.lines[i - 1].paragraph) text.push('');
      text.push(lineText(line));
    });
    return { ok: true, text: text.join('\n'), confidence: Math.round(averageConfidence(rec.lines.flatMap((l) => l.words))) };
  } catch (err) {
    return core.failure(err, 'Gagal mengenali teks di area ini.');
  } finally {
    destroyQuietly(page, pdfDoc);
  }
}

// ============================================================================
// 4. JENIS HALAMAN
// ============================================================================
function pageFonts(pageObj) {
  const resources = pageObj.getInheritable('Resources');
  const fonts = resources.isDictionary() ? resources.get('Font') : resources;
  return fonts.isDictionary() ? fonts : null;
}

const isWhite = (color) => (color.length === 4 ? color.every((v) => v < 0.02) : color.length > 0 && color.every((v) => v > 0.98));

/**
 * @returns {{ kind, ocr:boolean, visible:number, hidden:number, imageArea:number }}
 *   visible/hidden: jumlah huruf asli yang tampak / tak tampak (dibatasi ±300); imageArea: 0..1 luas halaman
 */
function inspectPage(mupdf, pdfDoc, pageIndex) {
  const page = pdfDoc.loadPage(pageIndex);
  const info = { visible: 0, hidden: 0, own: 0, imageArea: 0, vector: false };
  let device = null;
  try {
    const bounds = page.getBounds();
    const pageArea = Math.max(1, (bounds[2] - bounds[0]) * (bounds[3] - bounds[1]));
    const legacy = pageFonts(pdfDoc.findPage(pageIndex))?.get(LEGACY_FONT_KEY).isNull() === false;
    const text = (hidden) => (t) => {
      try {
        if (!hidden && info.visible >= 300) return;
        t.walk({
          showGlyph(font, _trm, _gid, ucs) {
            const name = hidden ? font.getName() : '';
            destroyQuietly(font);
            if (!ucs || ucs <= 32 || ucs === 0xa0) return;
            if (hidden && (name.includes(OCR_FONT) || (legacy && /Helvetica|Nimbus/i.test(name)))) info.own++;
            else if (hidden) info.hidden++;
            else info.visible++;
          },
        });
      } finally {
        destroyQuietly(t);
      }
    };
    const image = (img, ctm) => {
      destroyQuietly(img);
      const r = hullThrough(ctm, [0, 0, 1, 1]);
      const w = Math.min(r[2], bounds[2]) - Math.max(r[0], bounds[0]);
      const h = Math.min(r[3], bounds[3]) - Math.max(r[1], bounds[1]);
      if (w > 0 && h > 0) info.imageArea += (w * h) / pageArea;
    };
    const vector = (colorOf) => (...args) => {
      if (!isWhite(colorOf(args))) info.vector = true;
      args.forEach((a) => destroyQuietly(a));
    };
    device = new mupdf.Device({
      fillText: text(false),
      strokeText: text(false),
      clipText: text(false),
      clipStrokeText: text(false),
      ignoreText: text(true),
      fillImage: image,
      fillImageMask: image,
      fillPath: vector((a) => a[4]),
      strokePath: vector((a) => a[4]),
      fillShade: vector(() => [0]),
    });
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device, page);
  }
  info.imageArea = Math.min(1, info.imageArea);
  const real = info.visible + info.hidden;
  const kind = real ? (info.visible && info.imageArea >= 0.1 ? 'mixed' : 'text') : info.imageArea > 0 || info.vector || info.own ? 'scan' : 'blank';
  return { kind, ocr: info.own > 0, visible: info.visible, hidden: info.hidden, imageArea: info.imageArea };
}

/**
 * Halaman rusak tetap dianggap butuh OCR supaya kegagalannya dilaporkan, bukan dilewati diam-diam. File yang tidak terbaca lagi
 * bukan halaman rusak: berhenti di sini, karena semua halaman berikutnya akan gagal juga dan setiap galat MuPDF memakan stack-nya.
 */
function inspectPageSafely(mupdf, pdfDoc, pageIndex) {
  try {
    return inspectPage(mupdf, pdfDoc, pageIndex);
  } catch {
    core.confirmRead(pdfDoc);
    return { kind: 'scan', ocr: false, visible: 0, hidden: 0, imageArea: 0 };
  }
}

/**
 * @returns {{ ok, pageCount, pages:[{ pageIndex, kind, ocr, needed }] }}
 *   needed: runOcrPdf mengenali halaman ini tanpa dipaksa. Pindaian yang ditempeli nomor atau kode QR berjenis 'mixed', tetapi tetap perlu.
 */
async function inspectOcrPages({ filePath, password = '' } = {}, onProgress = null) {
  let pdfDoc = null;
  try {
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password, { fromDisk: true });
    const pageCount = pdfDoc.countPages();
    const pages = [];
    for (let i = 0; i < pageCount; i++) {
      const info = inspectPageSafely(mupdf, pdfDoc, i);
      pages.push({ pageIndex: i, kind: info.kind, ocr: info.ocr, needed: planPage(info, 'auto') === 'ocr' });
      if (i % 25 === 24) {
        onProgress?.({ current: i + 1, total: pageCount, stage: 'inspect', message: `Memeriksa halaman ${i + 1} dari ${pageCount}` });
        await breathe();
      }
    }
    core.confirmRead(pdfDoc);
    return { ok: true, pageCount, pages };
  } catch (err) {
    return core.failure(err, 'Gagal memeriksa halaman dokumen.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

// ============================================================================
// 5. LAPISAN TEKS TAK TERLIHAT
// ============================================================================
// Font tanpa bentuk huruf dari Tesseract (Apache-2.0), tinggi barisnya disesuaikan dengan huruf cetak biasa.
// Setiap kode 16-bit = satu karakter Unicode, jadi aksen, tanda kutip, dan € tidak pernah berubah menjadi "?".
const FONT_ASCENT = 0.74;
const FONT_DESCENT = -0.21;
const FONT_FILE = Buffer.from(
  'AAEAAAAKAIAAAwAgT1MvMlbeyJQAAAEoAAAAYGNtYXAACgA0AAABkAAAAB5nbHlmFSJBJAAAAbgAAAAYaGVhZAt48WUAAACsAAAANmhoZWEJ7g' +
    'JVAAAA5AAAACRobXR4BAAAAAAAAYgAAAAIbG9jYQAMAAAAAAGwAAAABm1heHAABAAFAAABCAAAACBuYW1l8usW2gAAAdAAAABLcG9zdAABAAAA' +
    'AAIcAAAAIAABAAAAAQAAtLx0bF8PPPUEBwgAAAAAAM+a/G4AAAAA1MOn8gAAAAAEAAgAAAAAEAACAAAAAAAAAAEAAAXs/lIAAAQAAAAAAAQAAA' +
    'EAAAAAAAAAAAAAAAAAAAACAAEAAAACAAQAAQAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAwAAAZAABQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAUA' +
    'AQABAAAAAAAAAAAAAAAAAAAAAAAAAAAAR09PRwBAAAAAAAAB//8AAAABAAGAAAAAAAAAAAAAAAAAAAABAAAAAAAABAAAAAAAAAIAAQAAAAAAFA' +
    'ADAAAAAAAUAAYACgAAAAAAAAAAAAAAAAAMAAAAAQAAAAAEAAgAAAMAADEhESEEAPwACAAAAAADACoAAAADAAAABQAWAAAAAQAAAAAABQALABYA' +
    'AwABBAkABQAWAAAAVgBlAHIAcwBpAG8AbgAgADEALgAwVmVyc2lvbiAxLjAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  'base64'
);
const DEFAULT_WIDTH = 556;

let widthTable = null;
/** Lebar huruf cetak biasa (per 1000), supaya sorotan sebagian kata jatuh di huruf yang benar. */
function letterWidths(mupdf) {
  if (!widthTable) {
    widthTable = new Map();
    const font = new mupdf.Font('Helvetica');
    const codes = [];
    for (let c = 0x20; c <= 0x17f; c++) if (c < 0x7f || c > 0x9f) codes.push(c);
    for (let c = 0x2010; c <= 0x2026; c++) codes.push(c);
    for (const c of [...codes, 0x20ac, 0x2122]) {
      const gid = font.encodeCharacter(c);
      const w = gid > 0 ? Math.round(font.advanceGlyph(gid, 0) * 1000) : 0;
      if (w > 0) widthTable.set(c, w);
    }
    destroyQuietly(font);
  }
  return widthTable;
}

/** Lebar kata dalam satuan em. */
function naturalWidth(mupdf, text) {
  const widths = letterWidths(mupdf);
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum += widths.get(text.charCodeAt(i)) || DEFAULT_WIDTH;
  return Math.max(0.1, sum / 1000);
}

const hexOf = (text) => Array.from({ length: text.length }, (_, i) => text.charCodeAt(i).toString(16).padStart(4, '0')).join('').toUpperCase();

function createOcrFont(mupdf, pdfDoc) {
  const name = (s) => pdfDoc.newName(s);
  const file = pdfDoc.addStream(FONT_FILE, { Length1: FONT_FILE.length });
  const desc = pdfDoc.newDictionary();
  desc.put('Type', name('FontDescriptor'));
  desc.put('FontName', name(OCR_FONT));
  desc.put('Flags', 32);
  const box = pdfDoc.newArray();
  [0, FONT_DESCENT * 1000, 500, FONT_ASCENT * 1000].forEach((v) => box.push(v));
  desc.put('FontBBox', box);
  desc.put('ItalicAngle', 0);
  desc.put('Ascent', FONT_ASCENT * 1000);
  desc.put('Descent', FONT_DESCENT * 1000);
  desc.put('CapHeight', 716);
  desc.put('StemV', 80);
  desc.put('FontFile2', file);

  const gids = Buffer.alloc(0x20000);
  for (let i = 1; i < gids.length; i += 2) gids[i] = 1;
  const cid = pdfDoc.newDictionary();
  cid.put('Type', name('Font'));
  cid.put('Subtype', name('CIDFontType2'));
  cid.put('BaseFont', name(OCR_FONT));
  const info = pdfDoc.newDictionary();
  info.put('Registry', pdfDoc.newString('Adobe'));
  info.put('Ordering', pdfDoc.newString('Identity'));
  info.put('Supplement', 0);
  cid.put('CIDSystemInfo', info);
  cid.put('FontDescriptor', pdfDoc.addObject(desc));
  cid.put('CIDToGIDMap', pdfDoc.addStream(gids, {}));
  cid.put('DW', DEFAULT_WIDTH);
  const w = pdfDoc.newArray();
  for (const [code, width] of letterWidths(mupdf)) {
    const one = pdfDoc.newArray();
    one.push(width);
    w.push(code);
    w.push(one);
  }
  cid.put('W', w);

  const map = [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    '1 beginbfrange', '<0000> <FFFF> <0000>', 'endbfrange',
    'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end',
  ].join('\n');
  const font = pdfDoc.newDictionary();
  font.put('Type', name('Font'));
  font.put('Subtype', name('Type0'));
  font.put('BaseFont', name(OCR_FONT));
  font.put('Encoding', name('Identity-H'));
  const kids = pdfDoc.newArray();
  kids.push(pdfDoc.addObject(cid));
  font.put('DescendantFonts', kids);
  font.put('ToUnicode', pdfDoc.addStream(map, {}));
  return pdfDoc.addObject(font);
}

/**
 * Operator satu halaman. `toVisual(x, y)`: piksel gambar → koordinat visual (kiri-bawah) halaman keluaran.
 * Bentuk tiap kata tetap dan ditulis hanya di sini; WORD_PATTERN membacanya kembali untuk koreksi.
 */
function buildLayerOps(mupdf, lines, toVisual, fontName) {
  const ops = ['q', 'BT', '3 Tr'];
  for (const line of lines) {
    // Titik awal kata di garis dasar, dan panjangnya sepanjang arah baca (piksel).
    const place = {
      0: ([x0, , x1]) => ({ from: [x0, baselineAt(line, x0)], start: x0, end: x1 }),
      90: ([, y0, , y1]) => ({ from: [line.bbox[0] + line.rowHeight * 0.22, y0], start: y0, end: y1 }),
      [-90]: ([, y0, , y1]) => ({ from: [line.bbox[2] - line.rowHeight * 0.22, y1], start: -y1, end: -y0 }),
    }[line.turn];
    const a = toVisual(0, 0);
    const b = line.turn ? toVisual(0, Math.sign(line.turn)) : toVisual(1, line.slope);
    const unit = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; // titik per piksel
    const [ux, uy] = [(b[0] - a[0]) / unit, (b[1] - a[1]) / unit];
    const size = Math.max(1, (line.rowHeight * unit) / (FONT_ASCENT - FONT_DESCENT));
    ops.push(`/${fontName} ${num(size)} Tf`);
    line.words.forEach((word, i) => {
      const spot = place(word.box);
      const [x, y] = toVisual(...spot.from);
      const tz = ((spot.end - spot.start) * unit * 100) / (naturalWidth(mupdf, word.text) * size);
      const next = line.words[i + 1];
      const gap = next ? (place(next.box).start - spot.end) * unit : 0;
      const space = next ? ` ${num(clamp((gap * 100) / (naturalWidth(mupdf, ' ') * size), 10, 350))} Tz <0020> Tj` : '';
      ops.push(`/PSPOcrW BMC ${[ux, uy, -uy, ux, x, y].map(num).join(' ')} Tm ${num(tz)} Tz <${hexOf(word.text)}> Tj${space} EMC`);
    });
  }
  ops.push('ET', 'Q');
  return ops.join('\n');
}

const WORD_PATTERN = /\/PSPOcr([WC])\s+BMC\s+((?:-?[\d.]+\s+){6})Tm\s+([\d.]+)\s+Tz\s+<([0-9A-Fa-f]+)>\s*Tj(\s+[\d.]+\s+Tz\s+<0020>\s*Tj)?\s+EMC/g;

function contentParts(pageObj) {
  const c = pageObj.get('Contents');
  if (c.isNull()) return [];
  if (!c.isArray()) return [c];
  return Array.from({ length: c.length }, (_, i) => c.get(i)).filter((p) => p.isStream());
}

function readPart(ref) {
  const buf = ref.readStream();
  try {
    return Buffer.from(buf.asUint8Array()).toString('latin1');
  } finally {
    destroyQuietly(buf);
  }
}

const isLayerPart = (ref) => !ref.get(LAYER_KEY).isNull();

function writeContents(pdfDoc, pageObj, parts) {
  const arr = pdfDoc.newArray();
  parts.forEach((p) => arr.push(p));
  pageObj.put('Contents', arr);
}

const newLayerPart = (pdfDoc, body) => pdfDoc.addStream(Buffer.from(body, 'latin1'), { [LAYER_KEY]: true });

/** Tanpa ini, isi halaman yang lupa menutup `q` atau menyisakan matriks ikut menggeser lapisan teks. */
function wrapContents(pdfDoc, parts, matrix = null) {
  const open = matrix ? `q\n${matrix.map((v) => +v.toFixed(8)).join(' ')} cm\n` : 'q\n';
  return [pdfDoc.addStream(open, {}), ...parts, pdfDoc.addStream('\nQ\n', {})];
}

/**
 * Buang teks tak tampak (mode 3) dari operator halaman. Blok BT…ET yang juga memuat teks tampak tidak disentuh,
 * karena posisi teks tampaknya bisa bergantung pada teks yang dibuang.
 * @returns {{ source:string, removed:number }}
 */
function stripInvisibleText(source) {
  const token = /[\s\0]+|%[^\r\n]*|<<|>>|<[0-9A-Fa-f\s]*>|\/[^\s\0()<>[\]{}/%]*|[[\]{}]|[^\s\0()<>[\]{}/%]+/y;
  const cuts = [];
  const stack = [];
  let mode = 0;
  let block = null;
  let start = -1; // awal operand operator berikutnya
  let operand = '';
  let i = 0;
  while (i < source.length) {
    if (source[i] === '(') {
      if (start < 0) start = i;
      for (let depth = 0; i < source.length; i++) {
        if (source[i] === '\\') i++;
        else if (source[i] === '(') depth++;
        else if (source[i] === ')' && --depth === 0) break;
      }
      i++;
      continue;
    }
    token.lastIndex = i;
    const m = token.exec(source);
    if (!m) {
      i++;
      continue;
    }
    const at = i;
    const t = m[0];
    i += t.length;
    if (/^[\s\0%]/.test(t)) continue;
    if (start < 0) start = at;
    if (/^[</>[\]{}+\-.\d]/.test(t) || /^(true|false|null)$/.test(t)) {
      operand = t;
      continue;
    }
    if (t === 'q') stack.push(mode);
    else if (t === 'Q') mode = stack.length ? stack.pop() : mode;
    else if (t === 'Tr') mode = Number(operand);
    else if (t === 'BT') block = { shows: [], visible: false };
    else if (block && /^(Tj|TJ|'|")$/.test(t)) {
      block.shows.push([start, i]);
      if (mode !== 3) block.visible = true;
    } else if (t === 'ET') {
      if (block && !block.visible) cuts.push(...block.shows);
      block = null;
    } else if (t === 'BI') {
      const data = /\bID[\s\0]/g;
      data.lastIndex = i;
      const id = data.exec(source);
      const end = /[\s\0]EI(?=[\s\0]+[\x20-\x7e\s]{0,12}|$)/g;
      end.lastIndex = id ? data.lastIndex : i;
      const ei = end.exec(source);
      i = ei ? end.lastIndex : source.length;
    }
    start = -1;
    operand = '';
  }
  let out = '';
  let from = 0;
  for (const [a, b] of cuts) {
    out += source.slice(from, a);
    from = b;
  }
  return { source: out + source.slice(from), removed: cuts.length };
}

/** Cabut lapisan OCR lama: milik aplikasi ini, dan teks tak tampak lain yang menindihnya. */
function removeOldLayer(pdfDoc, pageObj, info) {
  const result = { corrected: 0, foreign: false };
  let parts = contentParts(pageObj);
  const own = parts.filter(isLayerPart);
  if (own.length) {
    own.forEach((ref) => (result.corrected += (readPart(ref).match(/\/PSPOcrC\s/g) || []).length));
    parts = parts.filter((ref) => !isLayerPart(ref));
    writeContents(pdfDoc, pageObj, parts);
  }
  if (info.hidden || (info.ocr && !own.length)) {
    // Operator boleh terpotong di batas dua aliran, jadi semuanya dibaca sebagai satu kesatuan.
    const { source, removed } = stripInvisibleText(parts.map(readPart).join('\n'));
    if (removed) {
      writeContents(pdfDoc, pageObj, [pdfDoc.addStream(Buffer.from(source, 'latin1'), {})]);
      result.foreign = info.hidden > 0;
    }
  }
  return result;
}

/** Kotak huruf yang sudah ada di halaman, di ruang tampilan. */
function existingCharBoxes(page) {
  const boxes = [];
  const st = page.toStructuredText('preserve-whitespace');
  try {
    st.walk({
      onChar(c, _origin, font, _size, q) {
        destroyQuietly(font);
        if (c.trim()) boxes.push([Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])]);
      },
    });
  } finally {
    destroyQuietly(st);
  }
  return boxes;
}

const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const areaOf = (r) => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);

/** Buang kata yang tulisannya sudah ada sebagai teks asli, supaya tidak tercatat dua kali. */
function withoutExisting(rec, boxes) {
  if (!boxes.length) return rec;
  const lines = rec.lines
    .map((line) => ({
      ...line,
      words: line.words.filter((w) => {
        const r = hullThrough(rec.toPage, w.box);
        return boxes.reduce((sum, b) => sum + overlap(r, b), 0) < areaOf(r) * 0.3;
      }),
    }))
    .filter((line) => line.words.length);
  return { ...rec, lines };
}

/**
 * Pindaian yang diluruskan ikut memutar seluruh isinya, jadi sudutnya keluar dari halaman.
 * Aman hanya bila tidak ada tinta di bagian yang akan terpotong.
 */
function edgesAreClear(mupdf, page, bounds, angle) {
  const image = renderGray(mupdf, page, { area: bounds, scale: 1 });
  const threshold = inkThreshold(image.gray);
  if (threshold === null) return false;
  const turn = uprightMatrix(angle, image.width / 2, image.height / 2);
  let lost = 0;
  for (let y = 0; y < image.height; y++) {
    const nearEdge = y < image.height * 0.16 || y > image.height * 0.84;
    for (let x = 0; x < image.width; x++) {
      if (!nearEdge && x > image.width * 0.16 && x < image.width * 0.84) continue;
      if (image.gray[y * image.width + x] > threshold) continue;
      const [u, v] = apply(turn, x, y);
      if (u < 0 || v < 0 || u > image.width || v > image.height) lost++;
    }
  }
  return lost <= 4;
}

/**
 * Tulis hasil pengenalan ke halaman. Tidak mengubah apa pun bila tidak ada kata baru.
 * @returns {{ rec, after, words, replaced, original, straightened:boolean }}
 *   after: transform tampilan akibat pelurusan; original: teks asli halaman setelah lapisan OCR lama dicabut
 */
function applyLayer(mupdf, pdfDoc, pageIndex, rec, info, { allowStraighten, getFont }) {
  const pageObj = pdfDoc.findPage(pageIndex);
  const replaced = info.ocr || info.hidden ? removeOldLayer(pdfDoc, pageObj, info) : { corrected: 0, foreign: false };
  const page = pdfDoc.loadPage(pageIndex);
  try {
    const kept = withoutExisting(rec, existingCharBoxes(page));
    const words = kept.lines.reduce((a, l) => a + l.words.length, 0);
    const frame = core.getPageFrame(mupdf, page);
    const original = existingLines(mupdf, page);
    if (!words) return { rec: kept, after: null, words, replaced, original, straightened: false };

    const b = frame.bounds;
    const annots = pageObj.get('Annots');
    const straighten =
      allowStraighten && info.kind === 'scan' && Math.abs(rec.angle) >= 0.2 && Math.abs(rec.angle) <= 10 &&
      words >= 3 && averageConfidence(kept.lines.flatMap((l) => l.words)) >= 60 &&
      !(annots.isArray() && annots.length > 0) && edgesAreClear(mupdf, page, b, rec.angle);
    const after = straighten ? uprightMatrix(rec.angle, (b[0] + b[2]) / 2, (b[1] + b[3]) / 2) : null;
    let turn = null;
    if (after) {
      const { Matrix } = mupdf;
      const toDisplay = page.getTransform();
      turn = Matrix.concat(Matrix.concat(toDisplay, after), Matrix.invert(toDisplay));
    }
    const toVisual = (px, py) => {
      let p = apply(kept.toPage, px, py);
      if (after) p = apply(after, p[0], p[1]);
      return [p[0] - b[0], b[3] - p[1]];
    };
    const fontName = core.addPageResource(pdfDoc, pageObj, 'Font', getFont(pageObj), OCR_FONT);
    const body = `q\n${frame.cm}\n${buildLayerOps(mupdf, kept.lines, toVisual, fontName)}\nQ\n`;
    writeContents(pdfDoc, pageObj, [...wrapContents(pdfDoc, contentParts(pageObj), turn), newLayerPart(pdfDoc, body)]);
    return { rec: kept, after, words, replaced, original, straightened: straighten };
  } finally {
    destroyQuietly(page);
  }
}

// ============================================================================
// 6. TEKS & WORD
// ============================================================================
/** Teks yang sudah ada di halaman, dalam bentuk baris yang sama dengan hasil OCR. */
function existingLines(mupdf, page) {
  const frame = core.getPageFrame(mupdf, page);
  const lines = [];
  let paragraph = -1;
  let line = null;
  const st = page.toStructuredText('preserve-whitespace');
  try {
    st.walk({
      beginTextBlock: () => paragraph++,
      beginLine: () => {
        line = { text: '', box: null };
      },
      onChar(c, _origin, font, _size, q) {
        destroyQuietly(font);
        line.text += c;
        if (!c.trim()) return;
        const r = [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]), Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];
        line.box = line.box ? hullOf([...rectPoints(line.box), ...rectPoints(r)]) : r;
      },
      endLine() {
        if (line.box) lines.push({ text: line.text.trim(), paragraph, ...frame.normFromFitzRect(line.box) });
      },
    });
  } finally {
    destroyQuietly(st);
  }
  return lines;
}

/**
 * Baris → paragraf. Baris yang berhenti jauh sebelum tepi kanan berarti sengaja diakhiri di situ (tabel, alamat, daftar).
 * Tanda hubung di akhir baris dibiarkan: "undang-undang" lebih sering daripada pemenggalan suku kata.
 * @returns {Array<string[]>}  paragraf berisi potongan; antarpotongan = ganti baris
 */
function paragraphsOf(lines) {
  const groups = [];
  for (const line of lines) {
    const last = groups[groups.length - 1];
    if (last && last[0].paragraph === line.paragraph) last.push(line);
    else groups.push([line]);
  }
  return groups.map((group) => {
    const right = Math.max(...group.map((l) => l.xNorm + l.wNorm));
    const width = right - Math.min(...group.map((l) => l.xNorm));
    const pieces = [''];
    group.forEach((line, i) => {
      const joined = pieces[pieces.length - 1];
      pieces[pieces.length - 1] = joined ? (/\p{L}-$/u.test(joined) ? joined + line.text : `${joined} ${line.text}`) : line.text;
      if (i < group.length - 1 && right - (line.xNorm + line.wNorm) > width * 0.15) pieces.push('');
    });
    return pieces;
  });
}

const plainText = (lines) => lines.map((l, i) => (i && l.paragraph !== lines[i - 1].paragraph ? `\n${l.text}` : l.text)).join('\n');

/** pages: [{ lines, width, height }] dalam titik. */
async function buildDocx(pages) {
  const { Document, Packer, Paragraph, TextRun, PageOrientation } = require('docx');
  const clean = (s) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');
  const sections = pages.map((page) => {
    const landscape = page.width > page.height;
    const twips = (pt) => Math.round(clamp(pt, 144, 1584) * 20); // Word menolak kertas di atas 22 inci
    const sides = [twips(Math.min(page.width, page.height)), twips(Math.max(page.width, page.height))];
    const margin = Math.round(sides[0] * 0.1);
    return {
      properties: {
        page: {
          size: { width: sides[0], height: sides[1], orientation: landscape ? PageOrientation.LANDSCAPE : PageOrientation.PORTRAIT },
          margin: { top: margin, bottom: margin, left: margin, right: margin },
        },
      },
      children: paragraphsOf(page.lines).map(
        (pieces) => new Paragraph({ spacing: { after: 120 }, children: pieces.map((text, i) => new TextRun({ text: clean(text), break: i ? 1 : 0 })) })
      ),
    };
  });
  return Packer.toBuffer(new Document({ creator: 'PDF Studio Pro', styles: { default: { document: { run: { font: 'Calibri', size: 22 } } } }, sections }));
}

// ============================================================================
// 7. OCR DOKUMEN
// ============================================================================
/** [0,1,2,5] → "1-3, 6" */
function describePages(indices) {
  const sorted = [...indices].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const from = sorted[i];
    while (i + 1 < sorted.length && sorted[i + 1] === sorted[i] + 1) i++;
    out.push(from === sorted[i] ? `${from + 1}` : `${from + 1}-${sorted[i] + 1}`);
  }
  return out.length > 12 ? `${out.slice(0, 12).join(', ')}, dan lainnya` : out.join(', ');
}

/** Pindaian yang hanya ditempeli nomor atau cap: isinya tetap perlu dikenali. */
const isStampedScan = (info) => info.kind === 'mixed' && !info.hidden && info.visible < 300 && info.imageArea >= 0.7;

function planPage(info, mode) {
  if (info.kind === 'blank') return 'blank';
  if (mode === 'force') return 'ocr';
  if (info.ocr) return 'skip';
  return info.kind === 'scan' || isStampedScan(info) ? 'ocr' : 'skip';
}

/**
 * @param {object} payload
 *   mode: 'auto' melewati halaman yang sudah punya teks; 'force' mengenali semuanya dan mengganti lapisan OCR lama.
 *   deskew: luruskan halaman pindaian yang miring (hanya PDF; dokumen bertanda tangan tidak diluruskan).
 * Halaman yang sudah dikenali dicatat (ocr-checkpoint.js), jadi pekerjaan yang dibatalkan atau terhenti dilanjutkan
 * saat dokumen yang sama dikenali lagi. `resumedCount` = berapa dari `recognizedCount` yang berasal dari catatan itu.
 */
async function runOcrPdf(
  { filePath, password = '', language = 'ind+eng', dpi = 300, pageRange = '', mode = 'auto', deskew = true, outputType = 'pdf', outputPath = null } = {},
  onProgress = null
) {
  let pdfDoc = null;
  try {
    const lang = requireLanguage(language);
    if (!['pdf', 'txt', 'docx'].includes(outputType)) throw new Error(`Jenis keluaran "${outputType}" tidak dikenal. Pilih pdf, txt, atau docx.`);
    if (!['auto', 'force'].includes(mode)) throw new Error(`Mode OCR "${mode}" tidak dikenal. Pilih auto atau force.`);
    const mupdf = await core.getMuPDF();
    const stamp = stampOf(filePath);
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = pdfDoc.countPages();
    if (!pageCount) throw new Error('Dokumen ini tidak punya halaman.');
    const indices = core.parsePageRange(pageRange, pageCount).sort((a, b) => a - b);
    const signed = core.hasDigitalSignatures(pdfDoc);
    const asPdf = outputType === 'pdf';
    const warnings = [];

    // ---- Rencana per halaman ----
    const plan = new Map();
    for (const [n, pageIndex] of indices.entries()) {
      const info = inspectPageSafely(mupdf, pdfDoc, pageIndex);
      plan.set(pageIndex, { info, action: planPage(info, mode) });
      if (n % 25 === 24) await breathe();
    }
    const todo = indices.filter((i) => plan.get(i).action === 'ocr');
    const results = new Map();
    // Hanya yang memengaruhi pengenalan sebuah halaman. Rentang halaman dan jenis hasil tidak: halaman yang sama tetap terpakai.
    const checkpoint = todo.length ? await openCheckpoint({ filePath, password, stamp, settings: { language: lang, dpi, deskew: deskew !== false } }) : null;
    for (const [n, pageIndex] of todo.entries()) {
      const rec = checkpoint?.load(pageIndex);
      if (rec) results.set(pageIndex, { rec });
      if (n % 50 === 49) await breathe();
    }
    const resumed = new Set(results.keys()); // termasuk yang ternyata tanpa tulisan
    const rest = todo.filter((i) => !resumed.has(i));
    let done = indices.length - rest.length;
    const report = (pageIndex, message, stage = 'ocr') =>
      onProgress?.({ current: done, total: indices.length, pageNumber: pageIndex + 1, percent: stage === 'done' ? 100 : Math.min(99, Math.round((done / indices.length) * 100)), stage, message });

    // ---- Kenali ----
    const recognizeOne = async (pageIndex) => {
      let page = null;
      try {
        page = pdfDoc.loadPage(pageIndex);
        const rec = await recognizeArea(mupdf, page, { area: page.getBounds(), language: lang, dpi, deskew: deskew !== false });
        results.set(pageIndex, { rec });
        checkpoint?.save(pageIndex, rec);
      } catch (err) {
        core.reportError('pdf-ocr-engine', err);
        if (core.isOutOfMemory(err)) results.set(pageIndex, { error: 'Memori tidak cukup untuk mengenali halaman ini. Tutup dokumen lain, lalu coba lagi.', code: 'OUT_OF_MEMORY' });
        else results.set(pageIndex, { error: /[Hh]alaman|OCR/.test(err?.message || '') ? err.message : 'Halaman ini rusak sehingga tidak bisa digambar.' });
      } finally {
        destroyQuietly(page);
      }
      done++;
      report(pageIndex, `Mengenali teks halaman ${pageIndex + 1}`);
    };
    if (rest.length) {
      report(rest[0], resumed.size ? `Melanjutkan, ${resumed.size} halaman sudah dikenali sebelumnya` : 'Menyiapkan mesin OCR', 'prepare');
      await recognizeAll(rest, recognizeOne);
    }
    const failedPages = todo.filter((i) => results.get(i).error);
    if (todo.length && failedPages.length === todo.length) {
      const { error, code } = results.get(todo[0]);
      throw Object.assign(new Error(error), code && { code });
    }

    // ---- Tulis lapisan teks & rangkum ----
    let sharedFont = null;
    const getFont = (pageObj) => {
      if (sharedFont) return sharedFont;
      pageFonts(pageObj)?.forEach((ref) => {
        const base = ref.isDictionary() ? ref.get('BaseFont') : ref;
        if (!sharedFont && ref.isIndirect() && base.isName() && base.asName() === OCR_FONT) sharedFont = ref;
      });
      sharedFont ||= createOcrFont(mupdf, pdfDoc);
      return sharedFont;
    };
    const pages = [];
    const texts = [];
    const allWords = [];
    const notes = { mixed: [], reduced: [], straightened: [], tilted: [], foreign: [], corrected: [], kept: [] };
    let changed = false;

    for (const pageIndex of indices) {
      const { info, action } = plan.get(pageIndex);
      const entry = { pageIndex, status: 'skipped', words: 0, confidence: 0 };
      pages.push(entry);
      let lines = [];
      let size = [595, 842];
      let page = null;
      try {
        page = pdfDoc.loadPage(pageIndex);
        const bounds = page.getBounds();
        size = [bounds[2] - bounds[0], bounds[3] - bounds[1]];
        if (action === 'blank') entry.status = 'blank';
        else if (action === 'skip') {
          entry.reason = info.ocr ? 'ocr' : 'text';
          lines = existingLines(mupdf, page);
          if (info.kind === 'mixed') notes.mixed.push(pageIndex);
        } else if (results.get(pageIndex).error) {
          entry.status = 'failed';
          entry.error = results.get(pageIndex).error;
          lines = info.visible || info.hidden || info.ocr ? existingLines(mupdf, page) : [];
        } else {
          const { rec } = results.get(pageIndex);
          if (rec.reduced) notes.reduced.push(pageIndex);
          const found = rec.lines.length;
          let kept = rec;
          let after = null;
          let original = [];
          if (found) {
            // Untuk teks/Word dokumennya tidak disimpan, tetapi lapisan lama tetap harus dicabut supaya teksnya tidak ganda.
            const applied = applyLayer(mupdf, pdfDoc, pageIndex, rec, info, { allowStraighten: asPdf && deskew !== false && !signed, getFont });
            kept = applied.rec;
            after = applied.after;
            original = applied.original;
            changed ||= applied.words > 0 || info.ocr || info.hidden > 0;
            if (applied.straightened) {
              entry.straightened = rec.angle;
              notes.straightened.push(pageIndex);
            }
            if (applied.replaced.foreign) notes.foreign.push(pageIndex);
            if (applied.replaced.corrected) notes.corrected.push(pageIndex);
          } else {
            original = existingLines(mupdf, page);
          }
          const recognized = toPublicLines(kept, bounds, after);
          const words = recognized.flatMap((l) => l.words);
          if (words.length && Math.abs(rec.angle) > 45) notes.tilted.push(pageIndex);
          entry.words = words.length;
          entry.confidence = Math.round(averageConfidence(words));
          entry.status = words.length ? 'recognized' : found ? 'skipped' : 'blank';
          if (entry.status === 'skipped') entry.reason = 'text';
          if (!found && info.ocr) notes.kept.push(pageIndex);
          words.forEach((w) => allWords.push({ pageIndex, ...w }));
          lines = recognized;
          // Teks asli di halaman campuran ikut disertakan; tanpa ini hasil teks/Word kehilangan isi.
          if (original.length) {
            const shift = 1 + Math.max(0, ...recognized.map((l) => l.paragraph));
            lines = [...original.map((l) => ({ ...l, paragraph: l.paragraph + shift })), ...recognized].sort((a, b) => a.yNorm - b.yNorm || a.xNorm - b.xNorm);
          }
        }
      } catch (err) {
        if (action === 'ocr' && asPdf) throw err; // halaman bisa setengah ditulis: lebih baik gagal daripada menyimpan berkas rusak
        core.reportError('pdf-ocr-engine', err);
        entry.status = 'failed';
        entry.error = 'Halaman ini rusak sehingga teksnya tidak bisa dibaca.';
      } finally {
        destroyQuietly(page);
      }
      texts.push({ pageIndex, lines, width: size[0], height: size[1], text: plainText(lines) });
      if (pages.length % 20 === 0) await breathe();
    }

    // ---- Simpan ----
    const fallbackPath = core.siblingPath(filePath, '_ocr', `.${outputType}`);
    const fullText = texts.map((t) => `--- Halaman ${t.pageIndex + 1} ---\n${t.text}`).join('\n\n');
    let saved;
    if (asPdf && changed) {
      saved = core.savePdfDocument(pdfDoc, { outputPath, fallbackPath });
    } else {
      // Tanpa perubahan, salinan byte-per-byte menjaga dokumen (dan tanda tangannya) persis seperti aslinya.
      const bytes = asPdf ? fs.readFileSync(filePath) : outputType === 'docx' ? await buildDocx(texts) : Buffer.from(`${fullText.replace(/\r?\n/g, '\r\n')}\r\n`, 'utf8');
      const finalPath = core.resolveSavePath(outputPath, fallbackPath);
      core.writeFileAtomically(finalPath, bytes);
      saved = { outputPath: finalPath, outputFileName: path.basename(finalPath), outputSize: bytes.length };
    }

    checkpoint?.clear();

    // ---- Laporan ----
    const byStatus = (status) => pages.filter((p) => p.status === status).map((p) => p.pageIndex);
    const failed = byStatus('failed');
    const recognized = byStatus('recognized');
    if (failed.length) warnings.push(`Halaman ${describePages(failed)} gagal dikenali dan dibiarkan apa adanya.`);
    if (!recognized.length) {
      warnings.push(
        byStatus('skipped').length
          ? `Tidak ada teks baru: halaman yang dipilih sudah punya teks.${mode === 'auto' ? ' Pakai mode paksa bila ingin mengenali ulang.' : ''}`
          : 'Tidak ada tulisan yang dikenali di halaman yang dipilih.'
      );
    }
    if (notes.mixed.length) warnings.push(`Halaman ${describePages(notes.mixed)} sudah punya teks sehingga dilewati; tulisan di dalam gambarnya belum dikenali. Pakai mode paksa untuk mengenalinya.`);
    if (notes.reduced.length) warnings.push(`Halaman ${describePages(notes.reduced)} terlalu besar, jadi dikenali dengan resolusi lebih rendah dari ${dpi} dpi.`);
    if (notes.tilted.length) warnings.push(`Tulisan di halaman ${describePages(notes.tilted)} rebah atau terbalik. Teksnya tetap dikenali; putar halaman itu agar mudah dibaca.`);
    if (notes.foreign.length) warnings.push(`Teks tersembunyi bawaan di halaman ${describePages(notes.foreign)} diganti dengan hasil OCR baru.`);
    if (notes.corrected.length) warnings.push(`Koreksi OCR manual di halaman ${describePages(notes.corrected)} ikut terganti.`);
    if (notes.kept.length) warnings.push(`Tidak ada tulisan terbaca di halaman ${describePages(notes.kept)}, jadi lapisan OCR lamanya dipertahankan.`);
    if (!asPdf && core.isEncrypted(pdfDoc)) warnings.push(`PDF asalnya berpassword, tetapi berkas ${outputType.toUpperCase()} ini tidak terlindungi.`);
    if (saved.warnings) warnings.push(...saved.warnings);

    const average = averageConfidence(allWords);
    const lowConfidence = allWords
      .filter((w) => w.confidence < LOW_CONFIDENCE)
      .sort((a, b) => a.confidence - b.confidence)
      .slice(0, MAX_LOW_CONFIDENCE);
    done = indices.length;
    report(indices[indices.length - 1], 'Selesai', 'done');
    const { warnings: _saved, ...file } = saved;
    return {
      ok: true,
      ...file,
      outputType,
      pages,
      recognizedCount: recognized.length,
      resumedCount: recognized.filter((i) => resumed.has(i)).length,
      skippedCount: byStatus('skipped').length,
      blankCount: byStatus('blank').length,
      failedCount: failed.length,
      straightenedCount: notes.straightened.length,
      averageConfidence: Math.round(average),
      lowConfidence,
      text: fullText.slice(0, MAX_TEXT),
      textTruncated: fullText.length > MAX_TEXT,
      // kunci lama
      pagesProcessed: indices.length,
      totalWords: allWords.length,
      avgConfidence: Math.round(average),
      extractedText: fullText,
      ...(warnings.length ? { warnings } : {}),
    };
  } catch (err) {
    return core.failure(err, 'Gagal menjalankan OCR.');
  } finally {
    destroyQuietly(pdfDoc);
    await releaseIdleWorkers();
  }
}

// ============================================================================
// 8. KOREKSI HASIL OCR
// ============================================================================
/**
 * Kata-kata lapisan OCR di satu halaman beserta letaknya. Posisi diambil dari hasil gambar MuPDF, bukan dari angka di
 * aliran isi, jadi tetap benar walau halaman sudah diputar, dipotong, atau isinya dibungkus ulang mesin lain.
 */
function readLayerWords(mupdf, pdfDoc, page, pageObj) {
  const parts = contentParts(pageObj).map((ref) => ({ ref, source: readPart(ref) }));
  const words = [];
  parts.forEach((part, partIndex) => {
    for (const m of part.source.matchAll(WORD_PATTERN)) {
      const text = m[4].match(/.{4}/g).map((h) => String.fromCharCode(parseInt(h, 16))).join('');
      words.push({ partIndex, at: m.index, length: m[0].length, matrix: m[2].trim(), tz: Number(m[3]), text, space: (m[5] || '').trim(), glyphs: text.length + (m[5] ? 1 : 0) });
    }
  });
  const glyphs = [];
  const device = new mupdf.Device({
    ignoreText(text, ctm) {
      try {
        text.walk({
          showGlyph(font, trm, _gid, ucs) {
            const own = font.getName().includes(OCR_FONT);
            destroyQuietly(font);
            if (own) glyphs.push({ trm: mupdf.Matrix.concat(trm, ctm), ucs });
          },
        });
      } finally {
        destroyQuietly(text);
      }
    },
  });
  try {
    page.runPageContents(device, mupdf.Matrix.identity);
    device.close();
  } finally {
    destroyQuietly(device);
  }
  let g = 0;
  for (const word of words) {
    const first = glyphs[g];
    if (!first || first.ucs !== word.text.charCodeAt(0)) throw new Error('Lapisan OCR di halaman ini sudah ditulis ulang (misalnya oleh sensor atau program lain). Jalankan OCR ulang dengan mode paksa.');
    word.trm = first.trm;
    word.box = hullThrough(first.trm, [0, FONT_DESCENT, naturalWidth(mupdf, word.text), FONT_ASCENT]);
    g += word.glyphs;
  }
  if (g !== glyphs.length) throw new Error('Lapisan OCR di halaman ini sudah ditulis ulang (misalnya oleh sensor atau program lain). Jalankan OCR ulang dengan mode paksa.');
  return { parts, words };
}

/**
 * Ganti kata di lapisan OCR buatan aplikasi ini. Gambar pindaiannya tidak berubah.
 * Jumlah kata sama: diganti satu-satu. Berbeda: kata-kata di kotak itu (satu baris) digabung menjadi teks baru.
 */
async function correctOcrText({ filePath, password = '', corrections = [], outputPath = null } = {}, onProgress = null) {
  let pdfDoc = null;
  try {
    if (!Array.isArray(corrections) || !corrections.length) throw new Error('Belum ada koreksi yang diisi.');
    const mupdf = await core.getMuPDF();
    pdfDoc = core.openAuthenticatedPdf(mupdf, filePath, password);
    const pageCount = pdfDoc.countPages();
    const byPage = new Map();
    corrections.forEach((c, index) => {
      const pageIndex = finiteOr(c?.pageIndex, -1);
      if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) throw new Error(`Koreksi ke-${index + 1} menunjuk halaman yang tidak ada.`);
      if (![c.xNorm, c.yNorm, c.wNorm, c.hNorm].every((v) => Number.isFinite(finiteOr(v, NaN)))) throw new Error(`Koreksi ke-${index + 1} tidak punya letak yang lengkap.`);
      if (!byPage.has(pageIndex)) byPage.set(pageIndex, []);
      byPage.get(pageIndex).push({ ...c, index });
    });

    const skipped = [];
    let correctedCount = 0;
    let removedCount = 0;
    let n = 0;
    for (const [pageIndex, list] of byPage) {
      const page = pdfDoc.loadPage(pageIndex);
      try {
        const pageObj = pdfDoc.findPage(pageIndex);
        const { parts, words } = readLayerWords(mupdf, pdfDoc, page, pageObj);
        if (!words.length) {
          list.forEach((c) => skipped.push({ index: c.index, pageIndex, reason: 'Halaman ini tidak punya lapisan OCR yang bisa dikoreksi. Jalankan OCR dengan mode paksa dulu.' }));
          continue;
        }
        const frame = core.getPageFrame(mupdf, page);
        const edits = new Map();
        for (const c of list) {
          const box = frame.fitzRectFromNorm({ xNorm: +c.xNorm, yNorm: +c.yNorm, wNorm: +c.wNorm, hNorm: +c.hNorm });
          const hit = words.filter((w) => !edits.has(w) && overlap(w.box, box) >= areaOf(w.box) * 0.5);
          // Kotak bisa lebih kecil dari katanya: ambil satu kata yang paling banyak tertutup.
          if (!hit.length) {
            const near = words.filter((w) => !edits.has(w)).map((w) => ({ w, o: overlap(w.box, box) })).sort((a, b) => b.o - a.o)[0];
            if (near && near.o >= areaOf(box) * 0.5 && near.o > 0) hit.push(near.w);
          }
          const tokens = String(c.text ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b\ufeff]/g, ' ').split(/\s+/).filter(Boolean);
          const skip = (reason) => skipped.push({ index: c.index, pageIndex, reason });
          if (!hit.length) skip('Tidak ada kata OCR di kotak ini.');
          else if (/[\ud800-\udfff]/.test(tokens.join(''))) skip('Emoji dan simbol langka tidak didukung di lapisan OCR.');
          else if (!tokens.length) {
            hit.forEach((w) => edits.set(w, ''));
            removedCount += hit.length;
          } else if (tokens.length === hit.length) {
            hit.forEach((w, i) => edits.set(w, wordOps(mupdf, w, tokens[i], naturalWidth(mupdf, w.text), w.space)));
            correctedCount++;
          } else {
            const [first] = hit;
            const last = hit[hit.length - 1];
            const inverse = mupdf.Matrix.invert(first.trm);
            const end = apply(mupdf.Matrix.concat(last.trm, inverse), naturalWidth(mupdf, last.text), 0);
            if (Math.abs(end[1]) > 0.5 || end[0] <= 0) {
              skip('Kotak ini mencakup beberapa baris. Koreksi satu baris saja.');
              continue;
            }
            hit.forEach((w) => edits.set(w, ''));
            edits.set(first, wordOps(mupdf, first, tokens.join(' '), end[0], last.space));
            correctedCount++;
          }
        }
        if (edits.size) {
          const refs = parts.map(({ ref, source }, partIndex) => {
            const mine = words.filter((w) => w.partIndex === partIndex && edits.has(w));
            if (!mine.length) return ref;
            let out = '';
            let from = 0;
            for (const w of mine) {
              out += source.slice(from, w.at) + edits.get(w);
              from = w.at + w.length;
            }
            out += source.slice(from);
            return isLayerPart(ref) ? newLayerPart(pdfDoc, out) : pdfDoc.addStream(Buffer.from(out, 'latin1'), {});
          });
          writeContents(pdfDoc, pageObj, refs);
        }
      } finally {
        destroyQuietly(page);
      }
      onProgress?.({ current: ++n, total: byPage.size, stage: 'correct', message: `Memperbaiki teks halaman ${pageIndex + 1}` });
      await breathe();
    }
    if (!correctedCount && !removedCount) throw new Error(skipped[0]?.reason || 'Tidak ada kata yang diperbaiki.');
    const saved = core.savePdfDocument(pdfDoc, { outputPath, fallbackPath: core.siblingPath(filePath, '_koreksi') });
    const warnings = [...skipped.map((s) => `Koreksi ke-${s.index + 1} (halaman ${s.pageIndex + 1}) dilewati: ${s.reason}`), ...(saved.warnings || [])];
    return { ok: true, ...saved, correctedCount, removedCount, skipped, ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    return core.failure(err, 'Gagal menyimpan koreksi OCR.');
  } finally {
    destroyQuietly(pdfDoc);
  }
}

/** Kata pengganti selebar `width` (satuan em kata lama), ditandai sebagai koreksi. */
function wordOps(mupdf, word, text, width, space) {
  const tz = Math.max(1, (word.tz * width) / naturalWidth(mupdf, text));
  return `/PSPOcrC BMC ${word.matrix} Tm ${num(tz)} Tz <${hexOf(text)}> Tj${space ? ` ${space}` : ''} EMC`;
}

module.exports = {
  inspectOcrPages, runOcrPdf, correctOcrText, ocrRegion, recognizePage, recognizeRegion, inspectPageSafely, releaseOcrWorkers,
  // Dipakai juga oleh pdf-scan-engine.js
  inspectPage, isStampedScan, estimateSkew, uprightMatrix, renderGray, contentParts, wrapContents, writeContents,
};
