// ============================================================================
// Menjalankan aplikasi yang sebenarnya untuk diuji: jendelanya di luar layar, data penggunanya sementara.
// Dialog, papan klip, dan pembuka file Windows dipalsukan, jadi uji tidak menyentuh komputer pemakainya.
// ============================================================================
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');

const ROOT = path.resolve(__dirname, '..', '..');
const USER_DATA = 'pdfpro-uji-layar-';
// Chromium baru melepas foldernya setelah proses ini berakhir, jadi sisa uji sebelumnya dibersihkan di sini.
for (const name of fs.readdirSync(os.tmpdir())) if (name.startsWith(USER_DATA)) tidy(path.join(os.tmpdir(), name));
const userData = fs.mkdtempSync(path.join(os.tmpdir(), USER_DATA));
function tidy(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // masih dipakai
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const answers = { open: [], save: [], message: [] }; // jawaban dialog berikutnya; kosong berarti pengguna menekan Batal
const asked = []; // kotak pesan yang ditampilkan aplikasi
const problems = []; // kesalahan di konsol jendela dan di proses utama

const over = (target, own) => new Proxy(target, { get: (t, key) => (key in own ? own[key] : t[key]) });
const reply = (...args) => {
  asked.push(args.at(-1));
  return answers.message.shift() ?? 0;
};
const fake = {
  dialog: over(electron.dialog, {
    showOpenDialog: async () => {
      const files = [answers.open.shift() || []].flat();
      return { canceled: !files.length, filePaths: files };
    },
    showSaveDialog: async () => {
      const filePath = answers.save.shift();
      return { canceled: !filePath, filePath };
    },
    showMessageBox: async (...args) => ({ response: reply(...args), checkboxChecked: false }),
    showMessageBoxSync: reply,
  }),
  shell: over(electron.shell, { openPath: async () => '', openExternal: async () => {}, showItemInFolder() {} }),
  clipboard: { writeText() {}, writeImage() {}, readImage: () => electron.nativeImage.createEmpty() },
  BrowserWindow: class BrowserWindow extends electron.BrowserWindow {
    constructor(options = {}) {
      super({ ...options, width: 1320, height: 860, x: -6000, y: 0, skipTaskbar: true, webPreferences: { ...options.webPreferences, backgroundThrottling: false } });
    }
    maximize() {} // di layar kecil aplikasi memaksimalkan jendelanya; jendela uji tetap di luar layar
  },
};
const load = Module._load;
Module._load = function (name, ...rest) {
  return name === 'electron' ? over(electron, fake) : load.call(this, name, ...rest);
};

/**
 * Nyalakan aplikasi sampai layarnya siap.
 * @param {object} [options]
 * @param {object} [options.settings] pengaturan dari "pemakaian sebelumnya"
 */
async function start({ settings = null } = {}) {
  const { app } = electron;
  app.setPath('userData', userData);
  if (settings) fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings));
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion'); // jendela di luar layar tetap digambar
  process.on('uncaughtException', (err) => problems.push(`proses utama: ${err.stack}`));
  process.on('unhandledRejection', (err) => problems.push(`proses utama: ${err?.stack || err}`));
  app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', (event) => event.level === 'error' && problems.push(`konsol: ${event.message}`));
    contents.on('render-process-gone', (_e, { reason }) => problems.push(`jendela berhenti: ${reason}`));
  });
  process.argv = [process.argv[0], ROOT];
  require(path.join(ROOT, 'src', 'main', 'main.js'));
  await app.whenReady();
  let win;
  while (!win) {
    await sleep(50);
    [win] = electron.BrowserWindow.getAllWindows();
  }
  if (win.webContents.isLoading()) await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
  win.setSize(1320, 880);

  /** Jalankan kode di jendela aplikasi; `S` = window.pdfStudio. */
  const page = (code) => win.webContents.executeJavaScript(`(async () => { const S = window.pdfStudio; ${code} })()`, true);
  const until = async (condition, what = condition, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await page(`return Boolean(${condition})`)) return;
    throw new Error(`Terlalu lama menunggu: ${what}`);
  };
  /** Perintah menu, sama seperti saat pengguna memilihnya. */
  const menu = (action, payload = null) => win.webContents.send('menu:action', { action, payload });
  /** Mengetik lewat Chromium, bukan mengisi nilainya langsung. */
  const type = async (text) => {
    for (const char of text) win.webContents.sendInputEvent({ type: 'char', keyCode: char });
    await sleep(80);
  };
  /** Tekan satu tombol lewat Chromium. */
  const press = async (keyCode, modifiers = []) => {
    for (const kind of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type: kind, keyCode, modifiers });
    await sleep(80);
  };

  let failed = 0;
  /** Satu langkah uji. Kesalahan di konsol juga menggagalkannya, dan langkah berikutnya tetap dijalankan. */
  const step = async (name, fn) => {
    const before = problems.length;
    try {
      await fn();
      assert.deepEqual(problems.slice(before), [], 'ada kesalahan di konsol');
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      failed++;
      console.log(`  [FAIL] ${name}\n${String(err.stack || err).replace(/^/gm, '         ')}`);
    }
  };
  const stop = (code) => {
    tidy(userData);
    app.exit(code);
  };
  const finish = () => {
    console.log(failed ? `\n${failed} uji layar gagal.` : '\nSemua uji layar lolos.');
    stop(failed ? 1 : 0);
  };
  return { win, page, until, menu, type, press, step, finish, stop, sleep, answers, asked, problems };
}

module.exports = { start, ROOT };
