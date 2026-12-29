// ============================================================================
// OFFICE → PDF — doc docx rtf odt txt md html htm xls xlsx csv ods ppt pptx odp.
//
// Tiga mesin, dicoba berurutan: Microsoft Office yang terpasang (hasil sama dengan "Simpan sebagai PDF"),
// LibreOffice, lalu perender bawaan (HTML yang dicetak lewat jendela tersembunyi).
// txt, md, html, dan csv selalu memakai perender bawaan pada mode 'auto': Word tidak mengenal Markdown,
// merusak tata letak halaman web, dan Excel membuang nol di depan angka CSV.
//
// Berjalan di proses utama karena perender bawaan membutuhkan BrowserWindow. Membongkar dan membaca dokumennya
// dikerjakan proses pekerja (inWorker), jadi file yang rusak tidak bisa menjatuhkan aplikasi. Semua yang bersentuhan
// dengan proses Office ada di office-com-export.ps1; di sini hanya batas waktu, pembatalan, dan urutannya.
// ============================================================================
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { pathToFileURL, fileURLToPath } = require('node:url');
const core = require('./pdf-core');
const { ConvertError, extensionOf, serverOf, homeOf, isAway, openPackage, isEncryptedOffice, readSource, inspectSource, LIMITS } = require('./office-source');

const PROGRAM_OF = {
  doc: 'Word', docx: 'Word', rtf: 'Word', odt: 'Word',
  xls: 'Excel', xlsx: 'Excel', ods: 'Excel',
  ppt: 'PowerPoint', pptx: 'PowerPoint', odp: 'PowerPoint',
};
const WEB_FORMATS = new Set(['txt', 'md', 'html', 'htm', 'csv']);
const BUILTIN_FORMATS = new Set([...WEB_FORMATS, 'docx', 'xlsx', 'pptx']);
const LIBRE_FORMATS = new Set([...Object.keys(PROGRAM_OF), 'txt', 'html', 'htm', 'csv']);
const SHEET_FORMATS = new Set(['xls', 'xlsx', 'ods', 'csv']);

/** [lebar, tinggi] tegak dalam titik; `excel` = kode XlPaperSize (F4 memakai Folio, selisihnya 1 mm). */
const PAPER = {
  a3: { size: [841.89, 1190.55], excel: 8 },
  a4: { size: [595.28, 841.89], excel: 9 },
  a5: { size: [419.53, 595.28], excel: 11 },
  b5: { size: [515.91, 728.5], excel: 13 },
  f4: { size: [609.45, 935.43], excel: 14 },
  letter: { size: [612, 792], excel: 1 },
  legal: { size: [612, 1008], excel: 5 },
};
const EXCEL_PAPER = new Map(Object.values(PAPER).map((p) => [p.excel, p.size]));

const CANCELLED = Object.freeze({ ok: false, cancelled: true, error: 'Dibatalkan.' });
const BUILTIN_WARNING = {
  docx: 'Dibuat dengan mesin bawaan, bukan Microsoft Word. Pemenggalan halaman dan tata letak bisa berbeda dari aslinya.',
  xlsx: 'Dibuat dengan mesin bawaan, bukan Microsoft Excel. Tata letak bisa berbeda dari aslinya.',
  pptx: 'Dibuat dengan mesin bawaan, bukan Microsoft PowerPoint. Tampilan slide bisa berbeda dari aslinya.',
};

const unique = (list) => [...new Set(list)];
const cancelledError = () => Object.assign(new Error('Dibatalkan.'), { cancelled: true });
const throwIfAborted = (signal) => {
  if (signal?.aborted) throw cancelledError();
};

// ============================================================================
// 1. MESIN YANG TERPASANG
// ============================================================================
let detected = null;

const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Lokasi dari registry "App Paths", untuk Office yang dipasang di luar Program Files. */
function appPathFromRegistry(exe) {
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  const key = `HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`;
  return new Promise((resolve) => {
    execFile(reg, ['query', key, '/ve'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
      const found = /REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(String(stdout || ''))?.[1]?.replace(/^"|"$/g, '');
      resolve(!err && found && isFile(found) ? found : null);
    });
  });
}

async function locateEngines() {
  if (detected) return detected;
  if (process.platform !== 'win32') return (detected = { word: null, excel: null, powerpoint: null, libreoffice: null });
  const roots = unique([process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean));
  const officeDirs = roots.flatMap((r) =>
    ['16', '15', '14'].flatMap((v) => [path.join(r, 'Microsoft Office', 'root', `Office${v}`), path.join(r, `Microsoft Office ${v}`, 'root', `Office${v}`), path.join(r, 'Microsoft Office', `Office${v}`)])
  );
  const find = async (exe, dirs) => dirs.map((d) => path.join(d, exe)).find(isFile) || (await appPathFromRegistry(exe));
  const [word, excel, powerpoint, soffice] = await Promise.all([
    find('WINWORD.EXE', officeDirs),
    find('EXCEL.EXE', officeDirs),
    find('POWERPNT.EXE', officeDirs),
    find('soffice.exe', roots.map((r) => path.join(r, 'LibreOffice', 'program'))),
  ]);
  // soffice.com menunggu sampai konversi selesai; soffice.exe bisa kembali lebih dulu.
  const com = soffice && soffice.replace(/\.exe$/i, '.com');
  detected = { word, excel, powerpoint, libreoffice: com && isFile(com) ? com : soffice };
  return detected;
}

/** → { ok, word, excel, powerpoint, libreoffice }. Hanya memeriksa file dan registry; Office tidak dijalankan. */
async function detectOfficeEngines() {
  const found = await locateEngines();
  return { ok: true, word: Boolean(found.word), excel: Boolean(found.excel), powerpoint: Boolean(found.powerpoint), libreoffice: Boolean(found.libreoffice) };
}

// ============================================================================
// 2. PEMERIKSAAN SUMBER
// ============================================================================
/** Fungsi yang dipanggil di proses pekerja. Kegagalannya dikirim sebagai data, karena jenis Error hilang di perjalanan antarproses. */
const asJob = (task) => async (payload) => {
  try {
    return { ok: true, ...(await task(payload)) };
  } catch (err) {
    if (err instanceof ConvertError) return { ok: false, error: err.message, code: err.code };
    const large = err instanceof RangeError || err?.code === 'ERR_STRING_TOO_LONG';
    if (large || err?.code === 'ENOSPC') core.reportError('office-to-pdf-engine', err, payload);
    if (err?.code === 'ENOSPC') return { ok: false, error: 'Ruang penyimpanan penuh, jadi file ini tidak bisa diolah. Kosongkan sebagian ruang di drive Windows, lalu coba lagi.', code: 'DISK_FULL' };
    if (large) {
      return { ok: false, error: 'File ini terlalu besar atau terlalu rumit untuk diolah. Bagi menjadi beberapa file, atau simpan sebagai PDF langsung dari aplikasi aslinya.', code: 'TOO_LARGE' };
    }
    return { ok: false, detail: String(err?.message || err) };
  }
};
const inspectOfficeSource = asJob(inspectSource);
/** Susun HTML yang akan dicetak ke `htmlPath`. → { ok, warnings, print } */
const buildOfficeHtml = asJob(async ({ filePath, options, htmlPath }) => {
  const { html, warnings, print } = await buildHtml(filePath, options);
  fs.writeFileSync(htmlPath, html, 'utf8');
  return { warnings, print };
});

/** Jalankan salah satunya di proses pekerja; di Node biasa langsung di sini. Pembatalan mematikan pekerjanya. */
async function inWorker(api, payload, { ctx, signal }) {
  throwIfAborted(signal);
  const res = await (ctx.callJob ? ctx.callJob(api, payload) : { inspectOfficeSource, buildOfficeHtml }[api](payload));
  if (res.cancelled) throw cancelledError();
  throwIfAborted(signal);
  if (res.ok) return res;
  if (res.code === 'ENGINE_STOPPED') throw new ConvertError('Pengolahan file ini berhenti mendadak, biasanya karena filenya rusak atau isinya terlalu besar. File aslinya tidak berubah. Coba simpan ulang di aplikasi aslinya, atau bagi menjadi beberapa file.', res.code);
  throw res.error ? new ConvertError(res.error, res.code) : new Error(res.detail);
}

/**
 * Periksa dokumen yang akan dibuka Office atau LibreOffice, sekali saja walau dicoba dengan beberapa mesin.
 * → { filePath, encrypted, warnings }; yang dibuka harus `filePath` ini, karena bisa berupa salinan tanpa tautan ke server lain.
 */
async function inspectTask(task, run) {
  if (!task.source) run.report(task, null);
  return (task.source ??= await inWorker('inspectOfficeSource', { filePath: path.resolve(task.filePath), copyDir: path.join(run.workDir, `bersih-${task.index}`) }, run));
}

const passwordFailure = (password) =>
  new ConvertError(
    password ? 'Password dokumen ini salah.' : 'Dokumen ini dikunci dengan password. Masukkan password untuk membukanya.',
    password ? 'PASSWORD_WRONG' : 'PASSWORD_REQUIRED'
  );

// ============================================================================
// 3. MICROSOFT OFFICE
// ============================================================================
const START_TIMEOUT = 90_000;
const CLOSE_TIMEOUT = 30_000;
/** Batas per langkah (membuka, lalu mengekspor). File besar diberi waktu lebih. */
const stepTimeout = (filePath) => {
  let mb = 0;
  try {
    mb = fs.statSync(filePath).size / 1048576;
  } catch {
    // ukuran tidak penting bila filenya sendiri tidak terbaca
  }
  return Math.min(120_000 + mb * 3000, 600_000);
};

const powershellPath = () => path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const powershellArgs = (script) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', script];

/** Panggil `onLine` untuk setiap baris JSON; keluaran lain (mis. peringatan PowerShell) diabaikan. */
function readJsonLines(stream, onLine) {
  let pending = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('{')) continue;
      try {
        onLine(JSON.parse(line));
      } catch {
        // baris terpotong
      }
    }
  });
}

/**
 * Satu instance Word/Excel/PowerPoint untuk sekumpulan file.
 * items: [{ index, filePath, outputPath, copyDir, password }]
 * → { results: Map(index → { ok, warnings, stage, detail, hresult, opened, timedOut }), fatal, aborted, shared, current }
 */
function runOfficeSession({ app, items, paperSize = 0, orientation = 0, workDir, script, signal, onItem, spawnProcess = spawn, timeouts = {} }) {
  return new Promise((resolve) => {
    const results = new Map();
    const opened = new Set();
    const id = Math.random().toString(36).slice(2, 10);
    const jobFile = path.join(workDir, `job-${id}.json`);
    const cancelFile = path.join(workDir, `batal-${id}`);
    fs.writeFileSync(jobFile, JSON.stringify({ app, items, paperSize, orientation, cancelFile, parentPid: process.pid }), 'utf8');

    const child = spawnProcess(powershellPath(), [...powershellArgs(script), '-JobFile', jobFile], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let instance = null;
    let current = null;
    let fatal = null;
    let stopping = null;
    let stuck = false;
    let finished = false;
    let relax = () => {};

    const finish = () => {
      if (finished) return;
      finished = true;
      relax();
      signal?.removeEventListener('abort', onAbort);
      fs.rmSync(jobFile, { force: true });
      resolve({ results, fatal, aborted: stopping === 'abort', shared: Boolean(instance?.shared), started: Boolean(instance) });
    };

    const arm = (ms) => {
      relax();
      relax = core.awakeTimeout(() => stop('timeout'), ms);
    };

    /** Matikan instance buatan sendiri. Skrip pembantu memastikan PID, nama, dan waktu mulainya masih proses yang sama. */
    const killInstance = () =>
      new Promise((done) => {
        if (!instance?.pid || instance.shared) return done();
        const args = [...powershellArgs(script), '-KillPid', String(instance.pid), '-KillTicks', instance.ticks, '-KillExe', instance.exe];
        const helper = spawnProcess(powershellPath(), args, { windowsHide: true, stdio: 'ignore' });
        const guard = setTimeout(done, 15_000);
        const end = () => {
          clearTimeout(guard);
          done();
        };
        helper.on('error', end);
        helper.on('close', end);
      });

    async function stop(reason) {
      if (finished) return;
      if (stopping) {
        // Pembatalan yang halus pun tidak selesai: lepaskan pengendalinya.
        child.kill();
        return finish();
      }
      stopping = reason;
      if (reason === 'timeout' && current !== null) results.set(current, { ok: false, timedOut: true, stage: 'office', opened: opened.has(current) });
      if (reason === 'abort' && !instance) {
        // Office sedang dinyalakan dan PID-nya belum diketahui; menghentikan sekarang akan meninggalkan proses yatim.
        fs.writeFileSync(cancelFile, '');
        return arm(START_TIMEOUT);
      }
      if (reason === 'abort' && instance.shared) {
        // PowerPoint milik pengguna: biarkan slide yang sedang diekspor ditutup dengan benar.
        fs.writeFileSync(cancelFile, '');
        return arm(CLOSE_TIMEOUT);
      }
      relax();
      child.kill();
      await killInstance();
      finish();
    }
    const onAbort = () => stop('abort');

    readJsonLines(child.stdout, (msg) => {
      if (finished) return;
      if (msg.event === 'app') {
        instance = msg;
        if (stopping === 'abort' && !msg.shared) {
          child.kill();
          killInstance().then(finish);
          return;
        }
      }
      if (msg.event === 'fatal') fatal = msg;
      if (msg.event === 'stuck') stuck = true;
      if (stopping) return;
      if (msg.event === 'start') {
        current = msg.index;
        onItem?.(msg.index);
      }
      if (msg.event === 'opened') opened.add(msg.index);
      if (msg.event === 'done') {
        results.set(msg.index, { ...msg, warnings: [].concat(msg.warnings || []), opened: opened.has(msg.index) });
        current = null;
      }
      const item = current === null ? null : items.find((i) => i.index === current);
      arm(item ? timeouts.step || stepTimeout(item.filePath) : timeouts.close || CLOSE_TIMEOUT);
    });
    child.on('error', (err) => {
      fatal = fatal || { kind: 'spawn', detail: err.message };
      finish();
    });
    child.on('close', () => {
      // Setelah dihentikan paksa, finish() dipanggil begitu instance Office-nya ikut berhenti.
      if (!stopping || instance?.shared || (stopping === 'abort' && !instance)) {
        // Sudah diminta keluar tetapi prosesnya bertahan: jangan tinggalkan instance buatan sendiri.
        if (stuck && !stopping) killInstance().then(finish);
        else finish();
      }
    });

    arm(timeouts.start || START_TIMEOUT);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

const OFFICE_WARNINGS = {
  REVISIONS: 'Dokumen ini masih berisi perubahan terlacak (Track Changes) yang belum diputuskan. PDF menampilkan teks seolah perubahannya diterima, tanpa coretan.',
  PAGESETUP: 'Ukuran atau arah kertas pilihan Anda ditolak Excel untuk sebagian lembar; lembar itu memakai pengaturan halamannya sendiri.',
  HIDDEN_SLIDES: 'Presentasi ini punya slide tersembunyi. Periksa apakah slide itu seharusnya ikut di PDF.',
};

const hresultText = (code) => (Number.isInteger(code) ? `0x${(code >>> 0).toString(16).toUpperCase()}` : 'tidak ada');

/** Terjemahkan kegagalan skrip COM. Pesan Office sendiri memakai bahasa Office, jadi hanya dicocokkan, tidak ditampilkan. */
function officeFailure(app, outcome, { password, encrypted, ext }) {
  if (outcome.timedOut) return new ConvertError(`Microsoft ${app} tidak merespons saat mengolah file ini, jadi prosesnya dihentikan.`);
  if (outcome.stage === 'copy') return new ConvertError('File ini tidak bisa dibaca karena dikunci aplikasi lain atau Anda tidak punya izin.');
  const wrongPassword = /password|kata sandi|sandi\b/i.test(outcome.detail || '');
  if (!outcome.opened && (wrongPassword || encrypted)) return passwordFailure(password);
  if (/EMPTY_DECK/.test(outcome.detail || '')) return new ConvertError('Presentasi ini tidak punya slide.');
  // Kalimat Office bisa menyebut isi dokumennya, jadi yang dicatat hanya kodenya.
  core.reportError('office-to-pdf-engine', `${app} gagal ${outcome.opened ? 'mengekspor' : 'membuka'} file .${ext}, kode ${hresultText(outcome.hresult)}`);
  if (!outcome.opened) return new ConvertError(`Microsoft ${app} tidak bisa membuka file ini. Filenya mungkin rusak.`);
  if (app === 'Excel') return new ConvertError('Excel membuka file ini tetapi tidak bisa mengekspornya. Semua lembarnya mungkin kosong atau tersembunyi.');
  return new ConvertError(`Microsoft ${app} membuka file ini tetapi gagal mengekspornya ke PDF.`);
}

/** Ekspor semua `tasks` satu program. Mengisi task.bytes / task.warnings, atau task.failure. */
async function convertWithOffice(app, tasks, run) {
  const { workDir, signal, options, ctx } = run;
  // Di dalam paket asar, PowerShell tidak bisa membaca skripnya langsung.
  const script = path.join(workDir, 'office-com-export.ps1');
  if (!fs.existsSync(script)) fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, 'office-com-export.ps1')));

  let queue = [];
  const byIndex = new Map(tasks.map((t) => [t.index, t]));
  for (const task of tasks) {
    try {
      const { filePath, encrypted } = await inspectTask(task, run);
      // PowerPoint menampilkan dialog password yang menggantung, jadi harus dicegah sebelum file dibuka.
      if (app === 'PowerPoint' && encrypted && !task.password) throw passwordFailure('');
      const password = app === 'PowerPoint' && !encrypted ? '' : task.password;
      queue.push({ index: task.index, filePath, outputPath: path.join(workDir, `office-${app}-${task.index}.pdf`), copyDir: path.join(workDir, `salinan-${app}-${task.index}`), password });
    } catch (err) {
      if (err.cancelled) throw err;
      if (!(err instanceof ConvertError)) core.reportError('office-to-pdf-engine', err, task);
      task.failure = err instanceof ConvertError ? err : new ConvertError('File ini tidak bisa dibaca. Filenya mungkin rusak.');
    }
  }

  while (queue.length) {
    throwIfAborted(signal);
    const session = await runOfficeSession({
      app,
      items: queue,
      paperSize: options.paper ? PAPER[options.paper].excel : 0,
      orientation: { portrait: 1, landscape: 2 }[options.orientation] || 0,
      workDir,
      script,
      signal,
      spawnProcess: ctx.spawn,
      timeouts: ctx.timeouts,
      onItem: (index) => run.report(byIndex.get(index), `Microsoft ${app}`),
    });
    if (session.aborted) throw cancelledError();
    let progressed = false;
    for (const item of queue) {
      const outcome = session.results.get(item.index);
      if (!outcome) continue;
      progressed = true;
      const task = byIndex.get(item.index);
      if (outcome.ok && isFile(item.outputPath)) {
        task.bytes = fs.readFileSync(item.outputPath);
        fs.rmSync(item.outputPath, { force: true });
        task.warnings = outcome.warnings.map((w) => OFFICE_WARNINGS[w]).filter(Boolean);
      } else {
        task.failure = officeFailure(app, outcome, { password: item.password, encrypted: task.source.encrypted, ext: extensionOf(task.filePath) });
      }
    }
    queue = queue.filter((i) => !session.results.has(i.index));
    const hung = [...session.results.values()].some((r) => r.timedOut);
    // Lanjutkan sisanya di instance baru, kecuali instance-nya milik pengguna yang sedang macet.
    if (!progressed || session.fatal || (hung && session.shared)) {
      core.reportError('office-to-pdf-engine', `${app} tidak bisa dipakai (${session.fatal?.kind || 'tidak ada kemajuan'}): ${session.fatal?.detail || 'tanpa keterangan'}`, tasks);
      const reason = session.shared && app !== 'PowerPoint' ? `Microsoft ${app} yang sedang Anda pakai tidak bisa dipinjam` : `Microsoft ${app} tidak bisa dijalankan`;
      for (const item of queue) byIndex.get(item.index).failure = new ConvertError(`${reason} untuk mengekspor file ini.`);
      return;
    }
  }
}

// ============================================================================
// 4. LIBREOFFICE
// ============================================================================
async function convertWithLibreOffice(task, run) {
  const { workDir, signal, options, ctx } = run;
  const ext = extensionOf(task.filePath);
  const { filePath, encrypted } = await inspectTask(task, run);
  if (encrypted) {
    throw new ConvertError('Dokumen berpassword tidak bisa dibuka lewat LibreOffice. Buka dulu di aplikasi aslinya lalu simpan tanpa password.');
  }
  const { libreoffice } = ctx.engines || (await locateEngines());
  const dir = path.join(workDir, `libre-${task.index}`);
  fs.mkdirSync(path.join(dir, 'hasil'), { recursive: true });
  // Salinan: LibreOffice menaruh file kunci di samping dokumen yang dibukanya.
  const source = path.join(dir, `dokumen.${ext}`);
  fs.copyFileSync(filePath, source);
  // Profil sendiri supaya tidak menumpang (atau menutup) LibreOffice yang sedang dipakai pengguna.
  const profile = pathToFileURL(path.join(workDir, 'profil-libre')).href;
  const args = [`-env:UserInstallation=${profile}`, '--headless', '--norestore', '--nolockcheck', '--nodefault', '--convert-to', 'pdf', '--outdir', path.join(dir, 'hasil'), source];
  await new Promise((resolve, reject) => {
    const child = (ctx.spawn || spawn)(libreoffice, args, { windowsHide: true, stdio: 'ignore' });
    let reason = null;
    // soffice menjalankan soffice.bin sebagai anak; /T hanya menyentuh pohon proses yang kita mulai sendiri.
    const stop = (err) => {
      reason = err;
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => child.kill());
    };
    const onAbort = () => stop(cancelledError());
    const relax = core.awakeTimeout(() => stop(new ConvertError('LibreOffice tidak merespons saat mengolah file ini, jadi prosesnya dihentikan.')), ctx.timeouts?.step || stepTimeout(task.filePath));
    const settle = (err) => {
      relax();
      signal?.removeEventListener('abort', onAbort);
      if (reason || err) reject(reason || err);
      else resolve();
    };
    child.on('error', (err) => {
      core.reportError('office-to-pdf-engine', err);
      settle(new ConvertError('LibreOffice tidak bisa dijalankan.'));
    });
    child.on('close', () => settle(null));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const result = path.join(dir, 'hasil', 'dokumen.pdf');
  if (!isFile(result)) throw new ConvertError('LibreOffice tidak bisa mengubah file ini. Filenya mungkin rusak atau dikunci password.');
  task.bytes = fs.readFileSync(result);
  task.warnings = ['Dibuat dengan LibreOffice; tata letak bisa sedikit berbeda dari aplikasi aslinya.'];
  if (SHEET_FORMATS.has(ext) && (options.paper || options.orientation)) {
    task.warnings.push('Pilihan ukuran dan arah kertas tidak berlaku lewat LibreOffice; dipakai pengaturan halaman milik dokumen.');
  }
}

// ============================================================================
// 5. PERENDER BAWAAN — bagian bersama
// ============================================================================
const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const titleOf = (filePath) => path.basename(filePath, path.extname(filePath));
const num = (value, fallback = 0) => {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
};
const round = (n) => Math.round(n * 100) / 100;

/** Halaman HTML utuh. `css` sudah memuat aturan @page. */
const htmlPage = (title, css, body, baseHref = '') =>
  `<!DOCTYPE html>\n<html lang="id"><head><meta charset="UTF-8" /><title>${escapeHtml(title)}</title>${baseHref ? `<base href="${escapeHtml(baseHref)}" />` : ''}\n<style>\n${css}\n</style></head><body>${body}</body></html>`;

/** Aturan @page dari ukuran tegak dalam titik; arah halaman membalik sisinya. */
function pageRule([w, h], landscape, margin, name = '') {
  const [pw, ph] = landscape ? [Math.max(w, h), Math.min(w, h)] : [w, h];
  return `@page ${name} { size: ${round(pw)}pt ${round(ph)}pt; margin: ${margin.map((m) => `${round(m)}pt`).join(' ')}; }`;
}

/** Seperti core.decodeText(), ditambah UTF-16 tanpa BOM dan penolakan file yang bukan teks. */
function decodeText(bytes) {
  if ([0xff, 0xfe].includes(bytes[0]) && [0xff, 0xfe].includes(bytes[1])) return core.decodeText(bytes);
  const sample = bytes.subarray(0, 4096);
  let evenZero = 0;
  let oddZero = 0;
  sample.forEach((b, i) => {
    if (b === 0) i % 2 ? oddZero++ : evenZero++;
  });
  const pairs = sample.length / 2;
  if (pairs >= 1 && oddZero > pairs * 0.4 && evenZero < pairs * 0.1) return new TextDecoder('utf-16le').decode(bytes);
  if (pairs >= 1 && evenZero > pairs * 0.4 && oddZero < pairs * 0.1) return new TextDecoder('utf-16be').decode(bytes);
  if (evenZero + oddZero > 0) throw new ConvertError('File ini bukan file teks.');
  return core.decodeText(bytes);
}

// --- XML & paket OOXML ---
const kids = (el, name = null) => {
  const out = [];
  for (let n = el?.firstChild; n; n = n.nextSibling) if (n.nodeType === 1 && (!name || n.localName === name)) out.push(n);
  return out;
};
const kid = (el, ...names) => names.reduce((node, name) => (node ? kids(node, name)[0] || null : null), el);
/** Atribut menurut nama lokal; awalan ruang nama berbeda-beda antar program pembuat. */
const attr = (el, name) => {
  for (let i = 0; i < (el?.attributes?.length || 0); i++) if (el.attributes[i].localName === name) return el.attributes[i].value;
  return null;
};
const relAttr = (el, name) => {
  for (let i = 0; i < (el?.attributes?.length || 0); i++) {
    const a = el.attributes[i];
    if (a.localName === name && a.prefix) return a.value;
  }
  return null;
};
const descendants = (el, name) => {
  const out = [];
  const walk = (node) => {
    for (const child of kids(node)) {
      if (child.localName === name) out.push(child);
      walk(child);
    }
  };
  if (el) walk(el);
  return out;
};

const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' };

/** Paket docx/pptx: bagian XML, relasi, dan gambar sebagai data URI. */
async function openOoxml(filePath, kind) {
  const { DOMParser } = require('@xmldom/xmldom');
  const bytes = readSource(filePath);
  if (isEncryptedOffice(bytes, extensionOf(filePath))) throw new ConvertError('Dokumen berpassword hanya bisa diubah bila Microsoft Office terpasang di komputer ini.', 'PASSWORD_REQUIRED');
  const zip = await openPackage(bytes, kind);
  zip.ensureWithin();
  const images = new Map();
  const pkg = {
    bytes,
    zip,
    warnings: new Set(),
    async xml(name) {
      const text = zip.read(name, LIMITS.xml)?.toString();
      if (!text) return null;
      const quiet = () => {};
      const doc = new DOMParser({ errorHandler: { warning: quiet, error: quiet, fatalError: () => { throw new ConvertError(`File ini rusak: bagian "${path.posix.basename(name)}" tidak terbaca.`); } } }).parseFromString(text, 'text/xml');
      return doc?.documentElement || null;
    },
    /** { id → { type, target, external } } untuk satu bagian. */
    async rels(name) {
      const map = {};
      const root = await pkg.xml(path.posix.join(path.posix.dirname(name), '_rels', `${path.posix.basename(name)}.rels`));
      for (const r of kids(root, 'Relationship')) {
        const external = attr(r, 'TargetMode') === 'External';
        const target = attr(r, 'Target') || '';
        map[attr(r, 'Id')] = {
          type: (attr(r, 'Type') || '').split('/').pop(),
          external,
          target: external ? target : target.startsWith('/') ? target.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(name), target)),
        };
      }
      return map;
    },
    /** Muat gambar yang dirujuk lebih dulu, supaya penyusun HTML-nya tetap sinkron. */
    async loadImages(rels) {
      for (const r of Object.values(rels)) {
        if (r.type !== 'image' || r.external || images.has(r.target)) continue;
        const mime = IMAGE_MIME[r.target.split('.').pop().toLowerCase()];
        const data = mime && zip.read(r.target)?.toString('base64');
        images.set(r.target, data ? `data:${mime};base64,${data}` : null);
      }
    },
    /** Data URI, atau null disertai peringatan (EMF/WMF/TIFF, gambar tertaut, gambar hilang). */
    image(rels, id) {
      const rel = rels[id];
      const uri = rel && !rel.external ? images.get(rel.target) : null;
      if (!uri) pkg.warnings.add('Sebagian gambar tidak bisa ditampilkan oleh mesin bawaan (format EMF/WMF/TIFF, atau gambar tertaut ke file lain).');
      return uri || null;
    },
  };
  return pkg;
}

// --- Warna tema OOXML ---
const SYSTEM_COLORS = { windowText: '000000', window: 'FFFFFF' };
const PRESET_COLORS = { black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00', gray: '808080', orange: 'FFA500' };

function readTheme(themeXml) {
  const colors = {};
  for (const c of kids(kid(themeXml, 'themeElements', 'clrScheme'))) {
    const v = kids(c)[0];
    colors[c.localName] = v?.localName === 'sysClr' ? attr(v, 'lastClr') || SYSTEM_COLORS[attr(v, 'val')] || '000000' : attr(v, 'val');
  }
  const fonts = kid(themeXml, 'themeElements', 'fontScheme');
  return {
    colors,
    major: attr(kid(fonts, 'majorFont', 'latin'), 'typeface') || 'Calibri Light',
    minor: attr(kid(fonts, 'minorFont', 'latin'), 'typeface') || 'Calibri',
    fills: kids(kid(themeXml, 'themeElements', 'fmtScheme', 'bgFillStyleLst')),
  };
}

const toRgb = (hex) => [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
const toHex = (rgb) => rgb.map((v) => Math.round(core.clamp(v, 0, 255)).toString(16).padStart(2, '0')).join('');

/** Terapkan tint (ke putih) atau shade (ke hitam) 0..1; `lum` memakai terang-gelap HSL seperti DrawingML. */
function adjustColor(hex, { tint = null, shade = null, lumMod = 1, lumOff = 0 }) {
  let rgb = toRgb(hex);
  if (tint !== null) rgb = rgb.map((v) => v * tint + 255 * (1 - tint));
  if (shade !== null) rgb = rgb.map((v) => v * shade);
  if (lumMod !== 1 || lumOff) {
    const max = Math.max(...rgb) / 255;
    const min = Math.min(...rgb) / 255;
    const l = (max + min) / 2;
    const target = core.clamp(l * lumMod + lumOff, 0, 1);
    const chroma = (1 - Math.abs(2 * l - 1)) || 1;
    const scale = (1 - Math.abs(2 * target - 1)) / chroma;
    rgb = rgb.map((v) => ((v / 255 - l) * scale + target) * 255);
  }
  return toHex(rgb);
}

// ============================================================================
// 6. TEKS, MARKDOWN, CSV, HTML
// ============================================================================
const A4 = PAPER.a4.size;
const MARGIN_40 = [40, 40, 40, 40];

function buildText(filePath, page) {
  const raw = decodeText(readSource(filePath)).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  // Form feed adalah ganti halaman pada laporan teks lama.
  const pages = raw.replace(/\f$/, '').split('\f').map((t) => `<pre>${escapeHtml(t)}</pre>`);
  return {
    html: htmlPage(
      titleOf(filePath),
      `${pageRule(page.size, page.landscape, MARGIN_40)}
body { margin: 0; }
pre { font: 10pt/1.45 Consolas, 'Courier New', monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 8; margin: 0; }
pre + pre { break-before: page; }`,
      pages.join('')
    ),
  };
}

function buildMarkdown(filePath, page) {
  const source = decodeText(readSource(filePath)).replace(/^\uFEFF/, '');
  return {
    html: htmlPage(
      titleOf(filePath),
      `${pageRule(page.size, page.landscape, [54, 54, 54, 54])}
body { font: 11pt/1.55 'Segoe UI', Calibri, Arial, sans-serif; color: #111827; margin: 0; }
h1, h2, h3, h4, h5, h6 { line-height: 1.25; margin: 1.2em 0 .5em; break-after: avoid; }
h1 { font-size: 20pt; } h2 { font-size: 16pt; } h3 { font-size: 13pt; } h4, h5, h6 { font-size: 11pt; }
p, ul, ol, pre, table, blockquote { margin: 0 0 .8em; } li > ul, li > ol { margin: 0; }
code, pre { font-family: Consolas, 'Courier New', monospace; font-size: 9.5pt; background: #f3f4f6; }
code { padding: 1px 4px; border-radius: 3px; } pre { padding: 9px 11px; white-space: pre-wrap; overflow-wrap: anywhere; } pre code { padding: 0; }
blockquote { border-left: 3px solid #9ca3af; padding-left: 12px; color: #4b5563; }
table { border-collapse: collapse; } th, td { border: 1px solid #9ca3af; padding: 4px 9px; } th { background: #f3f4f6; } tr { break-inside: avoid; }
img { max-width: 100%; } hr { border: 0; border-top: 1px solid #9ca3af; } li.tugas { list-style: none; margin-left: -1.3em; }`,
      markdownToHtml(source),
      pathToFileURL(path.dirname(path.resolve(filePath)) + path.sep).href
    ),
  };
}

function markdownInline(text) {
  const kept = [];
  const keep = (html) => `\u0000${kept.push(html) - 1}\u0000`;
  const url = (u) => escapeHtml(/^\s*(javascript|data|vbscript):/i.test(u) ? '' : u);
  let s = text
    .replace(/\u0000/g, '')
    .replace(/(`+)([\s\S]+?)\1(?!`)/g, (_, _t, code) => keep(`<code>${escapeHtml(code.replace(/^ (.+) $/, '$1'))}</code>`))
    .replace(/\\([\\`*_{}[\]()#+\-.!|~>])/g, (_, c) => keep(escapeHtml(c)))
    .replace(/<(https?:\/\/[^>\s]+)>/g, (_, u) => keep(`<a href="${url(u)}">${escapeHtml(u)}</a>`));
  s = escapeHtml(s);
  const target = '\\(\\s*(?:&lt;)?([^\\s)]+?)(?:&gt;)?(?:\\s+&quot;[^)]*?&quot;)?\\s*\\)';
  const plain = (u) => url(u.replace(/&amp;/g, '&').replace(/&#39;/g, "'"));
  return s
    .replace(new RegExp(`!\\[([^\\]]*)\\]${target}`, 'g'), (_, alt, u) => keep(`<img alt="${alt}" src="${plain(u)}" />`))
    .replace(new RegExp(`\\[([^\\]]+)\\]${target}`, 'g'), (_, label, u) => `${keep(`<a href="${plain(u)}">`)}${label}${keep('</a>')}`)
    .replace(/(\*\*|__)(?=\S)([\s\S]+?)(?<=\S)\1/g, '<strong>$2</strong>')
    .replace(/\*(?=\S)([^*]+?)(?<=\S)\*/g, '<em>$1</em>')
    .replace(/(^|[^\p{L}\p{N}_])_(?=\S)([^_]+?)(?<=\S)_(?![\p{L}\p{N}_])/gu, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]+?)(?<=\S)~~/g, '<del>$1</del>')
    .replace(/( {2,}|\\)\n/g, '<br />\n')
    .replace(/\u0000(\d+)\u0000/g, (_, i) => kept[i].replace(/\u0000(\d+)\u0000/g, (_m, j) => kept[j]));
}

/** Markdown yang lazim dipakai (GFM): judul, daftar bertingkat, tabel, kode, kutipan, gambar, tautan. HTML mentah tampil sebagai teks. */
function markdownToHtml(source) {
  const lines = source.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const LIST = /^( *)([-*+]|\d{1,9}[.)])( +)(.*)$/;
  const cells = (row) => row.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
  const isRule = (l) => /^ {0,3}([-*_])( *\1){2,} *$/.test(l);

  function block(input) {
    const out = [];
    let i = 0;
    while (i < input.length) {
      const line = input[i];
      if (!line.trim()) {
        i++;
        continue;
      }
      const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (fence) {
        const body = [];
        for (i++; i < input.length && !input[i].trim().startsWith(fence[1]); i++) body.push(input[i]);
        i++;
        out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
        continue;
      }
      const heading = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        out.push(`<h${heading[1].length}>${markdownInline(heading[2])}</h${heading[1].length}>`);
        i++;
        continue;
      }
      if (isRule(line)) {
        out.push('<hr />');
        i++;
        continue;
      }
      if (/^ {0,3}>/.test(line)) {
        const body = [];
        for (; i < input.length && input[i].trim() && (/^ {0,3}>/.test(input[i]) || body.length); i++) body.push(input[i].replace(/^ {0,3}> ?/, ''));
        out.push(`<blockquote>${block(body)}</blockquote>`);
        continue;
      }
      if (line.includes('|') && /^ *\|?( *:?-+:? *\|)+( *:?-+:? *)?$/.test(input[i + 1] || '') && cells(line).length === cells(input[i + 1]).length) {
        const aligns = cells(input[i + 1]).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : 'left'));
        const row = (tag, text) => {
          const list = cells(text);
          return `<tr>${aligns.map((a, n) => `<${tag} style="text-align:${a}">${markdownInline(list[n] || '')}</${tag}>`).join('')}</tr>`;
        };
        const head = row('th', line);
        const body = [];
        for (i += 2; i < input.length && input[i].trim() && input[i].includes('|'); i++) body.push(row('td', input[i]));
        out.push(`<table><thead>${head}</thead><tbody>${body.join('')}</tbody></table>`);
        continue;
      }
      const first = LIST.exec(line);
      if (first) {
        const ordered = /\d/.test(first[2]);
        const base = first[1].length;
        const items = [];
        while (i < input.length) {
          const m = LIST.exec(input[i]);
          if (!m || isRule(input[i]) || m[1].length < base || m[1].length > base + 1 || /\d/.test(m[2]) !== ordered) break;
          const indent = m[1].length + m[2].length + Math.min(m[3].length, 4);
          const body = [m[4]];
          let loose = false;
          for (i++; i < input.length; i++) {
            const l = input[i];
            const lead = l.length - l.trimStart().length;
            if (!l.trim()) {
              if (!input[i + 1]?.trim() || input[i + 1].length - input[i + 1].trimStart().length < base + 2) break;
              loose = true;
              body.push('');
            } else if (lead >= base + 2) body.push(l.slice(Math.min(indent, lead)));
            else if (LIST.test(l) || /^ {0,3}(#{1,6}\s|>|`{3}|~{3})/.test(l)) break;
            else body.push(l);
          }
          while (i < input.length && !input[i].trim() && LIST.test(input[i + 1] || '')) i++;
          const task = /^\[([ xX])\]\s+/.exec(body[0]);
          if (task) body[0] = body[0].slice(task[0].length);
          let html = block(body);
          if (!loose) html = html.replace(/<p>([\s\S]*?)<\/p>/g, '$1');
          items.push(task ? `<li class="tugas">${task[1] === ' ' ? '☐' : '☑'} ${html}</li>` : `<li>${html}</li>`);
        }
        const start = Number.parseInt(first[2], 10);
        out.push(ordered ? `<ol${start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</ol>` : `<ul>${items.join('')}</ul>`);
        continue;
      }
      if (/^ {4}/.test(line)) {
        const body = [];
        for (; i < input.length && (/^ {4}/.test(input[i]) || !input[i].trim()); i++) body.push(input[i].slice(4));
        out.push(`<pre><code>${escapeHtml(body.join('\n').trimEnd())}</code></pre>`);
        continue;
      }
      const body = [];
      let setext = 0;
      for (; i < input.length && input[i].trim(); i++) {
        if (body.length && /^ {0,3}(=+|-+) *$/.test(input[i])) {
          setext = input[i].includes('=') ? 1 : 2;
          i++;
          break;
        }
        if (body.length && (/^ {0,3}(#{1,6}\s|>|`{3}|~{3})/.test(input[i]) || LIST.test(input[i]))) break;
        body.push(input[i].replace(/^ {1,3}/, ''));
      }
      const text = markdownInline(body.join('\n').replace(/ +$/, ''));
      out.push(setext ? `<h${setext}>${text}</h${setext}>` : `<p>${text}</p>`);
    }
    return out.join('\n');
  }
  return block(lines);
}

function parseCsv(text) {
  let body = text.replace(/^\uFEFF/, '');
  const declared = /^"?sep=(.)"?\r?\n/i.exec(body);
  if (declared) body = body.slice(declared[0].length);
  const parse = (delimiter, limit = Infinity) => {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < body.length && rows.length < limit; i++) {
      const c = body[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (body[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else if (c === '"' && cell === '') quoted = true;
      else if (c === delimiter) {
        row.push(cell);
        cell = '';
      } else if (c === '\n' || c === '\r') {
        if (c === '\r' && body[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
      } else cell += c;
    }
    if (rows.length < limit && (cell !== '' || row.length)) rows.push([...row, cell]);
    return rows;
  };
  let delimiter = declared?.[1];
  if (!delimiter) {
    // Pemisah yang benar memberi jumlah kolom yang sama di hampir semua baris.
    const score = (d) => {
      const counts = parse(d, 60).filter((r) => r.length > 1 || r[0].trim()).map((r) => r.length);
      const tally = new Map();
      counts.forEach((n) => tally.set(n, (tally.get(n) || 0) + 1));
      const [columns, hits] = [...tally].sort((a, b) => b[1] - a[1])[0] || [1, 0];
      return columns > 1 ? (hits / counts.length) * 100 + Math.min(columns, 20) : 0;
    };
    delimiter = [';', ',', '\t', '|'].map((d) => [d, score(d)]).sort((a, b) => b[1] - a[1])[0];
    delimiter = delimiter[1] > 0 ? delimiter[0] : ',';
  }
  const rows = parse(delimiter).filter((r) => r.length > 1 || r[0] !== '');
  return { delimiter, rows };
}

function buildCsv(filePath, page, options) {
  const { rows } = parseCsv(decodeText(readSource(filePath)));
  if (!rows.length) throw new ConvertError('File CSV ini kosong.');
  const columns = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const widths = Array.from({ length: columns }, (_, c) => core.clamp(rows.slice(0, 2000).reduce((n, r) => Math.max(n, (r[c] || '').length), 0), 3, 45));
  const numeric = widths.map((_, c) => rows.slice(1).some((r) => r[c]?.trim()) && rows.slice(1).every((r) => !r[c]?.trim() || /^-?(?!0\d)(Rp\.?\s*)?[\d.,]+%?$/.test(r[c].trim())));
  // Perkiraan lebar pada 9pt; tabel yang tidak muat dikecilkan utuh, bukan dipotong.
  const wanted = widths.reduce((sum, w) => sum + w * 4.9 + 11, 0);
  const landscape = options.orientation ? page.landscape : wanted > page.size[0] - 72;
  const available = (landscape ? page.size[1] : page.size[0]) - 72;
  const zoom = Math.max(0.3, Math.min(1, available / wanted));
  const row = (r, tag) => `<tr>${widths.map((_, c) => `<${tag}${numeric[c] ? ' class="n"' : ''}>${escapeHtml(r[c] ?? '')}</${tag}>`).join('')}</tr>`;
  return {
    landscape,
    warnings: wanted * 0.3 > available ? [`Tabel ini punya ${columns} kolom, sehingga tulisannya menjadi sangat kecil di PDF.`] : [],
    html: htmlPage(
      titleOf(filePath),
      `${pageRule(page.size, landscape, [36, 36, 36, 36])}
body { margin: 0; font: ${round(9 * zoom)}pt/1.35 'Segoe UI', Arial, sans-serif; }
table { border-collapse: collapse; max-width: 100%; }
th, td { border: .5pt solid #9ca3af; padding: ${round(2.5 * zoom)}pt ${round(5 * zoom)}pt; text-align: left; vertical-align: top; white-space: pre-wrap; overflow-wrap: anywhere; }
th { background: #f3f4f6; } .n { text-align: right; } tr { break-inside: avoid; }`,
      `<table><thead>${row(rows[0], 'th')}</thead><tbody>${rows.slice(1).map((r) => row(r, 'td')).join('')}</tbody></table>`
    ),
  };
}

// ============================================================================
// 7. XLSX
// ============================================================================
/** Pemisah angka dan bahasa menurut pengaturan Windows pengguna, sama seperti yang dipakai Excel. */
function systemLocale() {
  let locale;
  try {
    locale = require('electron').app?.getSystemLocale?.() || undefined;
  } catch {
    // di luar Electron: pakai bawaan Node
  }
  const parts = new Intl.NumberFormat(locale).formatToParts(-1234567.5);
  const part = (type, fallback) => parts.find((p) => p.type === type)?.value ?? fallback;
  return { locale: new Intl.NumberFormat(locale).resolvedOptions().locale, decimal: part('decimal', '.'), group: part('group', ',') };
}

const isDateFormat = (section) => /[ymdhs]/i.test(section.replace(/"[^"]*"|\\.|\[(?!h+\]|m+\]|s+\])[^\]]*\]|_./gi, '').replace(/general/i, ''));

function splitSections(format) {
  const out = [''];
  for (const token of format.match(/"[^"]*"|\\.|\[[^\]]*\]|;|[^"\;[]+|./g) || []) {
    if (token === ';') out.push('');
    else out[out.length - 1] += token;
  }
  return out;
}

const generalNumber = (n, loc) => {
  const abs = Math.abs(n);
  const text = abs !== 0 && (abs >= 1e11 || abs < 1e-9) ? n.toExponential(5).replace(/\.?0+e/, 'e').replace(/e([+-])(\d)$/, 'e$10$2').toUpperCase() : String(Number(n.toPrecision(11)));
  return text.replace('.', loc.decimal);
};

function formatDate(date, section, loc) {
  const lang = /\[\$[^\]]*-(?:0?421|id)/i.test(section) ? 'id-ID' : loc.locale;
  const named = (options) => new Intl.DateTimeFormat(lang, { ...options, timeZone: 'UTC' }).format(date);
  if (/^mm-dd-yy$/i.test(section)) return named({ day: '2-digit', month: '2-digit', year: 'numeric' });
  const tokens = section.match(/"[^"]*"|\\.|\[[^\]]*\]|AM\/PM|A\/P|y+|m+|d+|h+|s+(?:[.,]0+)?|_.|\*.|./gi) || [];
  const half = tokens.some((t) => /^(AM\/PM|A\/P)$/i.test(t));
  const pad = (n, token) => String(n).padStart(token.length > 1 ? 2 : 1, '0');
  const totalHours = (date.getTime() - Date.UTC(1899, 11, 30)) / 3600000;
  return tokens
    .map((t, i) => {
      const lower = t.toLowerCase();
      if (t[0] === '"') return t.slice(1, -1);
      if (t[0] === '\\') return t.slice(1);
      if (t[0] === '_') return ' ';
      if (t[0] === '*') return '';
      if (/^\[h+\]$/.test(lower)) return String(Math.floor(totalHours + 1e-7));
      if (t[0] === '[') return '';
      if (/^(am\/pm|a\/p)$/.test(lower)) return date.getUTCHours() < 12 ? 'AM' : 'PM';
      if (/^y+$/.test(lower)) return t.length > 2 ? String(date.getUTCFullYear()) : String(date.getUTCFullYear() % 100).padStart(2, '0');
      if (/^d+$/.test(lower)) return t.length > 2 ? named({ weekday: t.length === 3 ? 'short' : 'long' }) : pad(date.getUTCDate(), t);
      if (/^h+$/.test(lower)) return pad(half ? date.getUTCHours() % 12 || 12 : date.getUTCHours(), t);
      if (/^s/.test(lower)) return pad(date.getUTCSeconds(), t.replace(/[.,].*/, ''));
      if (/^m+$/.test(lower)) {
        // "m" berarti menit bila bersebelahan dengan jam atau detik.
        const near = (step) => {
          for (let j = i + step; j >= 0 && j < tokens.length; j += step) if (/^(\[h+\]|[ydhs]+|m+)/i.test(tokens[j])) return tokens[j].toLowerCase();
          return '';
        };
        if (t.length <= 2 && (/^\[?h/.test(near(-1)) || /^s/.test(near(1)))) return pad(date.getUTCMinutes(), t);
        return t.length > 2 ? named({ month: t.length === 3 ? 'short' : t.length === 5 ? 'narrow' : 'long' }) : pad(date.getUTCMonth() + 1, t);
      }
      return t;
    })
    .join('');
}

/** Teks sel persis seperti format angka Excel-nya. */
function formatCell(value, format, loc) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return value;
  const fmt = !format || /^general$/i.test(format) ? null : format;
  if (value instanceof Date) return formatDate(value, fmt ? splitSections(fmt)[0] : 'mm-dd-yy', loc);
  if (typeof value !== 'number') return String(value);
  if (!fmt || fmt === '@') return generalNumber(value, loc);
  const sections = splitSections(fmt);
  let signed = sections.length === 1;
  let raw = sections[value < 0 && sections[1] !== undefined ? 1 : value === 0 && sections[2] !== undefined ? 2 : 0];
  // Bagian bersyarat, mis. [>=1000000]0,0,,"Jt";[>=1000]0,0,"Rb";0: yang syaratnya cocok pertama dipakai, bagian tanpa syarat untuk sisanya.
  const conditions = sections.map((s) => /\[(<=|>=|<>|<|>|=)\s*(-?\d+(?:\.\d+)?)\]/.exec(s.replace(/"[^"]*"/g, '')));
  if (conditions.some(Boolean)) {
    const test = { '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b, '=': (a, b) => a === b, '<>': (a, b) => a !== b };
    const at = conditions.findIndex((c) => c && test[c[1]](value, Number(c[2])));
    const chosen = at >= 0 ? at : conditions.findIndex((c, i) => !c && i < 3);
    if (chosen < 0) return generalNumber(value, loc);
    raw = sections[chosen];
    const c = conditions[chosen];
    signed = !(c && /^</.test(c[1]) && Number(c[2]) <= 0) && !(!c && chosen === 1 && value < 0 && !conditions[0]);
  }
  if (isDateFormat(raw)) return formatDate(new Date(Math.round((value - 25569) * 86400000)), raw, loc);
  if (/general/i.test(raw)) return raw.replace(/\[[^\]]*\]|"/g, '').replace(/general/i, generalNumber(signed ? value : Math.abs(value), loc));
  if (/\?\s*\/\s*[?\d]/.test(raw)) return generalNumber(value, loc); // pecahan: nilainya tetap benar, bentuknya desimal
  const tokens = raw.match(/"[^"]*"|\\.|\[[^\]]*\]|_.|\*.|E[+-]0+|[0#?]|[.,%]|./gi) || [];
  const isDigit = (t) => /^[0#?]$/.test(t);
  const firstDigit = tokens.findIndex(isDigit);
  let lastDigit = tokens.length - 1;
  while (lastDigit >= 0 && !isDigit(tokens[lastDigit])) lastDigit--;
  const literal = (t) => {
    if (t[0] === '"') return t.slice(1, -1);
    if (t[0] === '\\') return t.slice(1);
    if (t[0] === '[') return /^\[\$([^\]-]*)/.exec(t)?.[1] || '';
    if (t[0] === '_') return ' ';
    if (t[0] === '*') return t[1] === ' ' ? ' ' : '';
    return t;
  };
  if (firstDigit < 0) return tokens.map(literal).join('');
  let n = Math.abs(value) * 100 ** tokens.filter((t) => t === '%').length;
  let end = lastDigit + 1;
  // Koma setelah digit terakhir membagi seribu.
  while (tokens[end] === ',') {
    n /= 1000;
    end++;
  }
  const exponent = tokens.slice(firstDigit).find((t) => /^E[+-]/i.test(t));
  const digitsPart = tokens.slice(firstDigit, lastDigit + 1);
  const dot = digitsPart.indexOf('.');
  const intPart = dot < 0 ? digitsPart : digitsPart.slice(0, dot);
  const decPart = dot < 0 ? [] : digitsPart.slice(dot + 1).filter(isDigit);
  const minInt = intPart.filter((t) => t === '0').length;
  let power = 0;
  if (exponent && n) {
    power = Math.floor(Math.log10(n));
    n /= 10 ** power;
  }
  // Excel membulatkan menjauhi nol pada nilai desimalnya; toFixed memakai nilai biner (1,005 → 1,00).
  const places = decPart.length;
  const exact = Number(n.toPrecision(15));
  const fixed = exact < 1e15 ? Number(`${Math.round(Number(`${exact}e${places}`))}e-${places}`).toFixed(places) : exact.toFixed(places);
  let [whole, fraction = ''] = (/NaN/.test(fixed) ? exact.toFixed(places) : fixed).split('.');
  for (let i = decPart.length - 1; i >= 0 && decPart[i] !== '0' && fraction.endsWith('0'); i--) fraction = fraction.slice(0, -1);
  const zeroResult = !/[1-9]/.test(whole + fraction);
  whole = whole.replace(/^0+(?=\d)/, '').padStart(minInt, '0');
  if (whole === '0' && minInt === 0) whole = '';
  const inlineLiterals = intPart.some((t) => !isDigit(t) && t !== ',');
  let digits;
  if (inlineLiterals) {
    // Pola seperti 000-000 atau 0000 0000: huruf di antara digit dipertahankan.
    const pool = whole.split('');
    digits = [...intPart].reverse().map((t) => (isDigit(t) ? pool.pop() ?? '' : t === ',' ? '' : literal(t))).reverse().join('');
    digits = pool.join('') + digits;
  } else digits = intPart.includes(',') ? whole.replace(/\B(?=(\d{3})+$)/g, loc.group) : whole;
  let text = digits + (dot >= 0 && (fraction || decPart.includes('0')) ? loc.decimal + fraction : '');
  if (exponent) text += `E${power < 0 ? '-' : exponent[1] === '+' ? '+' : ''}${String(Math.abs(power)).padStart(exponent.length - 2, '0')}`;
  const before = tokens.slice(0, firstDigit).map(literal).join('');
  const after = tokens.slice(end).filter((t) => !/^E[+-]/i.test(t)).map(literal).join('');
  return `${value < 0 && signed && !zeroResult ? '-' : ''}${before}${text}${after}`;
}

const THEME_INDEX = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
const INDEXED = ['000000', 'FFFFFF', 'FF0000', '00FF00', '0000FF', 'FFFF00', 'FF00FF', '00FFFF'];
const BORDER_CSS = { hair: '.25pt solid', thin: '.5pt solid', medium: '1.25pt solid', thick: '2pt solid', double: '2.25pt double', dotted: '.75pt dotted', dashed: '.75pt dashed' };

function cellText(cell, loc, state) {
  let v = cell.value;
  if (v && typeof v === 'object' && !(v instanceof Date)) {
    if (Array.isArray(v.richText)) return { rich: v.richText };
    if ('hyperlink' in v) v = v.text;
    if (v && Array.isArray(v.richText)) return { rich: v.richText };
    else if (v && typeof v === 'object' && ('formula' in v || 'sharedFormula' in v)) {
      if (v.result === undefined) state.missingResults = true;
      v = v.result ?? null;
    }
    if (v && typeof v === 'object' && !(v instanceof Date)) v = v.error ?? (Array.isArray(v.richText) ? v.richText.map((r) => r.text).join('') : null);
  }
  return { text: formatCell(v, cell.numFmt, loc), number: typeof v === 'number' || v instanceof Date, center: typeof v === 'boolean' };
}

async function buildXlsx(filePath, options, locale = null) {
  const ExcelJS = require('exceljs');
  const pkg = await openOoxml(filePath, 'Excel');
  const workbook = new ExcelJS.Workbook();
  pkg.zip.verify(); // ExcelJS membongkar semua bagian tanpa batas
  try {
    await workbook.xlsx.load(pkg.bytes);
  } catch (err) {
    if (err instanceof RangeError || err?.code === 'ERR_STRING_TOO_LONG') throw err;
    throw new ConvertError('Workbook ini rusak atau memakai fitur yang tidak dikenal mesin bawaan.');
  }
  const loc = locale || systemLocale();
  const theme = readTheme(await pkg.xml('xl/theme/theme1.xml'));
  const color = (c) => {
    if (!c) return null;
    let hex = c.argb ? c.argb.slice(-6) : c.theme !== undefined ? theme.colors[THEME_INDEX[c.theme]] : c.indexed >= 8 && c.indexed < 16 ? INDEXED[c.indexed - 8] : null;
    if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return null;
    if (c.tint) hex = adjustColor(hex, c.tint < 0 ? { lumMod: 1 + c.tint } : { lumMod: 1 - c.tint, lumOff: c.tint });
    return `#${hex}`;
  };
  const fontCss = (f) => {
    if (!f) return '';
    const lines = [f.underline && 'underline', f.strike && 'line-through'].filter(Boolean).join(' ');
    return [f.name && `font-family:'${f.name.replace(/['"<>;]/g, '')}',Calibri,Arial,sans-serif`, f.size && `font-size:${f.size}pt`, f.bold && 'font-weight:700', f.italic && 'font-style:italic', color(f.color) && `color:${color(f.color)}`, lines && `text-decoration:${lines}`]
      .filter(Boolean)
      .join(';');
  };
  const state = { missingResults: false };
  const warnings = new Set();
  if (pkg.zip.names().some((n) => /^xl\/(charts|diagrams)\/[^/]+\.xml$/.test(n))) warnings.add('Grafik dan diagram di workbook ini tidak bisa digambar oleh mesin bawaan, jadi tidak ada di PDF.');
  const rules = [];
  const blocks = [];
  let maxColumns = 0;

  for (const ws of workbook.worksheets) {
    if (ws.state && ws.state !== 'visible') continue;
    if (ws.conditionalFormattings?.length) warnings.add('Pewarnaan bersyarat (Conditional Formatting) tidak ditampilkan oleh mesin bawaan.');
    if (ws.headerFooter?.oddHeader || ws.headerFooter?.oddFooter) warnings.add('Header dan footer cetak workbook tidak ditampilkan oleh mesin bawaan.');
    const setup = ws.pageSetup || {};
    const merges = new Map();
    const covered = new Set();
    for (const ref of ws.model.merges || []) {
      const m = /^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/.exec(ref);
      if (!m) continue;
      const [r1, c1, r2, c2] = [Number(m[2]), ws.getColumn(m[1]).number, Number(m[4]), ws.getColumn(m[3]).number];
      merges.set(`${r1},${c1}`, [r2, c2]);
      for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) if (r !== r1 || c !== c1) covered.add(`${r},${c}`);
    }
    const images = (ws.getImages?.() || []).map(({ imageId, range }) => ({ media: workbook.getImage(Number(imageId)), range }));
    // Baris dan kolom yang hanya berformat kosong tidak dicetak.
    let lastRow = 0;
    let lastCol = 0;
    ws.eachRow((row, r) =>
      row.eachCell({ includeEmpty: true }, (cell, c) => {
        const b = cell.border;
        const visible = cell.value !== null || (cell.fill?.type === 'pattern' && cell.fill.pattern !== 'none') || (b && (b.top || b.bottom || b.left || b.right));
        if (!visible) return;
        const [r2, c2] = merges.get(`${r},${c}`) || [r, c];
        lastRow = Math.max(lastRow, r2);
        lastCol = Math.max(lastCol, c2);
      })
    );
    for (const { range } of images) {
      lastRow = Math.max(lastRow, Math.ceil(range.br?.nativeRow ?? range.tl.nativeRow) + 1);
      lastCol = Math.max(lastCol, Math.ceil(range.br?.nativeCol ?? range.tl.nativeCol) + 1);
    }
    if (!lastRow || !lastCol) continue;
    maxColumns = Math.max(maxColumns, lastCol);

    const areas = String(setup.printArea || '')
      .split(/&&|,/)
      .map((a) => /^\$?([A-Z]+)\$?(\d+):\$?([A-Z]+)\$?(\d+)$/.exec(a.split('!').pop().trim()))
      .filter(Boolean)
      .map((m) => [Number(m[2]), ws.getColumn(m[1]).number, Number(m[4]), ws.getColumn(m[3]).number]);
    if (!areas.length) areas.push([1, 1, lastRow, lastCol]);
    const colWidth = (c) => {
      const col = ws.getColumn(c);
      return col.hidden ? 0 : (col.width ?? ws.properties?.defaultColWidth ?? 9.14) * 5.25;
    };
    const rowHeight = (r) => (ws.getRow(r).hidden ? 0 : ws.getRow(r).height ?? ws.properties?.defaultRowHeight ?? 15);

    for (const [r1, c1, r2, c2] of areas) {
      const cols = [];
      for (let c = c1; c <= c2; c++) if (colWidth(c) > 0) cols.push(c);
      const rows = [];
      for (let r = r1; r <= r2; r++) if (rowHeight(r) > 0) rows.push(r);
      if (!cols.length || !rows.length) continue;
      const width = cols.reduce((sum, c) => sum + colWidth(c), 0);
      const height = rows.reduce((sum, r) => sum + rowHeight(r), 0);
      const size = options.paper ? PAPER[options.paper].size : EXCEL_PAPER.get(Number(setup.paperSize)) || A4;
      const mm = setup.margins || {};
      const margin = ['top', 'right', 'bottom', 'left'].map((side) => (mm[side] ?? (side === 'top' || side === 'bottom' ? 0.75 : 0.7)) * 72);
      const usable = (landscape) => (landscape ? size[1] : size[0]) - margin[1] - margin[3];
      // Tabel yang tetap harus dikecilkan sampai sulit dibaca dicetak mendatar.
      const landscape = options.orientation ? options.orientation === 'landscape' : setup.orientation === 'landscape' || (!setup.fitToPage && usable(false) / width < 0.6);
      let zoom = setup.fitToPage ? 1 : (setup.scale || 100) / 100;
      if (width * zoom > usable(landscape)) zoom = usable(landscape) / width;
      const pagesHigh = setup.fitToPage ? Number(setup.fitToHeight ?? 1) : 0;
      if (pagesHigh > 0) zoom = Math.min(zoom, (((landscape ? size[0] : size[1]) - margin[0] - margin[2]) * pagesHigh) / height);
      if (zoom < 0.35) warnings.add(`Lembar "${ws.name}" sangat lebar, sehingga tulisannya menjadi kecil sekali di PDF.`);
      const name = `lembar${blocks.length + 1}`;
      rules.push(pageRule(size, landscape, margin, name), `.${name} { page: ${name}; zoom: ${round(zoom * 0.999 * 1000) / 1000}; width: ${round(width)}pt; }`);

      const titles = /^\$?(\d+):\$?(\d+)$/.exec(setup.printTitlesRow || '');
      const repeated = titles ? rows.filter((r) => r >= Number(titles[1]) && r <= Number(titles[2])) : [];
      const renderRow = (r) => {
        const cells = [];
        for (const [i, c] of cols.entries()) {
          if (covered.has(`${r},${c}`)) continue;
          const cell = ws.getCell(r, c);
          const merge = merges.get(`${r},${c}`);
          const colspan = merge ? cols.filter((x) => x >= c && x <= merge[1]).length : 1;
          const rowspan = merge ? rows.filter((x) => x >= r && x <= merge[0]).length : 1;
          const content = cellText(cell, loc, state);
          const css = [];
          const font = fontCss(cell.font);
          if (font) css.push(font);
          const fill = cell.fill;
          const fillColor = fill?.type === 'pattern' && fill.pattern !== 'none' ? color(fill.pattern === 'solid' ? fill.fgColor : fill.bgColor || fill.fgColor) : fill?.type === 'gradient' ? color(fill.stops?.[0]?.color) : null;
          if (fillColor) css.push(`background:${fillColor}`);
          const far = merge ? ws.getCell(merge[0], merge[1]).border : null;
          for (const side of ['top', 'left', 'bottom', 'right']) {
            const b = cell.border?.[side]?.style ? cell.border[side] : (side === 'bottom' || side === 'right') && far?.[side]?.style ? far[side] : null;
            if (b) css.push(`border-${side}:${BORDER_CSS[b.style] || '.75pt dashed'} ${color(b.color) || '#000'}`);
          }
          const a = cell.alignment || {};
          const align = { left: 'left', right: 'right', center: 'center', centerContinuous: 'center', justify: 'justify', distributed: 'justify', fill: 'left' }[a.horizontal] || (content.number ? 'right' : content.center ? 'center' : '');
          if (align) css.push(`text-align:${align}`);
          if (a.vertical && a.vertical !== 'bottom') css.push(`vertical-align:${a.vertical === 'top' ? 'top' : 'middle'}`);
          if (a.indent) css.push(`padding-${align === 'right' ? 'right' : 'left'}:${a.indent * 7 + 2}pt`);
          if (a.wrapText) css.push('white-space:pre-wrap;overflow-wrap:break-word');
          else if (content.text || content.rich) {
            // Teks panjang meluber ke sel kosong di sebelahnya dan terpotong bila sel itu terisi, seperti di Excel.
            const next = cols[i + colspan];
            const full = next !== undefined && ws.getCell(r, next).value !== null && !covered.has(`${r},${next}`);
            if (full && !content.number) css.push('overflow:hidden');
          }
          const turn = a.textRotation;
          let html = content.rich ? content.rich.map((run) => `<span style="${escapeHtml(fontCss(run.font))}">${escapeHtml(run.text)}</span>`).join('') : escapeHtml(content.text);
          if (turn === 'vertical') html = `<span style="writing-mode:vertical-lr;text-orientation:upright">${html}</span>`;
          else if (Math.abs(turn) === 90) html = `<span style="writing-mode:vertical-rl;${turn > 0 ? 'transform:rotate(180deg)' : ''}">${html}</span>`;
          if (cell.hyperlink && /^(https?|mailto):/i.test(cell.hyperlink)) html = `<a href="${escapeHtml(cell.hyperlink)}">${html}</a>`;
          const here = images.filter(({ range }) => Math.floor(range.tl.nativeRow) === r - 1 && Math.floor(range.tl.nativeCol) === c - 1);
          for (const { media, range } of here) {
            const mime = IMAGE_MIME[media?.extension];
            if (!mime || !media.buffer) {
              warnings.add('Sebagian gambar di workbook ini formatnya tidak bisa ditampilkan oleh mesin bawaan.');
              continue;
            }
            const offset = [(range.tl.nativeColOff || 0) / 12700, (range.tl.nativeRowOff || 0) / 12700];
            let w = (range.ext?.width || 0) * 0.75;
            let h = (range.ext?.height || 0) * 0.75;
            if (range.br) {
              w = (range.br.nativeColOff || 0) / 12700 - offset[0];
              h = (range.br.nativeRowOff || 0) / 12700 - offset[1];
              for (let x = c; x <= range.br.nativeCol; x++) w += colWidth(x);
              for (let y = r; y <= range.br.nativeRow; y++) h += rowHeight(y);
            }
            html += `<img src="data:${mime};base64,${Buffer.from(media.buffer).toString('base64')}" style="left:${round(offset[0])}pt;top:${round(offset[1])}pt;width:${round(w)}pt;height:${round(h)}pt" />`;
          }
          if (here.length) css.push('position:relative;overflow:visible');
          cells.push(`<td${colspan > 1 ? ` colspan="${colspan}"` : ''}${rowspan > 1 ? ` rowspan="${rowspan}"` : ''}${css.length ? ` style="${escapeHtml(css.join(';'))}"` : ''}>${html}</td>`);
        }
        return `<tr style="height:${round(rowHeight(r))}pt">${cells.join('')}</tr>`;
      };
      const body = [];
      const breaks = new Set((ws.rowBreaks || []).map((b) => Number(b.id)));
      for (const r of rows) {
        if (repeated.includes(r)) continue;
        body.push(breaks.has(r) ? renderRow(r).replace('<tr style="', '<tr style="break-after:page;') : renderRow(r));
      }
      const group = `<colgroup>${cols.map((c) => `<col style="width:${round(colWidth(c))}pt" />`).join('')}</colgroup>`;
      blocks.push(`<div class="lembar ${name}"><table>${group}${repeated.length ? `<thead>${repeated.map(renderRow).join('')}</thead>` : ''}<tbody>${body.join('')}</tbody></table></div>`);
    }
  }
  if (!blocks.length) throw new ConvertError('Semua lembar di workbook ini kosong atau tersembunyi.');
  if (state.missingResults) warnings.add('Sebagian rumus tidak punya hasil tersimpan, jadi selnya kosong di PDF. Buka dan simpan workbook ini di Excel lebih dulu.');
  return {
    landscape: maxColumns > 6,
    warnings: [...warnings],
    html: htmlPage(
      titleOf(filePath),
      `${rules.join('\n')}
body { margin: 0; font: 11pt/1.2 Calibri, Arial, sans-serif; color: #000; }
.lembar + .lembar { break-before: page; }
table { border-collapse: collapse; table-layout: fixed; width: 100%; }
td { padding: 0 2pt; vertical-align: bottom; white-space: pre; overflow: visible; } tr { break-inside: avoid; }
td > img { position: absolute; max-width: none; } a { color: #0563c1; }`,
      blocks.join('\n')
    ),
  };
}

// ============================================================================
// 8. DOCX
// ============================================================================
const twips = (v) => num(v) / 20;
const emu = (v) => num(v) / 12700;
const HIGHLIGHT = { yellow: '#ff0', green: '#0f0', cyan: '#0ff', magenta: '#f0f', blue: '#00f', red: '#f00', darkBlue: '#000080', darkCyan: '#008080', darkGreen: '#008000', darkMagenta: '#800080', darkRed: '#800000', darkYellow: '#808000', darkGray: '#808080', lightGray: '#c0c0c0', black: '#000', white: '#fff' };
const SYMBOL_BULLETS = { '': '•', '': '▪', '': '▫', '': '➢', '': '✓', '': '❖', '': '→', '': '–' };
const hexOf = (v) => (v && /^[0-9a-f]{6}$/i.test(v) ? `#${v}` : null);
const fontFamily = (name) => `font-family:'${name.replace(/['"<>;]/g, '')}',Calibri,Arial,sans-serif`;

function ordinal(n, format) {
  if (format === 'lowerLetter' || format === 'upperLetter') {
    const letter = String.fromCharCode(97 + ((n - 1) % 26)).repeat(Math.floor((n - 1) / 26) + 1);
    return format === 'upperLetter' ? letter.toUpperCase() : letter;
  }
  if (format === 'lowerRoman' || format === 'upperRoman') {
    let rest = n;
    let out = '';
    for (const [value, sign] of [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]) {
      for (; rest >= value; rest -= value) out += sign;
    }
    return format === 'upperRoman' ? out.toUpperCase() : out;
  }
  return format === 'decimalZero' ? String(n).padStart(2, '0') : format === 'none' ? '' : String(n);
}

/** Gambar dengan ukuran tetap; bagian yang dipotong di Word/PowerPoint (srcRect) tetap terpotong. */
function pictureHtml(uri, w, h, crop, style = '') {
  const [l, t, r, b] = ['l', 't', 'r', 'b'].map((side) => num(attr(crop, side)) / 100000);
  if (!l && !t && !r && !b) return `<img src="${uri}" style="width:${round(w)}pt;height:${round(h)}pt;${style}" />`;
  const iw = w / Math.max(0.01, 1 - l - r);
  const ih = h / Math.max(0.01, 1 - t - b);
  return `<span style="display:inline-block;overflow:hidden;width:${round(w)}pt;height:${round(h)}pt;${style}"><img src="${uri}" style="display:block;max-width:none;width:${round(iw)}pt;height:${round(ih)}pt;margin:${round(-ih * t)}pt 0 0 ${round(-iw * l)}pt" /></span>`;
}

async function buildDocx(filePath) {
  const pkg = await openOoxml(filePath, 'Word');
  const { warnings } = pkg;
  const mainPart = Object.values(await pkg.rels('')).find((r) => r.type === 'officeDocument')?.target || 'word/document.xml';
  const body = kid(await pkg.xml(mainPart), 'body');
  if (!body) throw new ConvertError('File ini rusak atau bukan dokumen Word yang sebenarnya.');
  const mainRels = await pkg.rels(mainPart);
  await pkg.loadImages(mainRels);
  const partOf = async (type) => {
    const rel = Object.values(mainRels).find((r) => r.type === type && !r.external);
    return rel ? pkg.xml(rel.target) : null;
  };
  const theme = readTheme(await partOf('theme'));
  const stylesXml = await partOf('styles');
  const numberingXml = await partOf('numbering');
  const footnotesXml = await partOf('footnotes');

  // --- sifat huruf & paragraf ---
  const onOff = (el) => (el ? !['0', 'false', 'off'].includes(attr(el, 'val')) : undefined);
  const defined = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined && v !== null));
  const themeFont = (name) => (!name ? null : /^major/.test(name) ? theme.major : theme.minor);
  function readRun(rPr) {
    if (!rPr) return {};
    const fonts = kid(rPr, 'rFonts');
    const color = kid(rPr, 'color');
    const u = kid(rPr, 'u');
    return defined({
      bold: onOff(kid(rPr, 'b')),
      italic: onOff(kid(rPr, 'i')),
      underline: u ? attr(u, 'val') !== 'none' : undefined,
      strike: onOff(kid(rPr, 'strike')) ?? onOff(kid(rPr, 'dstrike')),
      caps: onOff(kid(rPr, 'caps')),
      smallCaps: onOff(kid(rPr, 'smallCaps')),
      hidden: onOff(kid(rPr, 'vanish')),
      size: kid(rPr, 'sz') ? num(attr(kid(rPr, 'sz'), 'val'), 22) / 2 : undefined,
      font: fonts ? themeFont(attr(fonts, 'asciiTheme')) || attr(fonts, 'ascii') || attr(fonts, 'hAnsi') : undefined,
      color: color ? hexOf(attr(color, 'val')) || 'inherit' : undefined,
      back: HIGHLIGHT[attr(kid(rPr, 'highlight'), 'val')] || hexOf(attr(kid(rPr, 'shd'), 'fill')) || undefined,
      script: kid(rPr, 'vertAlign') ? attr(kid(rPr, 'vertAlign'), 'val') : undefined,
    });
  }
  function borderCss(b) {
    const kind = attr(b, 'val');
    if (!kind || kind === 'nil' || kind === 'none') return 'none';
    const width = Math.max(0.25, num(attr(b, 'sz'), 4) / 8);
    const style = /double/i.test(kind) ? 'double' : /dot/i.test(kind) ? 'dotted' : /dash/i.test(kind) ? 'dashed' : 'solid';
    return `${round(style === 'double' ? Math.max(width * 3, 1.5) : width)}pt ${style} ${hexOf(attr(b, 'color')) || '#000'}`;
  }
  function readPara(pPr) {
    if (!pPr) return {};
    const ind = kid(pPr, 'ind');
    const sp = kid(pPr, 'spacing');
    const numPr = kid(pPr, 'numPr');
    const tabs = kids(kid(pPr, 'tabs'), 'tab').filter((t) => attr(t, 'val') !== 'clear');
    const opt = (el, name) => (el && attr(el, name) !== null ? twips(attr(el, name)) : undefined);
    const borders = kid(pPr, 'pBdr');
    return defined({
      align: kid(pPr, 'jc') ? attr(kid(pPr, 'jc'), 'val') : undefined,
      left: opt(ind, 'left') ?? opt(ind, 'start'),
      right: opt(ind, 'right') ?? opt(ind, 'end'),
      first: attr(ind, 'hanging') !== null ? -twips(attr(ind, 'hanging')) : opt(ind, 'firstLine'),
      before: opt(sp, 'before'),
      after: opt(sp, 'after'),
      line: sp && attr(sp, 'line') !== null ? { value: num(attr(sp, 'line')), rule: attr(sp, 'lineRule') || 'auto' } : undefined,
      numId: numPr && kid(numPr, 'numId') ? attr(kid(numPr, 'numId'), 'val') : undefined,
      level: numPr && kid(numPr, 'ilvl') ? num(attr(kid(numPr, 'ilvl'), 'val')) : undefined,
      outline: kid(pPr, 'outlineLvl') ? num(attr(kid(pPr, 'outlineLvl'), 'val')) : undefined,
      pageBreak: onOff(kid(pPr, 'pageBreakBefore')),
      keepNext: onOff(kid(pPr, 'keepNext')),
      tight: onOff(kid(pPr, 'contextualSpacing')),
      back: hexOf(attr(kid(pPr, 'shd'), 'fill')) || undefined,
      tabs: tabs.length ? tabs.map((t) => attr(t, 'val')) : undefined,
      borders: borders ? kids(borders).map((b) => [b.localName, borderCss(b)]) : undefined,
    });
  }

  const styles = new Map();
  let defaultPara = null;
  for (const s of kids(stylesXml, 'style')) {
    const id = attr(s, 'styleId');
    styles.set(id, { el: s, basedOn: attr(kid(s, 'basedOn'), 'val'), name: (attr(kid(s, 'name'), 'val') || '').toLowerCase(), run: readRun(kid(s, 'rPr')), para: readPara(kid(s, 'pPr')) });
    if (attr(s, 'type') === 'paragraph' && ['1', 'true'].includes(attr(s, 'default'))) defaultPara = id;
  }
  const base = {
    run: { size: 10, font: 'Times New Roman', ...readRun(kid(stylesXml, 'docDefaults', 'rPrDefault', 'rPr')) },
    para: readPara(kid(stylesXml, 'docDefaults', 'pPrDefault', 'pPr')),
  };
  const chain = (id) => {
    const out = [];
    for (const seen = new Set(); id && styles.has(id) && !seen.has(id); id = styles.get(id).basedOn) {
      seen.add(id);
      out.unshift(styles.get(id));
    }
    return out;
  };
  const fromStyle = (id, key) => Object.assign({}, ...chain(id).map((s) => s[key]));
  const runCss = (r) =>
    [
      r.font && fontFamily(r.font),
      r.size && `font-size:${r.script && r.script !== 'baseline' ? round(r.size * 0.65) : r.size}pt`,
      `font-weight:${r.bold ? 700 : 400}`,
      r.italic && 'font-style:italic',
      (r.underline || r.strike) && `text-decoration:${[r.underline && 'underline', r.strike && 'line-through'].filter(Boolean).join(' ')}`,
      r.color && r.color !== 'inherit' && `color:${r.color}`,
      r.back && `background:${r.back}`,
      r.caps && 'text-transform:uppercase',
      r.smallCaps && 'font-variant:small-caps',
      r.script === 'superscript' && 'vertical-align:super;line-height:0',
      r.script === 'subscript' && 'vertical-align:sub;line-height:0',
    ]
      .filter(Boolean)
      .join(';');

  // --- penomoran ---
  const abstracts = new Map(kids(numberingXml, 'abstractNum').map((a) => [attr(a, 'abstractNumId'), a]));
  const numberings = new Map();
  const counters = new Map();
  for (const n of kids(numberingXml, 'num')) {
    const abstractId = attr(kid(n, 'abstractNumId'), 'val');
    const levels = new Map();
    for (const l of kids(abstracts.get(abstractId), 'lvl')) levels.set(num(attr(l, 'ilvl')), l);
    const starts = new Map();
    for (const o of kids(n, 'lvlOverride')) {
      const level = num(attr(o, 'ilvl'));
      if (kid(o, 'lvl')) levels.set(level, kid(o, 'lvl'));
      if (kid(o, 'startOverride')) starts.set(level, num(attr(kid(o, 'startOverride'), 'val'), 1));
    }
    numberings.set(attr(n, 'numId'), { abstractId, levels, starts, used: false });
  }
  function listLabel(numId, level) {
    const numbering = numberings.get(numId);
    const def = numbering?.levels.get(level);
    if (!def) return null;
    if (!counters.has(numbering.abstractId)) counters.set(numbering.abstractId, []);
    const count = counters.get(numbering.abstractId);
    if (!numbering.used) {
      numbering.used = true;
      for (const [l, start] of numbering.starts) count[l] = start - 1;
    }
    const startOf = (l) => num(attr(kid(numbering.levels.get(l), 'start'), 'val'), 1);
    count[level] = (count[level] ?? startOf(level) - 1) + 1;
    count.length = level + 1; // sub-tingkat mulai lagi dari awal
    const format = attr(kid(def, 'numFmt'), 'val') || 'decimal';
    const pattern = attr(kid(def, 'lvlText'), 'val') || '';
    const run = readRun(kid(def, 'rPr'));
    let text;
    if (format === 'bullet') {
      text = [...pattern].map((c) => SYMBOL_BULLETS[c] || (c >= '' && c <= '' ? '•' : c)).join('');
      if (/courier/i.test(run.font || '') && text === 'o') text = '○';
      if (/symbol|wingdings/i.test(run.font || '')) delete run.font;
    } else {
      text = pattern.replace(/%(\d)/g, (_, d) => {
        const l = Number(d) - 1;
        return ordinal(count[l] ?? startOf(l), l === level ? format : attr(kid(numbering.levels.get(l), 'numFmt'), 'val') || 'decimal');
      });
    }
    return { text, run, para: readPara(kid(def, 'pPr')), space: attr(kid(def, 'suff'), 'val') || 'tab' };
  }

  // --- isi ---
  const notes = [];
  const PAGE_BREAK = '\u0001';
  const pageField = (code) => /^\s*(PAGE|NUMPAGES|SECTIONPAGES)\b/i.exec(code || '')?.[1]?.toUpperCase();
  const liveNumber = (code, props) => `<span class="${code === 'PAGE' ? 'pageNumber' : 'totalPages'}" style="${escapeHtml(runCss(props))}"></span>`;

  /** Penyusun satu bagian paket. `live` = header/footer, yang nomor halamannya diisi saat dicetak. */
  function renderer(rels, { live = false } = {}) {
    // Kotak teks berada di dalam paragraf, dan <p> di dalam <p> tidak sah; karena itu isinya memakai <span>.
    const boxed = (parent) => blocks(parent, { run: {}, para: {}, field: [], boxed: true });

    function drawing(el) {
      const inline = kid(el, 'inline');
      const box = inline || kid(el, 'anchor');
      const w = emu(attr(kid(box, 'extent'), 'cx'));
      const h = emu(attr(kid(box, 'extent'), 'cy'));
      const pic = descendants(box, 'pic')[0];
      const textBox = descendants(box, 'txbxContent')[0];
      let style = 'vertical-align:bottom;';
      if (!inline) {
        const wrap = kids(box).find((c) => /^wrap/.test(c.localName))?.localName;
        const align = kid(box, 'positionH', 'align')?.textContent;
        const x = emu(kid(box, 'positionH', 'posOffset')?.textContent);
        const y = emu(kid(box, 'positionV', 'posOffset')?.textContent);
        if (wrap === 'wrapNone') {
          const horizontal = align === 'center' ? `left:50%;margin-left:${round(-w / 2)}pt` : align === 'right' ? 'right:0' : `left:${round(x)}pt`;
          style = `position:absolute;${horizontal};top:${round(y)}pt;z-index:${attr(box, 'behindDoc') === '1' ? -1 : 1};`;
        } else if (wrap === 'wrapTopAndBottom') {
          style = `display:block;margin:4pt ${align === 'right' ? '0 4pt auto' : align === 'center' ? 'auto' : `auto 4pt ${round(Math.max(0, x))}pt`};`;
        } else style = align === 'right' || x > 200 ? 'float:right;margin:0 0 4pt 9pt;' : 'float:left;margin:0 9pt 4pt 0;';
      }
      if (pic) {
        const fill = kid(pic, 'blipFill');
        const uri = pkg.image(rels, relAttr(kid(fill, 'blip'), 'embed') || relAttr(kid(fill, 'blip'), 'link'));
        return uri ? pictureHtml(uri, w, h, kid(fill, 'srcRect'), style) : `<span style="display:inline-block;box-sizing:border-box;border:.5pt dashed #999;width:${round(w)}pt;height:${round(h)}pt;${style}"></span>`;
      }
      if (textBox) return `<span class="kotak" style="display:inline-block;width:${round(w)}pt;min-height:${round(h)}pt;${style}">${boxed(textBox)}</span>`;
      if (/chart|diagram/.test(attr(descendants(box, 'graphicData')[0], 'uri') || '')) warnings.add('Grafik dan diagram (Chart/SmartArt) di dokumen ini tidak bisa digambar oleh mesin bawaan, jadi tidak ada di PDF.');
      else warnings.add('Sebagian bentuk gambar (shape) di dokumen ini tidak ditampilkan oleh mesin bawaan.');
      return '';
    }

    function legacyPicture(el) {
      const data = descendants(el, 'imagedata')[0];
      const textBox = descendants(el, 'txbxContent')[0];
      const css = attr(kids(el).find((c) => attr(c, 'style')), 'style') || '';
      const size = (name) => {
        const m = new RegExp(`(?:^|;)\\s*${name}:([\\d.]+)(pt|in|px|cm|mm)?`).exec(css);
        return m ? `${name}:${round(num(m[1]) * ({ in: 72, px: 0.75, cm: 28.35, mm: 2.835 }[m[2]] || 1))}pt;` : '';
      };
      if (data) {
        const uri = pkg.image(rels, relAttr(data, 'id'));
        return uri ? `<img src="${uri}" style="${size('width')}${size('height')}" />` : '';
      }
      if (textBox) return `<span class="kotak" style="display:inline-block;${size('width')}">${boxed(textBox)}</span>`;
      return '';
    }

    /** Isi satu paragraf sebagai HTML; ganti halaman ditandai PAGE_BREAK. */
    function inlines(parent, inherited, field) {
      let out = '';
      for (const el of kids(parent)) {
        switch (el.localName) {
          case 'r':
            out += run(el, inherited, field);
            break;
          case 'hyperlink': {
            const rel = rels[relAttr(el, 'id')];
            const anchor = attr(el, 'anchor');
            const href = rel?.external && /^(https?|mailto|ftp|tel):/i.test(rel.target) ? rel.target : anchor ? `#${anchor}` : null;
            const inner = inlines(el, inherited, field);
            out += href ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner;
            break;
          }
          case 'bookmarkStart':
            if (!live && attr(el, 'name') && attr(el, 'name') !== '_GoBack') out += `<a id="${escapeHtml(attr(el, 'name'))}"></a>`;
            break;
          case 'fldSimple': {
            const code = live && pageField(attr(el, 'instr'));
            out += code ? liveNumber(code, inherited) : inlines(el, inherited, field);
            break;
          }
          case 'del':
          case 'moveFrom':
            warnings.add(OFFICE_WARNINGS.REVISIONS);
            break;
          case 'ins':
          case 'moveTo':
            warnings.add(OFFICE_WARNINGS.REVISIONS);
            out += inlines(el, inherited, field);
            break;
          case 'sdt':
            out += inlines(kid(el, 'sdtContent'), inherited, field);
            break;
          case 'smartTag':
          case 'customXml':
            out += inlines(el, inherited, field);
            break;
          case 'oMath':
          case 'oMathPara':
            warnings.add('Rumus matematika di dokumen ini hanya ditampilkan sebagai teks biasa oleh mesin bawaan.');
            out += `<i>${escapeHtml(descendants(el, 't').map((t) => t.textContent).join(''))}</i>`;
            break;
          default:
        }
      }
      return out;
    }

    function run(el, inherited, field) {
      const rPr = kid(el, 'rPr');
      const props = { ...inherited, ...fromStyle(attr(kid(rPr, 'rStyle'), 'val'), 'run'), ...readRun(rPr) };
      let out = '';
      const content = (nodes) => {
        for (const c of nodes) {
          const open = field.at(-1);
          if (c.localName === 'fldChar') {
            const type = attr(c, 'fldCharType');
            if (type === 'begin') field.push({ code: '', result: false, shown: false });
            else if (type === 'separate' && open) open.result = true;
            else if (type === 'end') {
              field.pop();
              const code = live && pageField(open?.code);
              if (code && !open.shown) out += liveNumber(code, props);
            }
            continue;
          }
          if (c.localName === 'instrText') {
            if (open) open.code += c.textContent;
            continue;
          }
          if (open && !open.result) continue;
          const code = live && open && pageField(open.code);
          if (code) {
            if (!open.shown) out += liveNumber(code, props);
            open.shown = true;
            continue;
          }
          switch (c.localName) {
            case 't': out += escapeHtml(c.textContent); break;
            case 'tab':
            case 'ptab': out += '\t'; break;
            case 'noBreakHyphen': out += '‑'; break;
            case 'softHyphen': out += '­'; break;
            case 'cr': out += '<br />'; break;
            case 'br': out += attr(c, 'type') === 'page' ? PAGE_BREAK : attr(c, 'type') === 'column' ? '' : '<br />'; break;
            case 'sym': out += `<span style="font-family:'${escapeHtml(attr(c, 'font') || 'Symbol')}'">&#x${escapeHtml(attr(c, 'char') || '')};</span>`; break;
            case 'drawing': out += drawing(c); break;
            case 'pict':
            case 'object': out += legacyPicture(c); break;
            case 'AlternateContent': content(kids(kid(c, 'Choice') || kid(c, 'Fallback'))); break;
            case 'footnoteReference': {
              const note = kids(footnotesXml, 'footnote').find((n) => attr(n, 'id') === attr(c, 'id'));
              if (note) out += `<sup>${notes.push(note)}</sup>`;
              break;
            }
            case 'endnoteReference': warnings.add('Catatan akhir (endnote) tidak ditampilkan oleh mesin bawaan.'); break;
            default:
          }
        }
      };
      content(kids(el));
      if (props.hidden || !out) return '';
      const css = escapeHtml(runCss(props));
      return out
        .split(PAGE_BREAK)
        .map((piece) => (piece ? `<span style="${css}">${piece}</span>` : ''))
        .join(PAGE_BREAK);
    }

    function paragraph(p, context, previous, next) {
      const pPr = kid(p, 'pPr');
      const styleOf = (el) => attr(kid(el, 'pPr', 'pStyle'), 'val') || defaultPara;
      const styleId = styleOf(p);
      const direct = readPara(pPr);
      const styled = fromStyle(styleId, 'para');
      const numId = direct.numId ?? styled.numId;
      const label = numId && numId !== '0' ? listLabel(numId, direct.level ?? styled.level ?? 0) : null;
      const props = { ...base.para, ...context.para, ...styled, ...(label?.para || {}), ...direct };
      const font = { ...base.run, ...context.run, ...fromStyle(styleId, 'run') };
      const touches = (other) => props.tight && other?.localName === 'p' && styleOf(other) === styleId;
      const { line } = props;
      const css = [
        context.boxed && 'display:block',
        `margin:${round(touches(previous) ? 0 : props.before || 0)}pt ${round(props.right || 0)}pt ${round(touches(next) ? 0 : props.after || 0)}pt ${round(props.left || 0)}pt`,
        props.first && `text-indent:${round(props.first)}pt`,
        `line-height:${line ? (line.rule === 'auto' ? round((line.value / 240) * 1.2) : `${round(line.value / 20)}pt`) : 1.2}`,
        { center: 'text-align:center', right: 'text-align:right', end: 'text-align:right', both: 'text-align:justify', distribute: 'text-align:justify' }[props.align],
        props.back && `background:${props.back}`,
        props.pageBreak && !live && 'break-before:page',
        props.keepNext && 'break-after:avoid',
        `font-size:${font.size}pt`,
        ...(props.borders || []).filter(([side]) => ['top', 'left', 'bottom', 'right'].includes(side)).map(([side, b]) => `border-${side}:${b};padding-${side}:2pt`),
      ];
      let html = inlines(p, font, context.field);
      // Tab kanan ("Nomor … Tanggal" pada kop, nomor halaman pada daftar isi): bagian sesudahnya didorong ke tepi.
      const tabCount = html.split('\t').length - 1;
      if ((props.tabs || []).some((t) => ['right', 'end', 'center'].includes(t)) && tabCount >= 1 && tabCount <= 2 && !label && !html.includes(PAGE_BREAK) && !html.includes('class="kotak"')) {
        css.push('display:flex;justify-content:space-between;text-align:left;white-space:normal');
        while (/<span style="[^"]*">[^<]*\t[^<]*<\/span>/.test(html) && /<span style="([^"]*)">([^<]*)\t([^<]*)<\/span>/.test(html)) {
          html = html.replace(/<span style="([^"]*)">([^<]*)\t([^<]*)<\/span>/, (_, s, a, b) => `<span style="${s}">${a}</span>\u0002<span style="${s}">${b}</span>`);
        }
        html = html.split(/[\t\u0002]/).map((part) => `<span>${part}</span>`).join('');
      }
      if (label && (label.text || label.space === 'tab')) {
        const hang = Math.max(0, -(props.first || 0));
        const gap = label.space === 'tab' ? `min-width:${round(hang || 18)}pt;` : label.space === 'space' ? 'margin-right:.3em;' : '';
        html = `<span style="display:inline-block;text-indent:0;${gap}${escapeHtml(runCss({ ...font, ...readRun(kid(pPr, 'rPr')), ...label.run }))}">${escapeHtml(label.text)}</span>${html}`;
      }
      const named = chain(styleId).map((s) => /^heading ([1-6])$/.exec(s.name)?.[1]).filter(Boolean).pop();
      const level = named ? Number(named) : props.outline !== undefined && props.outline < 6 ? props.outline + 1 : 0;
      const tag = context.boxed ? 'span' : level && html && !live ? `h${level}` : 'p';
      const open = `<${tag} style="${escapeHtml(css.filter(Boolean).join(';'))}">`;
      return html
        .split(PAGE_BREAK)
        .map((piece, i, all) => (i > 0 && i === all.length - 1 && !piece ? '' : `${open}${piece || (all.length === 1 ? '&#8203;' : '')}</${tag}>`))
        .join('<div class="ganti"></div>');
    }

    function table(tbl, context) {
      const tblPr = kid(tbl, 'tblPr');
      const styleEls = chain(attr(kid(tblPr, 'tblStyle'), 'val')).map((s) => s.el);
      const sideName = (el) => ({ start: 'left', end: 'right' })[el.localName] || el.localName;
      const bordersOf = (el) => Object.fromEntries(kids(el).map((b) => [sideName(b), borderCss(b)]));
      const borders = Object.assign({}, ...styleEls.map((s) => bordersOf(kid(s, 'tblPr', 'tblBorders'))), bordersOf(kid(tblPr, 'tblBorders')));
      const look = kid(tblPr, 'tblLook');
      const bits = Number.parseInt(attr(look, 'val') || '0', 16);
      const flag = (name, bit) => (attr(look, name) !== null ? ['1', 'true'].includes(attr(look, name)) : Boolean(bits & bit));
      const conditional = (type) => styleEls.flatMap((s) => kids(s, 'tblStylePr').filter((c) => attr(c, 'type') === type));
      const merged = (els, read) => Object.assign({}, ...els.map(read));
      const tableRun = merged(styleEls, (s) => readRun(kid(s, 'rPr')));
      const tablePara = merged(styleEls, (s) => readPara(kid(s, 'pPr')));
      const margins = { left: 5.4, right: 5.4, top: 0, bottom: 0, ...merged([...styleEls.map((s) => kid(s, 'tblPr')), tblPr], (el) => Object.fromEntries(kids(kid(el, 'tblCellMar')).map((m) => [sideName(m), twips(attr(m, 'w'))]))) };
      const unwrap = (el, name) => kids(el).flatMap((c) => (c.localName === name ? [c] : c.localName === 'sdt' ? unwrap(kid(c, 'sdtContent'), name) : ['ins', 'customXml'].includes(c.localName) ? unwrap(c, name) : []));
      const rows = unwrap(tbl, 'tr').filter((tr) => !kid(tr, 'trPr', 'del'));
      const grid = kids(kid(tbl, 'tblGrid'), 'gridCol').map((g) => twips(attr(g, 'w')));
      // Petakan sel ke kolom dulu supaya gabungan vertikal bisa dihitung.
      const layout = rows.map((tr) => {
        const offset = num(attr(kid(tr, 'trPr', 'gridBefore'), 'val'));
        let col = offset;
        const cells = unwrap(tr, 'tc').map((tc) => {
          const span = Math.max(1, num(attr(kid(tc, 'tcPr', 'gridSpan'), 'val'), 1));
          const merge = kid(tc, 'tcPr', 'vMerge');
          const cell = { tc, col, span, merge: merge ? (attr(merge, 'val') === 'restart' ? 'start' : 'next') : null };
          col += span;
          return cell;
        });
        return { tr, offset, cells };
      });
      const columnCount = Math.max(grid.length, ...layout.map((r) => r.cells.reduce((n, c) => Math.max(n, c.col + c.span), 0)));
      const total = grid.reduce((a, b) => a + b, 0);
      const firstRow = flag('firstRow', 0x20);
      const html = layout.map(({ tr, offset, cells }, r) => {
        const isHead = r === 0 && firstRow;
        const band = (r - (firstRow ? 1 : 0)) % 2 === 0 ? 'band1Horz' : 'band2Horz';
        const special = [...(!isHead && !flag('noHBand', 0x200) ? conditional(band) : []), ...(r === layout.length - 1 && flag('lastRow', 0x40) ? conditional('lastRow') : []), ...(isHead ? conditional('firstRow') : [])];
        const height = twips(attr(kid(tr, 'trPr', 'trHeight'), 'val'));
        const out = cells.map((cell) => {
          if (cell.merge === 'next') return '';
          let rowspan = 1;
          if (cell.merge === 'start') while (layout[r + rowspan]?.cells.some((c) => c.col === cell.col && c.merge === 'next')) rowspan++;
          const tcPr = kid(cell.tc, 'tcPr');
          const extra = [...special, ...(cell.col === 0 && flag('firstColumn', 0x80) ? conditional('firstCol') : []), ...(cell.col + cell.span === columnCount && flag('lastColumn', 0x100) ? conditional('lastCol') : [])];
          const edge = {
            top: r === 0 ? borders.top : borders.insideH,
            bottom: r + rowspan >= layout.length ? borders.bottom : borders.insideH,
            left: cell.col === 0 ? borders.left : borders.insideV,
            right: cell.col + cell.span >= columnCount ? borders.right : borders.insideV,
            ...merged(extra, (s) => bordersOf(kid(s, 'tcPr', 'tcBorders'))),
            ...bordersOf(kid(tcPr, 'tcBorders')),
          };
          const shade = (el) => hexOf(attr(kid(el, 'tcPr', 'shd'), 'fill'));
          const back = hexOf(attr(kid(tcPr, 'shd'), 'fill')) || [...styleEls, ...extra].map(shade).filter(Boolean).pop();
          const vertical = { center: 'middle', bottom: 'bottom' }[attr(kid(tcPr, 'vAlign'), 'val')] || 'top';
          const inner = { ...context, run: { ...context.run, ...tableRun, ...merged(extra, (s) => readRun(kid(s, 'rPr'))) }, para: { ...context.para, ...tablePara } };
          const css = [`vertical-align:${vertical}`, back && `background:${back}`, `padding:${margins.top}pt ${margins.right}pt ${margins.bottom}pt ${margins.left}pt`, ...['top', 'left', 'bottom', 'right'].filter((s) => edge[s]).map((s) => `border-${s}:${edge[s]}`)].filter(Boolean).join(';');
          return `<td${cell.span > 1 ? ` colspan="${cell.span}"` : ''}${rowspan > 1 ? ` rowspan="${rowspan}"` : ''} style="${escapeHtml(css)}">${blocks(cell.tc, inner)}</td>`;
        });
        return { header: onOff(kid(tr, 'trPr', 'tblHeader')), html: `<tr${height ? ` style="height:${round(height)}pt"` : ''}>${offset ? `<td colspan="${offset}" style="border:0"></td>` : ''}${out.join('')}</tr>` };
      });
      const head = html.slice(0, Math.max(0, html.findIndex((r) => !r.header)));
      const align = attr(kid(tblPr, 'jc'), 'val');
      const tblW = kid(tblPr, 'tblW');
      const width = attr(tblW, 'type') === 'pct' ? `${round(num(attr(tblW, 'w')) / 50)}%` : total ? `${round(total)}pt` : 'auto';
      const colgroup = total ? `<colgroup>${grid.map((w) => `<col style="width:${round((w / total) * 100)}%" />`).join('')}</colgroup>` : '';
      const margin = align === 'center' ? '0 auto' : align === 'right' || align === 'end' ? '0 0 0 auto' : `0 0 0 ${round(twips(attr(kid(tblPr, 'tblInd'), 'w')))}pt`;
      return `<table style="width:${width};${total ? 'table-layout:fixed;' : ''}margin:${margin}">${colgroup}${head.length ? `<thead>${head.map((r) => r.html).join('')}</thead>` : ''}<tbody>${html.slice(head.length).map((r) => r.html).join('')}</tbody></table>`;
    }

    /** Paragraf & tabel. Pada badan dokumen, `onSection(html, sectPr)` dipanggil di setiap akhir bagian. */
    function blocks(parent, context = { run: {}, para: {}, field: [] }, onSection = null) {
      let out = '';
      const walk = (el) => {
        const list = kids(el);
        list.forEach((child, i) => {
          if (child.localName === 'p') {
            out += paragraph(child, context, list[i - 1], list[i + 1]);
            const sect = onSection && kid(child, 'pPr', 'sectPr');
            if (sect) {
              onSection(out, sect);
              out = '';
            }
          } else if (child.localName === 'tbl') out += table(child, context);
          else if (child.localName === 'sdt') walk(kid(child, 'sdtContent'));
          else if (['ins', 'moveTo', 'customXml'].includes(child.localName)) walk(child);
          else if (child.localName === 'altChunk') warnings.add('Dokumen ini memuat potongan dokumen lain (altChunk) yang tidak ditampilkan oleh mesin bawaan.');
        });
      };
      walk(parent);
      return out;
    }
    return { blocks };
  }

  // --- bagian, header, footer ---
  const sections = [];
  const rest = renderer(mainRels).blocks(body, undefined, (html, sect) => sections.push({ html, sect }));
  sections.push({ html: rest, sect: kid(body, 'sectPr') });

  const renderFurniture = async (ref) => {
    const target = ref && mainRels[relAttr(ref, 'id')]?.target;
    const xml = target && (await pkg.xml(target));
    if (!xml) return { html: '', height: 0 };
    const rels = await pkg.rels(target);
    await pkg.loadImages(rels);
    const html = renderer(rels, { live: true }).blocks(xml);
    if (!/<img|pageNumber|totalPages/.test(html) && !html.replace(/<[^>]*>|&#8203;|\s/g, '')) return { html: '', height: 0 };
    // Perkiraan tinggi: Chromium tidak mendorong isi ke bawah bila kopnya lebih tinggi dari margin.
    const heightOf = (el) =>
      kids(el).reduce((sum, c) => {
        if (c.localName === 'tbl') return sum + kids(c, 'tr').reduce((s, tr) => s + Math.max(0, ...kids(tr, 'tc').map(heightOf)), 0);
        if (c.localName === 'sdt') return sum + heightOf(kid(c, 'sdtContent'));
        if (c.localName !== 'p') return sum;
        return sum + Math.max(14, ...descendants(c, 'inline').map((i) => emu(attr(kid(i, 'extent'), 'cy'))));
      }, 0);
    return { html, height: heightOf(xml) };
  };
  let furniture = null;
  const variants = new Set();
  for (const { sect } of sections) {
    const refs = [...kids(sect, 'headerReference'), ...kids(sect, 'footerReference')];
    if (!refs.length) continue;
    variants.add(refs.map((r) => `${r.localName}${attr(r, 'type')}${mainRels[relAttr(r, 'id')]?.target}`).sort().join());
    if (furniture) continue;
    const find = (kind, type) => refs.find((r) => r.localName === `${kind}Reference` && (attr(r, 'type') || 'default') === type);
    furniture = { header: await renderFurniture(find('header', 'default')), footer: await renderFurniture(find('footer', 'default')) };
    if (onOff(kid(sect, 'titlePg'))) Object.assign(furniture, { firstHeader: await renderFurniture(find('header', 'first')), firstFooter: await renderFurniture(find('footer', 'first')) });
  }
  if (furniture && onOff(kid(await partOf('settings'), 'evenAndOddHeaders'))) warnings.add('Header/footer khusus halaman genap tidak didukung mesin bawaan; semua halaman memakai yang biasa.');
  if (variants.size > 1) warnings.add('Dokumen ini memakai header/footer berbeda per bagian; mesin bawaan memakai yang pertama untuk semua halaman.');

  const rules = [];
  let side = null;
  let current = 'bagian0';
  const headHeight = Math.max(furniture?.header.height || 0, furniture?.firstHeader?.height || 0);
  const footHeight = Math.max(furniture?.footer.height || 0, furniture?.firstFooter?.height || 0);
  const bodyHtml = sections.map(({ html, sect }, i) => {
    const pg = kid(sect, 'pgSz');
    const mar = kid(sect, 'pgMar');
    const size = pg ? [twips(attr(pg, 'w')), twips(attr(pg, 'h'))] : A4;
    const m = Object.fromEntries([['top', 72], ['right', 72], ['bottom', 72], ['left', 72], ['header', 35], ['footer', 35]].map(([k, d]) => [k, mar && attr(mar, k) !== null ? Math.abs(twips(attr(mar, k))) : d]));
    side ??= m;
    const fresh = i === 0 || attr(kid(sect, 'type'), 'val') !== 'continuous';
    if (fresh) {
      current = `bagian${i}`;
      const top = headHeight ? Math.max(m.top, m.header + headHeight + 4) : m.top;
      const bottom = footHeight ? Math.max(m.bottom, m.footer + footHeight + 4) : m.bottom;
      rules.push(pageRule(size, false, [top, m.right, bottom, m.left], current));
    }
    const cols = kid(sect, 'cols');
    const columns = num(attr(cols, 'num'), 1) > 1 ? `column-count:${num(attr(cols, 'num'))};column-gap:${round(twips(attr(cols, 'space') ?? 720))}pt;` : '';
    return `<section style="page:${current};${fresh && i > 0 ? 'break-before:page;' : ''}${columns}">${html}</section>`;
  });
  if (notes.length) {
    warnings.add('Catatan kaki dikumpulkan di akhir dokumen oleh mesin bawaan.');
    const noteRenderer = renderer(mainRels);
    bodyHtml.push(`<section class="catatan" style="page:${current}">${[...notes].map((n, i) => `<div><sup>${i + 1}</sup> ${noteRenderer.blocks(n)}</div>`).join('')}</section>`);
  }
  // Chromium menaruh kedua templat dalam satu dokumen, jadi nama kelasnya harus berbeda.
  const strip = (part, where) =>
    part?.html
      ? `<style>#header,#footer{padding:0}.k-${where}{position:absolute;box-sizing:border-box;${where}:${round(side[where === 'top' ? 'header' : 'footer'])}pt;left:0;width:100%;padding:0 ${round(side.right)}pt 0 ${round(side.left)}pt;font:11pt Calibri,Arial,sans-serif}.k-${where} p{margin:0;white-space:pre-wrap;position:relative}.k-${where} table{border-collapse:collapse}</style><div class="k-${where}">${part.html}</div>`
      : '<span></span>';
  return {
    landscape: false,
    warnings: [...warnings],
    print: furniture && {
      header: strip(furniture.header, 'top'),
      footer: strip(furniture.footer, 'bottom'),
      ...(furniture.firstHeader ? { firstHeader: strip(furniture.firstHeader, 'top'), firstFooter: strip(furniture.firstFooter, 'bottom') } : {}),
    },
    html: htmlPage(
      titleOf(filePath),
      `${rules.join('\n')}
body { margin: 0; color: #000; font-family: Calibri, Arial, sans-serif; }
p, h1, h2, h3, h4, h5, h6 { margin: 0; font-weight: 400; white-space: pre-wrap; tab-size: 36pt; overflow-wrap: break-word; position: relative; }
h1, h2, h3, h4, h5, h6 { break-after: avoid; } p { orphans: 2; widows: 2; }
table { border-collapse: collapse; } tr { break-inside: avoid; }
.ganti { break-after: page; height: 0; } .kotak { box-sizing: border-box; border: .5pt solid #7f7f7f; padding: 4pt 7pt; text-indent: 0; }
.catatan { border-top: .5pt solid #000; margin-top: 14pt; font-size: 9pt; } .catatan p { display: inline; }
a { color: inherit; }`,
      bodyHtml.join('')
    ),
  };
}

// ============================================================================
// 9. PPTX
// ============================================================================
const SHAPE_POLYGON = {
  triangle: '50% 0,100% 100%,0 100%',
  rtTriangle: '0 0,100% 100%,0 100%',
  diamond: '50% 0,100% 50%,50% 100%,0 50%',
  parallelogram: '25% 0,100% 0,75% 100%,0 100%',
  trapezoid: '25% 0,75% 0,100% 100%,0 100%',
  pentagon: '50% 0,100% 38%,81% 100%,19% 100%,0 38%',
  hexagon: '25% 0,75% 0,100% 50%,75% 100%,25% 100%,0 50%',
  homePlate: '0 0,75% 0,100% 50%,75% 100%,0 100%',
  chevron: '0 0,75% 0,100% 50%,75% 100%,0 100%,25% 50%',
  rightArrow: '0 25%,70% 25%,70% 0,100% 50%,70% 100%,70% 75%,0 75%',
  leftArrow: '100% 25%,30% 25%,30% 0,0 50%,30% 100%,30% 75%,100% 75%',
  upArrow: '25% 100%,25% 30%,0 30%,50% 0,100% 30%,75% 30%,75% 100%',
  downArrow: '25% 0,25% 70%,0 70%,50% 100%,100% 70%,75% 70%,75% 0',
};
const ROUND_SHAPES = { roundRect: '12%', ellipse: '50%', flowChartTerminator: '50%', flowChartAlternateProcess: '10%', round2SameRect: '10% 10% 0 0' };
const PLAIN_SHAPES = new Set(['rect', 'flowChartProcess', 'snip1Rect', 'textNoShape']);
const MEDIUM_STYLE_2 = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}';

async function buildPptx(filePath) {
  const pkg = await openOoxml(filePath, 'PowerPoint');
  const { warnings } = pkg;
  const mainPart = Object.values(await pkg.rels('')).find((r) => r.type === 'officeDocument')?.target || 'ppt/presentation.xml';
  const presentation = await pkg.xml(mainPart);
  if (!kid(presentation, 'sldSz')) throw new ConvertError('File ini rusak atau bukan presentasi PowerPoint yang sebenarnya.');
  const mainRels = await pkg.rels(mainPart);
  const W = emu(attr(kid(presentation, 'sldSz'), 'cx'));
  const H = emu(attr(kid(presentation, 'sldSz'), 'cy'));
  const cache = new Map();
  /** Bagian beserta relasinya; master dan layout dipakai bersama oleh banyak slide. */
  const load = async (target) => {
    if (!target) return null;
    if (!cache.has(target)) {
      const rels = await pkg.rels(target);
      await pkg.loadImages(rels);
      cache.set(target, { xml: await pkg.xml(target), rels });
    }
    return cache.get(target);
  };
  const related = (part, type) => Object.values(part?.rels || {}).find((r) => r.type === type)?.target;

  const slides = [];
  let hiddenSlides = false;
  for (const ref of kids(kid(presentation, 'sldIdLst'), 'sldId')) {
    const slide = await load(mainRels[relAttr(ref, 'id')]?.target);
    if (!slide?.xml) {
      warnings.add('Ada slide yang rusak sehingga tidak ikut di PDF.');
      continue;
    }
    if (attr(slide.xml, 'show') === '0') hiddenSlides = true;
    const layout = await load(related(slide, 'slideLayout'));
    const master = await load(related(layout, 'slideMaster'));
    const theme = readTheme((await load(related(master, 'theme')))?.xml);
    slides.push(renderSlide(slide, layout, master, theme, slides.length + 1));
  }
  if (!slides.length) throw new ConvertError('Presentasi ini tidak punya slide.');
  if (hiddenSlides) warnings.add(OFFICE_WARNINGS.HIDDEN_SLIDES);

  function renderSlide(slide, layout, master, theme, number) {
    const clrMap = kid(master?.xml, 'clrMap');
    const override = kid(slide.xml, 'clrMapOvr', 'overrideClrMapping');
    const mapColor = (name) => theme.colors[attr(override, name) || attr(clrMap, name) || name] || theme.colors[{ bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' }[name]];

    /** Warna CSS dari elemen yang memuat srgbClr/schemeClr/…, atau null. */
    function color(holder, placeholder = null) {
      const c = kids(holder).find((k) => /Clr$/.test(k.localName));
      if (!c) return null;
      const val = attr(c, 'val');
      let hex = { srgbClr: val, sysClr: attr(c, 'lastClr') || SYSTEM_COLORS[val], prstClr: PRESET_COLORS[val] || '808080', schemeClr: val === 'phClr' ? placeholder : mapColor(val) }[c.localName];
      if (!hex || !/^[0-9a-f]{6}$/i.test(hex)) return null;
      const ratio = (name) => (kid(c, name) ? num(attr(kid(c, name), 'val')) / 100000 : null);
      hex = adjustColor(hex, { tint: ratio('tint'), shade: ratio('shade'), lumMod: ratio('lumMod') ?? 1, lumOff: ratio('lumOff') ?? 0 });
      const alpha = ratio('alpha');
      return alpha === null || alpha >= 1 ? `#${hex}` : `rgba(${toRgb(hex).join(',')},${round(alpha)})`;
    }
    /** background CSS dari spPr/bgPr; '' bila tanpa isian, null bila tidak disebut. */
    function fill(holder, rels, placeholder = null) {
      for (const f of kids(holder)) {
        if (f.localName === 'noFill') return '';
        if (f.localName === 'solidFill') return color(f, placeholder) || '';
        if (f.localName === 'gradFill') {
          const stops = kids(kid(f, 'gsLst'), 'gs').map((g) => [num(attr(g, 'pos')) / 1000, color(g, placeholder)]).filter(([, c]) => c).sort((a, b) => a[0] - b[0]);
          if (!stops.length) return '';
          const list = stops.map(([pos, c]) => `${c} ${round(pos)}%`).join(',');
          return kid(f, 'path') ? `radial-gradient(${list})` : `linear-gradient(${round(num(attr(kid(f, 'lin'), 'ang')) / 60000 + 90)}deg,${list})`;
        }
        if (f.localName === 'pattFill') return color(kid(f, 'bgClr')) || '';
        if (f.localName === 'blipFill') {
          const uri = pkg.image(rels, relAttr(kid(f, 'blip'), 'embed'));
          return uri ? `url(${uri}) center/100% 100% no-repeat` : '';
        }
      }
      return null;
    }
    const line = (ln, fallback = null) => {
      if (!ln && !fallback) return null;
      if (kid(ln, 'noFill')) return null;
      const c = color(kid(ln, 'solidFill')) || fallback;
      return c ? { color: c, width: ln && attr(ln, 'w') !== null ? emu(attr(ln, 'w')) : 0.75, dash: /dash/i.test(attr(kid(ln, 'prstDash'), 'val') || '') ? 'dashed' : /dot/i.test(attr(kid(ln, 'prstDash'), 'val') || '') ? 'dotted' : 'solid' } : null;
    };

    const phOf = (el) => {
      const ph = descendants(kids(el).find((c) => /^nv/.test(c.localName)), 'ph')[0];
      return ph ? { type: attr(ph, 'type') || 'body', idx: attr(ph, 'idx') } : null;
    };
    const shapesOf = (part) => kids(kid(part?.xml, 'cSld', 'spTree'));
    const family = (type) => (/title/i.test(type) ? 'title' : ['dt', 'ftr', 'sldNum'].includes(type) ? type : 'body');
    function ancestors(ph) {
      if (!ph) return [];
      const search = (part, test) => shapesOf(part).find((el) => {
        const other = phOf(el);
        return other && test(other);
      });
      const inLayout = search(layout, (o) => ph.idx !== null && o.idx === ph.idx) || search(layout, (o) => o.type === ph.type) || search(layout, (o) => family(o.type) === family(ph.type));
      const type = inLayout ? phOf(inLayout).type : ph.type;
      return [search(master, (o) => family(o.type) === family(type)), inLayout].filter(Boolean);
    }

    // --- teks ---
    const readRun = (rPr) => {
      if (!rPr) return {};
      const out = {};
      if (attr(rPr, 'sz')) out.size = num(attr(rPr, 'sz')) / 100;
      for (const [name, key] of [['b', 'bold'], ['i', 'italic']]) if (attr(rPr, name) !== null) out[key] = ['1', 'true'].includes(attr(rPr, name));
      if (attr(rPr, 'u') !== null) out.underline = attr(rPr, 'u') !== 'none';
      if (attr(rPr, 'strike') !== null) out.strike = attr(rPr, 'strike') !== 'noStrike';
      if (attr(rPr, 'cap') !== null) out.caps = attr(rPr, 'cap') === 'all';
      if (attr(rPr, 'baseline')) out.baseline = num(attr(rPr, 'baseline'));
      if (kid(rPr, 'solidFill') && color(kid(rPr, 'solidFill'))) out.color = color(kid(rPr, 'solidFill'));
      else if (kid(rPr, 'gradFill')) out.color = color(kid(rPr, 'gradFill', 'gsLst', 'gs')) || out.color;
      const face = attr(kid(rPr, 'latin'), 'typeface');
      if (face) out.font = face.startsWith('+mj') ? theme.major : face.startsWith('+mn') ? theme.minor : face;
      return out;
    };
    const spacing = (el) => (kid(el, 'spcPct') ? { pct: num(attr(kid(el, 'spcPct'), 'val')) / 100000 } : kid(el, 'spcPts') ? { pt: num(attr(kid(el, 'spcPts'), 'val')) / 100 } : undefined);
    const readPara = (pPr) => {
      if (!pPr) return {};
      const out = {};
      if (attr(pPr, 'algn')) out.align = attr(pPr, 'algn');
      if (attr(pPr, 'marL') !== null) out.left = emu(attr(pPr, 'marL'));
      if (attr(pPr, 'indent') !== null) out.indent = emu(attr(pPr, 'indent'));
      for (const [name, key] of [['lnSpc', 'line'], ['spcBef', 'before'], ['spcAft', 'after']]) if (kid(pPr, name)) out[key] = spacing(kid(pPr, name));
      if (kid(pPr, 'buNone')) out.bullet = null;
      if (kid(pPr, 'buChar')) out.bullet = { char: attr(kid(pPr, 'buChar'), 'char'), symbol: /symbol|wingdings/i.test(attr(kid(pPr, 'buFont'), 'typeface') || '') };
      if (kid(pPr, 'buAutoNum')) out.bullet = { auto: attr(kid(pPr, 'buAutoNum'), 'type') || 'arabicPeriod', start: num(attr(kid(pPr, 'buAutoNum'), 'startAt'), 1) };
      if (kid(pPr, 'buBlip')) out.bullet = { char: '•' };
      if (kid(pPr, 'buClr')) out.bulletColor = color(kid(pPr, 'buClr'));
      return out;
    };
    const autoNumber = (n, type) => {
      const text = ordinal(n, /^alphaLc/.test(type) ? 'lowerLetter' : /^alphaUc/.test(type) ? 'upperLetter' : /^romanLc/.test(type) ? 'lowerRoman' : /^romanUc/.test(type) ? 'upperRoman' : 'decimal');
      return /ParenBoth$/.test(type) ? `(${text})` : /ParenR$/.test(type) ? `${text})` : /Plain$/.test(type) ? text : `${text}.`;
    };
    const runCss = (r, scale) =>
      [r.font && fontFamily(r.font), `font-size:${round((r.size || 18) * scale * (r.baseline ? 0.66 : 1))}pt`, `font-weight:${r.bold ? 700 : 400}`, r.italic && 'font-style:italic', (r.underline || r.strike) && `text-decoration:${[r.underline && 'underline', r.strike && 'line-through'].filter(Boolean).join(' ')}`, r.color && `color:${r.color}`, r.caps && 'text-transform:uppercase', r.baseline && `vertical-align:${r.baseline > 0 ? 'super' : 'sub'};line-height:0`]
        .filter(Boolean)
        .join(';');

    /** `lists` = daftar gaya dari yang paling umum ke yang paling khusus. */
    function paragraphs(txBody, lists, rels, baseRun = {}) {
      const fit = kid(txBody, 'bodyPr', 'normAutofit');
      const scale = fit && attr(fit, 'fontScale') ? num(attr(fit, 'fontScale')) / 100000 : 1;
      const tighter = fit && attr(fit, 'lnSpcReduction') ? num(attr(fit, 'lnSpcReduction')) / 100000 : 0;
      const numbers = [];
      return kids(txBody, 'p')
        .map((p) => {
          const pPr = kid(p, 'pPr');
          const level = num(attr(pPr, 'lvl'));
          const defs = lists.flatMap((l) => [kid(l, 'defPPr'), kid(l, `lvl${level + 1}pPr`)]).filter(Boolean);
          const para = Object.assign({}, ...defs.map(readPara), readPara(pPr));
          const font = Object.assign({ size: 18, color: `#${mapColor('tx1') || '000000'}`, font: theme.minor }, ...defs.map((d) => readRun(kid(d, 'defRPr'))), baseRun);
          let html = '';
          let biggest = 0;
          let first = null;
          for (const r of kids(p)) {
            if (r.localName === 'br') html += '<br />';
            if (r.localName !== 'r' && r.localName !== 'fld') continue;
            const props = { ...font, ...readRun(kid(r, 'rPr')) };
            first ??= props;
            biggest = Math.max(biggest, props.size);
            const text = r.localName === 'fld' && attr(r, 'type') === 'slidenum' ? String(number) : kid(r, 't')?.textContent || '';
            const link = rels[relAttr(kid(r, 'rPr', 'hlinkClick'), 'id')];
            if (link) props.color = `#${mapColor('hlink') || '0563C1'}`;
            const piece = `<span style="${escapeHtml(runCss({ ...props, underline: props.underline || Boolean(link) }, scale))}">${escapeHtml(text)}</span>`;
            html += link?.external && /^(https?|mailto):/i.test(link.target) ? `<a href="${escapeHtml(link.target)}">${piece}</a>` : piece;
          }
          const size = biggest || readRun(kid(p, 'endParaRPr')).size || font.size;
          const gap = (s) => (s?.pt !== undefined ? s.pt : s?.pct !== undefined ? s.pct * size * 1.2 : 0) * scale;
          if (html && para.bullet?.auto) numbers[level] = (numbers[level] ?? para.bullet.start - 1) + 1;
          if (html) numbers.length = para.bullet?.auto ? level + 1 : Math.min(numbers.length, level);
          let mark = '';
          if (html && para.bullet) {
            const sign = para.bullet.auto ? autoNumber(numbers[level], para.bullet.auto) : para.bullet.symbol ? SYMBOL_BULLETS[String.fromCharCode(0xf000 + (para.bullet.char.charCodeAt(0) & 0xff))] || '•' : para.bullet.char;
            mark = `<span style="display:inline-block;text-indent:0;min-width:${round(Math.max(0, -(para.indent || 0)))}pt;${escapeHtml(runCss({ ...first, underline: false, color: para.bulletColor || first.color }, scale))}">${escapeHtml(sign)}</span>`;
          }
          const lineHeight = para.line?.pt ? `${round(para.line.pt)}pt` : round(((para.line?.pct ?? 1) - tighter) * 1.2);
          const css = [`margin:${round(gap(para.before))}pt 0 ${round(gap(para.after))}pt ${round(para.left || 0)}pt`, para.indent && `text-indent:${round(para.indent)}pt`, `line-height:${lineHeight}`, `font-size:${round(size * scale)}pt`, { ctr: 'text-align:center', r: 'text-align:right', just: 'text-align:justify' }[para.align]].filter(Boolean).join(';');
          return `<p style="${css}">${mark}${html || '&#8203;'}</p>`;
        })
        .join('');
    }

    // --- bentuk ---
    const boxOf = (xfrm) => xfrm && kid(xfrm, 'off') && { x: emu(attr(kid(xfrm, 'off'), 'x')), y: emu(attr(kid(xfrm, 'off'), 'y')), w: emu(attr(kid(xfrm, 'ext'), 'cx')), h: emu(attr(kid(xfrm, 'ext'), 'cy')), rot: num(attr(xfrm, 'rot')) / 60000, flipH: attr(xfrm, 'flipH') === '1', flipV: attr(xfrm, 'flipV') === '1' };
    const place = (b) => `left:${round(b.x)}pt;top:${round(b.y)}pt;width:${round(b.w)}pt;height:${round(b.h)}pt;`;
    const turn = (b, flips = true) => {
      const parts = [b.rot && `rotate(${round(b.rot)}deg)`, flips && b.flipH && 'scaleX(-1)', flips && b.flipV && 'scaleY(-1)'].filter(Boolean);
      return parts.length ? `transform:${parts.join(' ')};` : '';
    };
    const apply = (b, t) => (t ? { ...b, x: t.x + (b.x - t.cx) * t.sx, y: t.y + (b.y - t.cy) * t.sy, w: b.w * t.sx, h: b.h * t.sy } : b);

    function customPath(geometry, b, background, stroke) {
      const svg = kids(kid(geometry, 'pathLst'), 'path').map((p) => {
        const w = num(attr(p, 'w')) || b.w * 12700;
        const h = num(attr(p, 'h')) || b.h * 12700;
        const d = kids(p)
          .map((c) => {
            const pts = kids(c, 'pt').map((q) => `${round((num(attr(q, 'x')) / w) * b.w)} ${round((num(attr(q, 'y')) / h) * b.h)}`).join(' ');
            if (c.localName === 'arcTo') warnings.add('Sebagian bentuk bebas (freeform) digambar mendekati aslinya oleh mesin bawaan.');
            return { moveTo: `M${pts}`, lnTo: `L${pts}`, cubicBezTo: `C${pts}`, quadBezTo: `Q${pts}`, close: 'Z' }[c.localName] || '';
          })
          .join('');
        const solid = /^(#|rgba)/.test(background || '') ? background : background ? /#[0-9a-f]{6}/i.exec(background)?.[0] || 'none' : 'none';
        return `<path d="${d}" fill="${attr(p, 'fill') === 'none' ? 'none' : solid}" stroke="${stroke?.color || 'none'}" stroke-width="${stroke?.width || 0}pt" />`;
      });
      return `<svg style="${place(b)}${turn(b)}overflow:visible" viewBox="0 0 ${round(b.w)} ${round(b.h)}">${svg.join('')}</svg>`;
    }

    function shape(el, part, transform) {
      const spPr = kid(el, 'spPr');
      const ph = part === slide ? phOf(el) : null;
      const parents = ancestors(ph);
      const all = [...parents, el];
      const raw = all.map((s) => boxOf(kid(s, 'spPr', 'xfrm'))).filter(Boolean).pop();
      if (!raw) return '';
      const b = apply(raw, transform);
      const style = kid(el, 'style');
      const ref = (name) => (style && num(attr(kid(style, name), 'idx')) > 0 ? color(kid(style, name)) : null);
      const background = all.map((s) => fill(kid(s, 'spPr'), s === el ? part.rels : {})).filter((f) => f !== null).pop() ?? ref('fillRef') ?? '';
      const stroke = line(kid(spPr, 'ln') || parents.map((s) => kid(s, 'spPr', 'ln')).filter(Boolean).pop(), ref('lnRef'));
      const geometry = attr(kid(spPr, 'prstGeom'), 'prst') || (kid(spPr, 'custGeom') ? 'custom' : 'rect');
      let out = '';
      if (el.localName === 'cxnSp' || /^(line|straightConnector|bentConnector|curvedConnector)/.test(geometry)) {
        if (!stroke) return '';
        if (/^(bent|curved)/.test(geometry)) warnings.add('Garis penghubung berbelok digambar lurus oleh mesin bawaan.');
        return `<svg style="${place({ ...b, w: Math.max(b.w, 0.1), h: Math.max(b.h, 0.1) })}${turn(b)}overflow:visible"><line x1="0" y1="0" x2="${round(b.w)}pt" y2="${round(b.h)}pt" stroke="${stroke.color}" stroke-width="${stroke.width}pt"${stroke.dash === 'solid' ? '' : ' stroke-dasharray="4 3"'} /></svg>`;
      }
      if (geometry === 'custom') out += customPath(kid(spPr, 'custGeom'), b, background, stroke);
      else if (background || stroke) {
        const polygon = SHAPE_POLYGON[geometry];
        if (!polygon && !ROUND_SHAPES[geometry] && !PLAIN_SHAPES.has(geometry)) warnings.add('Sebagian bentuk (shape) di presentasi ini digambar sebagai kotak oleh mesin bawaan.');
        const radius = geometry === 'roundRect' ? `${round(Math.min(b.w, b.h) * (num(/(\d+)/.exec(attr(kid(spPr, 'prstGeom', 'avLst', 'gd'), 'fmla') || '')?.[1], 16667) / 100000))}pt` : ROUND_SHAPES[geometry];
        if (polygon) {
          const points = polygon.split(',').map((pt) => pt.split(' ').map((v, i) => round((num(v) / 100) * (i ? b.h : b.w))).join(',')).join(' ');
          const solid = /^(#|rgba)/.test(background) ? background : /#[0-9a-f]{6}/i.exec(background)?.[0] || 'none';
          out += `<svg style="${place(b)}${turn(b)}overflow:visible" viewBox="0 0 ${round(b.w)} ${round(b.h)}"><polygon points="${points}" fill="${solid}"${stroke ? ` stroke="${stroke.color}" stroke-width="${stroke.width}"` : ''} /></svg>`;
        } else out += `<div style="${place(b)}${turn(b)}${background ? `background:${background};` : ''}${stroke ? `border:${round(stroke.width)}pt ${stroke.dash} ${stroke.color};` : ''}${radius ? `border-radius:${radius};` : ''}"></div>`;
      }
      const txBody = kid(el, 'txBody');
      if (txBody && descendants(txBody, 't').some((t) => t.textContent)) {
        const pick = (name) => all.map((s) => attr(kid(s, 'txBody', 'bodyPr'), name)).filter((v) => v !== null).pop() ?? null;
        const inset = (name, fallback) => (pick(name) === null ? fallback : emu(pick(name)));
        const txStyles = kid(master?.xml, 'txStyles');
        const kind = ph && family(parents.length ? phOf(parents.at(-1)).type : ph.type);
        const styleList = kind === 'title' ? kid(txStyles, 'titleStyle') : kind === 'body' ? kid(txStyles, 'bodyStyle') : null;
        const lists = [kid(presentation, 'defaultTextStyle'), styleList, ...all.map((s) => kid(s, 'txBody', 'lstStyle'))].filter(Boolean);
        const fontColor = color(kid(style, 'fontRef'));
        const vert = pick('vert');
        const css = [place(b), turn(b, false), `padding:${round(inset('tIns', 3.6))}pt ${round(inset('rIns', 7.2))}pt ${round(inset('bIns', 3.6))}pt ${round(inset('lIns', 7.2))}pt;`, `justify-content:${{ ctr: 'center', b: 'flex-end' }[pick('anchor')] || 'flex-start'};`, pick('wrap') === 'none' && 'white-space:pre;', vert && vert !== 'horz' && `writing-mode:${vert === 'vert270' ? 'sideways-lr' : 'vertical-rl'};`];
        out += `<div class="teks" style="${css.filter(Boolean).join('')}">${paragraphs(txBody, lists, part.rels, fontColor ? { color: fontColor } : {})}</div>`;
      }
      return out;
    }

    function picture(el, part, transform) {
      const raw = boxOf(kid(el, 'spPr', 'xfrm')) || ancestors(phOf(el)).map((s) => boxOf(kid(s, 'spPr', 'xfrm'))).filter(Boolean).pop();
      if (!raw) return '';
      const b = apply(raw, transform);
      const blipFill = kid(el, 'blipFill');
      const uri = pkg.image(part.rels, relAttr(kid(blipFill, 'blip'), 'embed'));
      const ln = line(kid(el, 'spPr', 'ln'));
      const radius = ROUND_SHAPES[attr(kid(el, 'spPr', 'prstGeom'), 'prst')];
      const frame = `position:absolute;${place(b)}${turn(b)}${ln ? `outline:${ln.width}pt solid ${ln.color};` : ''}${radius ? `border-radius:${radius};` : ''}`;
      return uri ? pictureHtml(uri, b.w, b.h, kid(blipFill, 'srcRect'), frame) : `<div style="${frame}border:.5pt dashed #999"></div>`;
    }

    function tableFrame(tbl, b, part) {
      const grid = kids(kid(tbl, 'tblGrid'), 'gridCol').map((g) => emu(attr(g, 'w')));
      const tblPr = kid(tbl, 'tblPr');
      const medium = (kid(tblPr, 'tableStyleId')?.textContent || '').toUpperCase() === MEDIUM_STYLE_2;
      const accent = `#${mapColor('accent1') || '4472C4'}`;
      const on = (name) => attr(tblPr, name) === '1';
      const rows = kids(tbl, 'tr').map((tr, r) => {
        const head = r === 0 && on('firstRow');
        const cells = kids(tr, 'tc').map((tc) => {
          if (attr(tc, 'hMerge') === '1' || attr(tc, 'vMerge') === '1') return '';
          const tcPr = kid(tc, 'tcPr');
          const band = (r - (on('firstRow') ? 1 : 0)) % 2 === 0 && on('bandRow');
          const background = fill(tcPr, part.rels) ?? (medium ? (head ? accent : `#${adjustColor(accent.slice(1), { tint: band ? 0.4 : 0.2 })}`) : '');
          const borders = [['lnT', 'top'], ['lnL', 'left'], ['lnB', 'bottom'], ['lnR', 'right']].map(([name, side]) => {
            const l = kid(tcPr, name) ? line(kid(tcPr, name)) : medium ? { width: 1, color: '#fff', dash: 'solid' } : { width: 0.5, color: '#7f7f7f', dash: 'solid' };
            return l ? `border-${side}:${round(l.width)}pt ${l.dash} ${l.color};` : '';
          });
          const pad = (name, fallback) => round(attr(tcPr, name) === null ? fallback : emu(attr(tcPr, name)));
          const run = head && medium ? { bold: true, color: '#ffffff' } : {};
          return `<td colspan="${num(attr(tc, 'gridSpan'), 1)}" rowspan="${num(attr(tc, 'rowSpan'), 1)}" style="${background ? `background:${background};` : ''}${borders.join('')}vertical-align:${{ ctr: 'middle', b: 'bottom' }[attr(tcPr, 'anchor')] || 'top'};padding:${pad('marT', 3.6)}pt ${pad('marR', 7.2)}pt ${pad('marB', 3.6)}pt ${pad('marL', 7.2)}pt">${paragraphs(kid(tc, 'txBody'), [kid(presentation, 'defaultTextStyle')].filter(Boolean), part.rels, run)}</td>`;
        });
        return `<tr style="height:${round(emu(attr(tr, 'h')))}pt">${cells.join('')}</tr>`;
      });
      return `<table style="position:absolute;left:${round(b.x)}pt;top:${round(b.y)}pt;width:${round(grid.reduce((a, c) => a + c, 0))}pt"><colgroup>${grid.map((w) => `<col style="width:${round(w)}pt" />`).join('')}</colgroup>${rows.join('')}</table>`;
    }

    function tree(elements, part, transform = null) {
      return elements
        .map((el) => {
          if (part !== slide && phOf(el)) return ''; // placeholder milik master/layout hanya menjadi acuan
          switch (el.localName) {
            case 'sp':
            case 'cxnSp':
              return shape(el, part, transform);
            case 'pic':
              return picture(el, part, transform);
            case 'grpSp': {
              const xfrm = kid(el, 'grpSpPr', 'xfrm');
              const own = boxOf(xfrm);
              if (!own) return tree(kids(el), part, transform);
              const b = apply(own, transform);
              const ch = { x: emu(attr(kid(xfrm, 'chOff'), 'x')), y: emu(attr(kid(xfrm, 'chOff'), 'y')), w: emu(attr(kid(xfrm, 'chExt'), 'cx')) || own.w, h: emu(attr(kid(xfrm, 'chExt'), 'cy')) || own.h };
              const inner = tree(kids(el), part, { x: 0, y: 0, cx: ch.x, cy: ch.y, sx: b.w / (ch.w || 1), sy: b.h / (ch.h || 1) });
              return `<div style="${place(b)}${turn(b)}">${inner}</div>`;
            }
            case 'graphicFrame': {
              const raw = boxOf(kid(el, 'xfrm'));
              const tbl = kid(el, 'graphic', 'graphicData', 'tbl');
              if (tbl && raw) return tableFrame(tbl, apply(raw, transform), part);
              warnings.add(`Grafik, diagram, atau objek tertanam di slide ${number} tidak bisa digambar oleh mesin bawaan, jadi tidak ada di PDF.`);
              return '';
            }
            case 'AlternateContent':
              return tree(kids(kid(el, 'Choice') || kid(el, 'Fallback')), part, transform);
            default:
              return '';
          }
        })
        .join('');
    }

    let background = '';
    for (const part of [slide, layout, master]) {
      const bg = kid(part?.xml, 'cSld', 'bg');
      if (!bg) continue;
      const ref = kid(bg, 'bgRef');
      if (ref) {
        const base = color(ref);
        const themed = theme.fills[num(attr(ref, 'idx')) - 1001];
        background = (themed && themed.localName !== 'blipFill' && fill({ firstChild: themed, nodeType: 1 }, {}, base?.slice(1))) || base || '';
      } else background = fill(kid(bg, 'bgPr'), part.rels) || '';
      break;
    }
    const showMaster = attr(slide.xml, 'showMasterSp') !== '0';
    const content = [showMaster && attr(layout?.xml, 'showMasterSp') !== '0' && tree(shapesOf(master), master), showMaster && tree(shapesOf(layout), layout), tree(shapesOf(slide), slide)].filter(Boolean).join('');
    return `<div class="slide" style="${background ? `background:${background}` : ''}">${content}</div>`;
  }

  return {
    landscape: W > H,
    warnings: [...warnings],
    expectedPages: slides.length,
    html: htmlPage(
      titleOf(filePath),
      `@page { size: ${round(W)}pt ${round(H)}pt; margin: 0; }
body { margin: 0; font-family: Calibri, Arial, sans-serif; }
.slide { position: relative; width: ${round(W)}pt; height: ${round(H - 0.2)}pt; overflow: hidden; break-inside: avoid; }
.slide + .slide { break-before: page; }
.slide div, .slide svg { position: absolute; box-sizing: border-box; }
.slide .teks { display: flex; flex-direction: column; } .teks p:first-child { margin-top: 0 !important; } .teks p, td p { margin: 0; white-space: pre-wrap; overflow-wrap: break-word; }
table { border-collapse: collapse; table-layout: fixed; }`,
      slides.join('\n')
    ),
  };
}

// ============================================================================
// 10. CETAK LEWAT JENDELA TERSEMBUNYI
// ============================================================================
/** Susun dokumen menjadi { html, landscape, warnings, print? }. `page` hanya dipakai format tanpa halaman sendiri. */
async function buildHtml(filePath, options = {}) {
  const ext = extensionOf(filePath);
  const page = { size: PAPER[options.paper || 'a4'].size, landscape: options.orientation === 'landscape' };
  switch (ext) {
    case 'docx':
      return buildDocx(filePath);
    case 'xlsx':
      return buildXlsx(filePath, options, options.locale);
    case 'pptx':
      return buildPptx(filePath);
    case 'csv':
      return buildCsv(filePath, page, options);
    case 'md':
      return buildMarkdown(filePath, page);
    case 'html':
    case 'htm':
      return { html: null }; // dicetak apa adanya
    default:
      return buildText(filePath, page);
  }
}

/** HTML yang akan dicetak, tanpa mencetaknya; untuk pengujian. → { html, landscape } */
async function buildHtmlFromOfficeFile(filePath) {
  if (!isFile(filePath)) throw new Error('File sumber tidak ditemukan.');
  const built = await buildHtml(filePath);
  return { landscape: Boolean(built.landscape), html: built.html ?? decodeText(fs.readFileSync(filePath)) };
}

const PRINT_PARTITION = 'cetak-dokumen';
const guards = new Map(); // webContents.id → { home, page, folder, blocked, foreign, frames, missing }
const guardedSessions = new WeakSet();

/** Jalur Windows sebuah alamat file:. Tidak memakai fileURLToPath(): alamat dengan "..%5c" ditolaknya, padahal tetap harus diberitahukan. */
function diskPath(url) {
  const { pathname, hostname } = new URL(url);
  return path.resolve((hostname ? `//${hostname}` : '') + decodeURIComponent(pathname).replace(/^\/(?=[a-z]:)/i, ''));
}

/**
 * Pintasan di jalur ini (symlink, junction) berujung di server lain? Memeriksa filenya langsung sudah berarti mengikutinya,
 * jadi pintasannya dibaca satu per satu tanpa diikuti.
 */
function leadsAway(file, home, hops = 0) {
  if (isAway(file, home) || hops > 40) return true;
  const { root } = path.parse(file);
  const parts = file.slice(root.length).split(path.sep).filter(Boolean);
  for (let i = 0, at = root; i < parts.length; i++) {
    const folder = at;
    at = path.join(at, parts[i]);
    let link;
    try {
      if (!fs.lstatSync(at).isSymbolicLink()) continue;
      link = fs.readlinkSync(at);
    } catch {
      continue; // tidak ada, atau bukan pintasan yang bisa dibaca
    }
    return leadsAway(path.resolve(folder, link, ...parts.slice(i + 1)), home, hops + 1);
  }
  return false;
}

/**
 * Alamat ini tetap di komputer ini, atau di server tempat dokumennya sendiri berada? Diputuskan sebelum pemeriksaan disk apa pun:
 * Windows mengirim nama pengguna dan sandi teracaknya ke server mana pun yang alamat filenya diperiksa.
 */
function staysHome(address, home = '') {
  let url;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol !== 'file:') return ['data:', 'blob:', 'about:'].includes(url.protocol);
  if (isAway(url.href, home)) return false;
  try {
    return !leadsAway(diskPath(url), home);
  } catch {
    return true; // tanda persennya rusak: tidak menunjuk file mana pun, jadi juga tidak diperiksa di disk
  }
}

/** Letak `file` di dalam `folder`, sesudah pintasan folder diurai. null bila di luar folder itu. */
function placeInside(folder, file) {
  const real = (p) => fs.realpathSync.native(p);
  let place;
  try {
    place = path.relative(real(folder), real(file));
  } catch (err) {
    if (err.code !== 'ENOENT') return null;
    place = path.relative(folder, file);
  }
  return !place || place.split(path.sep)[0] === '..' || path.isAbsolute(place) ? null : place;
}

/**
 * Halaman web dari orang lain tidak boleh menarik file pribadi ke dalam PDF. Gambar, gaya, dan huruf hanya dimuat dari
 * foldernya sendiri ke bawah; bingkai hanya dari folder "<nama>_files" yang tersimpan bersama halamannya, kecuali bila
 * isinya gambar: <object data="denah.svg"> tidak memperlihatkan lebih dari <img src="denah.svg">.
 */
const PICTURE_FILE = /\.(?:svg|png|jpe?g|jfif|gif|webp|avif|bmp|ico)$/i;
function belongsToPage(url, type, { page, folder }) {
  let file;
  try {
    file = fileURLToPath(url);
  } catch {
    return false;
  }
  if (type === 'mainFrame') return path.relative(page, file) === '';
  const place = placeInside(folder, file);
  if (!place || !['subFrame', 'object'].includes(type) || PICTURE_FILE.test(file)) return Boolean(place);
  const stem = path.basename(page, path.extname(page)).toLowerCase();
  return [`${stem}_files`, `${stem}.files`].includes(place.split(path.sep)[0].toLowerCase());
}

/** Sebab sebuah file tidak masuk ke PDF, untuk pemberitahuannya. Alamat situs ("/assets/gaya.css") yang tidak ada filenya di sini bukan file pengguna. */
function noteAbsent(url, type, guard, refused) {
  let file;
  try {
    file = diskPath(url);
  } catch {
    return;
  }
  if (!isFile(file)) guard.missing ||= ['image', 'stylesheet'].includes(type);
  else if (refused) guard[placeInside(guard.folder, file) ? 'frames' : 'foreign'] = true;
}

/** Dokumen boleh memuat file dari komputer ini saja, dan halaman web hanya miliknya sendiri; semua alamat jaringan diblokir. */
function guardSession(session) {
  if (!session || guardedSessions.has(session)) return;
  guardedSessions.add(session);
  session.webRequest.onBeforeRequest(({ url, resourceType, webContentsId }, callback) => {
    const guard = guards.get(webContentsId);
    let refused = !staysHome(url, guard?.home);
    if (refused) {
      if (guard) guard.blocked = true;
    } else if (guard?.folder && /^file:/i.test(url)) {
      refused = !belongsToPage(url, resourceType, guard);
      noteAbsent(url, resourceType, guard, refused);
    }
    callback({ cancel: refused });
  });
  // Yang tidak lewat permintaan jaringan: alamat program lain (<iframe src="search-ms:…">) dan bingkai yang berisi file unduhan.
  session.setPermissionRequestHandler?.((_contents, _permission, answer) => answer(false));
  session.on?.('will-download', (event) => event.preventDefault());
}

function withLimit(promise, ms, signal, message) {
  return new Promise((resolve, reject) => {
    const relax = core.awakeTimeout(() => settle(reject, new ConvertError(message)), ms);
    const onAbort = () => settle(reject, cancelledError());
    const settle = (fn, value) => {
      relax();
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => settle(resolve, v), (e) => settle(reject, e));
    if (signal?.aborted) onAbort();
  });
}

/** Halaman pertama dari `first`, sisanya dari `rest`: dipakai bila halaman pertama punya kop sendiri. */
async function joinFirstPage(first, rest) {
  const mupdf = await core.getMuPDF();
  const a = mupdf.Document.openDocument(first, 'application/pdf').asPDF();
  const b = mupdf.Document.openDocument(rest, 'application/pdf').asPDF();
  try {
    if (a.countPages() <= 1) return first;
    a.rearrangePages([0]);
    b.rearrangePages(Array.from({ length: b.countPages() - 1 }, (_, i) => i + 1));
    core.appendDocument(a, b);
    return Buffer.from(core.serializePdf(a, { allowIncremental: false }).bytes);
  } finally {
    core.destroyQuietly(a, b);
  }
}

async function convertWithBuiltin(task, run) {
  const { workDir, signal, options, ctx } = run;
  const ext = extensionOf(task.filePath);
  const { BrowserWindow } = ctx;
  if (!BrowserWindow) throw new ConvertError('Mesin bawaan hanya bisa dipakai di dalam aplikasi.');
  // Halaman web dibuka langsung dari foldernya supaya gambar dan gaya relatifnya ikut termuat; selebihnya disusun menjadi HTML dulu.
  const isWebPage = ['html', 'htm'].includes(ext);
  const source = path.resolve(task.filePath);
  const target = isWebPage ? source : path.join(workDir, `cetak-${task.index}.html`);
  const built = isWebPage ? {} : await inWorker('buildOfficeHtml', { filePath: source, options: { ...options, locale: systemLocale() }, htmlPath: target }, run);
  const win = new BrowserWindow({
    width: 960,
    height: 1200,
    show: false,
    webPreferences: {
      partition: PRINT_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      javascript: false,
      webviewTag: false,
      spellcheck: false,
      // <link rel="dns-prefetch"> mencari nama situs ke jaringan tanpa melewati guardSession.
      additionalArguments: ['--blink-settings=dnsPrefetchingEnabled=false'],
    },
  });
  const guard = { home: serverOf(pathToFileURL(target).href) || homeOf(target), page: target, folder: isWebPage && path.dirname(target), blocked: false, foreign: false, frames: false, missing: false };
  const contentsId = win.webContents.id;
  guards.set(contentsId, guard);
  try {
    guardSession(win.webContents.session);
    win.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }));
    // Pengalihan otomatis di halaman web akan mengganti isi yang sedang dicetak.
    win.webContents.on?.('will-navigate', (event, url) => {
      event.preventDefault();
      if (guard.folder && /^file:/i.test(url) && staysHome(url, guard.home)) noteAbsent(url, 'mainFrame', guard, !belongsToPage(url, 'mainFrame', guard));
    });
    // loadFile() tidak menyandikan "%", jadi "Diskon 50%.html" tidak akan terbuka.
    await withLimit(win.loadURL(pathToFileURL(target).href), 90_000, signal, 'Dokumen ini terlalu lama dimuat, jadi prosesnya dihentikan.');
    const own = !isWebPage || (!options.paper && !options.orientation);
    const [w, h] = PAPER[options.paper || 'a4'].size;
    const print = (furniture) =>
      withLimit(
        win.webContents.printToPDF({
          printBackground: true,
          preferCSSPageSize: own,
          pageSize: { width: w / 72, height: h / 72 },
          landscape: options.orientation === 'landscape',
          margins: { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 },
          generateTaggedPDF: true,
          generateDocumentOutline: true,
          ...(furniture ? { displayHeaderFooter: true, headerTemplate: furniture.header, footerTemplate: furniture.footer } : {}),
        }),
        300_000,
        signal,
        'Dokumen ini terlalu lama dicetak, jadi prosesnya dihentikan.'
      );
    const p = built.print;
    let bytes = Buffer.from(await print(p || null));
    if (p && 'firstHeader' in p) bytes = await joinFirstPage(Buffer.from(await print({ header: p.firstHeader, footer: p.firstFooter })), bytes);
    task.bytes = bytes;
    task.warnings = [...(BUILTIN_WARNING[ext] ? [BUILTIN_WARNING[ext]] : []), ...(built.warnings || [])];
    if (guard.blocked) task.warnings.push('Gambar atau gaya yang diambil dari internet atau server lain tidak dimuat, karena aplikasi ini bekerja tanpa jaringan.');
    if (guard.foreign) task.warnings.push('Halaman ini mengambil file lain di komputer Anda, dan bagian itu tidak dimasukkan ke PDF. Gambar dan gaya hanya dimuat dari folder halaman itu sendiri.');
    if (guard.frames) task.warnings.push('Halaman ini menampilkan file lain di dalam bingkai, dan isi bingkainya tidak dimasukkan ke PDF demi keamanan. Ubah file di dalam bingkai itu secara terpisah.');
    if (guard.missing) task.warnings.push('Sebagian gambar atau gaya halaman ini tidak ditemukan di komputer, jadi tidak ada di PDF.');
  } finally {
    guards.delete(contentsId);
    if (!win.isDestroyed()) win.destroy();
  }
}

// ============================================================================
// 11. API
// ============================================================================
function normalizeOptions({ pageSize = 'auto', orientation = 'auto', engine = 'auto' } = {}) {
  const paper = String(pageSize || 'auto').toLowerCase();
  const turn = String(orientation || 'auto').toLowerCase();
  const which = String(engine || 'auto').toLowerCase();
  if (paper !== 'auto' && !PAPER[paper]) throw new ConvertError(`Ukuran kertas "${pageSize}" tidak dikenal.`);
  if (!['auto', 'portrait', 'landscape'].includes(turn)) throw new ConvertError(`Arah halaman "${orientation}" tidak dikenal.`);
  if (!['auto', 'office', 'libreoffice', 'builtin'].includes(which)) throw new ConvertError(`Mesin konversi "${engine}" tidak dikenal.`);
  return { paper: paper === 'auto' ? null : paper, orientation: turn === 'auto' ? null : turn, engine: which };
}

/** Urutan mesin untuk satu file. */
function enginesFor(ext, wanted, found) {
  const office = Boolean(found[(PROGRAM_OF[ext] || '').toLowerCase()]);
  const libre = Boolean(found.libreoffice);
  if (WEB_FORMATS.has(ext)) {
    if (wanted !== 'libreoffice') return ['builtin'];
  } else if (wanted === 'auto') {
    const list = [office && 'office', libre && 'libreoffice', BUILTIN_FORMATS.has(ext) && 'builtin'].filter(Boolean);
    if (!list.length) throw new ConvertError(`File .${ext} hanya bisa diubah bila Microsoft ${PROGRAM_OF[ext]} atau LibreOffice terpasang di komputer ini.`);
    return list;
  } else if (wanted === 'office') {
    if (!office) throw new ConvertError(`Microsoft ${PROGRAM_OF[ext]} tidak terpasang di komputer ini.`);
    return ['office'];
  } else if (wanted === 'builtin') {
    if (!BUILTIN_FORMATS.has(ext)) throw new ConvertError(`Mesin bawaan tidak bisa membaca file .${ext}. Pakai Microsoft Office atau LibreOffice.`);
    return ['builtin'];
  }
  if (!libre) throw new ConvertError('LibreOffice tidak terpasang di komputer ini.');
  if (!LIBRE_FORMATS.has(ext)) throw new ConvertError(`LibreOffice tidak bisa membaca file .${ext}.`);
  return ['libreoffice'];
}

const ENGINE_LABEL = { office: 'Microsoft Office', libreoffice: 'LibreOffice', builtin: 'mesin bawaan' };

/** Simpan hasil satu file setelah dipastikan benar-benar PDF yang punya halaman. */
async function saveTask(task) {
  const mupdf = await core.getMuPDF();
  let doc = null;
  let pageCount = 0;
  try {
    doc = mupdf.Document.openDocument(task.bytes, 'application/pdf');
    pageCount = doc.countPages();
  } catch {
    // diperiksa lewat pageCount di bawah
  } finally {
    core.destroyQuietly(doc);
  }
  if (!pageCount) throw new ConvertError('PDF yang dihasilkan kosong atau rusak, jadi tidak disimpan.');
  let target;
  try {
    target = core.resolveSavePath(task.outputPath, core.siblingPath(task.filePath, '', '.pdf'));
    core.writeFileAtomically(target, task.bytes);
  } catch (err) {
    if (err?.keptPath) throw err; // pesannya menyebut letak hasil yang selamat
    if (err?.code) core.reportError('office-to-pdf-engine', err, task);
    throw new ConvertError(err?.code ? 'PDF tidak bisa disimpan di lokasi itu. Pilih folder lain.' : err.message);
  }
  const outputSize = task.bytes.length;
  task.bytes = null;
  const warnings = unique(task.warnings || []);
  return { ok: true, outputPath: target, outputFileName: path.basename(target), outputSize, pageCount, engineUsed: task.engineUsed, ...(warnings.length ? { warnings } : {}) };
}

async function convertItems(items, options, onProgress, ctx) {
  const signal = ctx.signal || null;
  const found = ctx.engines || (await locateEngines());
  const results = new Array(items.length).fill(null);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-office-'));
  let finished = 0;
  /** `how` kosong: dokumennya baru diperiksa. */
  const report = (task, how) =>
    onProgress?.({ stage: 'convert', current: finished, total: items.length, message: how ? `Mengubah ${path.basename(task.filePath)} dengan ${how}` : `Memeriksa ${path.basename(task.filePath)}` });
  const run = { workDir, signal, options, ctx, report };

  const settle = (task, outcome) => {
    results[task.index] = { filePath: task.filePath, ...outcome };
    finished++;
  };
  const fail = (task, err) => {
    const known = err instanceof ConvertError || err instanceof core.PdfOpenError;
    if (!known) core.reportError('office-to-pdf-engine', err, task);
    if (known) settle(task, core.failure(err, ''));
    // `detail` hanya untuk catatan teknis; pesan Node/Chromium tidak ditampilkan ke pengguna.
    else settle(task, { ok: false, error: `File .${extensionOf(task.filePath)} ini tidak bisa diubah menjadi PDF. Filenya mungkin rusak.`, detail: String(err?.message || err) });
  };
  /** Mesin `engine` sudah dicoba: simpan hasilnya, atau catat kegagalan dan lanjut ke mesin berikutnya. */
  const conclude = async (task, engine) => {
    if (task.bytes) {
      task.engineUsed = engine;
      if (engine !== 'builtin') task.warnings = [...(task.warnings || []), ...task.source.warnings]; // mesin bawaan tidak memuat tautan apa pun
      if (task.firstFailure) task.warnings = [`${ENGINE_LABEL[task.firstEngine]} gagal (${task.firstFailure.message}) Dipakai ${ENGINE_LABEL[engine]} sebagai gantinya.`, ...(task.warnings || [])];
      if (options.engine === 'office' && engine === 'builtin') task.warnings = [...(task.warnings || []), `File .${extensionOf(task.filePath)} diubah dengan mesin bawaan karena hasilnya lebih setia daripada lewat Microsoft Office.`];
      try {
        settle(task, await saveTask(task));
      } catch (err) {
        fail(task, err);
      }
      return;
    }
    const failure = task.failure;
    task.failure = null;
    task.engines.shift();
    task.firstFailure ??= failure;
    task.firstEngine ??= engine;
    if (!task.engines.length || /^PASSWORD_/.test(failure?.code || '')) fail(task, task.firstFailure instanceof ConvertError ? task.firstFailure : failure);
  };

  try {
    const tasks = [];
    const targets = new Set();
    for (const [index, item] of items.entries()) {
      const task = { index, filePath: item.filePath || '', outputPath: item.outputPath || null, password: item.password ? String(item.password) : '' };
      const ext = extensionOf(task.filePath);
      try {
        if (!isFile(task.filePath)) throw new ConvertError('File sumber tidak ditemukan.');
        if (!PROGRAM_OF[ext] && !WEB_FORMATS.has(ext)) throw new ConvertError(`Jenis file ${ext ? `.${ext}` : 'ini'} tidak bisa diubah menjadi PDF.`);
        if (task.outputPath) {
          const key = path.resolve(task.outputPath).toLowerCase();
          if (key === path.resolve(task.filePath).toLowerCase()) throw new ConvertError('Lokasi hasil sama dengan file sumber. Pilih nama lain.');
          if (targets.has(key)) throw new ConvertError('Ada file lain di daftar ini yang disimpan dengan nama yang sama.');
          targets.add(key);
        }
        task.engines = enginesFor(ext, options.engine, found);
        tasks.push(task);
      } catch (err) {
        fail(task, err);
      }
    }

    // Satu instance Office per program untuk seluruh daftar; sisanya file demi file.
    for (const app of ['Word', 'Excel', 'PowerPoint']) {
      const group = tasks.filter((t) => t.engines[0] === 'office' && PROGRAM_OF[extensionOf(t.filePath)] === app);
      if (!group.length) continue;
      try {
        await convertWithOffice(app, group, run);
      } catch (err) {
        if (err?.cancelled) throw err;
        core.reportError('office-to-pdf-engine', err, group);
        for (const task of group) if (!task.bytes) task.failure ??= new ConvertError(`Microsoft ${app} tidak bisa dijalankan untuk mengekspor file ini.`);
      }
      for (const task of group) await conclude(task, 'office');
    }
    for (const task of tasks) {
      while (!results[task.index]) {
        throwIfAborted(signal);
        const engine = task.engines[0];
        report(task, ENGINE_LABEL[engine]);
        try {
          await (engine === 'libreoffice' ? convertWithLibreOffice : convertWithBuiltin)(task, run);
        } catch (err) {
          if (err?.cancelled) throw err;
          task.bytes = null;
          task.failure = err;
        }
        await conclude(task, engine);
      }
    }
    throwIfAborted(signal);
    onProgress?.({ stage: 'convert', current: items.length, total: items.length, message: 'Selesai' });
    return results;
  } catch (err) {
    if (err?.cancelled && finished) err.results = results; // yang sudah jadi tetap ada di folder pengguna
    throw err;
  } finally {
    await fs.promises.rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(() => {});
  }
}

function resolveContext(ctx) {
  const context = { ...(ctx || {}) };
  if (!context.BrowserWindow) {
    try {
      context.BrowserWindow = require('electron').BrowserWindow;
    } catch {
      // Node biasa: hanya mesin Office/LibreOffice yang tersedia.
    }
  }
  return context;
}

/**
 * payload: { filePath, outputPath?, pageSize?:'auto'|'a3'|'a4'|'a5'|'b5'|'f4'|'letter'|'legal', orientation?:'auto'|'portrait'|'landscape',
 *            engine?:'auto'|'office'|'libreoffice'|'builtin', password? }
 * ctx: { BrowserWindow, signal?, callJob?(api, payload) → hasil fungsi di proses pekerja }
 */
async function officeToPdf(payload = {}, onProgress = null, ctx = null) {
  const res = await batchOfficeToPdf({ ...payload, items: [payload] }, onProgress, ctx);
  if (!res.ok) return res;
  const { filePath: _source, ...result } = res.results[0];
  return result;
}

/** payload: { items:[{ filePath, outputPath?, password? }], pageSize?, orientation?, engine? } → { ok, results } seurut items; dibatalkan: yang belum selesai null. */
async function batchOfficeToPdf(payload = {}, onProgress = null, ctx = null) {
  try {
    const items = payload.items || [];
    if (!items.length) return { ok: false, error: 'Tidak ada file yang dipilih.' };
    return { ok: true, results: await convertItems(items, normalizeOptions(payload), onProgress, resolveContext(ctx)) };
  } catch (err) {
    if (err?.cancelled) return { ...CANCELLED, ...(err.results ? { results: err.results } : {}) };
    if (!(err instanceof ConvertError)) core.reportError('office-to-pdf-engine', err, payload);
    return core.failure(err instanceof ConvertError ? err : new ConvertError('Gagal mengubah dokumen menjadi PDF.'), '');
  }
}

module.exports = {
  officeToPdf,
  batchOfficeToPdf,
  detectOfficeEngines,
  buildHtmlFromOfficeFile,
  inspectOfficeSource,
  buildOfficeHtml,
  _internal: { decodeText, parseCsv, formatCell, markdownToHtml, buildHtml, runOfficeSession, enginesFor, normalizeOptions, guardSession, staysHome },
};
