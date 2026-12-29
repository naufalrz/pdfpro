// Apakah pustaka di node_modules sudah sesuai dengan package-lock.json? Dipakai Jalankan-Aplikasi.bat sebelum membuka aplikasi.
//
// Yang dibandingkan daftar yang ditulis npm sendiri (node_modules/.package-lock.json), dan hanya pustaka yang dibutuhkan untuk
// menjalankan aplikasi. Jadi kenaikan nomor versi aplikasi atau alat pembuat installer tidak memaksa pemasangan ulang, yang
// tidak bisa dilakukan di komputer tanpa npm atau tanpa internet.
const fs = require('node:fs');
const path = require('node:path');

const ELECTRON = 'node_modules/electron';

/** Pustaka yang belum terpasang atau versinya berbeda. */
function outdated(root) {
  const packages = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')).packages;
  const wanted = packages('package-lock.json');
  const installed = packages('node_modules/.package-lock.json');
  const needed = Object.keys(wanted).filter((name) => name === ELECTRON || (name && !wanted[name].dev && !wanted[name].optional));
  const missing = needed.filter((name) => installed[name]?.version !== wanted[name].version);
  // Programnya diunduh terpisah dari paket npm-nya.
  const program = fs.readFileSync(path.join(root, ELECTRON, 'dist', 'version'), 'utf8').trim().replace(/^v/, '');
  if (program !== wanted[ELECTRON].version && !missing.includes(ELECTRON)) missing.push(ELECTRON);
  return missing;
}

module.exports = { outdated };

if (require.main === module) {
  try {
    process.exitCode = outdated(path.join(__dirname, '..')).length ? 1 : 0;
  } catch {
    process.exitCode = 1; // belum pernah dipasang, atau pemasangannya terhenti di tengah
  }
}
