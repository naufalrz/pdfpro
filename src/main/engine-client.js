// ============================================================================
// ENGINE CLIENT — pengelola proses pekerja dari sisi proses utama.
//
//   view : satu proses untuk membaca dokumen (render halaman, pencarian, sesi pembaca).
//   job  : sampai MAX_JOB_HOSTS proses untuk pekerjaan berat; satu pekerjaan per proses,
//          sehingga pembatalan hanya mematikan pekerjaan itu sendiri.
//
// Pekerjaan `background` (bagian dari proses massal) mengalah: pekerjaan lain didahulukan di antrean dan boleh
// memakai satu proses tambahan, jadi alat lain tetap bisa dipakai selama proses massal berjalan.
//
// Proses yang minta diganti (lihat engine-host.js) dihentikan di saat yang tidak merugikan siapa pun: pekerja di antara dua
// pekerjaan, pembaca saat tidak ada panggilan yang menunggu dan semua perubahan yang belum disimpan sudah tercatat.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { collectOutput } = require('./app-log');
const { WHOLE, writerOf, clearLeftovers } = require('./leftovers');
const { createWorkerShares } = require('./ocr-workers');

const MAX_JOB_HOSTS = 3;
const IDLE_JOB_HOST_MS = 45000;
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const CRASHED = Object.freeze({
  ok: false,
  code: 'ENGINE_STOPPED',
  error: 'Mesin PDF berhenti mendadak, biasanya karena file terlalu besar atau rusak. Dokumen asli tidak berubah. Silakan coba lagi.',
});

/** Kode berhenti Windows dikenal dalam heksadesimal, misalnya 0xC0000005 untuk akses memori yang salah. */
const exitCodeText = (code) => (Number.isInteger(code) && (code < 0 || code > 0xffff) ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code));

/**
 * Mesin yang berhenti di tengah penulisan meninggalkan file kerjanya di folder hasil. Namanya memuat nomor proses dan waktu dibuatnya
 * (lihat writeFileAtomically di pdf-core.js), jadi yang dihapus hanya milik panggilan itu.
 * @returns lokasi hasil lengkap yang sedang disalin ke atas file lamanya (setAside di pdf-core.js), atau null
 */
async function clearPartials(pid, { args: [payload], since }) {
  const { outputPath, outputDir, zipPath, filePath } = payload || {};
  const folders = [outputDir, ...[outputPath, zipPath, filePath].map((target) => target && path.dirname(String(target)))].filter(Boolean);
  let kept = null;
  for (const folder of new Set(folders)) {
    const names = await fs.promises.readdir(String(folder)).catch(() => []);
    for (const name of names) {
      const writer = writerOf(name);
      if (writer?.pid === pid && writer.made >= since) await fs.promises.rm(path.join(String(folder), name), { force: true, maxRetries: 3 }).catch(() => {});
      if (!name.includes(WHOLE)) continue;
      // Nama yang baru saja dihapus mewarisi waktu pembuatannya yang lama dari Windows, dan salinan mewarisi waktu tulis sumbernya.
      const made = await fs.promises.stat(path.join(String(folder), name)).then((s) => Math.max(s.birthtimeMs, s.mtimeMs), () => 0);
      if (made >= since) kept = path.join(String(folder), name);
    }
  }
  return kept;
}

/** File lamanya mungkin baru tertimpa sebagian, jadi "Dibatalkan" atau "tidak berubah" saja tidak benar. */
function interrupted(result, keptPath) {
  const name = path.basename(keptPath);
  const target = name.slice(0, name.lastIndexOf(WHOLE)) + path.extname(name);
  return {
    ok: false,
    code: result.code || 'WRITE_FAILED',
    error: `Pekerjaan ini berhenti tepat saat "${target}" sedang diganti, jadi isinya mungkin rusak. Versi yang lengkap disimpan di file "${keptPath}".`,
    keptPath,
  };
}

/**
 * Folder kerja panggilan itu (makeWorkDir di pdf-core.js), berisi salinan dokumen. Yang dibuat sebelum panggilannya dibiarkan: masih
 * dipakai, misalnya hasil Kompres yang menunggu jawaban pengguna.
 */
async function clearWorkDirs(pid, { since }) {
  const names = await fs.promises.readdir(os.tmpdir()).catch(() => []);
  for (const name of names.filter((n) => n.startsWith('pdfpro-') && n.split('-')[3] === String(pid))) {
    const dir = path.join(os.tmpdir(), name);
    const made = await fs.promises.stat(dir).then((s) => s.birthtimeMs, () => 0);
    if (made >= since) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  }
}

/**
 * Folder kerja pembaca tidak ikut dibuang: panggilannya tumpang tindih, dan versi yang disimpannya untuk alat lain masih dipakai.
 * @returns lihat clearPartials()
 */
const sweep = async ({ pid, kind }, call) => (await Promise.all([clearPartials(pid, call), kind === 'job' && clearWorkDirs(pid, call), clearLeftovers({ pid })]))[0];
const SWEEP_LIMIT = 1000; // folder di drive jaringan yang mati baru menjawab setengah menit kemudian; Batal tidak ikut menunggu

/** @param log menerima keluaran galat mesin yang sudah bersih dari nama file dan isi dokumen, satu catatan setiap kali */
function createEngineClient({ fork, env = {}, log = () => {}, ocrShares = createWorkerShares() }) {
  let nextId = 1;
  const jobHosts = new Set();
  const waiting = [];
  const jobs = new Map(); // jobId → { cancel }
  let viewHost = null;
  let closing = false;

  function spawnHost(kind) {
    const child = fork(path.join(__dirname, 'engine-host.js'), [kind], {
      serviceName: kind === 'view' ? 'PDF Studio Pro (pembaca)' : 'PDF Studio Pro (pekerja)',
      stdio: 'pipe',
      env: { ...process.env, ...env },
    });
    const host = { kind, child, pid: null, pending: new Map(), idleTimer: null, dead: false, stopReason: null };
    child.once('spawn', () => (host.pid = child.pid));
    const output = collectOutput((text) => log(`[${kind}] ${text}`));
    child.stderr?.on('data', output.add);
    child.stdout?.on('data', () => {});
    child.on('message', (message) => {
      if (message && 'ocrWorkers' in message) {
        ocrShares.want(host, message.ocrWorkers, (limit) => !host.dead && !host.stopReason && child.postMessage({ ocrWorkers: limit }));
        return;
      }
      if (message?.handover) {
        if (host !== viewHost || host.stopReason || host.pending.size) return; // masih dipakai: ditawarkan lagi sesudah panggilan berikutnya
        stopHost(host, 'replaced');
        viewHost = spawnHost('view');
        viewHost.child.postMessage({ takeOver: message.handover });
        return;
      }
      const call = host.pending.get(message?.id);
      if (!call) return;
      if ('progress' in message) {
        call.onProgress?.(message.progress);
        return;
      }
      host.pending.delete(message.id);
      host.tired = Boolean(message.tired);
      call.resolve(message.result);
    });
    child.on('exit', (code) => {
      host.dead = true;
      ocrShares.leave(host);
      clearTimeout(host.idleTimer);
      jobHosts.delete(host);
      if (viewHost === host) viewHost = null;
      const result = host.stopReason === 'cancel' ? CANCELLED : CRASHED;
      output.end();
      if (!closing && host.stopReason === null) log(`[${kind}] proses berhenti, kode ${exitCodeText(code)}`);
      for (const call of host.pending.values()) {
        const swept = host.pid && !closing ? Promise.race([sweep(host, call), new Promise((done) => setTimeout(done, SWEEP_LIMIT).unref?.())]) : null;
        Promise.resolve(swept).then((kept) => call.resolve(kept ? interrupted(result, kept) : { ...result }));
      }
      host.pending.clear();
      pump();
    });
    return host;
  }

  function send(host, entry, args, onProgress) {
    return new Promise((resolve) => {
      const id = nextId++;
      host.pending.set(id, { resolve, onProgress, args, since: Date.now() });
      host.child.postMessage({ id, module: entry.module, fn: entry.fn, args });
    });
  }

  function stopHost(host, reason) {
    if (host.dead) return;
    host.stopReason = reason;
    host.child.kill();
  }

  function pump() {
    while (waiting.length && !closing) {
      const job = waiting.find((j) => !j.background) || waiting[0];
      const busy = [...jobHosts].filter((h) => h.reserved);
      const spare = !job.background && busy.some((h) => h.background) ? 1 : 0;
      if (busy.length >= MAX_JOB_HOSTS + spare) return;
      let host = [...jobHosts].find((h) => !h.reserved && !h.stopReason);
      if (!host) {
        host = spawnHost('job');
        jobHosts.add(host);
      }
      clearTimeout(host.idleTimer);
      Object.assign(host, { reserved: true, background: job.background });
      waiting.splice(waiting.indexOf(job), 1);
      job.start(host);
    }
  }

  function releaseHost(host) {
    host.reserved = false;
    if (host.dead) return;
    clearTimeout(host.idleTimer);
    if (host.tired) stopHost(host, 'replaced');
    else host.idleTimer = setTimeout(() => stopHost(host, 'idle'), IDLE_JOB_HOST_MS);
    pump();
  }

  function callView(entry, args, onProgress) {
    if (!viewHost || viewHost.dead) viewHost = spawnHost('view');
    return send(viewHost, entry, args, onProgress);
  }

  function callJob(entry, args, { jobId = `job-${nextId}`, onProgress, background = false } = {}) {
    return new Promise((resolve) => {
      const finish = (result) => {
        jobs.delete(jobId);
        resolve(result);
      };
      const job = {
        background,
        host: null,
        start(host) {
          job.host = host;
          send(host, entry, args, onProgress).then((result) => {
            releaseHost(host);
            finish(result);
          });
        },
      };
      jobs.set(jobId, {
        cancel() {
          const at = waiting.indexOf(job);
          if (at >= 0) {
            waiting.splice(at, 1);
            finish({ ...CANCELLED });
          } else if (job.host) {
            stopHost(job.host, 'cancel');
          }
        },
      });
      waiting.push(job);
      pump();
    });
  }

  return {
    callView,
    callJob,
    cancelJob: (jobId) => {
      const job = jobs.get(jobId);
      job?.cancel();
      return Boolean(job);
    },
    activeJobs: () => [...jobs.keys()],
    /** Hentikan proses pembaca yang macet, lihat reader-watch.js. Panggilan berikutnya memakai proses baru. */
    stopView: () => viewHost && stopHost(viewHost, 'restart'),
    dispose() {
      closing = true;
      waiting.length = 0;
      for (const host of [...jobHosts, viewHost].filter(Boolean)) stopHost(host, 'cancel');
    },
  };
}

module.exports = { createEngineClient };
