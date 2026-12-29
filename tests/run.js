// Menjalankan semua *.test.js di folder ini, beberapa sekaligus, lalu merangkum hasilnya.
//   node tests/run.js              semua
//   node tests/run.js stamp forms  hanya yang namanya memuat kata itu
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { noteFailure } = require('./catatan-github');

/** Node bawaan Electron, yaitu yang dipakai aplikasi; perilakunya bisa berbeda dari Node di komputer ini. */
function appRuntime() {
  try {
    const electron = require('electron');
    if (fs.existsSync(electron)) return electron;
  } catch {
    // Electron tidak terpasang
  }
  console.log('Electron tidak ditemukan; memakai Node biasa.');
  return process.execPath;
}
const runtime = appRuntime();

const words = process.argv.slice(2).map((w) => w.toLowerCase());
const files = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith('.test.js') && (!words.length || words.some((w) => f.toLowerCase().includes(w))))
  .sort((a, b) => fs.statSync(path.join(__dirname, b)).size - fs.statSync(path.join(__dirname, a)).size); // yang panjang lebih dulu
if (!files.length) {
  console.error('Tidak ada pengujian yang cocok.');
  process.exit(1);
}

function run(file) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(runtime, [path.join(__dirname, file)], { cwd: path.dirname(__dirname), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    child.on('close', (code) => {
      const output = Buffer.concat(chunks).toString('utf8').trimEnd();
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      console.log(`${code ? 'GAGAL ' : 'lolos '} ${file.padEnd(30)} ${seconds.padStart(6)} dtk  ${output.split('\n').pop().trim()}`);
      if (code) {
        console.log(output.replace(/^/gm, '    '));
        const at = output.search(/\[FAIL\]|Error/); // kegagalan pertamanya, bukan ringkasan di akhir
        noteFailure(file, at < 0 ? output : output.slice(Math.max(0, output.lastIndexOf('\n', at))), at < 0 ? 'akhir' : 'awal');
      }
      resolve(code === 0);
    });
  });
}

(async () => {
  const queue = [...files];
  const results = [];
  const lanes = Math.min(3, Math.max(1, os.cpus().length - 1));
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (queue.length) results.push(await run(queue.shift()));
  }));
  const failed = results.filter((ok) => !ok).length;
  console.log(`\n${results.length - failed} dari ${results.length} rangkaian pengujian lolos.`);
  process.exit(failed ? 1 : 0);
})();
