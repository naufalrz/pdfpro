// ============================================================================
// PENJAGA PEMBACA — proses pembaca mengerjakan satu halaman sampai selesai, jadi satu halaman yang macet menahan semua tab.
//
//   - tidak ada tanda kehidupan selama LIMIT_MS: jendela diberi tahu, dan pengguna memilih menunggu atau memulai ulang
//   - panggilan yang memang bisa lama (`slow` di engine-registry.js) dan mencetak tidak dihitung; waktu tidur komputer juga tidak
//   - sesudah dimulai ulang, halaman yang tadi dikerjakan tidak diminta lagi sampai pengguna menekan "Coba lagi" di sana,
//     siapa pun yang memintanya: pembaca, alat, atau gambar mini
//
// Mesinnya memberi tahu apa yang sedang dikerjakan lewat kemajuan { working: nomor halaman }, lihat engine-host.js.
// ============================================================================
const path = require('node:path');
const { awakeTimeout } = require('./pdf-core');

const LIMIT_MS = 25000;
const PATIENCE = 4; // sesudah "Tunggu", pertanyaannya baru diulang sesudah waktu sekian kali lebih lama
const HELD = 'Halaman ini tadi lama sekali diproses, jadi belum diminta lagi. Halaman lain tetap bisa dibaca.';
const STOPPED = 'Pembaca dimulai ulang sebelum ini selesai. Silakan coba lagi.';

const keyOf = (filePath) => (filePath ? path.resolve(String(filePath)).toLowerCase() : '');
const isSlow = (entry) => Boolean(entry.slow) || entry.module === 'pdf-print-engine';

/** Rentang seperti "1-3,5-9": semua halaman dokumen kecuali `pages`. */
function rangeWithout(pages, count) {
  const parts = [];
  let from = 0;
  for (const i of [...[...pages].sort((a, b) => a - b), count]) {
    if (i > from) parts.push(`${from + 1}-${i}`);
    from = i + 1;
  }
  return parts.join(',');
}

/**
 * Pasang penjaga pada callView milik engine-client.
 * @param onStuck ({ page, fileName } | null) => void; null = sudah menjawab lagi atau sudah berhenti
 */
function watchReader(engines, { onStuck = () => {}, log = () => {}, limit = LIMIT_MS } = {}) {
  const { callView } = engines;
  const pending = new Set(); // panggilan yang belum dijawab, berurutan
  const sessions = new Map(); // sessionId → { filePath, pageCount }
  const held = new Map(); // dokumen → nomor halaman yang ditahan
  let latest = null; // panggilan yang terakhir mulai dikerjakan
  let disarm = null;
  let shown = null; // yang sedang ditanyakan ke pengguna

  const documentOf = (request) => sessions.get(request?.sessionId)?.filePath || request?.filePath || '';
  const pagesHeld = (request) => held.get(keyOf(documentOf(request)));
  /** Yang belum memberi kabar mulai masih mengantre di belakang yang paling lama. */
  const current = () => (pending.has(latest) ? latest : pending.values().next().value || null);

  /** Ada tanda kehidupan: hitungan mulai dari awal untuk yang sekarang dikerjakan. */
  function alive(wait = limit) {
    disarm?.();
    disarm = null;
    if (shown) {
      shown = null;
      onStuck(null);
    }
    const call = current();
    if (!call || isSlow(call.entry)) return;
    disarm = awakeTimeout(() => {
      shown = { page: call.page, fileName: path.basename(documentOf(call.request)) };
      onStuck(shown);
    }, wait);
  }

  /** Permintaan tanpa halaman yang ditahan; null bila tidak ada lagi yang bisa diminta. */
  function allowed(entry, args) {
    const [request, ...rest] = args;
    const pages = pagesHeld(request);
    if (!pages?.size) return args;
    if (pages.has(request.pageIndex)) return null;
    const count = sessions.get(request.sessionId)?.pageCount;
    if (entry.fn === 'sessionSearch' && count && !request.pageRange) {
      const pageRange = rangeWithout(pages, count); // pencarian diulang sendiri setiap kali dokumennya berubah
      return pageRange ? [{ ...request, pageRange }, ...rest] : null;
    }
    if (!Array.isArray(request.pageIndexes)) return args;
    const pageIndexes = request.pageIndexes.filter((i) => !pages.has(i));
    return pageIndexes.length ? [{ ...request, pageIndexes }, ...rest] : null;
  }

  function learn({ entry, request }, res) {
    if (!res?.ok) return;
    if (entry.fn === 'sessionOpen') sessions.set(res.sessionId, { filePath: request.filePath, pageCount: res.pageCount });
    else if (entry.fn === 'sessionClose') sessions.delete(request.sessionId);
    else if (entry.fn === 'sessionSave') {
      const pages = pagesHeld(request);
      sessions.set(request.sessionId, { filePath: res.outputPath, pageCount: res.pageCount });
      if (pages) held.set(keyOf(res.outputPath), pages);
    } else if (res.structure && request.op !== 'rotate') {
      held.delete(keyOf(documentOf(request))); // nomor halamannya bergeser
      sessions.set(request.sessionId, { filePath: documentOf(request), pageCount: res.pageCount });
    }
  }

  engines.callView = async (entry, args, onProgress) => {
    const asked = allowed(entry, args);
    if (!asked) return { ok: false, code: 'PAGE_STUCK', error: HELD };
    const call = { entry, request: args[0], page: null, stopped: '' };
    pending.add(call);
    if (pending.size === 1) alive();
    else if (shown) onStuck(shown); // jendela yang baru dimuat ulang belum melihatnya
    let res;
    try {
      res = await callView(entry, asked, (progress) => {
        if (progress?.working !== undefined) {
          latest = call;
          call.page = progress.working;
        } else onProgress?.(progress);
        alive();
      });
    } finally {
      pending.delete(call);
      alive();
    }
    if (call.stopped === 'culprit') return { ok: false, code: 'PAGE_STUCK', error: call.page === null ? STOPPED : HELD };
    // Yang ikut terhenti tidak salah apa-apa. Panggilan sesi diulang jendelanya sesudah dokumennya dibuka lagi, sisanya di sini.
    if (call.stopped && !call.request?.sessionId) return engines.callView(entry, args, onProgress);
    learn(call, res);
    return res;
  };

  return Object.assign(engines, {
    /** "Tunggu" */
    keepWaiting() {
      if (shown) alive(limit * PATIENCE);
    },
    /** "Mulai Ulang Pembaca". Tidak melakukan apa-apa bila sementara itu sudah menjawab. */
    restartReader() {
      if (!shown) return;
      const culprit = current();
      for (const call of pending) call.stopped = 'other';
      const document = keyOf(documentOf(culprit.request));
      if (culprit.page !== null && document) held.set(document, (held.get(document) || new Set()).add(culprit.page));
      // Beberapa halaman sekaligus: yang lain masih perlu diminta lagi, tanpa yang ditahan.
      if (!(culprit.request?.pageIndexes?.length > 1)) culprit.stopped = 'culprit';
      log(`[view] dimulai ulang oleh pengguna, ${culprit.entry.fn} tidak menjawab`);
      engines.stopView();
    },
    /** "Coba lagi" di halaman yang ditahan. */
    retryPage(request) {
      pagesHeld(request)?.delete(request.pageIndex);
    },
  });
}

module.exports = { watchReader, LIMIT_MS };
