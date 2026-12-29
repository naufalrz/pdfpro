// ============================================================================
// Tema terang atau gelap. Dimuat di <head> supaya terpasang sebelum apa pun digambar.
// Pilihannya disimpan proses utama (pengaturan `theme`: light, dark, atau system) dan sampai ke sini lewat
// prefers-color-scheme, jadi perubahan tema Windows selagi aplikasi terbuka ikut terlihat.
// ============================================================================
(() => {
  'use strict';
  const OLD_KEY = 'pdf-unlocker-theme'; // tempat pilihan tema disimpan sampai versi 3.1
  const page = document.documentElement;
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const show = () => (page.dataset.theme = dark.matches ? 'dark' : 'light');
  dark.addEventListener('change', show);
  show();

  const old = localStorage.getItem(OLD_KEY);
  if (!old) return;
  page.dataset.theme = old === 'dark' ? 'dark' : 'light';
  (async () => {
    if ((await window.pdfApi.getSettings()).theme) show();
    else await window.pdfApi.setSettings({ theme: page.dataset.theme });
    localStorage.removeItem(OLD_KEY);
  })();
})();
