// Draf alat di disk: terenkripsi, gambar disalin sekali, yang rusak dan yang lama tidak mengganggu, dan milik jendela lain tidak
// disentuh. safeStorage-nya ditiru; pemulihan yang sebenarnya, sesudah aplikasinya dimatikan paksa, diuji tests/ui/drafts.js.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDraftStore, KEEP_MS } = require('../src/main/draft-store');
const { setReportSink } = require('../src/main/error-report');

const DAY = 24 * 3600 * 1000;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==';

/** safeStorage tiruan yang benar-benar menyandikan, supaya kunci yang tertinggal terbuka di disk ketahuan. */
const storage = (available = true) => {
  const secret = crypto.randomBytes(32);
  const turn = (bytes) => bytes.map((byte, i) => byte ^ secret[i % 32]);
  return {
    isAsyncEncryptionAvailable: async () => available,
    encryptStringAsync: async (text) => Buffer.concat([Buffer.from('v10'), turn(Buffer.from(text))]),
    decryptStringAsync: async (bytes) => {
      if (!bytes.toString('latin1').startsWith('v10')) throw new Error('Error while decrypting the ciphertext');
      return { result: turn(bytes.subarray(3)).toString(), shouldReEncrypt: false };
    },
  };
};

async function runTests() {
  process.exitCode = 1;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-draft-test-'));
  const logged = [];
  setReportSink((source, text) => logged.push(`${source}: ${text}`));
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    logged.length = 0;
    try {
      await fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
    }
  }

  let folders = 0;
  /** Tempat draf baru; `again()` = aplikasi yang dibuka lagi di folder yang sama. */
  function place({ available = true } = {}) {
    const dir = path.join(tmp, `draf${++folders}`);
    const safeStorage = storage(available);
    const clock = { ahead: 0 };
    const again = () => createDraftStore({ dir, safeStorage, makeTempDir: (name) => fs.mkdtempSync(path.join(tmp, `${name}-`)), now: () => Date.now() + clock.ahead });
    return { dir, clock, again, store: again(), files: (id) => (fs.existsSync(path.join(dir, id)) ? fs.readdirSync(path.join(dir, id)).sort() : null) };
  }
  function document(name = 'surat.pdf') {
    const filePath = path.join(tmp, name);
    fs.writeFileSync(filePath, '%PDF-1.7 contoh');
    const { size, mtimeMs } = fs.statSync(filePath);
    return { filePath, size, mtimeMs };
  }
  const editor = (id, more = {}) => ({ id, tool: 'editor', ...document(), data: { page: 1, work: { boxes: [{ text: 'NIK 3173 0001' }] } }, ...more });

  console.log('\nMenjalankan pengujian draf alat...\n');
  try {
    await test('draf kembali utuh sesudah aplikasi dibuka lagi, termasuk gambar dari memori dan dari folder sementara', async () => {
      const { again, store } = place();
      const converted = path.join(tmp, 'hasil-konversi.png');
      fs.writeFileSync(converted, Buffer.from(PNG, 'base64'));
      const first = editor('a-1', { mode: 'text', needsPassword: true, pictures: [{ key: 'g1', dataUrl: `data:image/png;base64,${PNG}` }, { key: 'g2', path: converted }], uses: ['g1', 'g2'] });
      assert.deepEqual(await store.save(first), { ok: true });
      fs.rmSync(converted); // folder sementaranya hilang bersama aplikasinya

      const later = again();
      const { items } = await later.list();
      assert.deepEqual(items.map(({ savedAt, ...item }) => item), [{ id: 'a-1', tool: 'editor', filePath: first.filePath, fileName: 'surat.pdf', needsPassword: true, state: 'same', tried: false }]);
      assert.ok(Math.abs(Date.parse(items[0].savedAt) - Date.now()) < 60000);
      const back = await later.open('a-1');
      assert.deepEqual([back.ok, back.tool, back.mode, back.needsPassword, back.state, back.data], [true, 'editor', 'text', true, 'same', first.data]);
      assert.equal(back.pictures.g1.dataUrl, `data:image/png;base64,${PNG}`);
      assert.equal(path.extname(back.pictures.g2.path), '.png');
      assert.equal(fs.readFileSync(back.pictures.g2.path).toString('base64'), PNG);
      assert.deepEqual(logged, []);
    });

    await test('tidak ada isi, nama file, atau gambar yang bisa dibaca dari foldernya', async () => {
      const { dir, store, files } = place();
      await store.save(editor('b-1', { pictures: [{ key: 'g1', dataUrl: `data:image/png;base64,${PNG}` }], uses: ['g1'] }));
      assert.deepEqual(files('b-1'), ['catatan', 'gambar-g1', 'kunci', 'pemilik']);
      const all = Buffer.concat(files('b-1').map((name) => fs.readFileSync(path.join(dir, 'b-1', name))));
      for (const word of ['3173', 'surat', 'editor', 'boxes', 'PNG']) assert.ok(!all.includes(word), word);
      assert.ok(!all.includes(Buffer.from(PNG, 'base64').subarray(8, 24)), 'gambarnya masih terbaca');
      // Dua draf tidak bisa saling tertukar, juga oleh program lain yang memindahkan filenya.
      await store.save(editor('b-2'));
      fs.copyFileSync(path.join(dir, 'b-2', 'catatan'), path.join(dir, 'b-1', 'catatan'));
      await store.release();
      assert.deepEqual((await store.list()).items.map((i) => i.id), ['b-2']);
      assert.equal(logged.length, 1);
    });

    await test('gambar yang sama hanya disalin sekali, dan yang gagal disalin dilaporkan', async () => {
      const { dir, store } = place();
      const picture = path.join(dir, 'c-1', 'gambar-g1');
      await store.save(editor('c-1', { pictures: [{ key: 'g1', dataUrl: `data:image/png;base64,${PNG}` }], uses: ['g1'] }));
      const before = fs.readFileSync(picture);
      await store.save(editor('c-1', { data: { work: 2 }, uses: ['g1'] }));
      assert.ok(fs.readFileSync(picture).equals(before), 'gambarnya ditulis ulang');
      assert.deepEqual(await store.save(editor('c-1', { data: { work: 3 }, pictures: [{ key: 'g2', path: path.join(tmp, 'tidak ada.png') }], uses: ['g1', 'g2'] })), { ok: true, missing: ['g2'] });
      await store.release();
      const back = await store.open('c-1');
      assert.deepEqual([back.data, Object.keys(back.pictures)], [{ work: 3 }, ['g1']]);
    });

    await test('tanpa enkripsi tidak ada yang ditulis ke disk', async () => {
      const { dir, store } = place({ available: false });
      assert.deepEqual(await store.save(editor('d-1')), { ok: false });
      assert.ok(!fs.existsSync(dir));
      assert.match(logged.join(), /enkripsi tidak tersedia/);
    });

    await test('draf yang rusak dilewati dan dicatat di log tanpa nama filenya, yang lain tetap ditawarkan', async () => {
      const { dir, again, store } = place();
      for (const id of ['e-1', 'e-2', 'e-3', 'e-4']) await store.save(editor(id));
      fs.writeFileSync(path.join(dir, 'e-1', 'catatan'), 'bukan catatan');
      fs.writeFileSync(path.join(dir, 'e-2', 'kunci'), 'dari akun Windows lain');
      fs.rmSync(path.join(dir, 'e-3', 'catatan')); // berhenti sebelum catatan pertamanya selesai
      fs.writeFileSync(path.join(dir, 'bukan draf.txt'), 'x');
      const later = again();
      assert.deepEqual((await later.list()).items.map((i) => i.id), ['e-4']);
      assert.equal(logged.length, 2);
      assert.ok(!logged.join().includes('surat'));
      assert.ok(!fs.existsSync(path.join(dir, 'e-3')), 'yang tidak berisi dibersihkan');
      assert.match((await later.open('e-1')).error, /tidak bisa dibaca/);
    });

    await test('draf dihapus bila dibuang, dan sesudah dua minggu', async () => {
      const { dir, clock, again, store } = place();
      await store.save(editor('f-1'));
      await store.save(editor('f-2'));
      await store.discard('f-1');
      assert.deepEqual(fs.readdirSync(dir), ['f-2']);
      await store.save(editor('f-1', { data: { work: 'lagi' } })); // pekerjaan baru di alat yang sama
      assert.deepEqual(fs.readdirSync(dir), ['f-1', 'f-2']);
      const later = again();
      clock.ahead = KEEP_MS - DAY;
      assert.equal((await later.list()).items.length, 2);
      clock.ahead = KEEP_MS + DAY;
      assert.equal((await later.list()).items.length, 0);
      assert.deepEqual(fs.readdirSync(dir), []);
    });

    await test('dokumen yang berubah atau hilang sejak drafnya dibuat dikenali', async () => {
      const { store } = place();
      const changed = document('berubah.pdf');
      const gone = document('hilang.pdf');
      await store.save(editor('g-1', changed));
      await store.save(editor('g-2', gone));
      fs.appendFileSync(changed.filePath, 'x');
      fs.rmSync(gone.filePath);
      await store.release();
      const states = Object.fromEntries((await store.list()).items.map((i) => [i.id, i.state]));
      assert.deepEqual(states, { 'g-1': 'changed', 'g-2': 'missing' });
      assert.equal((await store.open('g-1')).state, 'changed');
    });

    await test('draf yang aplikasinya berhenti saat memulihkannya ditandai, dan tandanya hilang bila berhasil', async () => {
      const { again, store } = place();
      await store.save(editor('h-1'));
      const second = again();
      assert.equal((await second.open('h-1')).ok, true);
      const third = again(); // berhenti di tengah pemulihan
      assert.equal((await third.list()).items[0].tried, true);
      await third.open('h-1');
      await third.settled('h-1');
      assert.equal((await again().list()).items[0].tried, false);
    });

    await test('draf yang masih menunggu password tidak ikut dibuang saat aplikasi ditutup tanpa menyimpan pekerjaan lain', async () => {
      const { dir, again, store } = place();
      await store.save(editor('k-1', { needsPassword: true }));
      await store.save(editor('k-2'));
      const later = again();
      await later.open('k-1');
      assert.equal((await again().list()).items.find((i) => i.id === 'k-1').tried, false, 'menutup aplikasi sebelum mengisi password bukan pemulihan yang gagal');
      await later.open('k-2');
      await later.trying('k-2');
      await later.save(editor('k-3'));
      await later.discardActive();
      assert.deepEqual(fs.readdirSync(dir), ['k-1'], 'yang sudah dipasang di alatnya dibuang, yang belum sempat dilihat tetap ada');
      const last = again();
      assert.equal((await last.open('k-1')).ok, true);
      await last.trying('k-1');
      assert.equal((await again().list()).items[0].tried, true);
    });

    await test('folder yang tidak bisa dibaca atau ditulis tidak menghalangi aplikasi, dan drafnya tetap bisa dibaca', async () => {
      const { dir, again, store } = place();
      await store.save(editor('l-1'));
      const marks = ['pemilik', 'dicoba'].map((name) => path.join(dir, 'l-1', name));
      for (const mark of marks) fs.writeFileSync(mark, '', { mode: 0o444 });
      const later = again();
      const back = await later.open('l-1');
      assert.equal(back.ok, true, back.error);
      await later.trying('l-1');
      assert.ok(logged.length > 0, 'sebabnya tidak dicatat');
      for (const mark of marks) fs.chmodSync(mark, 0o666);
      fs.rmSync(dir, { recursive: true, force: true });
      fs.writeFileSync(dir, 'bukan folder');
      assert.deepEqual(await again().list(), { ok: true, items: [] });
    });

    await test('penutupan aplikasi bisa menunggu sampai draf yang dibuang benar-benar terhapus', async () => {
      const { dir, store } = place();
      await store.save(editor('m-1'));
      store.save(editor('m-1', { pictures: [{ key: 'g1', dataUrl: `data:image/png;base64,${'A'.repeat(4e6)}` }], uses: ['g1'] })); // masih ditulis ketika pekerjaannya selesai disimpan
      store.discard('m-1');
      await store.idle();
      assert.deepEqual(fs.readdirSync(dir), []);
    });

    await test('draf milik jendela lain yang masih berjalan tidak ditawarkan, dibuka, atau dihapus', async () => {
      const { dir, clock, again, store } = place();
      await store.save(editor('i-1'));
      const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      try {
        await new Promise((resolve, reject) => other.once('spawn', resolve).once('error', reject));
        fs.writeFileSync(path.join(dir, 'i-1', 'pemilik'), String(other.pid));
        const later = again();
        assert.deepEqual((await later.list()).items, []);
        assert.match((await later.open('i-1')).error, /jendela lain/);
        await later.discardActive();
        assert.ok(fs.existsSync(path.join(dir, 'i-1', 'catatan')));
        // Nomor proses dipakai ulang Windows: tanpa detak yang baru, pemiliknya dianggap sudah tidak ada.
        clock.ahead = 10 * 60000;
        assert.equal((await later.list()).items.length, 1);
        clock.ahead = 0;
      } finally {
        const ended = new Promise((resolve) => other.once('exit', resolve));
        other.kill();
        await ended;
      }
      assert.equal((await again().list()).items.length, 1, 'pemiliknya sudah berhenti');
    });

    await test('menutup tanpa menyimpan hanya membuang draf yang sedang dikerjakan, dan simpanan yang menyusul diabaikan', async () => {
      const { dir, again, store } = place();
      await store.save(editor('j-1'));
      const later = again();
      await later.save(editor('j-2'));
      const saving = later.save(editor('j-2', { data: { work: 'menyusul' } }));
      await later.discardActive();
      await saving;
      assert.deepEqual(await later.save(editor('j-2')), { ok: false });
      assert.deepEqual(fs.readdirSync(dir), ['j-1']);
      await later.release(); // jendelanya batal ditutup dan memuat halaman baru
      assert.equal((await later.save(editor('j-2'))).ok, true);
    });

    await test('nama draf yang menunjuk ke luar foldernya ditolak', async () => {
      const { dir, store } = place();
      for (const id of ['..', '../lain', 'a/b', '', 'a\\b']) {
        assert.equal((await store.save(editor(id))).ok, false);
        assert.equal((await store.open(id)).ok, false);
        await assert.rejects(store.discard(id), /tidak sah/);
      }
      assert.ok(!fs.existsSync(dir));
    });
  } finally {
    setReportSink(null);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  console.log(`\nHasil: ${passed} dari ${total} lolos.`);
  process.exitCode = passed === total ? 0 : 1;
}

runTests();
