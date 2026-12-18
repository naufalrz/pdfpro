// ============================================================================
// Dasar antarmuka: pesan singkat, tema, dan perpindahan tampilan. Dimuat paling awal;
// modul lain menambahkan bagiannya ke window.pdfStudio.
// ============================================================================
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);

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
  // Tema
  // ---------------------------------------------------------------------------
  const THEME_KEY = 'pdf-unlocker-theme'; // nama lama dipertahankan supaya pilihan pengguna tidak hilang
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
    $('label-theme').textContent = theme === 'dark' ? 'Terang' : 'Gelap';
  }
  $('btn-theme-toggle').addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'));
  applyTheme(localStorage.getItem(THEME_KEY) === 'dark' ? 'dark' : 'light');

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
  for (const item of document.querySelectorAll('.nav-item')) item.addEventListener('click', () => switchView(item.dataset.view));

  window.pdfStudio = { switchView, markNav, showToast, formatBytes };
})();
