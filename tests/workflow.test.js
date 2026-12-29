// Alur GitHub Actions tidak bisa dijalankan di sini, jadi yang diperiksa: susunannya, izinnya, dan perintah
// penerbitannya, yang dijalankan sungguhan dengan `gh` tiruan.
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const yaml = require('js-yaml');

const REPO = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const read = (name) => yaml.load(fs.readFileSync(path.join(REPO, '.github', 'workflows', name), 'utf8'));
const release = read('release.yml');
const ci = read('ci.yml');
const stepsOf = (flow) => Object.values(flow.jobs).flatMap((job) => job.steps);
const TAG = `v${pkg.version}`;

function runTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfpro-uji-alur-'));
  let passed = 0;
  let total = 0;
  function test(name, fn) {
    total++;
    try {
      fn();
      passed++;
      console.log(`  [PASS] ${name}`);
    } catch (err) {
      console.error(`  [FAIL] ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  // ==================== MENJALANKAN SATU LANGKAH ====================
  // gh dan node di PATH diganti; gh mencatat perintahnya dan menjawab dari lingkungan yang diatur uji.
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'gh.js'),
    `const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.UJI_CATATAN, JSON.stringify(args) + '\\n');
if (process.env.UJI_GH_GAGAL === args[0]) { console.error('HTTP 503'); process.exit(4); }
if (args[0] === 'api') for (const tag of (process.env.UJI_TAG || '').split(',').filter(Boolean)) console.log(tag);
`
  );
  fs.writeFileSync(path.join(bin, 'gh.cmd'), `@"${process.execPath}" "%~dp0gh.js" %*\r\n`);
  fs.writeFileSync(path.join(bin, 'node.cmd'), `@"${process.execPath}" %*\r\n`);

  /** Jalankan isi `run` dengan pembungkus yang sama seperti di GitHub: berhenti pada galat pertama, dan gagal bila perintah terakhirnya gagal. */
  function runStep(step, { env = {} } = {}) {
    const script = path.join(tmp, 'langkah.ps1');
    const log = path.join(tmp, 'gh.txt');
    fs.writeFileSync(log, '');
    fs.writeFileSync(script, `$ErrorActionPreference = 'stop'\n${step.run}\nif ((Test-Path -LiteralPath variable:\\LASTEXITCODE)) { exit $LASTEXITCODE }\n`);
    const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^path$/i.test(name)));
    const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `. '${script}'`], {
      cwd: REPO,
      encoding: 'utf8',
      windowsHide: true,
      env: { ...clean, PATH: `${bin};${process.env.PATH}`, ELECTRON_RUN_AS_NODE: '1', UJI_CATATAN: log, GITHUB_REPOSITORY: 'contoh/repo', GITHUB_REF_NAME: TAG, ...env },
    });
    const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { code: res.status, text: res.stdout + res.stderr, calls };
  }
  const windows = process.platform === 'win32';

  console.log('\nMenjalankan pengujian alur GitHub Actions...\n');

  test('Izin token sesempit mungkin: hanya pekerjaan penerbitan yang boleh menulis, dan ia tidak menjalankan kode proyek', () => {
    assert.deepEqual(release.permissions, {});
    assert.deepEqual(release.jobs.build.permissions, { contents: 'read' });
    assert.deepEqual(release.jobs.publish.permissions, { contents: 'write' });
    assert.deepEqual(ci.permissions, { contents: 'read' });
    assert.ok(Object.values(ci.jobs).every((job) => !job.permissions));
    const { steps } = release.jobs.publish;
    assert.deepEqual(steps.map((step) => step.uses?.split('@')[0] || 'run'), ['actions/download-artifact', 'run']);
    assert.doesNotMatch(steps[1].run, /\b(npm|npx|node)\b/);
    for (const flow of [release, ci]) {
      for (const step of stepsOf(flow)) {
        if (step.uses) assert.match(step.uses, /^actions\/[\w-]+@v\d+$/, 'hanya aksi resmi GitHub');
        if (step.uses?.startsWith('actions/checkout@')) assert.equal(step.with['persist-credentials'], false);
        // Isi ${{ }} ditempel mentah ke dalam skrip, jadi nama cabang atau tag bisa menyisipkan perintah.
        assert.doesNotMatch(step.run || '', /\$\{\{/, step.name);
      }
    }
  });

  test('Rilis hanya terbit dari tag; menjalankannya sendiri cuma membuat artifact', () => {
    assert.deepEqual(release.on.push, { tags: ['v*'] });
    assert.ok('workflow_dispatch' in release.on);
    assert.equal(release.jobs.publish.if, "github.event_name == 'push'");
    assert.equal(release.jobs.publish.needs, 'build');
    assert.equal(release.concurrency['cancel-in-progress'], false);
  });

  test('Semua uji berjalan sebelum installer dibuat, dan aplikasi hasilnya diperiksa sebelum diserahkan', () => {
    const { steps } = release.jobs.build;
    const at = (pattern) => {
      const index = steps.findIndex((step) => pattern.test(step.run || step.uses || ''));
      assert.notEqual(index, -1, `tidak ada langkah ${pattern}`);
      return index;
    };
    const order = [/GITHUB_REF_NAME -cne/, /releases" --paginate/, /^npm ci\b/, /^npm test$/, /^npm run test:ui$/, /^npm run build:installer$/, /engine-tour\.js dist\/win-unpacked/, /kunci-rilis\.js aktif/, /actions\/upload-artifact/].map(at);
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    assert.match(pkg.scripts['build:installer'], /--publish never/);
  });

  test('Setiap perubahan di main dan setiap pull request menjalankan uji mesin dan uji layar', () => {
    assert.deepEqual(ci.on.push, { branches: ['main'] });
    assert.ok('pull_request' in ci.on);
    const commands = stepsOf(ci).map((step) => step.run).filter(Boolean);
    assert.ok(commands.includes('npm test') && commands.includes('npm run test:ui'));
    assert.ok(!commands.some((command) => /\b(gh|build:|release:)/.test(command)));
    const node = [release, ci].flatMap(stepsOf).filter((step) => step.uses?.startsWith('actions/setup-node@')).map((step) => step.with['node-version']);
    assert.deepEqual([...new Set(node)], [24]);
    const listed = [...pkg.scripts['test:ui'].matchAll(/tests\/ui\/([\w-]+)\.js/g)].map((m) => m[1]).sort();
    const present = fs.readdirSync(path.join(__dirname, 'ui')).filter((name) => name.endsWith('.js')).map((name) => name.slice(0, -3)).filter((name) => !['app', 'files'].includes(name));
    assert.deepEqual(listed, present.sort(), 'test:ui harus menyebut semua uji layar');
  });

  test('File yang diunggah dan diterbitkan sama dengan yang dibuat electron-builder', () => {
    const exe = pkg.build.win.artifactName;
    const files = [exe, `${exe}.blockmap`, 'latest.yml'];
    const upload = stepsOf(release).find((step) => step.uses?.startsWith('actions/upload-artifact@')).with;
    assert.deepEqual(upload.path.trim().split('\n'), files.map((name) => `${pkg.build.directories.output}/${name}`));
    assert.equal(upload['if-no-files-found'], 'error');
    const get = stepsOf(release).find((step) => step.uses?.startsWith('actions/download-artifact@')).with;
    assert.equal(get.name, upload.name);
    for (const name of files) assert.ok(release.jobs.publish.steps[1].run.includes(` ${get.path}/${name} `), name);
  });

  if (windows) {
    const named = (job, pattern) => release.jobs[job].steps.find((step) => pattern.test(step.run || ''));

    test('Tag yang tidak sama dengan versi di package.json menghentikan rilis dengan penjelasan', () => {
      const step = named('build', /-cne/);
      assert.equal(runStep(step).code, 0);
      for (const tag of ['v0.0.1', `V${pkg.version}`, `${TAG}-beta`]) {
        const res = runStep(step, { env: { GITHUB_REF_NAME: tag } });
        assert.equal(res.code, 1, tag);
        assert.match(res.text, /::error::Tag .* tidak sama dengan versi/);
      }
    });

    test('Versi yang sudah pernah terbit, atau masih berupa draf, menghentikan rilis; tidak ada yang dihapus', () => {
      for (const step of [named('build', /--paginate/), named('publish', /release create/)]) {
        const res = runStep(step, { env: { UJI_TAG: `v0.0.1,${TAG}` } });
        assert.equal(res.code, 1);
        assert.match(res.text, /::error::Rilis .* sudah ada/);
        assert.deepEqual(res.calls.map((args) => args[0]), ['api']);
        // Daftarnya gagal dibaca: lebih baik berhenti daripada menganggap versinya belum ada.
        const down = runStep(step, { env: { UJI_GH_GAGAL: 'api' } });
        assert.ok(down.code > 0, 'langkahnya harus gagal');
        assert.deepEqual(down.calls.map((args) => args[0]), ['api']);
      }
      assert.equal(runStep(named('build', /--paginate/), { env: { UJI_TAG: `v0.0.1,${TAG}0` } }).code, 0);
      assert.doesNotMatch(JSON.stringify(release), /release delete|--clobber|-X DELETE/);
    });

    test('Penerbitan membuat rilis sekaligus dengan ketiga filenya; bila harus ditandatangani hanya sebagai draf', () => {
      const step = named('publish', /release create/);
      const plain = runStep(step, { env: { UJI_TAG: 'v0.0.1', SIGNED: 'tidak' } });
      assert.equal(plain.code, 0, plain.text);
      const [, create] = plain.calls;
      const exe = pkg.build.win.artifactName;
      assert.deepEqual(create.slice(0, 6), ['release', 'create', TAG, `installer/${exe}`, `installer/${exe}.blockmap`, 'installer/latest.yml']);
      assert.deepEqual(create.slice(6), ['--repo', 'contoh/repo', '--verify-tag', '--title', `PDF Studio Pro ${TAG}`, '--generate-notes']);
      const draft = runStep(step, { env: { SIGNED: 'ya' } });
      assert.equal(draft.code, 0, draft.text);
      assert.equal(draft.calls[1].at(-1), '--draft');
      assert.match(draft.text, /::warning::.*masih draf/);
      assert.ok(runStep(step, { env: { UJI_GH_GAGAL: 'release' } }).code > 0, 'unggahan yang gagal harus terlihat gagal');
    });

    test('Langkah tanda tangan mengikuti isi update-keys.js', () => {
      const output = path.join(tmp, 'keluaran.txt');
      const res = runStep(named('build', /kunci-rilis\.js aktif/), { env: { GITHUB_OUTPUT: output } });
      assert.equal(res.code, 0, res.text);
      const { PUBLIC_KEYS } = require('../src/main/update-keys');
      // PowerShell bawaan Windows menulis UTF-16, sedangkan yang dipakai GitHub menulis UTF-8.
      assert.equal(fs.readFileSync(output, 'latin1').replace(/[^\x20-\x7e]/g, ''), `active=${PUBLIC_KEYS.some(Boolean) ? 'ya' : 'tidak'}`);
    });
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\nHasil: ${passed}/${total} pengujian alur GitHub Actions lulus!\n`);
}

runTests();
