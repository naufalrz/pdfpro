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

    await test('Pekerjaan latar mengalah: alat lain tidak menunggu proses massal selesai', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const batch = ['m1', 'm2', 'm3', 'm4'].map((jobId) => client.callJob(ENTRY, [jobId], { jobId, background: true }));
      assert.equal(list.length, 3);
      const tools = ['a', 'b'].map((jobId) => client.callJob(ENTRY, [jobId], { jobId }));
      const at = (i) => list[i].received.at(-1).args[0];
      assert.equal(list.length, 4, 'alat lain mendapat satu proses tambahan');
      assert.equal(at(3), 'a');
      list[0].answer('satu');
      await batch[0];
      assert.equal(at(0), 'b', 'pekerjaan alat lain mendahului antrean proses massal');
      list[0].answer('b');
      list[3].answer('a');
      assert.deepEqual(await Promise.all(tools), ['a', 'b']);
      assert.equal(list.length, 4);
      assert.equal(list.filter((c) => c.received.at(-1).args[0] === 'm4').length, 1);
      client.dispose();
      await Promise.all(batch);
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

    await test('Proses pekerja yang minta diganti dihentikan di antara dua pekerjaan, dan tidak ada yang mengira ia mati mendadak', async () => {
      const { list, start } = fakeProcesses();
      const logged = [];
      const client = createEngineClient({ fork: start, log: (text) => logged.push(text) });
      const jobs = ['a', 'b', 'c', 'd'].map((n) => client.callJob(ENTRY, [n], { jobId: n }));
      list[0].emit('message', { id: list[0].received[0].id, result: 'hasil a', tired: true });
      assert.equal(await jobs[0], 'hasil a', 'hasil pekerjaannya tetap dipakai');
      assert.equal(list[0].killed, true);
      assert.equal(list[0].received.length, 1, 'pekerjaan berikutnya tidak diberikan ke proses itu');
      assert.deepEqual([list.length, list[3].received[0].args[0]], [4, 'd']);
      list[3].answer('hasil d');
      assert.equal(await jobs[3], 'hasil d');
      assert.equal(list[3].killed, undefined, 'proses yang sehat menunggu pekerjaan berikutnya');
      await tick(20);
      assert.deepEqual(logged, []);
      client.dispose();
    });

    await test('Proses pembaca diganti hanya saat tidak ada panggilan yang menunggu, dan titipannya sampai ke penggantinya', async () => {
      const { list, start } = fakeProcesses();
      const logged = [];
      const client = createEngineClient({ fork: start, log: (text) => logged.push(text) });
      const calls = ['a', 'b'].map((n) => client.callView(ENTRY, [n]));
      list[0].answer('hasil a', 0);
      list[0].emit('message', { handover: { copied: 'lama' } });
      assert.equal(list[0].killed, undefined, 'masih ada yang ditunggu');
      list[0].answer('hasil b', 1);
      list[0].emit('message', { handover: { copied: 'baru' } });
      assert.equal(list[0].killed, true);
      assert.deepEqual(await Promise.all(calls), ['hasil a', 'hasil b']);
      const next = client.callView(ENTRY, ['c']); // sebelum proses lamanya sungguh berhenti
      assert.equal(list.length, 2);
      assert.deepEqual(list[1].received.map((m) => m.takeOver || m.args), [{ copied: 'baru' }, ['c']]);
      await tick(20);
      list[1].answer('hasil c');
      assert.equal(await next, 'hasil c');
      assert.deepEqual(logged, []);
      client.dispose();
    });

    await test('Pekerjaan yang dibatalkan: folder kerjanya dan arsip yang belum jadi langsung dibuang, yang lebih tua dan milik pembaca tidak', async () => {
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      const folder = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `pdfpro-${name}-`));
      const kept = [folder('kecil-11-4242'), folder('akses-11-77'), folder('sesi-4242')]; // hasil Kompres yang menunggu jawaban, dan milik proses lain
      await tick(30);
      const [job, view] = [client.callJob(ENTRY, [{ filePath: path.join(tmp, 'a.pdf'), zipPath: path.join(tmp, 'arsip', 'gambar.zip') }], { jobId: 'arsip' }), client.callView(ENTRY, [{}])];
      list.forEach((child, i) => {
        child.pid = [4242, 5353][i];
        child.emit('spawn');
      });
      await tick(30);
      const gone = [folder('akses-11-4242'), path.join(tmp, 'arsip')];
      fs.mkdirSync(gone[1]);
      const partial = path.join(gone[1], `.pdfpro-4242-${Date.now()}-abc.tmp`);
      fs.writeFileSync(partial, 'arsip yang belum jadi');
      kept.push(folder('versi-11-5353'));
      client.cancelJob('arsip');
      client.stopView();
      assert.deepEqual([(await job).cancelled, (await view).code], [true, 'ENGINE_STOPPED']);
      assert.deepEqual([gone[0], partial].map((file) => fs.existsSync(file)), [false, false]);
      assert.deepEqual(kept.map((dir) => fs.existsSync(dir)), [true, true, true, true]);
      for (const dir of kept) fs.rmSync(dir, { recursive: true });
      client.dispose();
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

    // utilityProcess hanya ada di Electron; di sini salurannya dijembatani ke child_process.
    const shim = path.join(tmp, 'host.js');
    fs.writeFileSync(
      shim,
      `process.parentPort = { on: (_e, fn) => process.on('message', (data) => fn({ data })), postMessage: (m) => process.send(m) };\nrequire(${JSON.stringify(path.resolve(__dirname, '../src/main/engine-host.js'))});\n`
    );
    const realProcess = (_file, _args, { env = process.env } = {}) => {
      const child = fork(shim, [], { env, serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      child.postMessage = (m) => child.send(m);
      return child;
    };

    await test('Proses mesin sungguhan: menjawab, menolak modul asing, mengirim progres, dan bertahan dari kesalahan', async () => {
      const client = createEngineClient({ fork: realProcess });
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

    await test('Proses pembaca sungguhan diganti sesudah menyimpan dokumen besar: tab lain kembali dengan perubahannya', async () => {
      const env = { PDFPRO_DISK_LIMIT: '0', PDFPRO_RECOVERY_DIR: path.join(tmp, 'pemulihan') };
      fs.mkdirSync(env.PDFPRO_RECOVERY_DIR);
      const children = [];
      const client = createEngineClient({
        env,
        fork: (...args) => {
          children.push(realProcess(...args));
          return children.at(-1);
        },
      });
      try {
        const call = (fn, payload) => client.callView({ module: 'pdf-session-engine', fn }, [payload]);
        const note = (sessionId, contents) => call('sessionAnnotate', { sessionId, actions: [{ action: 'create', spec: { type: 'note', pageIndex: 0, xNorm: 0.2, yNorm: 0.2, wNorm: 0.05, hNorm: 0.05, contents } }] });
        const { createBlankPdf } = require('../src/main/pdf-pages-engine');
        const open = async (name) => {
          const outputPath = path.join(tmp, name);
          assert.ok((await createBlankPdf({ outputPath, pageCount: 2 })).ok);
          return call('sessionOpen', { filePath: outputPath });
        };
        const [large, other] = [await open('besar.pdf'), await open('tab-lain.pdf')];
        assert.ok((await note(other.sessionId, 'belum disimpan')).ok);
        assert.ok((await note(large.sessionId, 'disimpan')).ok);

        assert.ok((await note(other.sessionId, 'diurungkan')).ok);
        const undone = await call('sessionUndo', { sessionId: other.sessionId });
        const comments = async (sessionId) => (await call('sessionComments', { sessionId })).items.map((c) => c.contents);
        assert.ok((await call('sessionCopyComment', { sessionId: other.sessionId, pageIndex: 0, id: (await call('sessionComments', { sessionId: other.sessionId })).items[0].id })).ok);
        const saved = await call('sessionSave', { sessionId: large.sessionId });
        for (let left = 80; children.length < 2 && left; left--) await tick(100);
        assert.equal(children.length, 2, 'memorinya terlanjur besar, jadi prosesnya diganti');

        // Tampilan tetap memakai id sesi yang lama.
        const [info, first] = await Promise.all([call('sessionInfo', { sessionId: other.sessionId }), call('sessionInfo', { sessionId: large.sessionId })]);
        assert.deepEqual([info.dirty, info.canUndo, info.redoLabel, info.revision, info.recoveryId], [true, true, 'Tambah komentar', undone.revision, other.recoveryId], info.error);
        assert.deepEqual([first.dirty, first.canUndo, first.mtimeMs], [false, false, saved.mtimeMs], first.error);
        assert.deepEqual([await comments(other.sessionId), await comments(large.sessionId)], [['belum disimpan'], ['disimpan']]);
        assert.ok((await call('sessionRedo', { sessionId: other.sessionId })).ok);
        assert.ok((await call('sessionPasteComment', { sessionId: other.sessionId, pageIndex: 1 })).ok, 'komentar yang disalin ikut pindah');
        assert.deepEqual(await comments(other.sessionId), ['belum disimpan', 'diurungkan', 'belum disimpan']);
        for (let left = 3; left; left--) assert.ok((await call('sessionUndo', { sessionId: other.sessionId })).ok);
        assert.deepEqual([await comments(other.sessionId), (await call('sessionInfo', { sessionId: other.sessionId })).dirty], [[], false]);
        const fresh = await open('ketiga.pdf');
        assert.equal(new Set([large, other, fresh].map((s) => s.sessionId.split('-')[1])).size, 3, 'nomor sesi tidak pernah terpakai dua kali');
      } finally {
        client.dispose();
      }
    });

    await test('Mesin yang dibatalkan di tengah penulisan tidak meninggalkan file kerjanya di folder hasil, dan milik proses lain dibiarkan', async () => {
      const mupdf = await require('../src/main/pdf-core').getMuPDF();
      const folder = path.join(tmp, 'hasil gambar');
      fs.mkdirSync(folder);
      const photos = Array.from({ length: 40 }, (_, i) => path.join(tmp, `foto-${i}.png`));
      const pixels = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, [0, 0, 1600, 1600], false);
      const raw = pixels.getPixels();
      photos.forEach((file, i) => {
        for (let at = 0; at < raw.length; at++) raw[at] = (at * 7919 + (at >> 7) * (i + 3)) & 255; // setiap foto berbeda, supaya semuanya ikut ditulis
        fs.writeFileSync(file, pixels.asPNG());
      });
      const others = [`.pdfpro-1-${Date.now() + 60000}-abc.tmp`, 'catatan.tmp'];
      for (const name of others) fs.writeFileSync(path.join(folder, name), 'x');
      const client = createEngineClient({ fork: realProcess });
      const job = client.callJob({ module: 'pdf-optimize-engine', fn: 'imagesToPdf' }, [{ imagePaths: photos, outputPath: path.join(folder, 'foto.pdf') }], { jobId: 'foto' });
      const seen = () => fs.readdirSync(folder).filter((name) => !others.includes(name));
      while (!seen().length) await tick(5);
      assert.match(seen()[0], /^\.pdfpro-\d+-\d+-\w+\.tmp$/, 'dibatalkan selagi ditulis');
      client.cancelJob('foto');
      assert.equal((await job).cancelled, true);
      assert.deepEqual(seen(), []);
      assert.deepEqual(fs.readdirSync(folder).sort(), [...others].sort());
      client.dispose();
    });

    await test('Dihentikan tepat saat menimpa file lama: pengguna diberi tahu filenya mungkin rusak dan di mana versi lengkapnya', async () => {
      const { createBlankPdf } = require('../src/main/pdf-pages-engine');
      const { inspectPdf } = require('../src/main/pdf-engine');
      const { createPdfBuilder } = require('../src/main/create-service');
      const folder = path.join(tmp, 'ditimpa');
      fs.mkdirSync(folder);
      const [source, target, whole, older] = ['asal.pdf', 'laporan.pdf', 'laporan (versi lengkap).pdf', 'lain (versi lengkap).pdf'].map((name) => path.join(folder, name));
      fs.writeFileSync(older, 'dari kejadian yang dulu');
      assert.ok((await createBlankPdf({ outputPath: source, pageCount: 3 })).ok);

      // Mesin sungguhan, tetapi nama `target` tidak bisa diganti dan penyalinannya berhenti sesudah 100 byte.
      const stuck = path.join(tmp, 'host-macet.js');
      fs.writeFileSync(
        stuck,
        `const fs = require('node:fs');
const { renameSync, copyFileSync } = fs;
const isTarget = (to) => String(to) === ${JSON.stringify(target)};
fs.renameSync = (from, to) => {
  if (isTarget(to)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
  renameSync(from, to);
};
fs.copyFileSync = (from, to, ...rest) => {
  if (!isTarget(to)) return copyFileSync(from, to, ...rest);
  fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 100));
  process.send({ menimpa: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
};
require(${JSON.stringify(shim)});\n`
      );
      const interrupt = async (work, stop) => {
        fs.rmSync(whole, { force: true });
        fs.writeFileSync(target, 'isi lama');
        await tick(30);
        const client = createEngineClient({
          fork: () => {
            const child = fork(stuck, [], { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
            child.postMessage = (m) => child.send(m);
            child.on('message', (m) => m.menimpa && stop(client, child));
            return child;
          },
        });
        const res = await work(client);
        client.dispose();
        assert.deepEqual([res.ok, Boolean(res.cancelled)], [false, false], JSON.stringify(res));
        assert.match(res.error, /tepat saat "laporan\.pdf" sedang diganti, jadi isinya mungkin rusak/);
        assert.ok(res.error.includes(`"${whole}"`), res.error);
        assert.deepEqual([fs.statSync(target).size, fs.readdirSync(folder).sort()], [100, [source, older, whole, target].map((file) => path.basename(file)).sort()]);
        return [res.code, (await inspectPdf(whole)).pageCount];
      };
      const blank = (client) => client.callJob({ module: 'pdf-pages-engine', fn: 'createBlankPdf' }, [{ outputPath: target, pageCount: 3 }], { jobId: 'timpa' });
      assert.deepEqual(await interrupt(blank, (client) => client.cancelJob('timpa')), ['WRITE_FAILED', 3]);
      assert.deepEqual(await interrupt(blank, (_client, child) => child.kill()), ['ENGINE_STOPPED', 3]);

      // Gabungkan File menjalankan mesinnya sebagai satu langkah dari pekerjaannya; Batal menghentikan keduanya.
      const abort = new AbortController();
      const merge = (client) => {
        const callJob = (api, request) => client.callJob({ module: 'pdf-pages-engine', fn: api }, [request], { jobId: 'timpa' });
        return createPdfBuilder({ callJob, tempDir: tmp }).merge({ items: [{ filePath: source }, { filePath: source }], outputPath: target }, { signal: abort.signal });
      };
      const stopBoth = (client) => {
        abort.abort();
        client.cancelJob('timpa');
      };
      assert.deepEqual(await interrupt(merge, stopBoth), ['WRITE_FAILED', 6]);

      // Yang berhenti sebelum menyentuh file lamanya tetap hanya "Dibatalkan", walau ada versi lengkap dari kejadian yang dulu.
      const { list, start } = fakeProcesses();
      const client = createEngineClient({ fork: start });
      await tick(30);
      const job = client.callJob(ENTRY, [{ outputPath: target }], { jobId: 'lain' });
      list[0].pid = 4242;
      list[0].emit('spawn');
      client.cancelJob('lain');
      assert.deepEqual(await job, { ok: false, cancelled: true, error: 'Dibatalkan.' });
      client.dispose();
    });

    await test('Proses massal lewat proses mesin sungguhan: file yang prosesnya mati diulang, dan yang lain tetap jadi', async () => {
      const children = [];
      const client = createEngineClient({
        fork: () => {
          const child = realProcess();
          children.push(child);
          return child;
        },
      });
      const { createBlankPdf } = require('../src/main/pdf-pages-engine');
      const items = [];
      for (const id of [1, 2, 3]) {
        const filePath = path.join(tmp, `lembar-${id}.pdf`);
        assert.ok((await createBlankPdf({ outputPath: filePath, pageCount: id })).ok);
        items.push({ id, filePath });
      }
      const started = [];
      const callJob = (api, request, options) => {
        const answer = client.callJob(CALLS.find((c) => c.api === api), [request], options);
        started.push(request.filePath);
        if (started.length === 1) children[0].kill(); // seolah file pertama membuat mesinnya berhenti
        return answer;
      };
      const res = await require('../src/main/batch-service').runBatch({ items, steps: [{ action: 'rotate' }], suffix: '_putar' }, null, { callJob, cancelJob: client.cancelJob });
      client.dispose();
      assert.deepEqual(res.results?.map((r) => [r.id, r.ok, r.outputFileName]), [1, 2, 3].map((id) => [id, true, `lembar-${id}_putar.pdf`]), JSON.stringify(res));
      assert.deepEqual([started.length, started.at(-1)], [4, items[0].filePath], 'file pertama dicoba lagi paling akhir');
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
