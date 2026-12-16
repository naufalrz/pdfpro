const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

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
const DEFAULT_CONFIG = {
  provider: 'github',
  githubOwner: 'naufalrz',
  githubRepo: 'pdfpro',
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

function createUpdaterController(electronApp, getMainWindow) {
  const currentVersion = electronApp.getVersion();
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
        return { ...DEFAULT_CONFIG, ...parsed };
      }
    } catch {
      // ignore corrupted config
    }
    return { ...DEFAULT_CONFIG };
  }

  function saveConfig(next) {
    config = {
      ...DEFAULT_CONFIG,
      provider: ['none', 'github', 'generic', 'local'].includes(next.provider) ? next.provider : 'none',
      githubOwner: String(next.githubOwner || '').trim(),
      githubRepo: String(next.githubRepo || '').trim(),
      genericUrl: String(next.genericUrl || '').trim().replace(/\/+$/, ''),
      localFolder: String(next.localFolder || '').trim(),
      autoCheckOnStartup: Boolean(next.autoCheckOnStartup),
    };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
    emitStatus({
      state: 'idle',
      source: config.provider,
      message: 'Pengaturan pembaruan berhasil disimpan.',
    });
    return { ok: true, config };
  }

  function emitStatus(patch) {
    state = { ...state, ...patch, currentVersion };
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send('updater:status', state);
    }
  }

  function ensureElectronUpdater() {
    if (autoUpdater) return autoUpdater;
    const mod = require('electron-updater');
    autoUpdater = mod.autoUpdater;
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.logger = null;

    if (!electronUpdaterWired) {
      electronUpdaterWired = true;
      autoUpdater.on('checking-for-update', () => {
        emitStatus({ state: 'checking', message: 'Memeriksa pembaruan terbaru...' });
      });
      autoUpdater.on('update-available', (info) => {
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
        emitStatus({
          state: 'downloaded',
          source: config.provider,
          latestVersion: info.version,
          percent: 100,
          message: `Pembaruan v${info.version} selesai diunduh! Klik "Restart & Pasang" untuk memperbarui.`,
        });
      });
      autoUpdater.on('error', (err) => {
        const raw = String(err?.message || err || 'Gagal memeriksa pembaruan.');
        const friendly = /ENOTFOUND|ECONNREFUSED|ERR_INTERNET_DISCONNECTED|net::/i.test(raw)
          ? 'Tidak dapat terhubung ke server pembaruan. Pastikan koneksi internet/jaringan aktif dan alamat sumber sudah benar.'
          : raw;
        emitStatus({ state: 'error', message: friendly });
      });
    }
    return autoUpdater;
  }

  async function checkForUpdates({ silent = false } = {}) {
    if (config.provider === 'none') {
      if (!silent) {
        emitStatus({
          state: 'unconfigured',
          message: 'Sumber pembaruan belum diatur. Pilih GitHub Releases, URL Server, atau Folder Lokal/LAN di bawah ini.',
        });
      }
      return { ok: false, state: 'unconfigured' };
    }

    if (config.provider === 'local') {
      emitStatus({ state: 'checking', source: 'local', message: 'Memeriksa folder pembaruan lokal/LAN...' });
      const res = checkLocalFolderUpdate(config.localFolder, currentVersion);
      emitStatus(res);
      return res;
    }

    // Online providers (GitHub Releases / Generic HTTP URL)
    if (!electronApp.isPackaged) {
      const msg =
        'Auto-update online aktif saat aplikasi dijalankan dari hasil instalasi (PDF Studio Pro Setup .exe). Untuk mengetes di mode pengembangan, gunakan mode Folder Lokal/LAN.';
      if (!silent) emitStatus({ state: 'error', message: msg });
      return { ok: false, state: 'error', message: msg };
    }

    try {
      const updater = ensureElectronUpdater();
      if (config.provider === 'github') {
        if (!config.githubOwner || !config.githubRepo) {
          emitStatus({ state: 'error', message: 'Isi Nama Pemilik (Owner) dan Nama Repositori GitHub terlebih dahulu.' });
          return { ok: false, state: 'error' };
        }
        updater.setFeedURL({
          provider: 'github',
          owner: config.githubOwner,
          repo: config.githubRepo,
        });
      } else if (config.provider === 'generic') {
        if (!/^https?:\/\//i.test(config.genericUrl)) {
          emitStatus({ state: 'error', message: 'URL Server harus diawali https:// atau http://.' });
          return { ok: false, state: 'error' };
        }
        updater.setFeedURL({
          provider: 'generic',
          url: config.genericUrl,
        });
      }

      await updater.checkForUpdates();
      return { ok: true, state: state.state };
    } catch (err) {
      emitStatus({ state: 'error', message: err?.message || 'Gagal memeriksa pembaruan.' });
      return { ok: false, state: 'error', message: err?.message };
    }
  }

  async function downloadUpdate() {
    if (state.source === 'local' && state.localInstallerPath) {
      return { ok: true, state: 'downloaded' };
    }
    try {
      const updater = ensureElectronUpdater();
      emitStatus({ state: 'downloading', percent: 1, message: 'Memulai unduhan pembaruan...' });
      await updater.downloadUpdate();
      return { ok: true };
    } catch (err) {
      emitStatus({ state: 'error', message: err?.message || 'Gagal mengunduh pembaruan.' });
      return { ok: false, error: err?.message };
    }
  }

  async function installUpdate(manualExePath = null) {
    const exeToRun = manualExePath || (state.source === 'local' ? state.localInstallerPath : null);
    if (exeToRun) {
      if (!fs.existsSync(exeToRun)) {
        return { ok: false, error: 'File installer pembaruan tidak ditemukan.' };
      }
      const child = spawn(exeToRun, [], { detached: true, stdio: 'ignore' });
      child.unref();
      electronApp.quit();
      return { ok: true };
    }

    if (autoUpdater && state.state === 'downloaded') {
      autoUpdater.quitAndInstall(false, true);
      return { ok: true };
    }

    return { ok: false, error: 'Belum ada paket pembaruan yang siap dipasang.' };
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
    installUpdate,
    scheduleStartupCheck,
  };
}

module.exports = {
  compareSemver,
  parseLatestYml,
  computeFileSha512Base64,
  checkLocalFolderUpdate,
  createUpdaterController,
};
