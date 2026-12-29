// Penjaga pembaca: kapan pengguna ditanya, apa yang terjadi sesudah "Mulai Ulang Pembaca", dan halaman yang ditahan.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createEngineClient } = require('../src/main/engine-client');
const { CALLS } = require('../src/main/engine-registry');
const { watchReader, LIMIT_MS } = require('../src/main/reader-watch');

const LIMIT = 240;
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const entry = (api) => CALLS.find((c) => c.api === api);
const DOC = path.resolve('laporan.pdf');

async function until(ready, what, wait = 5000) {
  for (const end = Date.now() + wait; Date.now() < end; await tick(10)) if (ready()) return;
  assert.fail(`tidak kunjung: ${what}`);
}

/** Proses pembaca tiruan. Jawabannya dikirim dari tes, begitu juga kabar bahwa sebuah permintaan mulai dikerjakan. */
function fakeReader() {
  const list = [];
  const notes = [];
  const lines = [];
  const client = createEngineClient({
    log: (line) => lines.push(line),
    fork() {
      const child = Object.assign(new EventEmitter(), { received: [] });
      child.postMessage = (message) => child.received.push(message);
      child.kill = () => {
        child.killed = true;
        setImmediate(() => child.emit('exit', 1));
      };
      list.push(child);
      return child;
    },
  });
  watchReader(client, { onStuck: (info) => notes.push(info), log: (line) => lines.push(line), limit: LIMIT });
  const find = (api, i = 0) => {
    const child = list.at(-1);
    const message = child.received.filter((m) => m.fn === api)[i];
    assert.ok(message, `${api} tidak dikirim`);
    return { child, id: message.id, request: message.args[0] };
  };
  return {
    list,
    notes,
    lines,
    client,
    call: (api, request) => client.callView(entry(api), [request]),
    asked: (api) => list.at(-1).received.filter((m) => m.fn === api).map((m) => m.args[0]),
    works(api, page = null, i = 0) {
      const { child, id } = find(api, i);
      child.emit('message', { id, progress: { working: page } });
    },
    answers(api, result = { ok: true }, i = 0) {
      const { child, id } = find(api, i);
      child.emit('message', { id, result });
    },
    async open(sessionId, filePath = DOC) {
      const opening = this.call('sessionOpen', { filePath });
      this.answers('sessionOpen', { ok: true, sessionId, pageCount: 5 }, this.asked('sessionOpen').length - 1);
      return opening;
    },
  };
}

async function runTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-watch-test-'));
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

  console.log('\nMenjalankan pengujian penjaga pembaca...\n');
  try {
    await test('Pengguna ditanya sesudah sekitar 25 detik tanpa tanda kehidupan, dengan halaman yang sedang dikerjakan', async () => {
      assert.equal(LIMIT_MS, 25000);
      const r = fakeReader();
      await r.open('s1');
      const page = r.call('sessionRender', { sessionId: 's1', pageIndex: 6 });
      r.call('sessionTextLayer', { sessionId: 's1', pageIndex: 2 });
      r.works('sessionRender', 6);
      await tick(LIMIT / 2);
      assert.deepEqual(r.notes, [], 'terlalu cepat bertanya');
      await until(() => r.notes.length, 'ditanyakan');
      assert.deepEqual(r.notes, [{ page: 6, fileName: 'laporan.pdf' }]);
      await tick(LIMIT * 1.5);
      assert.equal(r.notes.length, 1, 'tidak ditanyakan berulang-ulang');
      assert.equal(r.list[0].killed, undefined, 'tidak pernah dimulai ulang sendiri');
      r.answers('sessionRender');
      await page;
      assert.equal(r.notes.at(-1), null, 'pertanyaannya hilang begitu ada jawaban');
      r.client.dispose();
    });

    await test('Pembaca yang terus menjawab tidak pernah dianggap macet, walaupun antreannya panjang', async () => {
      const r = fakeReader();
      await r.open('s1');
      for (let i = 0; i < 8; i++) r.call('sessionRender', { sessionId: 's1', pageIndex: i });
      for (let i = 0; i < 8; i++) {
        r.works('sessionRender', i, i);
        await tick(LIMIT / 3);
        r.answers('sessionRender', { ok: true }, i);
      }
      await tick(LIMIT * 1.5);
      assert.deepEqual(r.notes, []);
      r.client.dispose();
    });

    await test('Mencari, menyimpan, dan mencetak boleh lama; halaman yang macet sesudahnya tetap ketahuan', async () => {
      const r = fakeReader();
      await r.open('s1');
      for (const api of ['sessionSearch', 'sessionSave', 'printPreview']) {
        r.call(api, { sessionId: 's1' });
        const { fn } = entry(api);
        r.works(fn);
        await tick(LIMIT * 1.6);
        assert.deepEqual(r.notes, [], api);
        r.answers(fn, { ok: true, outputPath: DOC });
      }
      r.call('sessionSearch', { sessionId: 's1' });
      r.works('sessionSearch', null, 1);
      r.call('sessionRender', { sessionId: 's1', pageIndex: 1 });
      r.works('sessionRender', 1);
      await until(() => r.notes.length, 'ditanyakan walaupun ada pencarian yang belum selesai');
      assert.equal(r.notes[0].page, 1);
      r.client.dispose();
    });

    await test('"Tunggu" menutup pertanyaan dan baru bertanya lagi jauh lebih lama kemudian', async () => {
      const r = fakeReader();
      await r.open('s1');
      r.call('sessionRender', { sessionId: 's1', pageIndex: 0 });
      r.works('sessionRender', 0);
      await until(() => r.notes.length, 'ditanyakan');
      r.client.keepWaiting();
      assert.equal(r.notes.at(-1), null);
      await tick(LIMIT * 2);
      assert.equal(r.notes.length, 2, 'bertanya lagi terlalu cepat');
      await until(() => r.notes.length === 3, 'bertanya lagi');
      r.client.keepWaiting();
      r.client.dispose();
    });

    await test('Jendela yang dimuat ulang selama pembacanya macet ikut diberi tahu', async () => {
      const r = fakeReader();
      await r.open('s1');
      r.call('sessionRender', { sessionId: 's1', pageIndex: 0 });
      r.works('sessionRender', 0);
      await until(() => r.notes.length, 'ditanyakan');
      r.call('sessionRecoveryList', undefined);
      assert.deepEqual(r.notes, [{ page: 0, fileName: 'laporan.pdf' }, { page: 0, fileName: 'laporan.pdf' }]);
      r.client.dispose();
    });

    await test('Sesudah dimulai ulang: halaman yang macet ditahan, yang lain diulang, dan "Coba lagi" melepaskannya', async () => {
      const r = fakeReader();
      await r.open('s1');
      r.client.restartReader();
      assert.equal(r.list[0].killed, undefined, 'tidak ada yang macet, jadi tidak ada yang dihentikan');
      const stuck = r.call('sessionRender', { sessionId: 's1', pageIndex: 3 });
      const other = r.call('sessionTextLayer', { sessionId: 's1', pageIndex: 1 });
      const plain = r.call('extractEditableTextLines', { filePath: DOC, pageIndexes: [1] });
      r.works('sessionRender', 3);
      await until(() => r.notes.length, 'ditanyakan');
      r.client.restartReader();
      const refused = await stuck;
      assert.equal(refused.code, 'PAGE_STUCK');
      assert.match(refused.error, /lama sekali diproses/);
      assert.equal((await other).code, 'ENGINE_STOPPED', 'panggilan sesi diulang jendelanya sesudah dokumennya dibuka lagi');
      assert.equal(r.notes.at(-1), null, 'pertanyaannya ditutup');
      assert.equal(r.list.length, 2);
      assert.equal(r.asked('extractEditableTextLines').length, 1, 'yang tidak memakai sesi langsung diulang');
      r.answers('extractEditableTextLines', { ok: true, pages: [] });
      assert.equal((await plain).ok, true);
      assert.ok(r.lines.some((line) => /dimulai ulang oleh pengguna, sessionRender/.test(line)));
      assert.equal(r.lines.some((line) => line.includes('laporan')), false, 'nama dokumen tidak masuk catatan');

      await r.open('s2', DOC.toUpperCase());
      const held = [
        ['sessionRender', { sessionId: 's2', pageIndex: 3 }],
        ['sessionTextLayer', { sessionId: 's2', pageIndex: 3 }],
        ['listPageImages', { filePath: DOC, pageIndex: 3 }],
        ['extractEditableTextLines', { filePath: DOC, pageIndexes: [3] }],
        ['sessionThumbnails', { sessionId: 's2', pageIndexes: [3] }],
      ];
      const before = r.list.at(-1).received.length;
      for (const [api, request] of held) assert.equal((await r.call(api, request)).code, 'PAGE_STUCK', api);
      assert.equal(r.list.at(-1).received.length, before, 'mesinnya tidak ditanya sama sekali');
      r.call('sessionThumbnails', { sessionId: 's2', pageIndexes: [2, 3, 4], maxEdge: 90 });
      assert.deepEqual(r.asked('sessionThumbnails'), [{ sessionId: 's2', pageIndexes: [2, 4], maxEdge: 90 }]);
      r.call('sessionSearch', { sessionId: 's2', query: 'kebun' });
      assert.deepEqual(r.asked('sessionSearch'), [{ sessionId: 's2', query: 'kebun', pageRange: '1-3,5-5' }], 'pencarian melewati halaman yang ditahan');
      r.call('listPageImages', { filePath: path.resolve('lain.pdf'), pageIndex: 3 });
      assert.equal(r.asked('listPageImages').length, 1, 'dokumen lain tidak ikut ditahan');

      r.client.retryPage({ filePath: DOC, pageIndex: 3 });
      r.call('sessionRender', { sessionId: 's2', pageIndex: 3 });
      assert.equal(r.asked('sessionRender').length, 1);
      r.client.dispose();
    });

    await test('Beberapa gambar mini sekaligus: hanya halaman yang macet yang ditahan', async () => {
      const r = fakeReader();
      await r.open('s1');
      const thumbs = r.call('sessionThumbnails', { sessionId: 's1', pageIndexes: [0, 1, 2] });
      r.works('sessionThumbnails', null);
      r.works('sessionThumbnails', 0);
      r.works('sessionThumbnails', 1);
      await until(() => r.notes.length, 'ditanyakan');
      assert.equal(r.notes[0].page, 1);
      r.client.restartReader();
      assert.equal((await thumbs).code, 'ENGINE_STOPPED', 'diulang jendelanya');
      await r.open('s2');
      r.call('sessionThumbnails', { sessionId: 's2', pageIndexes: [0, 1, 2] });
      assert.deepEqual(r.asked('sessionThumbnails')[0].pageIndexes, [0, 2]);
      r.client.dispose();
    });

    await test('Permintaan tanpa halaman yang macet tidak diulang sendiri, dan tidak ada halaman yang ikut ditahan', async () => {
      const r = fakeReader();
      const opening = r.call('sessionOpen', { filePath: DOC });
      r.works('sessionOpen');
      await until(() => r.notes.length, 'ditanyakan');
      assert.deepEqual(r.notes[0], { page: null, fileName: 'laporan.pdf' });
      r.client.restartReader();
      const res = await opening;
      assert.equal(res.code, 'PAGE_STUCK');
      assert.match(res.error, /coba lagi/);
      await tick(20);
      assert.equal(r.list.length, 1, 'baru dibuka lagi bila diminta');
      await r.open('s1');
      r.call('sessionRender', { sessionId: 's1', pageIndex: 0 });
      assert.equal(r.asked('sessionRender').length, 1);
      r.client.dispose();
    });

    await test('Halaman yang ditahan ikut ke nama file yang baru, dan dilepas bila susunan halamannya berubah', async () => {
      const r = fakeReader();
      await r.open('s1');
      r.call('sessionRender', { sessionId: 's1', pageIndex: 2 });
      r.works('sessionRender', 2);
      await until(() => r.notes.length, 'ditanyakan');
      r.client.restartReader();
      await until(() => r.notes.at(-1) === null, 'berhenti');
      await r.open('s2');
      const saved = r.call('sessionSave', { sessionId: 's2' });
      r.answers('sessionSave', { ok: true, outputPath: path.resolve('salinan.pdf'), pageCount: 5 });
      await saved;
      assert.equal((await r.call('sessionRender', { sessionId: 's2', pageIndex: 2 })).code, 'PAGE_STUCK');
      const turned = r.call('sessionPages', { sessionId: 's2', op: 'rotate' });
      r.answers('sessionPages', { ok: true, structure: true, pageCount: 5 });
      await turned;
      assert.equal((await r.call('sessionRender', { sessionId: 's2', pageIndex: 2 })).code, 'PAGE_STUCK', 'memutar halaman tidak menggeser nomornya');
      const removed = r.call('sessionPages', { sessionId: 's2', op: 'delete' });
      r.answers('sessionPages', { ok: true, structure: true, pageCount: 4 }, 1);
      await removed;
      r.call('sessionSearch', { sessionId: 's2', query: 'kebun' });
      assert.equal(r.asked('sessionSearch')[0].pageRange, undefined);
      r.call('sessionRender', { sessionId: 's2', pageIndex: 2 });
      assert.equal(r.asked('sessionRender').length, 1);
      r.client.dispose();
    });

    await test('Pembaca yang berhenti sendiri tetap dilaporkan seperti biasa, tanpa diulang dan tanpa ditahan', async () => {
      const r = fakeReader();
      await r.open('s1');
      const lost = [r.call('sessionRender', { sessionId: 's1', pageIndex: 0 }), r.call('inspectPdf', DOC)];
      r.works('sessionRender', 0);
      r.list[0].emit('exit', 134);
      assert.deepEqual((await Promise.all(lost)).map((res) => res.code), ['ENGINE_STOPPED', 'ENGINE_STOPPED']);
      assert.equal(r.list.length, 1);
      await r.open('s2');
      r.call('sessionRender', { sessionId: 's2', pageIndex: 0 });
      assert.equal(r.asked('sessionRender').length, 1);
      r.client.dispose();
    });

    await test('Proses mesin sungguhan yang benar-benar terkunci di satu halaman memberi tahu halamannya, lalu bisa dimulai ulang', async () => {
      // utilityProcess hanya ada di Electron; di sini salurannya dijembatani ke child_process. Halaman ketiga berputar tanpa akhir
      // selama file tandanya ada, persis seperti mesin PDF yang macet: tidak ada pesan lain yang bisa lewat.
      const flag = path.join(tmp, 'macet');
      const shim = path.join(tmp, 'host.js');
      const main = path.resolve(__dirname, '../src/main');
      fs.writeFileSync(
        shim,
        `const fs = require('node:fs');
process.parentPort = { on: (_e, fn) => process.on('message', (data) => fn({ data })), postMessage: (m) => process.send(m) };
const engine = require(${JSON.stringify(path.join(main, 'pdf-session-engine.js'))});
const { sessionRender } = engine;
engine.sessionRender = async (request) => {
  while (request.pageIndex === 2 && fs.existsSync(${JSON.stringify(flag)}));
  return sessionRender(request);
};
require(${JSON.stringify(path.join(main, 'engine-host.js'))});
`
      );
      fs.writeFileSync(flag, '');
      const children = [];
      const notes = [];
      const client = createEngineClient({
        fork: (_file, args) => {
          const child = fork(shim, args, { serialization: 'advanced', stdio: ['ignore', 'pipe', 'pipe', 'ipc'], env: { ...process.env, PDFPRO_RECOVERY_DIR: tmp } });
          child.postMessage = (m) => child.send(m);
          children.push(child);
          return child;
        },
      });
      watchReader(client, { onStuck: (info) => notes.push(info), limit: 1500 });
      try {
        const file = path.join(tmp, 'tiga.pdf');
        const made = await require('../src/main/pdf-pages-engine').createBlankPdf({ outputPath: file, pageCount: 3 });
        assert.ok(made.ok, made.error);
        const call = (api, request) => client.callView(entry(api), [request]);
        const { sessionId } = await call('sessionOpen', { filePath: file });
        assert.equal((await call('sessionRender', { sessionId, pageIndex: 0, scale: 0.2 })).ok, true);
        const stuck = call('sessionRender', { sessionId, pageIndex: 2, scale: 0.2 });
        call('sessionTextLayer', { sessionId, pageIndex: 1 });
        await until(() => notes.length, 'ditanyakan', 20000);
        assert.deepEqual(notes[0], { page: 2, fileName: 'tiga.pdf' });
        client.restartReader();
        assert.equal((await stuck).code, 'PAGE_STUCK');
        const again = await call('sessionOpen', { filePath: file });
        assert.equal(again.ok, true, again.error);
        assert.equal((await call('sessionRender', { sessionId: again.sessionId, pageIndex: 1, scale: 0.2 })).ok, true);
        assert.equal((await call('sessionRender', { sessionId: again.sessionId, pageIndex: 2, scale: 0.2 })).code, 'PAGE_STUCK');
        fs.rmSync(flag);
        client.retryPage({ filePath: file, pageIndex: 2 });
        assert.equal((await call('sessionRender', { sessionId: again.sessionId, pageIndex: 2, scale: 0.2 })).ok, true);
        assert.equal(children.length, 2);
      } finally {
        fs.rmSync(flag, { force: true });
        client.dispose();
      }
    });

    console.log(`\nHasil: ${passed}/${total} pengujian penjaga pembaca lulus!\n`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
