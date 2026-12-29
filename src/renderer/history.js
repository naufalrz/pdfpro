// ============================================================================
// RIWAYAT — hasil yang dibuat aplikasi, tersimpan di komputer ini dan bisa dibuka lagi kapan saja.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const api = window.pdfApi;
  const { formatBytes, showToast } = S;
  const { el, icon, iconButton, menu, confirm, baseName, dirName, formatDate, debounce } = S.ui;

  const MAX = 200;
  const PICTURES = /\.(png|jpe?g|tiff?)$/i;
  const root = document.getElementById('view-history');
  const list = el('div.hs');
  const search = el('input.input.hs-search', { type: 'search', placeholder: 'Cari nama file atau alat', 'aria-label': 'Cari di riwayat', spellcheck: false });
  const clearButton = el('button.btn.btn-sm', { type: 'button', onclick: () => clear() }, 'Bersihkan');
  root.replaceChildren(
    el('header.view-header', {}, el('div', {}, el('h1.view-title', {}, 'Riwayat'), el('p.view-subtitle', {}, 'Hasil yang pernah dibuat di komputer ini.')), el('div.header-actions', {}, search, clearButton)),
    el('div.view-body', {}, list)
  );

  let items = [];
  const ready = api.getSettings().then((settings) => {
    const old = Array.isArray(settings.history) ? settings.history.filter((h) => h?.outputPath) : [];
    items = [...items, ...old].slice(0, MAX);
    if (isShown()) draw();
  });
  const isShown = () => root.classList.contains('active');
  const save = debounce(() => ready.then(() => api.setSettings({ history: items })), 300);

  /** @param entry { badgeText, view, fileName, outputPath, outputSize, sourcePath } */
  S.pushHistory = ({ badgeText = '', view = null, fileName, outputPath, outputSize = 0, sourcePath = null }) => {
    if (!outputPath) return;
    const entry = { at: new Date().toISOString(), label: badgeText, view, fileName: fileName || baseName(outputPath), outputPath, size: outputSize || 0, sourcePath };
    // File yang disimpan berkali-kali cukup muncul sekali, di urutan terbaru.
    items = [entry, ...items.filter((h) => h.outputPath.toLowerCase() !== outputPath.toLowerCase())].slice(0, MAX);
    save();
    if (isShown()) draw();
  };

  async function clear() {
    if (!(await confirm('Bersihkan riwayat?', 'File hasilnya tidak dihapus, hanya catatannya.', { ok: 'Bersihkan' }))) return;
    items = [];
    save();
    draw();
  }
  function remove(entry) {
    items = items.filter((h) => h !== entry);
    save();
    draw();
  }

  const timeOnly = new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' });
  const dayOf = (value) => new Date(value).setHours(0, 0, 0, 0);
  function dayName(value) {
    const days = Math.round((dayOf(Date.now()) - dayOf(value)) / 86400000);
    return days === 0 ? 'Hari ini' : days === 1 ? 'Kemarin' : formatDate(new Date(value), false);
  }

  async function open(entry) {
    const stat = await api.statFile(entry.outputPath);
    if (stat.away) {
      showToast(`"${entry.fileName}" belum bisa dibuka. ${stat.error}`, 'warning');
      return;
    }
    if (!stat.ok) {
      if (await confirm('File tidak ditemukan', `"${entry.fileName}" sudah dipindah atau dihapus dari ${dirName(entry.outputPath)}.`, { ok: 'Hapus dari Riwayat', cancel: 'Tutup' })) remove(entry);
      return;
    }
    if (/\.pdf$/i.test(entry.outputPath)) S.reader.open(entry.outputPath);
    else {
      const res = await api.openPath(entry.outputPath);
      if (!res.ok) showToast(res.error, 'error');
    }
  }

  function row(entry) {
    const pdf = /\.pdf$/i.test(entry.outputPath);
    const more = iconButton('more', 'Lainnya', () =>
      menu(more, [
        { label: 'Tampilkan di Folder', icon: 'folder', action: () => api.showInFolder(entry.outputPath) },
        { label: 'Salin Lokasi File', icon: 'copy', action: () => api.copyText(entry.outputPath) },
        entry.sourcePath && pdf && { label: 'Buka File Asalnya', icon: 'file', action: () => open({ ...entry, outputPath: entry.sourcePath, fileName: baseName(entry.sourcePath) }) },
        '-',
        { label: 'Hapus dari Riwayat', icon: 'trash', action: () => remove(entry) },
      ].filter(Boolean))
    );
    return el(
      'div.recent.hs-row',
      {},
      el(
        'button.recent-open',
        { type: 'button', title: entry.outputPath, onclick: () => open(entry) },
        icon(pdf ? 'file' : PICTURES.test(entry.outputPath) ? 'image' : /\.[a-z0-9]{2,5}$/i.test(entry.outputPath) ? 'paragraph' : 'folder', 18),
        el('span.recent-name', {}, entry.fileName),
        el('span.hs-label', {}, entry.label),
        el('span.recent-folder', {}, dirName(entry.outputPath)),
        el('span.recent-when', {}, timeOnly.format(new Date(entry.at))),
        el('span.recent-size', {}, entry.size ? formatBytes(entry.size) : '')
      ),
      more
    );
  }

  async function draw() {
    const wanted = search.value.trim().toLowerCase();
    const shown = items.filter((h) => !wanted || `${h.fileName} ${h.label} ${h.outputPath}`.toLowerCase().includes(wanted));
    clearButton.hidden = search.hidden = !items.length;
    const nodes = [];
    let day = null;
    for (const entry of shown) {
      if (dayOf(entry.at) !== day) {
        day = dayOf(entry.at);
        nodes.push(el('h2', {}, dayName(entry.at)));
      }
      entry.node = row(entry);
      nodes.push(entry.node);
    }
    if (!nodes.length) nodes.push(el('div.hs-empty', {}, icon(items.length ? 'search' : 'folder', 26), el('p', {}, items.length ? `Tidak ada hasil untuk "${search.value.trim()}".` : 'Belum ada hasil. File yang Anda buat dengan alat mana pun akan tercatat di sini.')));
    list.replaceChildren(...nodes);
    // Yang sudah tidak ada di tempatnya, atau sedang tidak terjangkau, diredupkan.
    await Promise.all(shown.map(async (entry) => !(await api.statFile(entry.outputPath, { quick: true })).ok && entry.node.classList.add('gone')));
  }
  search.addEventListener('input', debounce(draw, 120));
  document.addEventListener('app:view', ({ detail }) => detail === 'history' && ready.then(draw));
})();
