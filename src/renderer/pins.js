// ============================================================================
// Alat yang disematkan: kelompok tersendiri di paling atas bilah kiri, beranda, dan menu Lainnya di pembaca.
// Disimpan di pengaturan `pinnedTools`, berurutan menurut kapan disematkan.
//   S.pins.list() → ['compress', …]    S.pins.has(view)    S.pins.toggle(view)
//   S.pins.openMenu(event, view) → menu klik kanan sebuah alat
// Sesudah berubah, 'app:pins' dikabarkan di document.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { el, menu } = S.ui;

  const navList = document.querySelector('.nav-list');
  const [home, reader, ...rows] = navList.children;
  const label = el('div.nav-section-label', {}, 'Disematkan');
  const names = new Map(S.TOOLS.flatMap(([, list]) => list.map(([view, , name]) => [view, name])));
  let pinned = [];

  function layoutNav() {
    const { scrollTop } = navList;
    const own = pinned.map((view) => rows.find((row) => row.dataset.view === view));
    const rest = rows.filter((row) => !own.includes(row));
    // Judul kelompok yang semua alatnya disematkan tidak ikut ditampilkan.
    const filled = rest.filter((row, i) => row.dataset.view || rest[i + 1]?.dataset.view);
    navList.replaceChildren(home, reader, ...(own.length ? [label, ...own] : []), ...filled);
    navList.scrollTop = scrollTop;
  }

  function apply(next) {
    pinned = next;
    const focused = document.activeElement;
    const keyboard = focused.matches(':focus-visible');
    layoutNav();
    document.dispatchEvent(new CustomEvent('app:pins'));
    // Elemen yang dipindahkan kehilangan fokusnya. Pengguna papan ketik dibawa ke tempat barunya; dengan mouse, gulirannya tetap.
    if (document.activeElement !== focused && focused.isConnected) focused.focus({ preventScroll: !keyboard });
  }

  const has = (view) => pinned.includes(view);
  function toggle(view) {
    const on = !has(view);
    apply(on ? [...pinned, view] : pinned.filter((v) => v !== view));
    window.pdfApi.setSettings({ pinnedTools: pinned });
    S.showToast(on ? `${names.get(view)} disematkan di kelompok paling atas.` : `${names.get(view)} kembali ke kelompoknya.`, 'info');
  }

  S.pins = {
    list: () => [...pinned],
    has,
    toggle,
    openMenu(e, view) {
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [
        { label: 'Buka', icon: S.toolInfo(view).icon, action: () => S.chooseTool(view) },
        { label: has(view) ? 'Lepas dari atas' : 'Sematkan di atas', icon: 'pin', action: () => toggle(view) },
      ]);
    },
  };

  // Shift+F10 dan tombol menu di papan ketik mengirim peristiwa yang sama dengan klik kanan.
  for (const row of rows) if (names.has(row.dataset.view)) row.addEventListener('contextmenu', (e) => S.pins.openMenu(e, row.dataset.view));
  S.reader.on('ready', ({ pinnedTools }) => Array.isArray(pinnedTools) && apply([...new Set(pinnedTools)].filter((view) => names.has(view))));
})();
