// ============================================================================
// ENGINE CLIENT — pengelola proses pekerja dari sisi proses utama.
//
//   view : satu proses untuk membaca dokumen (render halaman, pencarian, sesi pembaca).
//   job  : sampai MAX_JOB_HOSTS proses untuk pekerjaan berat; satu pekerjaan per proses,
//          sehingga pembatalan hanya mematikan pekerjaan itu sendiri.
// ============================================================================
const path = require('node:path');

const MAX_JOB_HOSTS = 3;
const IDLE_JOB_HOST_MS = 45000;
const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const CRASHED = Object.freeze({
  ok: false,
  code: 'ENGINE_STOPPED',
  error: 'Mesin PDF berhenti mendadak, biasanya karena file terlalu besar atau rusak. Dokumen asli tidak berubah. Silakan coba lagi.',
});

function createEngineClient({ fork, env = {}, log = () => {} }) {
  let nextId = 1;
  const jobHosts = new Set();
  const waiting = [];
  const jobs = new Map(); // jobId → { cancel }
  let viewHost = null;
  let closing = false;

  function spawnHost(kind) {
    const child = fork(path.join(__dirname, 'engine-host.js'), [], {
      serviceName: kind === 'view' ? 'PDF Studio Pro (pembaca)' : 'PDF Studio Pro (pekerja)',
      stdio: 'pipe',
      env: { ...process.env, ...env },
    });
    const host = { kind, child, pending: new Map(), idleTimer: null, dead: false, stopReason: null };
    child.stderr?.on('data', (chunk) => log(`[${kind}] ${String(chunk).trim()}`));
    child.stdout?.on('data', () => {});
    child.on('message', (message) => {
      const call = host.pending.get(message?.id);
      if (!call) return;
      if ('progress' in message) {
        call.onProgress?.(message.progress);
        return;
      }
      host.pending.delete(message.id);
      call.resolve(message.result);
    });
    child.on('exit', (code) => {
      host.dead = true;
      clearTimeout(host.idleTimer);
      jobHosts.delete(host);
      if (viewHost === host) viewHost = null;
      const result = host.stopReason === 'cancel' ? CANCELLED : CRASHED;
      if (!closing && host.pending.size && result === CRASHED) log(`[${kind}] proses berhenti, kode ${code}`);
      for (const call of host.pending.values()) call.resolve({ ...result });
      host.pending.clear();
      pump();
    });
    return host;
  }

  function send(host, entry, args, onProgress) {
    return new Promise((resolve) => {
      const id = nextId++;
      host.pending.set(id, { resolve, onProgress });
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
      let host = [...jobHosts].find((h) => !h.dead && h.pending.size === 0 && !h.reserved);
      if (!host) {
        if (jobHosts.size >= MAX_JOB_HOSTS) return;
        host = spawnHost('job');
        jobHosts.add(host);
      }
      clearTimeout(host.idleTimer);
      host.reserved = true;
      const job = waiting.shift();
      job.start(host);
    }
  }

  function releaseHost(host) {
    host.reserved = false;
    if (host.dead) return;
    clearTimeout(host.idleTimer);
    host.idleTimer = setTimeout(() => stopHost(host, 'idle'), IDLE_JOB_HOST_MS);
    pump();
  }

  function callView(entry, args, onProgress) {
    if (!viewHost || viewHost.dead) viewHost = spawnHost('view');
    return send(viewHost, entry, args, onProgress);
  }

  function callJob(entry, args, { jobId = `job-${nextId}`, onProgress } = {}) {
    return new Promise((resolve) => {
      const finish = (result) => {
        jobs.delete(jobId);
        resolve(result);
      };
      const job = {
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
    dispose() {
      closing = true;
      waiting.length = 0;
      for (const host of [...jobHosts, viewHost].filter(Boolean)) stopHost(host, 'cancel');
    },
  };
}

module.exports = { createEngineClient };
