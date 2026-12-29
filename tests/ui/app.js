// ============================================================================
// Menjalankan aplikasi yang sebenarnya untuk diuji: jendelanya di luar layar, data penggunanya sementara.
// Dialog, papan klip, pembuka file, dan notifikasi Windows dipalsukan, jadi uji tidak menyentuh komputer pemakainya.
// ============================================================================
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const electron = require('electron');
const { noteFailure } = require('../catatan-github');

const ROOT = path.resolve(__dirname, '..', '..');
const USER_DATA = 'pdfpro-uji-layar-';
// Chromium baru melepas foldernya setelah proses ini berakhir, jadi sisa uji sebelumnya dibersihkan di sini.
/** Folder data yang dipakai bergantian oleh beberapa proses, diberikan pemanggilnya. */
const shared = process.env.UJI_DATA || null;
for (const name of fs.readdirSync(os.tmpdir())) if (name.startsWith(USER_DATA) && path.join(os.tmpdir(), name) !== shared) tidy(path.join(os.tmpdir(), name));
const userData = shared || fs.mkdtempSync(path.join(os.tmpdir(), USER_DATA));
electron.app.setPath('userData', userData); // sebelum Chromium siap: kunci safeStorage dibaca dari sini, bukan dari folder data Electron milik pemakainya
function tidy(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // masih dipakai
  }
}
const suite = path.basename(process.argv.find((arg) => /[\\/]ui[\\/][\w-]+\.js$/.test(arg)) || 'uji layar', '.js');
const print = console.error;
/** Yang menghentikan seluruh uji dicetak pemanggilnya lewat sini. */
console.error = (...args) => {
  print(...args);
  if (args[0] instanceof Error) noteFailure(`${suite} berhenti`, args[0]);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const answers = { open: [], save: [], message: [] }; // jawaban dialog berikutnya; kosong berarti pengguna menekan Batal
const asked = []; // kotak pesan yang ditampilkan aplikasi
const pickers = []; // pilihan yang diberikan aplikasi ke dialog file Windows
const opened = []; // file, folder, dan alamat yang diserahkan aplikasi ke Windows untuk dibuka
const notices = []; // notifikasi Windows yang seharusnya muncul; tidak pernah benar-benar ditampilkan
const problems = []; // kesalahan di konsol jendela dan di proses utama

const area = { x: 0, y: 0, width: 1920, height: 1040 }; // bidang kerja layar menurut aplikasi, supaya hasil uji tidak bergantung pada layar komputer ini

const over = (target, own) => new Proxy(target, { get: (t, key) => (key in own ? own[key] : t[key]) });
const reply = (...args) => {
  asked.push(args.at(-1));
  return answers.message.shift() ?? 0;
};
const fake = {
  dialog: over(electron.dialog, {
    showOpenDialog: async (_window, options) => {
      pickers.push(options);
      const files = [answers.open.shift() || []].flat();
      return { canceled: !files.length, filePaths: files };
    },
    showSaveDialog: async (_window, options) => {
      pickers.push(options);
      const filePath = answers.save.shift();
      return { canceled: !filePath, filePath };
    },
    showMessageBox: async (...args) => ({ response: reply(...args), checkboxChecked: false }),
    showMessageBoxSync: reply,
    showErrorBox: (title, content) => asked.push({ title, detail: content }),
  }),
  shell: over(electron.shell, { openPath: async (target) => (opened.push(target), ''), openExternal: async (url) => void opened.push(url), showItemInFolder() {} }),
  screen: over(electron.screen, { getDisplayMatching: () => ({ workArea: { ...area } }) }),
  // API papan klip sejak Electron 44. Isinya ClipboardItem yang sebenarnya, jadi cara aplikasi memakainya ikut teruji.
  clipboard: {
    items: [],
    async read() {
      return this.items;
    },
    async write(items) {
      assert.ok(items.every((item) => item instanceof electron.ClipboardItem), 'isi papan klip harus ClipboardItem');
      this.items = items;
    },
    async writeText(text) {
      this.items = [new electron.ClipboardItem({ 'text/plain': text })];
    },
  },
  Notification: class Notification extends EventEmitter {
    static isSupported() {
      return true;
    }
    constructor(options) {
      super();
      Object.assign(this, options);
    }
    show() {
      notices.push(this);
    }
  },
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
 * @param {Function} [options.fork] pengganti utilityProcess.fork, untuk menyisipkan sesuatu ke proses mesin
 */
async function start({ settings = null, fork = null } = {}) {
  const { app } = electron;
  if (fork) fake.utilityProcess = { fork };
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
  // Jendela lain bisa mengambil fokus Windows selagi uji berjalan, dan tanpa fokus kolom isian tidak mengirim focus atau blur.
  win.webContents.debugger.attach();
  await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });

  /** Jalankan kode di jendela aplikasi; `S` = window.pdfStudio. */
  const page = (code) => win.webContents.executeJavaScript(`(async () => { const S = window.pdfStudio; ${code} })()`, true);
  const until = async (condition, what = condition, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(60)) if (await page(`return Boolean(${condition})`)) return;
    throw new Error(`Terlalu lama menunggu: ${what}`);
  };
  /**
   * Matikan proses pembaca, seperti saat mesinnya rusak. Sesudah menyimpan dokumen besar aplikasi menggantinya sendiri, dan itu bisa
   * jatuh tepat di sini; penggantinya ikut dimatikan, jadi sesudahnya memang tidak ada pembaca yang hidup.
   */
  const killReader = async () => {
    const readers = () => electron.app.getAppMetrics().filter((p) => p.name === 'PDF Studio Pro (pembaca)');
    for (let left = 100; !readers().length; left--) {
      if (!left) throw new Error('Tidak ada proses pembaca yang bisa dimatikan');
      await sleep(50);
    }
    for (let left = 100; readers().length; left--) {
      if (!left) throw new Error('Proses pembaca terus muncul lagi');
      for (const { pid } of readers()) {
        try {
          process.kill(pid);
        } catch (err) {
          if (err.code !== 'ESRCH') throw err; // sudah mati, hanya belum dicoret dari daftarnya
        }
      }
      await sleep(50);
    }
  };
  /** Perintah menu, sama seperti saat pengguna memilihnya. */
  const menu = (action, payload = null) => win.webContents.send('menu:action', { action, payload });
  /** Tunggu sampai masukan yang baru dikirim selesai ditangani halamannya, juga saat komputernya sibuk. */
  const handled = async () => {
    await sleep(80);
    await page('return null');
  };
  /** Mengetik lewat Chromium, bukan mengisi nilainya langsung. */
  const type = async (text) => {
    for (const char of text) win.webContents.sendInputEvent({ type: 'char', keyCode: char });
    await handled();
  };
  /** Tekan satu tombol lewat Chromium. */
  const press = async (keyCode, modifiers = []) => {
    for (const kind of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type: kind, keyCode, modifiers });
    await handled();
  };

  /** Matikan proses tampilan seperti kerusakan sungguhan, lalu tunggu aplikasinya memuat ulang. Mengembalikan pesan yang dilihat pengguna. */
  const crash = async () => {
    const before = problems.length;
    asked.length = 0;
    const ready = new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    win.webContents.forcefullyCrashRenderer();
    await ready;
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    await until('window.pdfStudio?.run');
    assert.match(problems.splice(before).join(), /^jendela berhenti: \w+(-\w+)*$/);
    return asked[0].detail;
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
      noteFailure(`${suite}: ${name}`, err);
    }
  };
  const stop = (code) => {
    if (!shared) tidy(userData);
    app.exit(code);
  };
  const finish = () => {
    console.log(failed ? `\n${failed} uji layar gagal.` : '\nSemua uji layar lolos.');
    stop(failed ? 1 : 0);
  };
  return { win, page, until, menu, type, press, crash, killReader, step, finish, stop, sleep, answers, asked, pickers, opened, notices, area, clipboard: fake.clipboard, problems };
}

module.exports = { start, ROOT };
