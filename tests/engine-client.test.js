// Pengelola proses mesin: antrean, pembatalan, proses yang mati mendadak, dan proses mesin yang sebenarnya.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngineClient } = require('../src/main/engine-client');
const { CALLS, ENGINE_MODULES } = require('../src/main/engine-registry');

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Proses tiruan: pesan yang diterima dicatat, jawabannya dikirim dari tes. */
function fakeProcesses() {
  const list = [];
  const start = () => {
    const child = new EventEmitter();
    child.received = [];
    child.postMessage = (message) => child.received.push(message);
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => child.emit('exit', 1));
    };
    child.answer = (result, i = child.received.length - 1) => child.emit('message', { id: child.received[i].id, result });
    child.progress = (progress, i = child.received.length - 1) => child.emit('message', { id: child.received[i].id, progress });
    list.push(child);
    return child;
  };
  return { list, start };
}

const ENTRY = { module: 'pdf-engine', fn: 'inspectPdf' };

async function runTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-client-test-'));
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  console.log('\nMenjalankan pengujian pengelola proses mesin...\n');
  try {
    await test('Panggilan pembaca memakai satu proses, jawabannya tidak tertukar', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const seen = [];
      const a = client.callView(ENTRY, ['a'], (p) => seen.push(p.current));
      const b = client.callView(ENTRY, ['b']);
      assert.equal(list.length, 1);
      assert.deepEqual(list[0].received.map((m) => [m.module, m.fn, m.args[0]]), [['pdf-engine', 'inspectPdf', 'a'], ['pdf-engine', 'inspectPdf', 'b']]);
      list[0].progress({ current: 1 }, 0);
      list[0].answer('jawaban b', 1);
      list[0].answer('jawaban a', 0);
      assert.deepEqual(await Promise.all([a, b]), ['jawaban a', 'jawaban b']);
      assert.deepEqual(seen, [1]);
    });

    await test('Pekerjaan berat paling banyak tiga sekaligus, sisanya menunggu giliran', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const jobs = [1, 2, 3, 4, 5].map((n) => client.callJob(ENTRY, [n], { jobId: `j${n}` }));
      assert.equal(list.length, 3);
      assert.deepEqual(list.map((c) => c.received.length), [1, 1, 1]);
      list[1].answer('dua');
      assert.equal(await jobs[1], 'dua');
      assert.deepEqual(list.map((c) => c.received.length), [1, 2, 1], 'proses yang selesai mengerjakan antrean berikutnya');
      assert.equal(list[1].received[1].args[0], 4);
      list[1].answer('empat');
      await jobs[3];
      list[1].answer('lima');
      list[0].answer('satu');
      list[2].answer('tiga');
      assert.deepEqual(await Promise.all(jobs), ['satu', 'dua', 'tiga', 'empat', 'lima']);
      assert.deepEqual(client.activeJobs(), []);
      client.dispose();
    });

    await test('Membatalkan hanya menghentikan pekerjaan itu; yang masih antre tidak pernah dimulai', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const jobs = ['a', 'b', 'c', 'd'].map((n) => client.callJob(ENTRY, [n], { jobId: n }));
      assert.equal(client.cancelJob('d'), true);
      assert.deepEqual(await jobs[3], { ok: false, cancelled: true, error: 'Dibatalkan.' });
      assert.equal(client.cancelJob('b'), true);
      assert.equal((await jobs[1]).cancelled, true);
      assert.deepEqual(list.map((c) => Boolean(c.killed)), [false, true, false]);
      assert.equal(list.some((c) => c.received.some((m) => m.args[0] === 'd')), false);
      list[0].answer({ ok: true });
      list[2].answer({ ok: true });
      assert.deepEqual([await jobs[0], await jobs[2]], [{ ok: true }, { ok: true }]);
      assert.equal(client.cancelJob('b'), false, 'pekerjaan yang sudah selesai tidak bisa dibatalkan lagi');
      client.dispose();
    });

    await test('Proses yang mati mendadak memberi pesan jelas, dan panggilan berikutnya memakai proses baru', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const lost = client.callView(ENTRY, ['x']);
      list[0].emit('exit', 134);
      const result = await lost;
      assert.equal(result.code, 'ENGINE_STOPPED');
      assert.match(result.error, /Dokumen asli tidak berubah/);
      const again = client.callView(ENTRY, ['y']);
      assert.equal(list.length, 2);
      list[1].answer('hidup lagi');
      assert.equal(await again, 'hidup lagi');
    });

    await test('Menutup aplikasi menghentikan semua proses tanpa memulai yang baru', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const jobs = [1, 2, 3, 4, 5].map((n) => client.callJob(ENTRY, [n], { jobId: `j${n}` }));
      client.callView(ENTRY, ['v']);
      client.dispose();
      await Promise.all(jobs.slice(0, 3));
      await tick(20);
      assert.equal(list.length, 4);
      assert.ok(list.every((c) => c.killed));
    });

    await test('Proses mesin sungguhan: menjawab, menolak modul asing, mengirim progres, dan bertahan dari kesalahan', async () => {
      // utilityProcess hanya ada di Electron; di sini salurannya dijembatani ke child_process.
      const shim = path.join(tmp, 'host.js');
      fs.writeFileSync(
        shim,
        `process.parentPort = { on: (_e, fn) => process.on('message', (data) => fn({ data })), postMessage: (m) => process.send(m) };\nrequire(${JSON.stringify(path.resolve(__dirname, '../src/main/engine-host.js'))});\n`
      );
      const client = createEngineClient({
        fork: () => {
          const child = fork(shim, [], { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
          child.postMessage = (m) => child.send(m);
          return child;
        },
        env: {},
      });
      const missing = await client.callView(ENTRY, [{ filePath: path.join(tmp, 'tidak-ada.pdf') }]);
      assert.equal(missing.ok, false);
      const foreign = await client.callView({ module: '../../package.json', fn: 'x' }, []);
      assert.match(foreign.error, /Modul engine tidak dikenal/);
      const wrongName = await client.callView({ module: 'pdf-pages-engine', fn: 'tidakAda' }, []);
      assert.match(wrongName.error, /tidak tersedia/);

      const blank = path.join(tmp, 'kosong.pdf');
      const made = await client.callJob({ module: 'pdf-pages-engine', fn: 'createBlankPdf' }, [{ outputPath: blank, pageCount: 3 }]);
      assert.equal(made.ok, true, made.error);
      const steps = [];
      const images = await client.callJob({ module: 'pdf-optimize-engine', fn: 'pdfToImages' }, [{ filePath: blank, outputDir: tmp, format: 'png', dpi: 72 }], { onProgress: (p) => steps.push(p.current) });
      assert.equal(images.ok, true, images.error);
      assert.equal(steps.at(-1), 3, 'langkah terakhir selalu dikirim');
      client.dispose();
    });

    await test('Daftar panggilan: semua fungsinya ada, saluran tidak bentrok, dan modulnya diizinkan', async () => {
      const channels = new Set();
      const names = new Set();
      for (const call of CALLS) {
        assert.equal(names.has(call.api), false, `nama ganda: ${call.api}`);
        names.add(call.api);
        if (!call.internal) {
          assert.ok(call.channel, `tanpa saluran: ${call.api}`);
          assert.equal(channels.has(call.channel), false, `saluran ganda: ${call.channel}`);
          channels.add(call.channel);
        }
        assert.equal(typeof require(`../src/main/${call.module}`)[call.fn], 'function', `${call.module}.${call.fn} tidak ada`);
        if (call.host !== 'main') assert.ok(ENGINE_MODULES.has(call.module));
      }
    });

    console.log(`\nHasil: ${passed}/${total} pengujian pengelola proses mesin lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
