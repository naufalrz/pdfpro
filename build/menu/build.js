// Menyiapkan program kecil menu klik kanan sebelum aplikasi dibungkus (hook beforePack electron-builder).
// Memakai compiler C# bawaan .NET Framework, jadi tidak perlu memasang alat tambahan.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const OUT = path.join(__dirname, 'out');

function buildHelper(output = path.join(OUT, 'pdf-studio-menu.exe')) {
  const compiler = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync(compiler, ['/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/warnaserror+', `/out:${output}`, path.join(__dirname, 'PdfStudioMenu.cs')], { stdio: 'pipe', windowsHide: true });
  return output;
}

module.exports = buildHelper;
module.exports.default = () => {
  try {
    buildHelper();
  } catch (err) {
    throw new Error(`Program menu klik kanan gagal dikompilasi: ${err.stdout?.toString() || err.message}`);
  }
};
