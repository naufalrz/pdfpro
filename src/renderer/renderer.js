// ============================================================================
// Dasar antarmuka: pesan singkat, tema, dan perpindahan tampilan. Dimuat paling awal;
// modul lain menambahkan bagiannya ke window.pdfStudio.
// ============================================================================
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // Catatan galat
  // ---------------------------------------------------------------------------
  const logged = []; // waktu catatan terakhir; galat yang berulang di setiap gambar layar tidak boleh membanjiri proses utama
  /** Galat di jendela hanya terlihat di konsol, jadi proses utama ikut mencatatnya di log komputer ini. */
  function logError(err, where = 'jendela') {
    while (logged.length && Date.now() - logged[0] > 60000) logged.shift();
    if (logged.length >= 20) return;
    logged.push(Date.now());
    try {
      window.pdfApi.logError({ where, name: String(err?.name || ''), message: String(err?.message ?? err).slice(0, 2000), stack: String(err?.stack || '').slice(0, 8000) });
    } catch {
      // mencatat galat tidak boleh menambah galat
    }
  }
  window.addEventListener('error', (e) => {
    if (/^ResizeObserver loop/.test(e.message)) return; // hanya penundaan satu gambar layar
    logError(e.error || { name: 'Error', message: e.message, stack: `    at ${e.filename}:${e.lineno}:${e.colno}` });
  });
  window.addEventListener('unhandledrejection', (e) => logError(e.reason));

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    const units = ['KB', 'MB', 'GB'];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toLocaleString('id-ID', { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${units[unit]}`;
  }

  // ---------------------------------------------------------------------------
  // Pesan singkat
  // ---------------------------------------------------------------------------
  /** @param action [label, jalankan] tombol di dalam pesan, misalnya membuka hasilnya */
  function showToast(message, type = 'info', { action } = {}) {
    const container = $('toast-container');
    for (const old of [...container.children]) if (old.dataset.message === message) old.remove(); // pesan yang sama tidak bertumpuk
    while (container.children.length >= 4) container.firstElementChild.remove();
    const toast = document.createElement('div');
    toast.className = `toast ${type}`;
    toast.textContent = message;
    toast.dataset.message = message;
    toast.setAttribute('role', type === 'error' ? 'alert' : 'status');
    toast.title = 'Klik untuk menutup';
    toast.addEventListener('click', () => toast.remove());
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm';
      button.textContent = action[0];
      button.addEventListener('click', action[1]);
      toast.append(button);
    }
    container.append(toast);
    // Pesan panjang dan kesalahan butuh waktu baca lebih lama.
    const stay = Math.max(type === 'error' || action ? 7000 : 3600, Math.min(12000, message.length * 65));
    setTimeout(() => {
      toast.classList.add('leaving');
      setTimeout(() => toast.remove(), 260);
    }, stay);
  }

  // ---------------------------------------------------------------------------
  // Tema (lihat theme.js). Tombol di bilah kiri memilih kebalikan dari yang sedang terlihat.
  // ---------------------------------------------------------------------------
  const isDark = () => document.documentElement.dataset.theme === 'dark';
  const labelTheme = () => ($('label-theme').textContent = isDark() ? 'Terang' : 'Gelap');
  $('btn-theme-toggle').addEventListener('click', () => window.pdfApi.setSettings({ theme: isDark() ? 'light' : 'dark' }));
  new MutationObserver(labelTheme).observe(document.documentElement, { attributeFilter: ['data-theme'] });
  labelTheme();

  // ---------------------------------------------------------------------------
  // Perpindahan tampilan
  // ---------------------------------------------------------------------------
  function markNav(view) {
    for (const item of document.querySelectorAll('.nav-item')) {
      item.classList.toggle('active', item.dataset.view === view);
      if (item.dataset.view === view) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    document.querySelector('.nav-item.active')?.scrollIntoView({ block: 'nearest' });
  }

  function switchView(view) {
    // Beberapa alat bekerja di dalam pembaca, jadi bisa mengambil alih perpindahan ini.
    if (window.pdfStudio.viewAlias?.[view]?.()) return;
    markNav(view);
    for (const panel of document.querySelectorAll('.view-panel')) panel.classList.toggle('active', panel.id === `view-${view}`);
    document.dispatchEvent(new CustomEvent('app:view', { detail: view }));
  }
  for (const item of document.querySelectorAll('.nav-item')) item.addEventListener('click', () => window.pdfStudio.chooseTool(item.dataset.view));

  window.pdfStudio = { switchView, markNav, showToast, formatBytes, logError };
})();
