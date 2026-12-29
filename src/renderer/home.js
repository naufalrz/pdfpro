// ============================================================================
// Beranda: file yang terakhir dibuka dan daftar semua alat.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const api = window.pdfApi;
  const { formatBytes } = S;
  const { el, icon, iconButton, menu, confirm, formatWhen } = S.ui;
  const $ = (id) => document.getElementById(id);

  // ---------------------------------------------------------------------------
  // File terakhir
  // ---------------------------------------------------------------------------
  const lists = new Set();
  const refreshRecent = () => lists.forEach((list) => (list.isConnected ? list.refresh() : lists.delete(list)));

  async function openRecent(item) {
    const stat = await api.statFile(item.path);
    if (stat.ok) {
      R.open(item.path);
      return;
    }
    if (stat.away) {
      S.showToast(`"${item.fileName}" belum bisa dibuka. ${stat.error}`, 'warning');
      return;
    }
    if (await confirm('File tidak ditemukan', `"${item.fileName}" sudah dipindah atau dihapus dari ${item.folder}.`, { ok: 'Hapus dari Daftar', cancel: 'Tutup' })) {
      await api.removeRecent(item.path);
      refreshRecent();
    }
  }

  function recentRow(item) {
    const change = async (promise) => {
      await promise;
      refreshRecent();
    };
    return el(
      `div.recent${item.exists ? '' : '.gone'}`,
      {},
      el(
        'button.recent-open',
        { type: 'button', title: item.path, onclick: () => openRecent(item) },
        icon(item.encrypted ? 'lock' : 'file', 18),
        el('span.recent-name', {}, item.fileName),
        el('span.recent-folder', {}, item.folder),
        el('span.recent-when', {}, formatWhen(item.openedAt)),
        el('span.recent-size', {}, item.exists ? formatBytes(item.size) : item.away ? 'Tidak terjangkau' : 'Tidak ada')
      ),
      iconButton('pin', item.pinned ? 'Lepas dari atas' : 'Sematkan di atas', () => change(api.updateRecent(item.path, { pinned: !item.pinned })), { className: `tb recent-pin${item.pinned ? ' on' : ''}` }),
      iconButton('more', 'Lainnya', (e) =>
        menu(e.currentTarget, [
          { label: 'Tampilkan di Folder', icon: 'folder', disabled: !item.exists, action: () => api.showInFolder(item.path) },
          { label: 'Salin Lokasi File', icon: 'copy', action: () => api.copyText(item.path) },
          '-',
          { label: 'Hapus dari Daftar', icon: 'trash', action: () => change(api.removeRecent(item.path)) },
        ])
      )
    );
  }

  /** Daftar file terakhir yang memperbarui dirinya. Kosong sama sekali bila belum ada file. */
  function recentList(limit) {
    const list = el('div.recent-list');
    let all = false;
    list.refresh = async () => {
      const items = (await api.listRecent()).sort((a, b) => Number(b.pinned) - Number(a.pinned));
      list.replaceChildren(
        ...(items.length
          ? [
              el(
                'div.home-head',
                {},
                el('h2', {}, 'Terakhir dibuka'),
                el('button.btn.btn-ghost.btn-sm', {
                  type: 'button',
                  onclick: async () => {
                    if (!(await confirm('Bersihkan daftar file terakhir?', 'File aslinya tidak dihapus. File yang disematkan tetap ada di daftar.', { ok: 'Bersihkan' }))) return;
                    await api.removeRecent(null);
                    refreshRecent();
                  },
                }, 'Bersihkan')
              ),
              ...items.slice(0, all ? undefined : limit).map(recentRow),
              items.length > limit
                ? el('button.btn.btn-ghost.btn-sm.recent-more', {
                    type: 'button',
                    onclick: () => {
                      all = !all;
                      list.refresh();
                    },
                  }, all ? 'Tampilkan lebih sedikit' : `Tampilkan semua (${items.length})`)
                : null,
            ].filter(Boolean)
          : [])
      );
    };
    lists.add(list);
    list.refresh();
    return list;
  }

  // ---------------------------------------------------------------------------
  // Beranda
  // ---------------------------------------------------------------------------
  const search = el('input.input.home-search', { type: 'search', placeholder: 'Cari alat', 'aria-label': 'Cari alat', spellcheck: false });
  const tools = el('div.home-tools');
  const none = el('p.home-none', { hidden: true });
  const cards = [];
  for (const [groupName, entries] of S.TOOLS) {
    const grid = el('div.hub-grid');
    const section = el('section.hub-section', {}, el('h3.hub-section-title', {}, groupName), grid);
    for (const [view, iconName, name, description, words] of entries.filter(([view]) => $(`view-${view}`))) {
      const node = el(
        'button.hub-card',
        { type: 'button', onclick: () => S.chooseTool(view) },
        el('span.hub-icon', {}, icon(iconName, 18)),
        el('span.hub-text', {}, el('span.hub-card-title', {}, name), el('span.hub-card-desc', {}, description))
      );
      const pin = iconButton('pin', 'Sematkan di atas', () => S.pins.toggle(view));
      const slot = el('div.hub-slot', { oncontextmenu: (e) => S.pins.openMenu(e, view) }, node, pin);
      cards.push({ view, name, node, pin, slot, grid, text: `${name} ${description} ${words}`.toLowerCase() });
    }
    tools.append(section);
  }
  const pinnedGrid = el('div.hub-grid');
  tools.prepend(el('section.hub-section', {}, el('h3.hub-section-title', {}, 'Disematkan'), pinnedGrid));

  /** Kartu yang disematkan pindah ke kelompok paling atas, yang lain kembali ke kelompoknya dalam urutan semula. */
  function placeCards() {
    for (const { view, name, pin, slot, grid } of cards) {
      const on = S.pins.has(view);
      if (!on) grid.append(slot);
      pin.classList.toggle('on', on);
      pin.title = on ? 'Lepas dari atas' : 'Sematkan di atas';
      pin.setAttribute('aria-label', `${pin.title}: ${name}`);
    }
    pinnedGrid.append(...S.pins.list().map((view) => cards.find((card) => card.view === view)?.slot).filter(Boolean));
    filterCards();
  }
  function filterCards() {
    const wanted = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    for (const card of cards) card.slot.hidden = !wanted.every((w) => card.text.includes(w));
    for (const section of tools.children) section.hidden = !section.querySelector('.hub-slot:not([hidden])');
    none.hidden = cards.some((card) => !card.slot.hidden);
    none.textContent = `Tidak ada alat bernama "${search.value.trim()}".`;
  }
  placeCards();
  document.addEventListener('app:pins', placeCards);
  search.addEventListener('input', filterCards);
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') tools.querySelector('.hub-slot:not([hidden]) .hub-card')?.click();
    if (e.key === 'Escape') {
      search.value = '';
      search.dispatchEvent(new Event('input'));
    }
  });

  const home = $('view-home');
  const tipCard = el('div.home-default', { hidden: true });
  home.replaceChildren(
    el(
      'header.view-header',
      {},
      el('div', {}, el('h1.view-title', {}, 'PDF Studio Pro'), el('p.view-subtitle', {}, 'Baca, edit, dan amankan PDF. Semua diproses di komputer ini.')),
      el(
        'div.header-actions',
        {},
        el('button.btn', { type: 'button', onclick: () => S.run('create-pdf') }, 'Buat PDF'),
        el('button.btn.btn-primary', { type: 'button', onclick: R.pickAndOpen }, 'Buka PDF')
      )
    ),
    el('div.view-body', {}, tipCard, recentList(6), el('div.home-head', {}, el('h2', {}, 'Semua alat'), search), tools, none)
  );

  // Seret PDF ke beranda langsung membukanya di pembaca.
  home.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    home.classList.add('dropping');
  });
  home.addEventListener('dragleave', (e) => !home.contains(e.relatedTarget) && home.classList.remove('dropping'));
  home.addEventListener('drop', (e) => {
    home.classList.remove('dropping');
    R.openDropped(e);
  });

  document.addEventListener('app:view', (e) => e.detail === 'home' && refreshRecent());

  // Sarannya bisa saja baru dikerjakan di Pengaturan Windows.
  window.addEventListener('focus', () => !tipCard.hidden && S.syncHomeCard());

  /** Satu saran pemasangan di Windows, hanya di aplikasi terpasang: yang belum dinyalakan dan belum ditutup pengguna. */
  S.syncHomeCard = async () => {
    const [standard, menu, settings] = await Promise.all([api.getDefaultPdfStatus(), api.getShellMenuStatus(), api.getSettings()]);
    const tips = [
      {
        show: menu.supported && (!menu.enabled || menu.inSubmenu) && !settings.hideShellMenuCard,
        ico: 'layers',
        title: 'Gabungkan file langsung dari klik kanan',
        text: 'Tampilkan "Gabungkan di PDF Studio Pro" di menu utama klik kanan Windows 11.',
        action: 'Tampilkan',
        run: S.showShellMenu,
        hide: 'hideShellMenuCard',
      },
      {
        show: standard.isPackaged && !standard.isDefault && !settings.hideDefaultCard,
        ico: 'file',
        title: 'Buka semua PDF dengan PDF Studio Pro',
        text: 'Klik dua kali file PDF di Windows akan membukanya di sini.',
        action: 'Jadikan Default',
        run: S.showDefaultApp,
        hide: 'hideDefaultCard',
      },
    ];
    const tip = tips.find((t) => t.show);
    tipCard.hidden = !tip;
    // Saran yang sama tidak digambar ulang: klik yang membawa jendela ini ke depan bisa sedang menekan tombolnya.
    if (!tip || tipCard.dataset.tip === tip.hide) return;
    tipCard.dataset.tip = tip.hide;
    tipCard.replaceChildren(
      icon(tip.ico, 18),
      el('div', {}, el('strong', {}, tip.title), el('span', {}, tip.text)),
      el('button.btn.btn-sm', { type: 'button', onclick: () => tip.run() }, tip.action),
      iconButton('close', 'Jangan tampilkan lagi', async () => {
        await api.setSettings({ [tip.hide]: true });
        S.syncHomeCard();
      })
    );
  };

  // ---------------------------------------------------------------------------
  // Layar awal pembaca
  // ---------------------------------------------------------------------------
  R.emptyState = () =>
    el(
      'div.rd-card-wrap',
      {},
      el(
        'div.rd-start',
        {},
        el('div.rd-drop', {}, icon('file', 26), el('h2', {}, 'Buka PDF untuk mulai membaca'), el('p', {}, 'Pilih file, atau seret PDF ke jendela ini.'), el('button.btn.btn-primary', { type: 'button', onclick: R.pickAndOpen }, 'Buka PDF')),
        recentList(5)
      )
    );

  // ---------------------------------------------------------------------------
  // Bilah kiri bisa diciutkan menjadi ikon saja. Membaca butuh ruang, jadi begitu ada dokumen di pembaca bilah ini
  // ringkas, kecuali pengguna melebarkannya; pilihan itu diingat terpisah untuk membaca dan untuk tampilan lain.
  // Di jendela sempit alat lain juga mulai ringkas, dan di yang tersempit beranda pun begitu; membukanya di sana tidak mengubah pilihan itu.
  // ---------------------------------------------------------------------------
  const shell = document.querySelector('.app-shell');
  for (const button of shell.querySelectorAll('.nav-item')) button.title = button.querySelector('span').textContent;
  const slim = { reader: true, tools: false };
  const place = () => (R.isVisible() && R.active ? 'reader' : 'tools');
  const narrow = matchMedia('(max-width: 1100px)');
  const tight = matchMedia('(max-width: 760px)');
  let widened = false;
  const squeezed = () => narrow.matches && !R.isVisible() && (tight.matches || !document.querySelector('#view-home.active'));
  const isSlim = () => slim[place()] || (squeezed() && !widened);
  const slimButton = iconButton('panel', 'Ciutkan bilah alat', () => {
    const widen = isSlim();
    widened = widen;
    if (slim[place()] || !squeezed()) {
      slim[place()] = !widen;
      api.setSettings({ navSlim: slim });
    }
    syncSlim();
  }, { className: 'tb nav-slim-btn' });
  shell.querySelector('.brand').append(slimButton);
  narrow.addEventListener('change', syncSlim);
  tight.addEventListener('change', syncSlim);
  function syncSlim() {
    const on = isSlim();
    shell.classList.toggle('nav-slim', on);
    slimButton.title = on ? 'Lebarkan bilah alat' : 'Ciutkan bilah alat';
    slimButton.setAttribute('aria-label', slimButton.title);
    // Tinggi butir menu berubah, jadi yang aktif bisa tergeser keluar dari daftar.
    document.querySelector('.nav-item.active')?.scrollIntoView({ block: 'nearest' });
    syncFade();
  }
  /** Bilah gulirnya tidak tampil saat ringkas; tepi yang memudar menandakan masih ada alat di atas atau di bawahnya. */
  const navList = shell.querySelector('.nav-list');
  function syncFade() {
    navList.classList.toggle('more-above', navList.scrollTop > 2);
    navList.classList.toggle('more-below', navList.scrollTop + navList.clientHeight < navList.scrollHeight - 2);
  }
  navList.addEventListener('scroll', syncFade, { passive: true });
  new ResizeObserver(syncFade).observe(navList);
  document.addEventListener('app:view', syncSlim);
  document.addEventListener('app:pins', syncFade);
  R.on('host', syncSlim);
  R.on('ready', (settings) => {
    Object.assign(slim, settings.navSlim);
    syncSlim();
    refreshRecent();
  });
})();
