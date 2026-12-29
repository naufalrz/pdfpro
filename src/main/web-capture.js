// ============================================================================
// WEB CAPTURE — halaman web dari alamatnya menjadi PDF.
//
// Halaman dibuka di jendela tersembunyi yang terkurung: tanpa akses ke berkas, tanpa izin apa pun (kamera, lokasi,
// pemberitahuan), tanpa suara dan kotak pesan. Cookie-nya hanya ada di memori dan dibuang sesudah selesai, jadi
// situsnya melihat pengunjung baru, bukan akun pengguna di browser.
//
// Berjalan di proses utama karena membutuhkan BrowserWindow.
// ============================================================================
const fs = require('node:fs');
const path = require('node:path');
const core = require('./pdf-core');

const PARTITION = 'pdfpro-tangkap-web'; // tanpa awalan "persist:", jadi tidak pernah ditulis ke disk
const PAPERS = { a3: [297, 420], a4: [210, 297], a5: [148, 210], f4: [215, 330], letter: [215.9, 279.4], legal: [215.9, 355.6] };
const MARGIN = 0.4; // inci
const SCREEN_WIDTH = 1200;
const LOAD_LIMIT = 60_000;
const PRINT_LIMIT = 180_000;
const PAPER_LOOK = [{ name: 'prefers-color-scheme', value: 'light' }]; // situsnya untuk kertas, jadi tidak ikut tema gelap aplikasi ini

class WebError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WebError';
    this.code = code;
  }
}

const cancelled = () => Object.assign(new Error('Dibatalkan.'), { cancelled: true });

/** "contoh.co.id/berita" → ['https://contoh.co.id/berita', 'http://contoh.co.id/berita']: alamat yang dicoba berurutan. */
function addressesOf(text) {
  const typed = String(text || '').trim().replace(/^[<"'“]+|[>"'”]+$/g, '');
  if (!typed) throw new WebError('INVALID_ADDRESS', 'Isi alamat halaman webnya dulu.');
  const scheme = /^([a-z][a-z0-9+.-]*):(?!\d)/i.exec(typed)?.[1].toLowerCase();
  if (scheme && !['http', 'https'].includes(scheme)) throw new WebError('INVALID_ADDRESS', 'Hanya alamat web yang diawali http atau https yang bisa diambil.');
  const candidates = scheme ? [typed] : [`https://${typed}`, `http://${typed}`];
  return candidates.map((candidate) => {
    let url = null;
    try {
      url = new URL(candidate);
    } catch {
      // dijelaskan di bawah
    }
    if (!url?.hostname || /\s/.test(typed)) throw new WebError('INVALID_ADDRESS', `"${typed.slice(0, 80)}" bukan alamat web yang benar. Contoh: www.contoh.co.id/berita`);
    return url.href;
  });
}

/** Alamat untuk ditampilkan: tanpa nama pengguna dan password yang mungkin tertulis di dalamnya. */
function shownAddress(href) {
  const url = new URL(href);
  url.username = '';
  url.password = '';
  let text = url.href;
  try {
    text = decodeURI(text);
  } catch {
    // karakter yang tidak bisa dibaca dibiarkan tersandi
  }
  return text;
}

/** Penyebab kegagalan jaringan menurut Chromium, dalam kalimat yang bisa ditindaklanjuti. */
function networkProblem(code, host) {
  if (/NAME_NOT_RESOLVED|DNS/.test(code)) return `Situs "${host}" tidak ditemukan. Periksa ejaan alamatnya.`;
  if (/INTERNET_DISCONNECTED|NETWORK_CHANGED|PROXY/.test(code)) return 'Komputer ini sedang tidak tersambung ke internet.';
  if (/CERT|SSL/.test(code)) return `Sertifikat keamanan situs "${host}" tidak sah, jadi halamannya tidak diambil.`;
  if (/REDIRECT/.test(code)) return 'Situs itu mengalihkan alamatnya berputar-putar, jadi halamannya tidak bisa dibuka.';
  if (/CONNECTION|TIMED_OUT|UNREACHABLE|EMPTY_RESPONSE|ADDRESS/.test(code)) return `Situs "${host}" tidak menjawab. Coba lagi nanti, atau periksa alamatnya.`;
  return 'Halaman itu tidak bisa dibuka.';
}

function statusProblem(status) {
  if (status === 401 || status === 403) return `Halaman itu hanya bisa dibuka sesudah login, atau aksesnya dibatasi (kode ${status}).`;
  if (status === 404 || status === 410) return `Halaman itu tidak ada di situsnya (kode ${status}).`;
  if (status === 429) return 'Situs itu sedang membatasi pengunjung. Coba lagi beberapa menit lagi (kode 429).';
  return `Situs itu menjawab dengan kesalahan (kode ${status}). Coba lagi nanti.`;
}

/** Janji yang menyerah sesudah `ms` (waktu komputer tidur tidak dihitung) atau saat pengguna membatalkan. */
function within(promise, ms, signal, onTimeout) {
  return new Promise((resolve, reject) => {
    const finish = (settle, value) => {
      relax();
      signal?.removeEventListener('abort', stop);
      settle(value);
    };
    const stop = () => finish(reject, cancelled());
    const relax = core.awakeTimeout(() => {
      try {
        finish(resolve, onTimeout());
      } catch (err) {
        finish(reject, err);
      }
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
    promise.then((value) => finish(resolve, value), (err) => finish(reject, err));
    if (signal?.aborted) stop();
  });
}

/**
 * Dijalankan di dalam halaman: digulir sampai bawah supaya gambar yang dimuat belakangan ikut ada, lalu bagian yang
 * melayang dilepas dari layar. Tanpa itu kepala situs, bilah cookie, dan tombol obrolan tercetak menimpa isi setiap halaman.
 */
async function settlePage(limit) {
  const pause = (ms) => new Promise((done) => setTimeout(done, ms));
  const until = performance.now() + limit;
  const step = Math.max(200, window.innerHeight * 0.8);
  for (let y = 0, screens = 0; y < document.documentElement.scrollHeight && screens < 80 && performance.now() < until; y += step, screens++) {
    window.scrollTo(0, y);
    await pause(90);
  }
  window.scrollTo(0, 0);
  const waiting = [...document.images].filter((image) => !image.complete);
  await Promise.race([Promise.all(waiting.map((image) => new Promise((done) => ['load', 'error'].forEach((type) => image.addEventListener(type, done, { once: true }))))), pause(Math.max(500, until - performance.now()))]);
  await Promise.race([document.fonts.ready, pause(3000)]);
  let floating = 0;
  for (const node of document.querySelectorAll('body *')) {
    const style = getComputedStyle(node);
    if (style.position === 'sticky') node.style.setProperty('position', 'relative', 'important');
    if (style.position !== 'fixed' || style.display === 'none') continue;
    const box = node.getBoundingClientRect();
    const seen = box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && style.opacity !== '0';
    const header = box.top <= 1 && box.width > window.innerWidth * 0.5 && box.height < window.innerHeight * 0.4;
    if (header) node.style.setProperty('position', 'absolute', 'important');
    else {
      node.style.setProperty('display', 'none', 'important');
      if (seen && node.innerText?.trim()) floating++;
    }
  }
  return { floating, missing: [...document.images].filter((image) => image.currentSrc && image.complete && !image.naturalWidth).length };
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function footerOf(address, enlarge) {
  const taken = new Date().toLocaleString('id-ID', { dateStyle: 'long', timeStyle: 'short' });
  return (
    '<div style="box-sizing:border-box;width:100%;padding:0 12mm;display:flex;gap:8mm;font:7pt Arial,sans-serif;color:#555;zoom:' +
    `${enlarge}">` +
    `<span style="flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">${escapeHtml(address)}</span>` +
    `<span>Diambil ${escapeHtml(taken)}</span><span><span class="pageNumber"></span>/<span class="totalPages"></span></span></div>`
  );
}

/** Tunggu sampai halamannya berhenti memuat; situs sering berpindah alamat sendiri sesaat sesudah terbuka. */
async function quiet(webContents, signal) {
  await within(new Promise((done) => setTimeout(done, 300)), 5000, signal, () => null);
  if (!webContents.isLoadingMainFrame()) return;
  await within(new Promise((done) => webContents.once('did-stop-loading', done)), 20_000, signal, () => null);
}

/** Buka `href` di jendelanya. Mengembalikan { finished } atau { pdf } bila alamat itu ternyata file PDF. */
async function load(win, href, { signal, folder, loadLimit }) {
  const { webContents } = win;
  const { hostname } = new URL(href);
  let status = 0;
  let arrived = false; // isi halamannya sudah mulai tampil
  const onNavigate = (_event, _url, code) => (status = code);
  const onReady = () => (arrived = true);
  let onDownload = null;
  const download = new Promise((resolve, reject) => {
    onDownload = (_event, item, source) => {
      if (source !== webContents) return;
      const pdf = /\bpdf\b/i.test(item.getMimeType()) || /\.pdf$/i.test(item.getFilename());
      if (!pdf) {
        item.cancel();
        reject(new WebError('NOT_A_PAGE', `Alamat itu berisi file "${item.getFilename()}", bukan halaman web. Unduh lewat browser, lalu tambahkan filenya di sini.`));
        return;
      }
      const target = path.join(folder, 'unduhan.pdf');
      item.setSavePath(target);
      signal?.addEventListener('abort', () => item.cancel(), { once: true });
      item.once('done', (_e, state) => (state === 'completed' ? resolve({ pdf: target, name: item.getFilename() }) : reject(new WebError('NETWORK', 'File PDF di alamat itu gagal diunduh.'))));
    };
  });
  download.catch(() => {}); // bisa gagal sesudah halamannya selesai diproses
  webContents.on('did-navigate', onNavigate);
  webContents.on('dom-ready', onReady);
  webContents.session.on('will-download', onDownload);
  try {
    const page = webContents.loadURL(href).then(
      () => ({ finished: true }),
      (err) => {
        const code = String(err?.code || err?.message || '');
        // Dialihkan lagi oleh halamannya sendiri, atau menjadi unduhan: hasil sebenarnya datang dari peristiwa lain.
        if (/ABORTED|ERR_FAILED/.test(code)) return within(download, 5000, signal, () => ({ finished: arrived })).then((r) => (r.pdf || r.finished ? r : Promise.reject(new WebError('NETWORK', 'Halaman itu tidak bisa dibuka.'))));
        core.reportError('web-capture', `halaman tidak terbuka: ${/ERR_[A-Z_]+/.exec(code)?.[0] || 'tanpa kode'}`); // alamatnya sendiri tidak dicatat
        throw new WebError(/CERT|SSL/.test(code) ? 'CERTIFICATE' : 'NETWORK', networkProblem(code, hostname));
      }
    );
    page.catch(() => {});
    const result = await within(Promise.race([page, download]), loadLimit, signal, () => {
      if (!arrived) throw new WebError('NETWORK', `Situs "${hostname}" terlalu lama menjawab. Coba lagi nanti.`);
      return { finished: false }; // halamannya sudah tampil; yang tersisa biasanya iklan atau pelacak
    });
    if (!result.pdf && status >= 400) throw new WebError('HTTP', statusProblem(status));
    return result;
  } finally {
    webContents.off('did-navigate', onNavigate);
    webContents.off('dom-ready', onReady);
    webContents.session.off('will-download', onDownload);
  }
}

/** Jendela tersembunyi tanpa hak apa pun; halaman di dalamnya tidak bisa membuka jendela, aplikasi, atau kotak pesan. */
function openCage(BrowserWindow, width) {
  const win = new BrowserWindow({
    width,
    height: 1000,
    show: false,
    // Dibuka seperti di layar beresolusi dua kali lipat: di layar biasa, situs mengirim gambar versi kecil yang buram di kertas.
    webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: false, disableDialogs: true, backgroundThrottling: false, offscreen: { deviceScaleFactor: 2 }, autoplayPolicy: 'document-user-activation-required' },
  });
  const { webContents } = win;
  const { session } = webContents;
  session.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  // Tanpa ini Chromium membuka PDF di penampilnya sendiri, dan yang tercetak bingkai penampil itu.
  session.webRequest.onHeadersReceived((details, answer) => {
    const headers = details.responseHeaders || {};
    const type = Object.keys(headers).find((name) => name.toLowerCase() === 'content-type');
    const pdf = details.resourceType === 'mainFrame' && type && /application\/pdf/i.test(String(headers[type]));
    if (pdf && !Object.keys(headers).some((name) => name.toLowerCase() === 'content-disposition')) headers['Content-Disposition'] = ['attachment'];
    answer({ responseHeaders: headers });
  });
  webContents.setAudioMuted(true);
  webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  webContents.setUserAgent(webContents.getUserAgent().replace(/ (?!Mozilla|AppleWebKit|Chrome|Safari)[\w.-]+\/[\w.-]+/g, ''));
  webContents.on('will-prevent-unload', (event) => event.preventDefault());
  webContents.on('select-client-certificate', (event, _url, _list, choose) => {
    event.preventDefault(); // tanpa ini Electron mengirim sertifikat pertama milik pengguna
    choose();
  });
  for (const type of ['will-navigate', 'will-redirect', 'will-frame-navigate']) {
    webContents.on(type, (event, url) => {
      if (!/^(https?|about|data|blob):/i.test(event.url || url || '')) event.preventDefault();
    });
  }
  return win;
}

/** Kecilkan semua halaman ke ukuran `size` (titik); tautan dan daftar isinya ikut menyesuaikan. */
async function shrink(bytes, size, { folder, callJob }) {
  const [wide, small] = ['lebar.pdf', 'pas.pdf'].map((name) => path.join(folder, name));
  try {
    fs.writeFileSync(wide, bytes);
    const res = await callJob('resizePages', { filePath: wide, size, mode: 'fit', orientation: 'asis', outputPath: small });
    if (res.cancelled) throw cancelled();
    if (!res.ok) throw new WebError('RESIZE', res.error);
    return fs.readFileSync(small);
  } finally {
    for (const file of [wide, small]) fs.rmSync(file, { force: true });
  }
}

/**
 * Ambil halaman web sebagai PDF di folder sementara.
 *
 * @param {object} payload { url, pageSize:'a4', landscape, footer:true, look:'print'|'screen' }
 *   look 'screen' memakai rupa halaman di layar; 'print' memakai rupa cetak yang disiapkan situsnya.
 * @returns {{ok, filePath, title, url, pageCount, warnings?}}
 */
async function captureWebPage({ url = '', pageSize = 'a4', landscape = false, footer = true, look = 'print' } = {}, onProgress, { BrowserWindow, makeTempDir, callJob, signal, loadLimit = LOAD_LIMIT } = {}) {
  let win = null;
  let clear = null;
  try {
    const addresses = addressesOf(url);
    const size = PAPERS[String(pageSize).toLowerCase()] || PAPERS.a4;
    const [width, height] = (landscape ? [...size].reverse() : size).map((mm) => mm / 25.4);
    // Di lebar kertas, situs menampilkan susunan untuk ponsel. Supaya susunannya seperti di layar komputer, halamannya
    // dicetak di kertas yang lebih lebar, lalu dikecilkan ke kertas yang dipilih.
    const enlarge = look === 'screen' ? Math.max(1, SCREEN_WIDTH / ((width - 2 * MARGIN) * 96)) : 1;
    const folder = makeTempDir('web');
    const { hostname } = new URL(addresses[0]);
    onProgress?.({ stage: 'open', current: 0, total: 3, message: `Membuka ${hostname}` });

    win = openCage(BrowserWindow, SCREEN_WIDTH);
    const { webContents } = win;
    clear = () => webContents.session.clearStorageData().catch(() => {});
    await webContents.loadURL('about:blank'); // tanpa halaman apa pun, perintah di bawah kadang tidak sampai
    webContents.debugger.attach('1.3');
    await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: PAPER_LOOK });
    let loaded = null;
    for (const [i, address] of addresses.entries()) {
      try {
        loaded = await load(win, address, { signal, folder, loadLimit });
        break;
      } catch (err) {
        // Situs lama kadang hanya melayani http; alamat yang ditulis lengkap oleh pengguna dipakai apa adanya.
        if (err.cancelled || !['NETWORK', 'CERTIFICATE'].includes(err.code) || i === addresses.length - 1) throw err;
        const first = err;
        loaded = await load(win, addresses[i + 1], { signal, folder, loadLimit }).catch((again) => Promise.reject(again.cancelled || again.code === 'HTTP' ? again : first));
        break;
      }
    }

    const warnings = [];
    let bytes = null;
    let title = '';
    let address = shownAddress(addresses[0]);
    if (loaded.pdf) {
      bytes = fs.readFileSync(loaded.pdf);
      title = path.basename(loaded.name, path.extname(loaded.name));
      warnings.push('Alamat itu berisi file PDF, jadi filenya diambil apa adanya.');
    } else {
      if (!loaded.finished) {
        webContents.stop(); // selama masih memuat, Electron menunda semua perintah ke halamannya
        warnings.push('Sebagian isi halaman belum selesai dimuat sesudah satu menit. Periksa kelengkapannya.');
      }
      if (look === 'screen') await webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { media: 'screen', features: PAPER_LOOK });
      onProgress?.({ stage: 'load', current: 1, total: 3, message: 'Memuat gambar di halaman' });
      let state = null;
      for (let attempt = 0; !state && attempt < 2; attempt++) {
        if (loaded.finished) await quiet(webContents, signal);
        state = await within(webContents.executeJavaScriptInIsolatedWorld(7, [{ code: `(${settlePage})(15000)` }]), 25_000, signal, () => ({})).catch((err) => {
          if (err.cancelled) throw err;
          return null; // halamannya berpindah selagi dibaca
        });
      }
      address = shownAddress(webContents.getURL() || addresses[0]);
      if (state?.missing) warnings.push(`${state.missing} gambar di halaman itu tidak bisa dimuat.`);
      if (state?.floating) warnings.push('Bagian yang melayang di atas halaman, misalnya bilah cookie atau tombol obrolan, tidak disertakan.');
      onProgress?.({ stage: 'print', current: 2, total: 3, message: 'Menyusun PDF' });
      const printed = webContents.printToPDF({
        printBackground: true,
        pageSize: { width: width * enlarge, height: height * enlarge },
        margins: { top: MARGIN * enlarge, bottom: (footer ? 0.6 : MARGIN) * enlarge, left: MARGIN * enlarge, right: MARGIN * enlarge },
        generateTaggedPDF: true,
        generateDocumentOutline: true,
        ...(footer ? { displayHeaderFooter: true, headerTemplate: '<span></span>', footerTemplate: footerOf(address, enlarge) } : {}),
      });
      bytes = await within(printed, PRINT_LIMIT, signal, () => {
        throw new WebError('TOO_LONG', 'Halaman itu terlalu panjang untuk disusun menjadi PDF.');
      });
      title = webContents.getTitle();
      if (enlarge > 1) bytes = await shrink(bytes, { width: width * 72, height: height * 72 }, { folder, callJob });
    }

    const mupdf = await core.getMuPDF();
    let pageCount = 0;
    let doc = null;
    try {
      doc = core.openPdfBytes(mupdf, bytes, '');
      pageCount = doc.countPages();
    } catch (err) {
      if (!/^PASSWORD/.test(err.code || '')) throw new WebError('EMPTY', loaded.pdf ? 'File di alamat itu bukan PDF yang bisa dibaca.' : 'Halaman itu tidak menghasilkan PDF yang bisa dibaca.');
    } finally {
      core.destroyQuietly(doc);
    }
    const name = core.safeFileName(/^https?:\/\//i.test(title) ? hostname : title, hostname);
    const filePath = path.join(folder, `${name}.pdf`);
    core.writeFileAtomically(filePath, bytes);
    if (loaded.pdf) fs.rmSync(loaded.pdf, { force: true });
    return { ok: true, filePath, title: title || hostname, url: address, pageCount, ...(warnings.length ? { warnings } : {}) };
  } catch (err) {
    if (err?.cancelled || signal?.aborted) return { ok: false, cancelled: true, error: 'Dibatalkan.' };
    return core.failure(err, 'Halaman web itu gagal dijadikan PDF.');
  } finally {
    await clear?.();
    if (win && !win.isDestroyed()) win.destroy();
  }
}

module.exports = { captureWebPage, addressesOf };
