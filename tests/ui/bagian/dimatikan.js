// Bagian dari ../drafts.js: mengerjakan sesuatu di setiap alat dan di pembaca, menunggu drafnya tertulis, lalu
// mematikan prosesnya sendiri dengan paksa, tanpa penutupan apa pun. Berkas ini tidak menjalankan program lain.
// drafts.js memberi UJI_DATA (folder data penggunanya) dan UJI_KERJA (folder dokumennya).
const fs = require('node:fs');
const path = require('node:path');
const { start } = require('../app');
const { makePdf } = require('../files');
const { jobsFor } = require('./pekerjaan');

const dir = process.env.UJI_KERJA;
setTimeout(() => process.exit(3), 100000).unref(); // tidak tertinggal bila yang menunggunya sudah tidak ada

(async () => {
  const app = await start();
  const { page, until, sleep } = app;
  await until(`S?.TOOLS && document.querySelector('#view-home.active')`, 'beranda');
  const jobs = jobsFor(app, dir);
  for (const [view, job] of Object.entries(jobs)) {
    const file = path.join(dir, `${view}.pdf`);
    await job.source(file);
    await job.work(file);
  }
  const read = await makePdf(path.join(dir, 'dibaca.pdf'), ['Dibaca', 'Dibaca lagi']);
  await page(`S.switchView('reader'); await S.reader.open(${JSON.stringify(read)}); await S.reader.change(S.reader.current(), 'sessionPages', { op: 'rotate', pages: [1], delta: 90 })`);
  await until(`(await window.pdfApi.sessionRecoveryList()).items.length === 1`, 'catatan pembaca');
  for (const view of Object.keys(jobs)) await until(`S.drafts.covers(S.tools[${JSON.stringify(view)}].tool) && !S.tools[${JSON.stringify(view)}].tool.draft.since`, `draf ${view}`);
  // Kunci safeStorage baru ditulis Chromium beberapa saat sesudah pertama dipakai. Tanpa itu isinya memang tidak terbaca lagi.
  const state = path.join(process.env.UJI_DATA, 'Local State');
  for (const end = Date.now() + 40000; !(fs.existsSync(state) && fs.readFileSync(state, 'utf8').includes('encrypted_key')); await sleep(200)) if (Date.now() > end) throw new Error('kunci safeStorage tidak ditulis');
  if (app.problems.length) throw new Error(app.problems.join('\n'));
  fs.writeSync(1, 'SIAP\n');
  process.kill(process.pid, 'SIGKILL');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
