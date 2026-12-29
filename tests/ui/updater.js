// Pembaruan bertanda tangan: electron-updater yang sebenarnya mengunduh dari server di komputer ini, dan peringatan di layar
// saat file pilihan tidak bertanda tangan. Tidak ada installer yang benar-benar dijalankan.
const assert = require('node:assert/strict');
const electron = require('electron');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { start, ROOT } = require('./app');

const main = (name) => require(path.join(ROOT, 'src', 'main', name));
const signature = main('update-signature');
const { privateKey } = crypto.generateKeyPairSync('ed25519');
main('update-keys').PUBLIC_KEYS[0] = signature.publicKeyText(privateKey); // sebelum aplikasinya dimuat, dan hanya di proses uji ini
const { createUpdaterController } = main('updater');

const INSTALLER = 'PDF-Studio-Pro-Setup.exe';
const sha512 = (content) => crypto.createHash('sha512').update(content).digest('base64');
const sign = (content, version = '9.1.0') => signature.createSignature({ version, size: content.length, sha512: sha512(content) }, privateKey);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-pembaruan-'));
  const { page, until, step, finish, answers, asked, notices, sleep, win } = await start();

  const served = {}; // nama file => isinya
  const requests = [];
  const server = http.createServer((req, res) => {
    const name = path.posix.basename(new URL(req.url, 'http://uji').pathname);
    requests.push(name);
    if (!served[name]) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-length': Buffer.byteLength(served[name]) }).end(served[name]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  /** Terbitkan satu versi di server uji. latest.yml-nya selalu cocok dengan installer, seperti pada rilis yang diganti orang lain. */
  const publish = (content, sig) => {
    served[INSTALLER] = content;
    served['latest.yml'] = `version: 9.1.0\nfiles:\n  - url: ${INSTALLER}\n    sha512: ${sha512(content)}\n    size: ${content.length}\npath: ${INSTALLER}\nsha512: ${sha512(content)}\nreleaseDate: '2026-12-20T08:00:00.000Z'\n`;
    served[`${INSTALLER}.sig`] = sig;
    requests.length = 0;
  };

  /** Aplikasi "terpasang" yang memakai NsisUpdater asli; hanya langkah menjalankan installer-nya yang diganti. */
  let count = 0;
  const install = () => {
    const dir = path.join(tmp, `terpasang-${++count}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'app-update.yml'), 'updaterCacheDirName: pembaruan\n');
    const ran = [];
    const app = Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => '3.0.0', getPath: () => dir, quit() {} });
    const { NsisUpdater } = require('electron-updater');
    const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor');
    const updater = new NsisUpdater(null, {
      version: '3.0.0',
      name: 'uji',
      isPackaged: true,
      appUpdateConfigPath: path.join(dir, 'app-update.yml'),
      userDataPath: dir,
      baseCachePath: dir,
      whenReady: async () => {},
      quit() {},
      onQuit: (handler) => app.once('quit', (_event, code) => handler(code)),
    });
    updater.httpExecutor = new ElectronHttpExecutor();
    updater.disableDifferentialDownload = true;
    updater.setFeedURL({ provider: 'generic', url: base });
    updater.setFeedURL = () => {}; // aplikasi memintanya ke GitHub; uji ini tidak pernah keluar dari komputer ini
    updater.doInstall = ({ isSilent }) => ran.push({ file: fs.readFileSync(updater.installerPath, 'utf8'), isSilent }) > 0;
    const controller = createUpdaterController(app, () => null, {
      loadUpdater: () => updater,
      fetchSignature: (url) => signature.fetchSignature(`${base}/${path.posix.basename(url)}`),
    });
    return { app, controller, updater, ran };
  };
  const download = async (it) => {
    await it.controller.checkForUpdates();
    assert.equal(it.controller.getState().state, 'available', it.controller.getState().message);
    return it.controller.downloadUpdate();
  };
  const GOOD = 'MZ versi baru yang sah';

  await step('Rilis bertanda tangan diunduh, diperiksa, lalu dipasang; menutup aplikasi sesudahnya tidak memasang dua kali', async () => {
    publish(GOOD, sign(GOOD));
    const it = install();
    const res = await download(it);
    assert.deepEqual(res, { ok: true }, it.controller.getState().message);
    await it.controller.checkForUpdates();
    assert.deepEqual(notices.map((n) => n.title), ['Pembaruan PDF Studio Pro v9.1.0 Tersedia'], 'versi yang sama hanya diberitahukan sekali');
    await it.controller.downloadUpdate();
    assert.equal(it.controller.getState().state, 'downloaded');
    assert.deepEqual(requests.slice(0, 3), ['latest.yml', `${INSTALLER}.sig`, INSTALLER]);
    assert.equal(it.controller.prepareInstall().run(), null);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.ran, [{ file: GOOD, isSilent: false }]);
  });

  await step('Unduhan yang sudah lolos dipasang saat aplikasi ditutup, seperti biasanya', async () => {
    publish(GOOD, sign(GOOD));
    const it = install();
    await download(it);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.ran, [{ file: GOOD, isSilent: true }]);
  });

  await step('Installer yang diganti orang lain di server ditolak dan dihapus, walau latest.yml-nya ikut disesuaikan', async () => {
    publish('MZ sudah diubah orang', sign(GOOD));
    const it = install();
    const res = await download(it);
    assert.equal(res.ok, false);
    assert.match(res.error, /tanda tangannya tidak cocok/);
    assert.equal(fs.existsSync(it.updater.installerPath), false);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.ran, []);
    // Setelah rilisnya dibetulkan, mencoba lagi berhasil tanpa membuka ulang aplikasi.
    publish(GOOD, sign(GOOD));
    assert.deepEqual(await download(it), { ok: true });
  });

  await step('Rilis tanpa tanda tangan ditolak sebelum installer-nya diunduh', async () => {
    publish(GOOD, null);
    const it = install();
    assert.match((await download(it)).error, /tidak membawa tanda tangan/);
    assert.deepEqual(requests, ['latest.yml', `${INSTALLER}.sig`]);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.ran, []);
  });

  await step('Unduhan yang diganti di folder unduhan sesudah diperiksa tidak dijalankan', async () => {
    publish(GOOD, sign(GOOD));
    const it = install();
    await download(it);
    const plan = it.controller.prepareInstall();
    fs.writeFileSync(it.updater.installerPath, 'MZ versi jahat');
    assert.match(plan.run(), /berubah atau sedang dipakai/);
    it.app.emit('quit', {}, 0);
    assert.deepEqual(it.ran, []);
  });
  server.closeAllConnections();
  server.close();

  const dialogTitle = `document.querySelector('.modal-backdrop:last-of-type .modal-header')?.textContent`;
  const button = (label) => `[...document.querySelectorAll('.modal-backdrop:last-of-type button')].find((b) => b.textContent.trim() === ${JSON.stringify(label)})`;
  const pick = async (file) => {
    answers.open = [file];
    await page(`${button('Pasang dari File')}.click()`);
    await until(button('Tutup & Pasang'));
    await page(`${button('Tutup & Pasang')}.click()`);
  };

  await step('Pasang dari File: installer tanpa tanda tangan diperingatkan dulu, dan tombol utamanya Batal', async () => {
    const exe = path.join(tmp, INSTALLER);
    fs.writeFileSync(exe, 'MZ tanpa tanda tangan');
    await page(`S.showUpdater(); return null`);
    await until(button('Pasang dari File'));
    await pick(exe);
    await until(`${dialogTitle}?.includes('tidak bertanda tangan')`);
    assert.equal(await page(`return document.activeElement.textContent.trim()`), 'Batal');
    assert.ok(await page(`return Boolean(${button('Tetap Pasang')})`));
    await page(`document.activeElement.click()`);
    await until(`!${dialogTitle}?.includes('tidak bertanda tangan')`);
    await sleep(300);
    assert.equal(win.isDestroyed(), false, 'aplikasi tidak ditutup');
  });

  await step('Pasang dari File: tanda tangan yang tidak cocok ditolak tanpa pilihan untuk tetap memasang', async () => {
    const exe = path.join(tmp, INSTALLER);
    fs.writeFileSync(`${exe}.sig`, sign('MZ isi yang lain'));
    await pick(exe);
    await until(`document.body.textContent.includes('tanda tangannya tidak cocok')`);
    assert.ok(!(await page(`return Boolean(${button('Tetap Pasang')})`)));
    assert.equal(win.isDestroyed(), false);
  });

  // Paling akhir, karena jendelanya benar-benar ditutup. Isi filenya bukan program, jadi Windows menolak menjalankannya.
  await step('Tetap Pasang selagi pekerjaan berjalan: aplikasi ditutup dan sisa pekerjaannya dihapus dulu, dan installer yang ditolak Windows dijelaskan apa adanya', async () => {
    const work = () => fs.readdirSync(os.tmpdir()).filter((name) => /^pdfpro-(buat|office)-/.test(name));
    const known = new Set(work());
    const papers = Array.from({ length: 30 }, (_, i) => path.join(tmp, `halaman-${i}.html`));
    for (const file of papers) fs.writeFileSync(file, `<!doctype html><title>Laporan</title>${'<p>Hasil kebun naik dibanding tahun lalu.</p>'.repeat(3000)}`);
    fs.mkdirSync(path.join(tmp, 'hasil'));
    await page(`window.pdfApi.createPdfs({ items: ${JSON.stringify(papers.map((filePath) => ({ filePath })))}, outputMode: 'folder', outputDir: ${JSON.stringify(path.join(tmp, 'hasil'))}, office: { engine: 'builtin' } }); return null`);
    for (const end = Date.now() + 20000; !fs.readdirSync(path.join(tmp, 'hasil')).length; await sleep(50)) if (Date.now() > end) throw new Error('tidak ada yang dikerjakan');
    let left = null; // sisa pekerjaan tepat saat installer-nya dijalankan
    asked.push = (box) => {
      if (box.title === 'Pembaruan tidak dipasang') left = work().filter((name) => !known.has(name));
      return Array.prototype.push.call(asked, box);
    };
    const exe = path.join(tmp, INSTALLER);
    fs.rmSync(`${exe}.sig`);
    let quits = 0;
    electron.app.quit = () => quits++; // uji ini masih harus mencatat hasilnya
    asked.length = 0;
    await pick(exe);
    await until(button('Tetap Pasang'));
    await page(`setTimeout(() => ${button('Tetap Pasang')}.click()); return null`);
    for (const end = Date.now() + 10000; !left; await sleep(50)) if (Date.now() > end) throw new Error('tidak ada penjelasan');
    assert.equal(win.isDestroyed(), true);
    assert.deepEqual(asked.map((box) => box.title), ['Pekerjaan masih berjalan', 'Pembaruan tidak dipasang']);
    assert.deepEqual(left, [], 'pekerjaannya belum berhenti saat installer dijalankan');
    assert.match(asked[1].detail, /Windows tidak bisa menjalankan installer itu/);
    await sleep(100);
    assert.ok(quits > 0, 'aplikasi tetap keluar');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  finish();
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
