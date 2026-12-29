const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { reportError: logError } = require('./error-report');
const { PUBLIC_KEYS } = require('./update-keys');
const signature = require('./update-signature');

// ============================================================================
// PURE TESTABLE HELPERS (SEMVER, LATEST.YML PARSER, SHA512 INTEGRITY)
// ============================================================================
function parseSemver(v) {
  const clean = String(v || '0.0.0').trim().replace(/^v/i, '');
  const [core, pre = ''] = clean.split('-');
  const nums = core.split('.').map((n) => parseInt(n, 10) || 0);
  while (nums.length < 3) nums.push(0);
  return { major: nums[0], minor: nums[1], patch: nums[2], pre };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre > pb.pre ? 1 : -1;
}

function parseLatestYml(content) {
  const text = String(content || '');
  const versionMatch = text.match(/^version:\s*['"]?([^\r\n'"]+)['"]?/m);
  const pathMatch = text.match(/^path:\s*['"]?([^\r\n'"]+)['"]?/m);
  const sha512Match = text.match(/^sha512:\s*['"]?([^\r\n'"]+)['"]?/m);
  const dateMatch = text.match(/^releaseDate:\s*['"]?([^\r\n'"]+)['"]?/m);
  const sizeMatch = text.match(/^\s+size:\s*(\d+)/m);
  const notesMatch = text.match(/^releaseNotes:\s*['"]?([^\r\n'"]+)['"]?/m);

  return {
    version: versionMatch ? versionMatch[1].trim() : null,
    installerFile: pathMatch ? pathMatch[1].trim() : null,
    sha512: sha512Match ? sha512Match[1].trim() : null,
    releaseDate: dateMatch ? dateMatch[1].trim() : null,
    size: sizeMatch ? Number(sizeMatch[1]) : 0,
    releaseNotes: notesMatch ? notesMatch[1].trim() : '',
  };
}

function computeFileSha512Base64(filePath) {
  const hash = crypto.createHash('sha512');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('base64');
}

function checkLocalFolderUpdate(folderPath, currentVersion) {
  if (!folderPath || !fs.existsSync(folderPath)) {
    return { ok: false, state: 'error', message: 'Folder pembaruan lokal/LAN tidak ditemukan atau tidak dapat diakses.' };
  }

  const latestYmlPath = path.join(folderPath, 'latest.yml');
  if (!fs.existsSync(latestYmlPath)) {
    return {
      ok: false,
      state: 'error',
      message: 'File latest.yml tidak ditemukan di folder pembaruan. Letakkan hasil build (latest.yml & Setup .exe) di folder tersebut.',
    };
  }

  const meta = parseLatestYml(fs.readFileSync(latestYmlPath, 'utf8'));
  if (!meta.version || !meta.installerFile) {
    return { ok: false, state: 'error', message: 'Format file latest.yml tidak valid.' };
  }

  if (compareSemver(meta.version, currentVersion) <= 0) {
    return {
      ok: true,
      state: 'not-available',
      currentVersion,
      latestVersion: meta.version,
      message: `Aplikasi sudah menggunakan versi terbaru (v${currentVersion}).`,
    };
  }

  const installerPath = path.join(folderPath, meta.installerFile);
  if (!fs.existsSync(installerPath)) {
    return {
      ok: false,
      state: 'error',
      message: `Versi v${meta.version} terdeteksi di latest.yml, namun file installer "${meta.installerFile}" tidak ditemukan.`,
    };
  }

  if (meta.sha512) {
    const actualSha = computeFileSha512Base64(installerPath);
    if (actualSha !== meta.sha512) {
      return {
        ok: false,
        state: 'error',
        message: 'Verifikasi keamanan SHA512 gagal: file installer mungkin rusak atau tidak lengkap.',
      };
    }
  }

  return {
    ok: true,
    state: 'downloaded',
    source: 'local',
    currentVersion,
    latestVersion: meta.version,
    releaseDate: meta.releaseDate,
    releaseNotes: meta.releaseNotes,
    localInstallerPath: installerPath,
    total: fs.statSync(installerPath).size,
    percent: 100,
    message: `Pembaruan v${meta.version} ditemukan & terverifikasi SHA512 di folder lokal/LAN! Siap dipasang.`,
  };
}

// ============================================================================
// RUNTIME ELECTRON AUTO-UPDATER CONTROLLER
// ============================================================================
const FIXED_GITHUB_OWNER = 'naufalrz';
const FIXED_GITHUB_REPO = 'pdfpro';

const DEFAULT_CONFIG = {
  provider: 'github',
  githubOwner: FIXED_GITHUB_OWNER,
  githubRepo: FIXED_GITHUB_REPO,
  genericUrl: '',
  localFolder: '',
  autoCheckOnStartup: true,
};

const PERIODIC_CHECK_MS = 3 * 60 * 60 * 1000; // Cek otomatis tiap 3 jam saat aplikasi terbuka

function normalizeReleaseNotes(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return raw.replace(/<[^>]+>/g, '').trim();
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === 'string' ? item : item?.note || ''))
      .join('\n')
      .replace(/<[^>]+>/g, '')
      .trim();
  }
  return '';
}

/** Pesan kesalahan jaringan dan unduhan dalam bahasa yang bisa ditindaklanjuti. */
function explainError(raw) {
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ETIMEDOUT|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|net::/i.test(raw)) return 'Server pembaruan tidak bisa dihubungi. Periksa koneksi internet lalu coba lagi.';
  if (/sha512|checksum|signature/i.test(raw)) return 'File pembaruan rusak saat diunduh. Unduh sekali lagi.';
  if (/ENOSPC/i.test(raw)) return 'Ruang penyimpanan tidak cukup untuk mengunduh pembaruan.';
  return 'Pembaruan belum bisa diperiksa atau diunduh. Coba lagi beberapa saat lagi.';
}

/** Periksa file installer sebelum aplikasi ditutup. Mengembalikan pesan kesalahan, atau null bila layak dijalankan. */
function checkInstaller(filePath) {
  if (!fs.existsSync(filePath)) return 'File installer tidak ditemukan.';
  const head = Buffer.alloc(2);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, head, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (head.toString('latin1') !== 'MZ') return 'File ini bukan installer Windows, atau rusak saat disalin.';
  // latest.yml yang disalin bersama installer memuat sidik jarinya.
  const sidecar = path.join(path.dirname(filePath), 'latest.yml');
  if (fs.existsSync(sidecar)) {
    const meta = parseLatestYml(fs.readFileSync(sidecar, 'utf8'));
    if (meta?.sha512 && meta.installerFile === path.basename(filePath) && computeFileSha512Base64(filePath) !== meta.sha512) return 'File installer tidak cocok dengan latest.yml di folder yang sama. Salin ulang dari sumbernya.';
  }
  return null;
}

function startInstaller(filePath) {
  const child = spawn(filePath, [], { detached: true, stdio: 'ignore' });
  child.on('error', (err) => logError('pembaruan, menjalankan installer', err));
  child.unref();
}

/** Alamat berkas tanda tangan di halaman rilis: di samping installer-nya, dengan nama yang sama ditambah .sig. */
function signatureUrl(info) {
  const installer = info.files?.map((item) => item.url).find((url) => /\.exe$/i.test(url)) || info.path;
  const segments = [info.tag || `v${info.version}`, `${path.posix.basename(installer)}${signature.SIGNATURE_EXTENSION}`];
  return `https://github.com/${FIXED_GITHUB_OWNER}/${FIXED_GITHUB_REPO}/releases/download/${segments.map(encodeURIComponent).join('/')}`;
}

/** Berkas .sig di samping installer yang dipilih pengguna; null bila tidak ada. */
function readSignatureBeside(installerPath) {
  const filePath = installerPath + signature.SIGNATURE_EXTENSION;
  if (!fs.existsSync(filePath)) return null;
  return fs.statSync(filePath).size > signature.MAX_SIGNATURE_BYTES ? '' : fs.readFileSync(filePath, 'utf8');
}

const CHANGED_AFTER_CHECK = 'Installer-nya berubah atau sedang dipakai program lain sesudah diperiksa, jadi tidak dijalankan. Buka lagi PDF Studio Pro, lalu ulangi pembaruannya.';

/**
 * @param {object} [options] hanya diisi oleh pengujian
 * @param {string[]} [options.publicKeys] kunci tanda tangan; semuanya kosong = tanda tangan tidak diperiksa
 */
function createUpdaterController(
  electronApp,
  getMainWindow,
  { publicKeys = PUBLIC_KEYS, loadUpdater = () => require('electron-updater').autoUpdater, fetchSignature = signature.fetchSignature, start = startInstaller } = {}
) {
  let pkgVersion = null;
  try {
    pkgVersion = require('../../package.json').version;
  } catch {
    pkgVersion = null;
  }
  const currentVersion = pkgVersion || electronApp.getVersion();
  const configPath = path.join(electronApp.getPath('userData'), 'updater-config.json');

  let config = loadConfig();
  let state = {
    state: 'idle',
    currentVersion,
    latestVersion: null,
    releaseDate: null,
    releaseNotes: '',
    percent: 0,
    bytesPerSecond: 0,
    transferred: 0,
    total: 0,
    source: config.provider,
    localInstallerPath: null,
    message: `Versi terpasang: v${currentVersion}`,
  };

  const mustBeSigned = signature.isActive(publicKeys);
  let offered = null; // keterangan versi baru dari server
  let approved = null; // { filePath, facts }: unduhan yang tanda tangannya sudah cocok
  let installing = false;
  let quitHandled = false;

  let autoUpdater = null;
  let electronUpdaterWired = false;
  let periodicTimer = null;
  let notifiedVersion = null;

  function showWindowsUpdateNotification(version) {
    if (!version || notifiedVersion === version) return;
    notifiedVersion = version;
    try {
      const { Notification } = require('electron');
      if (!Notification.isSupported()) return;
      const n = new Notification({
        title: `Pembaruan PDF Studio Pro v${version} Tersedia`,
        body: 'Klik untuk mengunduh dan memasang versi terbaru.',
      });
      n.on('click', () => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.focus();
          win.webContents.send('menu:action', { action: 'open-updater', payload: null });
        }
      });
      n.show();
    } catch {
      // ignore if OS notifications disabled
    }
  }

  function loadConfig() {
    try {
      if (fs.existsSync(configPath)) {
        const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        return {
          ...DEFAULT_CONFIG,
          autoCheckOnStartup: parsed.autoCheckOnStartup !== false,
        };
      }
    } catch {
      // ignore corrupted config
    }
    return { ...DEFAULT_CONFIG };
  }

  function saveConfig(next) {
    config = {
      ...DEFAULT_CONFIG,
      autoCheckOnStartup: next.autoCheckOnStartup !== false,
    };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    return { ok: true, config };
  }

  function emitStatus(patch) {
    state = { ...state, ...patch, currentVersion };
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater:status', state);
    }
  }

  function reportError(err) {
    if (err?.userMessage) {
      logError('pembaruan', err);
      emitStatus({ state: 'error', message: err.userMessage });
      return;
    }
    const raw = String(err?.message || err || '');
    // Belum ada rilis di server bukan kesalahan bagi pengguna.
    if (/\b404\b|Cannot find latest\.yml|No published versions/i.test(raw)) emitStatus({ state: 'not-available', message: `Belum ada versi baru. Anda memakai v${currentVersion}.` });
    else {
      logError('pembaruan', err);
      emitStatus({ state: 'error', message: explainError(raw) });
    }
  }

  // ==================== TANDA TANGAN UNDUHAN ====================
  /** Keterangan bertanda tangan dari versi yang ditawarkan. Diambil lebih dulu, supaya rilis yang akan ditolak tidak diunduh percuma. */
  async function fetchFacts(info) {
    const content = await fetchSignature(signatureUrl(info));
    if (content === null) throw new signature.SignatureError(`Versi ${info.version} tidak dipasang karena tidak membawa tanda tangan pembuat aplikasi. Versi yang sekarang tetap bisa dipakai. Coba lagi nanti.`);
    const facts = signature.readSignature(content, publicKeys);
    // Versinya harus sama, supaya installer lama yang sah tidak bisa ditawarkan sebagai versi baru.
    if (!facts || facts.version !== info.version) throw wrongSignature(info.version);
    return facts;
  }

  const wrongSignature = (version) =>
    new signature.SignatureError(`Versi ${version} tidak dipasang karena tanda tangannya tidak cocok. Isinya mungkin rusak atau diubah orang lain. Versi yang sekarang tetap bisa dipakai. Coba lagi nanti.`);

  async function approveDownload(filePath, facts) {
    emitStatus({ message: 'Memeriksa tanda tangan pembaruan...' });
    if (!signature.matches(facts, await signature.measureFile(filePath))) {
      fs.rmSync(filePath, { force: true });
      throw wrongSignature(facts.version);
    }
    approved = { filePath, facts };
    if (!quitHandled) {
      quitHandled = true;
      electronApp.once('quit', installOnQuit);
    }
    emitDownloaded(facts.version);
  }

  /** electron-updater menjalankan file yang dipegangnya sendiri, jadi file itulah yang harus sama dengan yang sudah diperiksa. */
  const approvedIsIntact = () => Boolean(approved) && autoUpdater.installerPath === approved.filePath && signature.stillMatches(approved.filePath, approved.facts);

  /** Pengganti autoInstallOnAppQuit, yang akan memasang unduhan tanpa menunggu pemeriksaan ini. */
  function installOnQuit(_event, exitCode) {
    if (installing || exitCode !== 0 || !approved) return;
    if (approvedIsIntact()) autoUpdater.install(true, false);
    else logError('pembaruan', new Error('unduhan berubah sesudah diperiksa, tidak dipasang saat keluar'));
  }

  function emitDownloaded(version) {
    emitStatus({
      state: 'downloaded',
      source: config.provider,
      latestVersion: version,
      percent: 100,
      message: `Versi ${version} selesai diunduh dan siap dipasang.`,
    });
  }

  function ensureElectronUpdater() {
    if (autoUpdater) return autoUpdater;
    autoUpdater = loadUpdater();
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = !mustBeSigned; // dengan tanda tangan, installOnQuit yang memasangnya
    autoUpdater.logger = null;

    if (!electronUpdaterWired) {
      electronUpdaterWired = true;
      autoUpdater.on('checking-for-update', () => {
        emitStatus({ state: 'checking', message: 'Memeriksa pembaruan terbaru...' });
      });
      autoUpdater.on('update-available', (info) => {
        offered = info;
        showWindowsUpdateNotification(info.version);
        emitStatus({
          state: 'available',
          latestVersion: info.version,
          releaseDate: info.releaseDate || null,
          releaseNotes: normalizeReleaseNotes(info.releaseNotes),
          percent: 0,
          message: `Versi baru v${info.version} tersedia untuk diunduh!`,
        });
      });
      autoUpdater.on('update-not-available', (info) => {
        emitStatus({
          state: 'not-available',
          latestVersion: info?.version || currentVersion,
          message: `Aplikasi sudah menggunakan versi terbaru (v${currentVersion}).`,
        });
      });
      autoUpdater.on('download-progress', (prog) => {
        emitStatus({
          state: 'downloading',
          percent: Math.round(prog.percent || 0),
          bytesPerSecond: prog.bytesPerSecond || 0,
          transferred: prog.transferred || 0,
          total: prog.total || 0,
          message: `Mengunduh pembaruan... ${Math.round(prog.percent || 0)}%`,
        });
      });
      autoUpdater.on('update-downloaded', (info) => {
        if (!mustBeSigned) emitDownloaded(info.version); // selain itu menunggu approveDownload
      });
      autoUpdater.on('error', (err) => {
        reportError(err);
      });
    }
    return autoUpdater;
  }

  async function checkForUpdates({ silent = false } = {}) {
    if (!electronApp.isPackaged) {
      const msg = `Versi pengembangan v${currentVersion}. Pembaruan otomatis berjalan penuh pada versi terinstal (PDF Studio Pro Setup.exe).`;
      if (!silent) emitStatus({ state: 'not-available', message: msg });
      return { ok: true, state: 'not-available', message: msg };
    }

    try {
      const updater = ensureElectronUpdater();
      updater.setFeedURL({
        provider: 'github',
        owner: FIXED_GITHUB_OWNER,
        repo: FIXED_GITHUB_REPO,
      });

      await updater.checkForUpdates();
      return { ok: true, state: state.state };
    } catch (err) {
      if (silent) logError('pembaruan', err);
      else reportError(err);
      return { ok: false, state: state.state };
    }
  }

  async function downloadUpdate() {
    if (state.source === 'local' && state.localInstallerPath) {
      return { ok: true, state: 'downloaded' };
    }
    try {
      const updater = ensureElectronUpdater();
      emitStatus({ state: 'downloading', percent: 1, message: 'Memulai unduhan pembaruan...' });
      approved = null;
      const facts = mustBeSigned ? await fetchFacts(offered) : null;
      const [filePath] = (await updater.downloadUpdate()) || [];
      if (facts) await approveDownload(filePath, facts);
      return { ok: true };
    } catch (err) {
      reportError(err);
      return { ok: false, error: state.message };
    }
  }

  /**
   * Periksa apakah ada yang bisa dipasang, tanpa menjalankannya. Pemasang menutup aplikasi, jadi pemanggil harus
   * membereskan dokumen yang belum disimpan dulu, baru memanggil `run`. Bila `run` mengembalikan kalimat, installer
   * tidak jadi dijalankan dan kalimat itu alasannya. Hasilnya berupa Promise bila tanda tangan file harus diperiksa.
   * @param acceptUnsigned pengguna sudah diperingatkan bahwa file pilihannya tidak bertanda tangan
   */
  function prepareInstall(manualExePath = null, { acceptUnsigned = false } = {}) {
    const exeToRun = manualExePath || (state.source === 'local' ? state.localInstallerPath : null);
    if (exeToRun) {
      const problem = checkInstaller(exeToRun);
      if (problem) return { ok: false, error: problem };
      if (mustBeSigned) return prepareSignedFile(exeToRun, acceptUnsigned);
      return {
        ok: true,
        run() {
          start(exeToRun);
          electronApp.quit();
        },
      };
    }
    if (autoUpdater && state.state === 'downloaded') return { ok: true, run: runDownloaded };
    return { ok: false, error: 'Belum ada paket pembaruan yang siap dipasang.' };
  }

  function runDownloaded() {
    // Diperiksa sekali lagi: sejak selesai diunduh file itu bisa berjam-jam berada di folder yang bisa ditulisi program lain.
    if (mustBeSigned && !approvedIsIntact()) {
      emitStatus({ state: 'error', message: CHANGED_AFTER_CHECK });
      return CHANGED_AFTER_CHECK;
    }
    installing = true;
    autoUpdater.quitAndInstall(false, true);
    return null;
  }

  /**
   * Installer dari flashdisk atau folder jaringan bisa diganti orang lain kapan saja. Karena itu yang diperiksa dan
   * dijalankan adalah salinannya di folder sementara; sisanya dibersihkan main.js saat aplikasi dibuka lagi.
   */
  async function prepareSignedFile(source, acceptUnsigned) {
    let dir = null;
    const refuse = (error) => {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
      return { ok: false, error };
    };
    try {
      const content = readSignatureBeside(source);
      if (content === null && !acceptUnsigned) return { ok: false, unsigned: true, error: 'Installer ini tidak punya tanda tangan pembuat aplikasi.' };
      const facts = content === null ? null : signature.readSignature(content, publicKeys);
      const wrong = 'Installer ini tidak dijalankan karena tanda tangannya tidak cocok. Isinya mungkin rusak atau diubah orang lain. Salin ulang installer beserta file .sig-nya dari sumbernya.';
      if (content !== null && !facts) return refuse(wrong);
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pdfpro-pasang-'));
      const copy = path.join(dir, path.basename(source));
      await fs.promises.copyFile(source, copy);
      const actual = await signature.measureFile(copy);
      if (facts && !signature.matches(facts, actual)) return refuse(wrong);
      return {
        ok: true,
        run() {
          if (!signature.stillMatches(copy, actual)) return CHANGED_AFTER_CHECK;
          installing = true; // unduhan yang menunggu tidak ikut dipasang: dua pemasang sekaligus saling mengganggu
          start(copy);
          electronApp.quit();
          return null;
        },
      };
    } catch (err) {
      logError('pembaruan, menyiapkan installer', err);
      return refuse(err.code === 'ENOSPC' ? 'Ruang penyimpanan tidak cukup untuk menyiapkan installer.' : 'Installer tidak bisa dibaca. Salin dulu ke komputer ini, lalu pilih lagi.');
    }
  }

  function scheduleStartupCheck() {
    if (config.autoCheckOnStartup && config.provider !== 'none') {
      setTimeout(() => {
        checkForUpdates({ silent: true }).catch(() => {});
      }, 4500);
      if (periodicTimer) clearInterval(periodicTimer);
      periodicTimer = setInterval(() => {
        if (config.autoCheckOnStartup && config.provider !== 'none' && state.state !== 'downloading' && state.state !== 'downloaded') {
          checkForUpdates({ silent: true }).catch(() => {});
        }
      }, PERIODIC_CHECK_MS);
    }
  }

  return {
    getState: () => ({ ...state, config, isPackaged: electronApp.isPackaged }),
    saveConfig,
    checkForUpdates,
    downloadUpdate,
    prepareInstall,
    scheduleStartupCheck,
  };
}

module.exports = {
  compareSemver,
  parseLatestYml,
  computeFileSha512Base64,
  checkLocalFolderUpdate,
  checkInstaller,
  explainError,
  createUpdaterController,
};
