const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const updater = require('../src/main/updater');

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-updater-test-'));
  let passed = 0;

  async function test(name, fn) {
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

  console.log('\nMenjalankan pengujian sistem Auto-Updater...\n');

  try {
    await test('1. Perbandingan SemVer akurat (major, minor, patch, prerelease)', async () => {
      assert.equal(updater.compareSemver('2.1.0', '2.0.0'), 1);
      assert.equal(updater.compareSemver('2.0.10', '2.0.2'), 1);
      assert.equal(updater.compareSemver('v2.0.0', '2.0.0'), 0);
      assert.equal(updater.compareSemver('1.9.9', '2.0.0'), -1);
      assert.equal(updater.compareSemver('2.1.0', '2.1.0-beta.1'), 1);
    });

    await test('2. Parser latest.yml format electron-builder', async () => {
      const yml = `version: 2.1.0
files:
  - url: PDF-Studio-Pro-Setup-2.1.0.exe
    sha512: abcdef123456==
    size: 108000000
path: PDF-Studio-Pro-Setup-2.1.0.exe
sha512: abcdef123456==
releaseDate: '2026-12-20T08:00:00.000Z'
`;
      const meta = updater.parseLatestYml(yml);
      assert.equal(meta.version, '2.1.0');
      assert.equal(meta.installerFile, 'PDF-Studio-Pro-Setup-2.1.0.exe');
      assert.equal(meta.sha512, 'abcdef123456==');
      assert.equal(meta.size, 108000000);
    });

    await test('3. Deteksi pembaruan Folder Lokal/LAN + lolos verifikasi SHA512', async () => {
      const fakeExe = path.join(tmpDir, 'PDF-Studio-Pro-Setup-2.1.0.exe');
      fs.writeFileSync(fakeExe, Buffer.from('MZ-dummy-installer-payload-2.1.0'));
      const sha = updater.computeFileSha512Base64(fakeExe);

      fs.writeFileSync(
        path.join(tmpDir, 'latest.yml'),
        `version: 2.1.0\npath: PDF-Studio-Pro-Setup-2.1.0.exe\nsha512: ${sha}\nreleaseDate: '2026-12-20T08:00:00.000Z'\n`
      );

      const resNew = updater.checkLocalFolderUpdate(tmpDir, '2.0.0');
      assert.equal(resNew.ok, true);
      assert.equal(resNew.state, 'downloaded');
      assert.equal(resNew.latestVersion, '2.1.0');
      assert.equal(resNew.localInstallerPath, fakeExe);

      const resSame = updater.checkLocalFolderUpdate(tmpDir, '2.1.0');
      assert.equal(resSame.ok, true);
      assert.equal(resSame.state, 'not-available');
    });

    await test('4. Tolak installer yang rusak / gagal verifikasi integritas SHA512', async () => {
      fs.writeFileSync(
        path.join(tmpDir, 'latest.yml'),
        `version: 2.2.0\npath: PDF-Studio-Pro-Setup-2.1.0.exe\nsha512: INVALID_CHECKSUM_VALUE==\n`
      );
      const resBad = updater.checkLocalFolderUpdate(tmpDir, '2.0.0');
      assert.equal(resBad.ok, false);
      assert.equal(resBad.state, 'error');
      assert.match(resBad.message, /SHA512/i);
    });

    await test('5. Pasang dari file: ditolak bila hilang, bukan installer, atau rusak; jalan hanya sesudah diminta', async () => {
      const dir = fs.mkdtempSync(path.join(tmpDir, 'manual-'));
      let quits = 0;
      const app = { isPackaged: false, getVersion: () => '3.0.0', getPath: () => dir, quit: () => quits++ };
      const controller = updater.createUpdaterController(app, () => null, { publicKeys: [] }); // dengan tanda tangan: update-signature.test.js
      const exe = path.join(dir, 'PDF-Studio-Pro-Setup.exe');
      assert.match(controller.prepareInstall(exe).error, /tidak ditemukan/);
      fs.writeFileSync(exe, '<html>halaman masuk jaringan hotel</html>');
      assert.match(controller.prepareInstall(exe).error, /bukan installer Windows/);
      fs.writeFileSync(exe, 'MZ isi installer');
      const plan = controller.prepareInstall(exe);
      assert.equal(plan.ok, true);
      assert.equal(quits, 0, 'memeriksa saja tidak boleh menutup aplikasi');
      fs.writeFileSync(path.join(dir, 'latest.yml'), `version: 3.1.0\npath: PDF-Studio-Pro-Setup.exe\nsha512: ${updater.computeFileSha512Base64(exe)}\n`);
      assert.equal(controller.prepareInstall(exe).ok, true);
      fs.appendFileSync(exe, 'x');
      assert.match(controller.prepareInstall(exe).error, /tidak cocok dengan latest\.yml/);
      assert.match(controller.prepareInstall().error, /Belum ada paket pembaruan/);
    });

    await test('6. Kesalahan jaringan dan unduhan dijelaskan dalam bahasa yang bisa ditindaklanjuti', async () => {
      assert.match(updater.explainError('net::ERR_INTERNET_DISCONNECTED'), /koneksi internet/);
      assert.match(updater.explainError('getaddrinfo ENOTFOUND github.com'), /koneksi internet/);
      assert.match(updater.explainError('sha512 checksum mismatch, expected abc'), /rusak saat diunduh/);
      assert.match(updater.explainError('ENOSPC: no space left on device'), /Ruang penyimpanan/);
      assert.doesNotMatch(updater.explainError('Something odd happened'), /odd/);
    });

    console.log(`\nHasil: ${passed}/6 pengujian Auto-Updater lulus!\n`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
