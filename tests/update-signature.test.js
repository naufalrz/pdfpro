// Tanda tangan installer: mati selama kunci publik kosong, dan menolak apa pun yang tidak cocok begitu diisi.
// Kuncinya selalu dibuat baru di sini; kunci pemilik aplikasi tidak pernah ada di repositori.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const signature = require('../src/main/update-signature');
const { PUBLIC_KEYS } = require('../src/main/update-keys');
const { createUpdaterController } = require('../src/main/updater');
const { setReportSink } = require('../src/main/error-report');
const release = require('../build/kunci-rilis');

const SCRIPT = path.join(__dirname, '..', 'build', 'kunci-rilis.js');
const PASSPHRASE = 'sandi untuk pengujian';

async function runTests() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-tanda-'));
  // Folder TEMP sendiri: salinan installer dicari dan ditimpa di sini, jangan sampai kena milik program lain.
  process.env.TEMP = process.env.TMP = root;
  const reports = [];
  setReportSink((source, text) => reports.push(`${source}: ${text}`));
  let passed = 0;
  let total = 0;
  async function test(name, fn) {
    total++;
    try {
      await fn(fs.mkdtempSync(path.join(root, 'uji-')));
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  const { privateKey } = crypto.generateKeyPairSync('ed25519');
  const backup = crypto.generateKeyPairSync('ed25519').privateKey;
  const stranger = crypto.generateKeyPairSync('ed25519').privateKey;
  const KEYS = [signature.publicKeyText(privateKey), signature.publicKeyText(backup)];

  const factsOf = (content, version = '9.1.0') => ({ version, size: Buffer.byteLength(content), sha512: crypto.createHash('sha512').update(content).digest('base64') });
  const sign = (content, version, key = privateKey) => signature.createSignature(factsOf(content, version), key);

  /** Aplikasi dan electron-updater tiruan; `calls` mencatat apa saja yang dijalankan. */
  function setup(dir, { publicKeys = KEYS, content = 'MZ versi baru', served = sign(content), version = '9.1.0' } = {}) {
    const calls = [];
    const pending = path.join(dir, 'PDF-Studio-Pro-Setup.exe');
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => '3.0.0', getPath: () => dir, quit: () => calls.push('keluar') });
    const updater = Object.assign(new EventEmitter(), {
      installerPath: null,
      setFeedURL() {},
      async checkForUpdates() {
        this.emit('update-available', { version, tag: `v${version}`, path: 'PDF-Studio-Pro-Setup.exe', files: [{ url: 'PDF-Studio-Pro-Setup.exe' }] });
      },
      async downloadUpdate() {
        calls.push('unduh');
        fs.writeFileSync(pending, content);
        this.installerPath = pending;
        this.emit('update-downloaded', { version });
        return [pending];
      },
      quitAndInstall: () => calls.push('pasang'),
      install: (silent) => calls.push(silent ? 'pasang diam-diam' : 'pasang'),
    });
    const states = [];
    const window = { isDestroyed: () => false, webContents: { send: (_channel, state) => states.push(state.state) } };
    const controller = createUpdaterController(app, () => window, {
      publicKeys,
      loadUpdater: () => updater,
      start: (filePath) => calls.push(`jalankan ${filePath}`),
      fetchSignature: async (url) => {
        calls.push(url);
        if (served instanceof Error) throw served;
        return served;
      },
    });
    return { app, updater, controller, calls, states, pending };
  }
  const download = async (it) => {
    await it.controller.checkForUpdates();
    return it.controller.downloadUpdate();
  };

  console.log('\nMenjalankan pengujian tanda tangan installer...\n');

  await test('Kunci publik di sumber aplikasi kosong, atau benar-benar kunci Ed25519, dengan tempat untuk cadangannya', () => {
    assert.equal(PUBLIC_KEYS.length, 2);
    for (const text of PUBLIC_KEYS.filter(Boolean)) assert.ok(signature.readPublicKey(text), `bukan kunci publik: ${text}`);
    assert.equal(new Set(PUBLIC_KEYS.filter(Boolean)).size, PUBLIC_KEYS.filter(Boolean).length, 'kunci cadangan harus berbeda');
  });

  await test('Tanda tangan dibaca bila cocok dengan kunci utama atau cadangan, dan ditolak bila satu huruf saja berubah', () => {
    const good = sign('isi');
    assert.deepEqual(signature.readSignature(good, KEYS), factsOf('isi'));
    assert.deepEqual(signature.readSignature(sign('isi', '9.1.0', backup), ['', KEYS[1]]), factsOf('isi'));
    assert.deepEqual(signature.readSignature(good.replace(/\n/g, '\r\n'), KEYS), factsOf('isi'));
    assert.equal(signature.readSignature(sign('isi', '9.1.0', stranger), KEYS), null);
    assert.equal(signature.readSignature(good.replace('9.1.0', '9.2.0'), KEYS), null);
    assert.equal(signature.readSignature(good.replace(/size: \d+/, 'size: 4'), KEYS), null);
    for (const junk of ['', null, '<html>404</html>', good.slice(0, 80), `${good}tambahan`, `version: 1.0.0\n${good}`]) assert.equal(signature.readSignature(junk, KEYS), null);
  });

  await test('Kunci yang salah tulis menolak semuanya, bukan mematikan pemeriksaannya', async (dir) => {
    assert.equal(signature.isActive(['', '']), false);
    assert.equal(signature.isActive(['', 'salah tulis']), true);
    assert.equal(signature.readSignature(sign('isi'), ['salah tulis']), null);
    const it = setup(dir, { publicKeys: ['salah tulis', ''] });
    assert.equal((await download(it)).ok, false);
    assert.ok(!it.calls.includes('unduh'));
  });

  await test('Tanpa kunci publik semuanya berjalan seperti biasa: tidak ada tanda tangan yang diminta atau diperiksa', async (dir) => {
    const it = setup(dir, { publicKeys: ['', ''] });
    assert.equal((await download(it)).ok, true);
    assert.equal(it.updater.autoInstallOnAppQuit, true);
    assert.equal(it.controller.getState().state, 'downloaded');
    fs.appendFileSync(it.pending, 'x');
    const plan = it.controller.prepareInstall();
    assert.equal(plan.ok, true);
    plan.run();
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.calls, ['unduh', 'pasang']);
    const exe = path.join(dir, 'pilihan.exe');
    fs.writeFileSync(exe, 'MZ pilihan');
    it.controller.prepareInstall(exe).run();
    assert.deepEqual(it.calls.slice(2), [`jalankan ${exe}`, 'keluar']);
  });

  await test('Unduhan yang cocok baru dinyatakan siap sesudah diperiksa, lalu dipasang', async (dir) => {
    const it = setup(dir);
    assert.equal((await download(it)).ok, true);
    assert.equal(it.updater.autoInstallOnAppQuit, false, 'electron-updater tidak boleh memasang sendiri');
    assert.equal(it.states.at(-1), 'downloaded');
    assert.match(it.calls[0], /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/v9\.1\.0\/PDF-Studio-Pro-Setup\.exe\.sig$/);
    assert.equal(it.controller.prepareInstall().run(), null);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.calls.slice(1), ['unduh', 'pasang'], 'dipasang satu kali saja');
  });

  await test('Rilis tanpa tanda tangan, dengan tanda tangan orang lain, atau untuk versi lain tidak diunduh sama sekali', async (dir) => {
    const cases = [
      [null, /tidak membawa tanda tangan/],
      ['', /tanda tangannya tidak cocok/],
      [sign('MZ versi baru', '9.1.0', stranger), /tanda tangannya tidak cocok/],
      [sign('MZ versi baru', '3.0.0'), /tanda tangannya tidak cocok/], // installer lama yang sah, ditawarkan sebagai versi baru
      [new signature.SignatureError('Tanda tangan pembaruan belum bisa diunduh. Periksa koneksi internet lalu coba lagi.'), /belum bisa diunduh/],
    ];
    for (const [served, message] of cases) {
      const it = setup(dir, { served });
      const res = await download(it);
      assert.equal(res.ok, false);
      assert.match(res.error, message);
      assert.equal(it.controller.getState().state, 'error');
      assert.ok(!it.calls.includes('unduh'));
      assert.equal(it.controller.prepareInstall().ok, false);
      it.app.emit('quit', {}, 0);
      assert.equal(it.calls.length, 1);
    }
  });

  await test('Unduhan yang isinya lain dari yang ditandatangani dihapus dan tidak pernah dipasang', async (dir) => {
    const it = setup(dir, { content: 'MZ sudah diubah', served: sign('MZ versi baru') });
    const res = await download(it);
    assert.match(res.error, /tanda tangannya tidak cocok/);
    assert.equal(fs.existsSync(it.pending), false);
    assert.ok(!it.states.includes('downloaded'), 'tombol pasang tidak boleh sempat muncul');
    assert.equal(it.controller.prepareInstall().ok, false);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.calls.slice(1), ['unduh']);
  });

  await test('Menutup aplikasi memasang unduhan yang sudah lolos, tetapi tidak yang diganti sesudah diperiksa', async (dir) => {
    const good = setup(dir);
    await download(good);
    good.app.emit('quit', {}, 0);
    assert.equal(good.calls.at(-1), 'pasang diam-diam');

    const crashed = setup(dir);
    await download(crashed);
    crashed.app.emit('quit', {}, 1);
    assert.equal(crashed.calls.at(-1), 'unduh');

    const swapped = setup(dir);
    await download(swapped);
    fs.writeFileSync(swapped.pending, 'MZ versi jahat');
    reports.length = 0;
    swapped.app.emit('quit', {}, 0);
    assert.equal(swapped.calls.at(-1), 'unduh');
    assert.match(reports.join('\n'), /berubah sesudah diperiksa/);
  });

  await test('Unduhan yang diganti atau dialihkan di antara pemeriksaan dan pemasangan tidak dijalankan', async (dir) => {
    const swapped = setup(dir);
    await download(swapped);
    const plan = swapped.controller.prepareInstall();
    fs.writeFileSync(swapped.pending, 'MZ versi jahat');
    assert.match(plan.run(), /berubah atau sedang dipakai/);
    assert.equal(swapped.controller.getState().state, 'error');

    const moved = setup(dir);
    await download(moved);
    moved.updater.installerPath = path.join(dir, 'lain.exe');
    assert.match(moved.controller.prepareInstall().run(), /berubah atau sedang dipakai/);
    for (const it of [swapped, moved]) assert.equal(it.calls.at(-1), 'unduh');
  });

  await test('Selama diperiksa terakhir kali, installer tidak bisa ditulis, diganti, atau dihapus program lain', (dir) => {
    const file = path.join(dir, 'a.exe');
    fs.writeFileSync(file, 'MZ isi');
    const facts = factsOf('MZ isi');
    assert.equal(signature.stillMatches(file, facts), true);
    assert.equal(signature.stillMatches(file, factsOf('MZ lain')), false);
    assert.equal(signature.stillMatches(path.join(dir, 'tidak-ada.exe'), facts), false);
    if (process.platform !== 'win32') return;
    const blocked = [];
    const read = fs.readSync;
    fs.readSync = (...args) => {
      for (const act of [() => fs.closeSync(fs.openSync(file, 'r+')), () => fs.renameSync(file, `${file}.x`), () => fs.unlinkSync(file)]) {
        try {
          act();
          blocked.push('berhasil');
        } catch (err) {
          blocked.push(err.code);
        }
      }
      fs.readSync = read;
      return read(...args);
    };
    try {
      assert.equal(signature.stillMatches(file, facts), true);
    } finally {
      fs.readSync = read;
    }
    assert.deepEqual(blocked, ['EBUSY', 'EBUSY', 'EBUSY']);
    // Program lain yang masih membukanya bisa saja sedang mengubahnya; ditunggu sebentar, lalu ditolak.
    const other = fs.openSync(file, 'r+');
    assert.equal(signature.stillMatches(file, facts, { attempts: 2, waitMs: 5 }), false);
    fs.closeSync(other);
  });

  await test('File pilihan tanpa tanda tangan: diperingatkan dulu, dan hanya jalan bila pengguna tetap mau', async (dir) => {
    const it = setup(dir);
    const exe = path.join(dir, 'Setup lama.exe');
    fs.writeFileSync(exe, 'MZ tanpa tanda tangan');
    const asked = await it.controller.prepareInstall(exe);
    assert.equal(asked.ok, false);
    assert.equal(asked.unsigned, true);
    const plan = await it.controller.prepareInstall(exe, { acceptUnsigned: true });
    assert.equal(plan.ok, true);
    assert.deepEqual(it.calls, [], 'memeriksa saja tidak boleh menjalankannya');
    fs.writeFileSync(exe, 'MZ diganti sesudah disetujui');
    assert.equal(plan.run(), null);
    const [, ran] = it.calls[0].match(/^jalankan (.*)$/);
    assert.equal(fs.readFileSync(ran, 'utf8'), 'MZ tanpa tanda tangan', 'yang jalan salinan yang disetujui');
    assert.equal(path.basename(ran), 'Setup lama.exe');
    assert.equal(it.calls[1], 'keluar');
    fs.rmSync(path.dirname(ran), { recursive: true });
  });

  await test('File pilihan bertanda tangan: yang cocok dijalankan dari salinannya, yang tidak cocok ditolak walau dipaksa', async (dir) => {
    const it = setup(dir);
    const exe = path.join(dir, 'Setup.exe');
    fs.writeFileSync(exe, 'MZ asli');
    for (const wrong of [sign('MZ asli', '9.1.0', stranger), sign('MZ lain'), 'bukan tanda tangan', 'x'.repeat(5000)]) {
      fs.writeFileSync(`${exe}.sig`, wrong);
      const before = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pdfpro-pasang-')).length;
      const res = await it.controller.prepareInstall(exe, { acceptUnsigned: true });
      assert.equal(res.ok, false);
      assert.equal(res.unsigned, undefined);
      assert.match(res.error, /tanda tangannya tidak cocok/);
      assert.equal(fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('pdfpro-pasang-')).length, before, 'salinannya dibersihkan');
    }
    fs.mkdirSync(path.join(dir, 'unduhan'));
    const both = setup(path.join(dir, 'unduhan'));
    await download(both); // unduhan yang menunggu aplikasi ditutup tidak boleh ikut terpasang
    both.calls.length = 0;
    fs.writeFileSync(`${exe}.sig`, sign('MZ asli', '2.0.0'));
    const plan = await both.controller.prepareInstall(exe);
    fs.writeFileSync(exe, 'MZ diganti'); // misalnya di folder jaringan, sesudah lolos diperiksa
    assert.equal(plan.run(), null);
    both.app.emit('quit', {}, 0);
    const ran = both.calls[0].replace('jalankan ', '');
    assert.equal(fs.readFileSync(ran, 'utf8'), 'MZ asli');
    assert.deepEqual(both.calls.slice(1), ['keluar']);

    fs.writeFileSync(exe, 'MZ asli');
    const second = await it.controller.prepareInstall(exe);
    const name = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('pdfpro-pasang-')).map((n) => path.join(os.tmpdir(), n, 'Setup.exe')).find((file) => file !== ran);
    fs.writeFileSync(name, 'MZ jahat');
    assert.match(second.run(), /berubah atau sedang dipakai/);
    assert.deepEqual(it.calls, []);
    for (const file of [ran, name]) fs.rmSync(path.dirname(file), { recursive: true });
  });

  await test('File pilihan yang tidak bisa disalin dijelaskan, tanpa menjalankan apa pun', async (dir) => {
    const it = setup(dir);
    const exe = path.join(dir, 'Setup.exe');
    fs.writeFileSync(exe, 'MZ asli');
    fs.writeFileSync(`${exe}.sig`, sign('MZ asli'));
    const { copyFile } = fs.promises;
    fs.promises.copyFile = async () => {
      throw Object.assign(new Error('flashdisk dicabut'), { code: 'EIO' });
    };
    try {
      assert.match((await it.controller.prepareInstall(exe)).error, /Salin dulu ke komputer ini/);
    } finally {
      fs.promises.copyFile = copyFile;
    }
    assert.deepEqual(it.calls, []);
  });

  await test('kunci-rilis.js: buat kunci di luar proyek, tandatangani, dan aplikasi menerimanya', async (dir) => {
    const run = (args, passphrase = PASSPHRASE) => {
      const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', KUNCI_RILIS_SANDI: passphrase } });
      return { code: res.status, text: res.stdout + res.stderr };
    };
    const keyFile = path.join(dir, 'kunci.pem');
    const made = run(['buat', keyFile]);
    assert.equal(made.code, 0, made.text);
    const publicKey = made.text.match(/'([A-Za-z0-9+/=]{60})'/)[1];
    assert.ok(signature.readPublicKey(publicKey));
    const pem = fs.readFileSync(keyFile, 'utf8');
    assert.match(pem, /^-----BEGIN ENCRYPTED PRIVATE KEY-----/);
    assert.throws(() => crypto.createPrivateKey(pem), 'tanpa kata sandi kuncinya tidak terbuka');
    assert.match(run(['buat', keyFile]).text, /sudah ada dan tidak ditimpa/);
    assert.equal(fs.readFileSync(keyFile, 'utf8'), pem);

    const exe = path.join(dir, 'PDF-Studio-Pro-Setup.exe');
    fs.writeFileSync(exe, 'MZ rilis');
    assert.match(run(['tanda', exe, '--kunci', keyFile]).text, /Versinya belum diketahui/);
    fs.writeFileSync(path.join(dir, 'latest.yml'), `version: 9.1.0\npath: PDF-Studio-Pro-Setup.exe\nsha512: ${factsOf('MZ rilis').sha512}\n`);
    assert.match(run(['tanda', exe, '--kunci', keyFile], 'sandi yang keliru').text, /Periksa kata sandinya/);
    assert.match(run(['tanda', exe, '--kunci', keyFile, '--versi', '9.2.0']).text, /menyebut versi 9\.1\.0/);
    assert.equal(fs.existsSync(`${exe}.sig`), false);
    const options = { installer: exe, keyFile, passphrase: PASSPHRASE, publicKeys: [publicKey, ''] };
    await assert.rejects(release.signInstaller({ ...options, publicKeys: KEYS }), /tidak ada di src\/main\/update-keys\.js/);
    await release.signInstaller(options);
    assert.equal((await release.checkSignature(exe, [publicKey, ''])).version, '9.1.0');
    const it = setup(dir, { publicKeys: [publicKey, ''], content: 'MZ rilis', served: fs.readFileSync(`${exe}.sig`, 'utf8') });
    assert.equal((await download(it)).ok, true);

    fs.writeFileSync(exe, 'MZ rilis yang rusak');
    await assert.rejects(release.signInstaller(options), /tidak cocok dengan latest\.yml/);
    await assert.rejects(release.checkSignature(exe, [publicKey, '']), /TIDAK COCOK/);
  });

  await test('kunci-rilis.js: kunci rahasia tidak pernah ditulis di folder proyek, dan "aktif" mengikuti update-keys.js', (dir) => {
    const inProject = path.join(__dirname, 'kunci-uji.pem');
    assert.throws(() => release.createKey(inProject, PASSPHRASE), /tidak boleh disimpan di folder proyek/);
    if (process.platform === 'win32') {
      const link = path.join(dir, 'tautan');
      fs.symlinkSync(__dirname, link, 'junction');
      assert.throws(() => release.createKey(path.join(link, 'kunci-uji.pem'), PASSPHRASE), /tidak boleh disimpan di folder proyek/);
      fs.rmdirSync(link);
    }
    assert.equal(fs.existsSync(inProject), false);
    assert.throws(() => release.createKey(path.join(dir, 'a.pem'), 'pendek'), /terlalu pendek/);
    assert.throws(() => release.createKey(path.join(dir, 'tidak ada', 'a.pem'), PASSPHRASE), /tidak ada/);
    const res = spawnSync(process.execPath, [SCRIPT, 'aktif'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal(res.stdout.trim(), PUBLIC_KEYS.some(Boolean) ? 'ya' : 'tidak');
    const ignored = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8').split(/\r?\n/);
    assert.ok(ignored.includes('*.pem'), 'kunci yang tersesat ke folder proyek tidak ikut di-commit');
  });

  setReportSink(null);
  fs.rmSync(root, { recursive: true, force: true });
  console.log(`\nHasil: ${passed}/${total} pengujian tanda tangan installer lulus!\n`);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
