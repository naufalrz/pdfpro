// Bagian dari ../stuck.js: proses mesin yang sebenarnya, tetapi menggambar satu halaman berputar tanpa akhir selama berkas tandanya
// ada, seperti mesin PDF yang macet. Isi berkas tanda (UJI_MACET) = nomor indeks halamannya. Setiap permintaan yang menyebut halaman
// itu dicatat di berkas .tanya, supaya terlihat bahwa halamannya tidak diminta lagi sendiri.
const fs = require('node:fs');
const path = require('node:path');

const main = path.join(__dirname, '..', '..', '..', 'src', 'main');
const flag = process.env.UJI_MACET;
const stuckPage = () => {
  try {
    return Number(fs.readFileSync(flag, 'utf8'));
  } catch {
    return -1;
  }
};
for (const name of ['pdf-session-engine.js', 'pdf-editor-engine.js']) {
  const engine = require(path.join(main, name));
  for (const [fn, call] of Object.entries(engine)) {
    if (typeof call !== 'function') continue;
    engine[fn] = (request, ...rest) => {
      const page = stuckPage();
      if (page >= 0 && (request?.pageIndex === page || request?.pageIndexes?.includes(page))) {
        fs.appendFileSync(`${flag}.tanya`, `${fn}\n`);
        while (fn === 'sessionRender' && stuckPage() === page);
      }
      return call(request, ...rest);
    };
  }
}
require(path.join(main, 'engine-host.js'));
