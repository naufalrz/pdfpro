// Bagian aplikasi yang bersentuhan dengan Windows lewat Electron: papan klip, printer bawaan, folder dialog, tanda tangan
// tersimpan, pembuka file, dan preload yang terkurung. Windows dan Electron-nya ditiru; tidak ada yang diubah di komputer ini.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { readClipboardImage, writeClipboardImage } = require('../src/main/clipboard-image');
const { listSystemPrinters, listOfflinePrinters } = require('../src/main/print-service');
const { createDialogFolders, openKind } = require('../src/main/dialog-folders');
const { createSettingsStore, createVault } = require('../src/main/settings-store');
const { createSearchCache } = require('../src/main/search-cache');
const { isOpenable } = require('../src/main/openable');
const { CALLS } = require('../src/main/engine-registry');

const MAIN = path.join(__dirname, '..', 'src', 'main');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const raw = (name) => `electron application/osclipboard;format="${name}"`;

/** Papan klip dengan satu isi berbentuk { jenis: byte }. Bentuk bernilai Error gagal dibaca. */
const board = (forms) => ({
  read: async () => [
    {
      types: Object.keys(forms),
      getType: async (type) => {
        if (forms[type] instanceof Error) throw forms[type];
        return new Blob([forms[type]], { type });
      },
    },
  ],
});

/** safeStorage tiruan; isi yang tidak diawali "v10" menirukan data dari akun Windows lain. */
const storage = ({ available = true, delay = () => 0 } = {}) => ({
  isAsyncEncryptionAvailable: async () => available,
  encryptStringAsync: async (text) => {
    await new Promise((resolve) => setTimeout(resolve, delay(text)));
    return Buffer.from(`v10${Buffer.from(text).toString('base64')}`);
  },
  decryptStringAsync: async (bytes) => {
    const text = bytes.toString();
    if (!text.startsWith('v10')) throw new Error('Error while decrypting the ciphertext');
    return { result: Buffer.from(text.slice(3), 'base64').toString(), shouldReEncrypt: false };
  },
});

const printerWindow = (...names) => ({ isDestroyed: () => false, webContents: { getPrintersAsync: async () => names.map((name) => ({ name, displayName: name, description: '', options: {} })) } });
const registry = (name) => async () => `\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows\r\n    Device    REG_SZ    ${name},winspool,Ne00:\r\n\r\n`;

async function runTests() {
  process.exitCode = 1; // Node keluar diam-diam bila ada janji yang tidak pernah selesai; itu juga kegagalan
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-windows-test-'));
  const dir = (name) => {
    const full = path.join(tmp, name);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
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
    }
  }

  console.log('\nMenjalankan pengujian layanan Windows...\n');
  try {
    // ---- Papan klip ----
    await test('gambar di papan klip dibaca sebagai PNG, atau sebagai JPEG bila hanya itu yang ada', async () => {
      const png = await readClipboardImage(board({ 'text/html': '<img>', [raw('JFIF')]: JPEG, 'image/png': PNG }));
      assert.deepEqual([png.extension, png.bytes.equals(PNG)], ['png', true]);
      for (const type of ['image/jpeg', raw('JFIF'), raw('image/jpeg')]) assert.equal((await readClipboardImage(board({ 'text/plain': 'x', [type]: JPEG }))).extension, 'jpg', type);
      assert.equal((await readClipboardImage(board({ [raw('GIF')]: Buffer.from('GIF89a') }))).extension, 'gif');
      assert.equal((await readClipboardImage(board({ 'image/bmp': Buffer.from('BM000000') }))).extension, 'bmp');
    });

    await test('gambar yang rusak di papan klip dilewati, dan dibedakan dari papan klip tanpa gambar', async () => {
      assert.equal((await readClipboardImage(board({ 'image/png': Buffer.alloc(0), [raw('JFIF')]: JPEG }))).extension, 'jpg');
      assert.equal((await readClipboardImage(board({ 'image/png': new Error('hilang'), 'image/jpeg': JPEG }))).extension, 'jpg');
      assert.deepEqual(await readClipboardImage(board({ 'image/png': Buffer.from('bukan gambar') })), { broken: true });
      assert.equal(await readClipboardImage(board({ 'text/plain': 'png', 'text/uri-list': 'file:///C:/foto.png', [raw('FileName')]: 'C:\\foto.png' })), null);
      assert.equal(await readClipboardImage({ read: async () => [] }), null);
    });

    await test('gambar disalin sebagai satu isi berjenis PNG', async () => {
      const written = [];
      class Item {
        constructor(forms) {
          this.forms = forms;
        }
      }
      await writeClipboardImage({ write: async (items) => written.push(...items) }, Item, PNG);
      assert.equal(written.length, 1);
      assert.deepEqual(Object.keys(written[0].forms), ['image/png']);
      assert.ok(Buffer.from(await written[0].forms['image/png'].arrayBuffer()).equals(PNG));
    });

    // ---- Printer ----
    await test('printer bawaan Windows paling depan dan ditandai, juga yang namanya memakai koma atau huruf beraksen', async () => {
      const names = ['Anjungan', 'Kantor Lt. 2', 'Printer Café'];
      const list = async (answer, given = names) => (await listSystemPrinters(printerWindow(...given), answer)).printers.map((p) => [p.name, p.isDefault]);
      assert.deepEqual(await list(registry('Kantor Lt. 2')), [['Kantor Lt. 2', true], ['Anjungan', false], ['Printer Café', false]]);
      assert.deepEqual((await list(registry('Printer Caf\u0082')))[0], ['Printer Café', true]);
      assert.deepEqual((await list(registry('Lantai 1, kiri'), ['A', 'Lantai 1, kiri']))[0], ['Lantai 1, kiri', true]);
    });

    await test('bila printer bawaan tidak bisa ditanyakan, Windows yang memilih, dan daftarnya tetap ada', async () => {
      for (const answer of [async () => '', async () => 'ERROR: tidak ditemukan', registry('Printer yang sudah dicopot'), () => Promise.reject(new Error('gagal'))]) {
        const res = await listSystemPrinters(printerWindow('Beta', 'Alfa'), answer);
        assert.equal(res.ok, true);
        assert.deepEqual(res.printers.map((p) => [p.name, p.displayName]), [['', 'Printer bawaan Windows'], ['Alfa', 'Alfa'], ['Beta', 'Beta']]);
      }
      assert.deepEqual((await listSystemPrinters(printerWindow(), async () => '')).printers, []);
    });

    await test('printer yang offline dibaca satu nama per baris; bila gagal, tidak ada yang ditandai', async () => {
      assert.deepEqual(await listOfflinePrinters(async () => 'Printer Café\r\n\\\\kantor\\Laser\r\n'), ['Printer Café', '\\\\kantor\\Laser']);
      assert.deepEqual(await listOfflinePrinters(async () => ''), []);
    });

    // ---- Folder dialog ----
    const store = (name) => createSettingsStore(path.join(tmp, name));
    await test('folder terakhir diingat terpisah untuk membuka, menyimpan, dan gambar atau sertifikat', async () => {
      const settings = store('folder.json');
      const home = dir('Dokumen');
      const folders = createDialogFolders({ settings, fallback: () => home });
      assert.equal(await folders.start('open'), home);
      const [scans, results] = [dir('Pindaian'), dir('Hasil')];
      folders.remember('open', scans);
      folders.remember('save', results);
      assert.deepEqual([await folders.start('open'), await folders.start('save'), await folders.start('side')], [scans, results, home]);
      assert.equal(await folders.start('save', scans), scans, 'folder dokumen asalnya didahulukan');
      settings.flush();
      const later = createDialogFolders({ settings: store('folder.json'), fallback: () => home });
      assert.equal(await later.start('open'), scans, 'hilang setelah aplikasi ditutup');
    });

    await test('jenis folder ditentukan dari jenis filenya', () => {
      assert.equal(openKind([{ name: 'Sertifikat', extensions: ['p12', 'pfx'] }]), 'side');
      assert.equal(openKind([{ name: 'Sertifikat penerbit', extensions: ['crt', 'cer', 'pem', 'p7b'] }]), 'side');
      assert.equal(openKind([{ name: 'Gambar', extensions: ['png', 'jpg'] }]), 'side');
      assert.equal(openKind([{ name: 'Gambar', extensions: ['webp', 'heic', 'heif'] }]), 'side');
      assert.equal(openKind([{ name: 'Semua', extensions: ['pdf', 'png'] }, { name: 'Gambar', extensions: ['png'] }]), 'open');
      assert.equal(openKind([]), 'open');
      assert.equal(openKind(undefined), 'open');
    });

    await test('folder yang sudah tidak ada atau berada di jaringan yang mati dilewati tanpa menunggu lama', async () => {
      const home = dir('Dokumen');
      const asked = [];
      const stat = (folder) => {
        asked.push(folder);
        return folder.startsWith('\\\\') ? new Promise(() => {}) : fs.promises.stat(folder);
      };
      const settings = store('jaringan.json');
      const folders = createDialogFolders({ settings, fallback: () => home, stat, limit: 60 });
      folders.remember('open', path.join(tmp, 'sudah dihapus'));
      assert.equal(await folders.start('open'), home);
      const file = path.join(tmp, 'file.txt');
      fs.writeFileSync(file, 'x');
      assert.equal(await folders.start('open', file), home, 'file bukan folder');
      const before = Date.now();
      folders.remember('open', '\\\\kantor\\arsip');
      assert.equal(await folders.start('open'), home);
      assert.equal(await folders.start('open'), home);
      assert.ok(Date.now() - before < 1000);
      assert.equal(asked.filter((f) => f.startsWith('\\\\')).length, 1, 'drive yang belum menjawab ditanya lagi');
      settings.set({ folders: 'rusak' });
      assert.equal(await folders.start('save'), home);

      folders.remember('save', '\\\\kantor\\hasil');
      const opening = folders.start('save', '\\\\kantor\\dokumen');
      assert.deepEqual(asked.slice(-3), ['\\\\kantor\\dokumen', '\\\\kantor\\hasil', home], 'dua folder yang mati ditunggu bergantian');
      assert.equal(await opening, home);
    });

    await test('dialog tetap terbuka bila folder Dokumen sendiri tidak bisa ditanyakan', async () => {
      const offline = createDialogFolders({
        settings: store('dokumen-kantor.json'),
        fallback: () => {
          throw new Error("Failed to get 'documents' path");
        },
      });
      const source = dir('Asal');
      assert.equal(await offline.start('save', source), source);
      assert.equal(await offline.start('open'), undefined);
    });

    // ---- Tanda tangan tersimpan ----
    const safe = (name) => path.join(dir(name), 'tanda-tangan.dat');
    await test('tanda tangan disimpan terenkripsi lalu terbaca lagi, dan yang belum ada bukan kesalahan', async () => {
      const file = safe('biasa');
      const vault = createVault(file, storage());
      assert.deepEqual(await vault.read(), { ok: true, items: [] });
      assert.deepEqual(await vault.write([{ id: 'a' }]), { ok: true });
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"id"/);
      assert.deepEqual(await createVault(file, storage()).read(), { ok: true, items: [{ id: 'a' }] });
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['tanda-tangan.dat']);
    });

    await test('file tanda tangan yang tidak terbaca diberitahukan, dan salinannya disimpan sebelum ditimpa', async () => {
      for (const [i, content] of ['data dari akun lain', '', `v10${Buffer.from('{"bukan":"daftar"}').toString('base64')}`].entries()) {
        const file = safe(`rusak-${i}`);
        fs.writeFileSync(file, content);
        const vault = createVault(file, storage());
        const read = await vault.read();
        assert.equal(read.ok, false);
        assert.deepEqual(read.items, []);
        assert.match(read.error, /tidak dihapus/);
        assert.equal(fs.readFileSync(file, 'utf8'), content, 'berubah hanya karena dibaca');
        const saved = await vault.write([{ id: 'baru' }]);
        assert.equal(saved.ok, true);
        assert.equal(fs.readFileSync(saved.kept, 'utf8'), content);
        assert.deepEqual((await vault.read()).items, [{ id: 'baru' }]);
        assert.deepEqual(await vault.write([]), { ok: true }, 'disalin lagi padahal sudah terbaca');
      }
    });

    await test('file yang tidak terbaca tidak ditimpa bila disimpan tanpa dibaca dulu, atau bila tidak bisa disalin', async () => {
      const file = safe('langsung');
      fs.writeFileSync(file, 'data dari akun lain');
      const res = await createVault(file, storage()).write([{ id: 'baru' }]);
      assert.equal(fs.readFileSync(res.kept, 'utf8'), 'data dari akun lain');
      const stuck = safe('tak-tersalin');
      fs.writeFileSync(stuck, 'data dari akun lain');
      const { copyFileSync } = fs;
      fs.copyFileSync = () => {
        throw new Error('disk penuh');
      };
      try {
        assert.equal((await createVault(stuck, storage()).write([{ id: 'baru' }])).ok, false);
      } finally {
        fs.copyFileSync = copyFileSync;
      }
      assert.equal(fs.readFileSync(stuck, 'utf8'), 'data dari akun lain');
    });

    await test('simpanan yang berdekatan berurutan, dan komputer tanpa enkripsi tidak menulis apa pun', async () => {
      const file = safe('urut');
      const vault = createVault(file, storage({ delay: (text) => (text.includes('pertama') ? 80 : 0) }));
      const results = await Promise.all([vault.write([{ id: 'pertama' }]), vault.write([{ id: 'kedua' }])]);
      assert.deepEqual(results, [{ ok: true }, { ok: true }]);
      assert.deepEqual((await vault.read()).items, [{ id: 'kedua' }]);
      const none = safe('tanpa');
      const refused = await createVault(none, storage({ available: false })).write([{ id: 'a' }]);
      assert.equal(refused.ok, false);
      assert.equal(fs.existsSync(none), false);
    });

    // ---- Isi file yang diingat pencarian ----
    const DAY = 24 * 3600 * 1000;
    const kept = async (folder, name, days = 0) => {
      const file = path.join(folder, name);
      fs.writeFileSync(file, 'x'.repeat(100));
      fs.utimesSync(file, new Date(), new Date(Date.now() - days * DAY));
      return file;
    };
    await test('kunci simpanan pencarian terenkripsi dan tetap sama; akun Windows yang disetel ulang memulai simpanan baru', async () => {
      const folder = path.join(tmp, 'simpanan', 'cari');
      const settings = store('cari.json');
      const make = (safeStorage = storage()) => createSearchCache({ dir: folder, settings, safeStorage });
      assert.deepEqual(await make().status(), { on: true, available: true, bytes: 0 });
      assert.equal(fs.existsSync(folder), false, 'folder dibuat padahal belum mencari');
      const cache = make();
      const [{ dir: given, key }, second] = await Promise.all([cache.access(), cache.access()]);
      assert.deepEqual([given, Buffer.from(key, 'base64').length, second.key], [folder, 32, key]);
      assert.equal((await make().access()).key, key);
      assert.ok(!fs.readFileSync(path.join(folder, 'kunci.dat')).includes(key));
      const old = await kept(folder, 'lama.isi');
      fs.writeFileSync(path.join(folder, 'kunci.dat'), 'data dari akun lain');
      const next = await make().access();
      assert.notEqual(next.key, key);
      assert.equal(fs.existsSync(old), false, 'catatan yang tidak bisa dibuka lagi dibiarkan');
      fs.rmSync(folder, { recursive: true });
      assert.equal((await cache.access()).dir, folder);
      assert.ok(fs.existsSync(path.join(folder, 'kunci.dat')), 'folder yang dihapus dari luar dibuat lagi beserta kuncinya');
    });

    await test('simpanan pencarian tidak dipakai bila dimatikan atau tidak bisa dienkripsi, dan mematikannya menghapus isinya', async () => {
      const folder = path.join(tmp, 'simpanan', 'mati');
      const settings = store('mati.json');
      const none = createSearchCache({ dir: folder, settings, safeStorage: storage({ available: false }) });
      assert.deepEqual([await none.access(), (await none.status()).available, fs.existsSync(folder)], [null, false, false]);
      const broken = createSearchCache({ dir: folder, settings, safeStorage: { isAsyncEncryptionAvailable: () => Promise.reject(new Error('rusak')) } });
      assert.equal(await broken.access(), null);

      const cache = createSearchCache({ dir: folder, settings, safeStorage: storage() });
      await cache.access();
      await kept(folder, 'a.isi');
      assert.equal((await cache.status()).bytes, 100);
      await cache.clear();
      assert.deepEqual([fs.existsSync(folder), await cache.status()], [false, { on: true, available: true, bytes: 0 }]);
      await cache.access();
      await kept(folder, 'a.isi');
      const off = cache.setOn(false);
      assert.equal(await cache.access(), null, 'pencarian yang dimulai sesaat setelahnya tidak menghidupkannya lagi');
      await off;
      assert.equal(fs.existsSync(folder), false);
      settings.flush();
      assert.equal((await createSearchCache({ dir: folder, settings: store('mati.json'), safeStorage: storage() }).status()).on, false, 'pilihannya diingat');
      await cache.setOn(true);
      assert.ok(await cache.access());
    });

    await test('isi file yang 30 hari tidak dipakai dibuang walau tidak ada pencarian baru', async () => {
      const cache = createSearchCache({ dir: dir('simpanan-lama'), settings: store('lama.json'), safeStorage: storage() });
      const [old, recent] = [await kept(path.join(tmp, 'simpanan-lama'), 'a.isi', 31), await kept(path.join(tmp, 'simpanan-lama'), 'b.isi', 29)];
      await cache.tidy();
      assert.deepEqual([old, recent].map((file) => fs.existsSync(file)), [false, true]);
    });

    await test('simpanan yang belum terhapus semua saat dimatikan dihapus kemudian, dan tidak dibiarkan', async () => {
      const folder = dir('simpanan-sisa');
      const settings = store('sisa.json');
      settings.set({ searchCache: false });
      await kept(folder, 'a.isi');
      await createSearchCache({ dir: folder, settings, safeStorage: storage() }).tidy();
      assert.equal(fs.existsSync(folder), false);
    });

    // ---- Jendela ----
    await test('yang dibuka lewat Windows hanya folder dan jenis file milik aplikasi, bukan program atau skrip', () => {
      const file = { isDirectory: () => false };
      for (const name of ['a.pdf', 'a.DOCX', 'a.xlsx', 'a.pptx', 'a.html', 'a.txt', 'a.csv', 'a.zip', 'a.json', 'a.fdf', 'a.xfdf', 'a.png', 'a.jpg', 'a.tif', 'a.tiff', 'surat v1.2.pdf']) assert.ok(isOpenable(`C:\\Hasil\\${name}`, file), name);
      for (const name of ['a.exe', 'a.bat', 'a.cmd', 'a.ps1', 'a.vbs', 'a.js', 'a.hta', 'a.lnk', 'a.url', 'a.msi', 'a.scr', 'a.reg', 'a.pdf.exe', 'a.exe.', 'a.exe ', 'a.exe:b.txt', 'a']) assert.ok(!isOpenable(`C:\\Hasil\\${name}`, file), name);
      // Membuka sertifikat memulai pemasangannya di Windows, padahal aplikasi ini hanya membacanya.
      for (const name of ['a.p12', 'a.pfx', 'a.crt', 'a.cer', 'a.pem', 'a.p7b']) assert.ok(!isOpenable(`C:\\Hasil\\${name}`, file), name);
      assert.ok(isOpenable('C:\\Hasil\\Folder v2.exe', { isDirectory: () => true }));
    });

    await test('preload hanya memuat electron, dan membuka semua panggilan mesin kecuali yang internal', () => {
      let api = null;
      const electron = {
        contextBridge: { exposeInMainWorld: (_name, given) => (api = given) },
        ipcRenderer: { sendSync: (channel) => (channel === 'engine:calls' ? CALLS.filter((c) => !c.internal) : null), invoke: async (...args) => args, on() {}, removeListener() {} },
        webUtils: { getPathForFile: () => 'C:\\a.pdf' },
      };
      const sandboxed = (name) => {
        if (name !== 'electron') throw new Error(`module not found: ${name}`);
        return electron;
      };
      vm.runInNewContext(`(function (require) {${fs.readFileSync(path.join(MAIN, 'preload.js'), 'utf8')}\n})`)(sandboxed);
      for (const { api: name, internal } of CALLS) assert.equal(typeof api[name], internal ? 'undefined' : 'function', name);
      assert.match(fs.readFileSync(path.join(MAIN, 'main.js'), 'utf8'), /sandbox: true/);
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${passed}/${total} pengujian layanan Windows lolos.`);
  process.exitCode = passed === total ? 0 : 1;
}

runTests();
