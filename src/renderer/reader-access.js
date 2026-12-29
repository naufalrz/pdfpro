// ============================================================================
// Halaman untuk pembaca layar dan papan ketik.
//
// Halaman digambar sebagai gambar, jadi teks dan tautannya ditaruh sekali lagi di atasnya sebagai elemen tembus
// pandang: page.words = { root, lines, links }. Lapisan ini hanya untuk Narrator dan sejenisnya serta tombol Tab.
// Tetikus dan jari tidak pernah mengenainya; klik tautan tetap diurus reader-text.js.
//
// Tab utama ditangani lewat kejadian pembaca. Sisi samping tidak mengirim kejadian itu, karena yang mendengarnya
// menganggapnya tab utama; reader-split.js memanggil R.access sendiri untuk sisinya.
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;
  const { el, debounce, say } = S.ui;

  const NO_TEXT = 'Tidak ada teks yang terbaca di halaman ini. Kalau halamannya hasil scan, jalankan Kenali Teks (OCR) supaya isinya bisa dibacakan.';
  const FAILED = 'Teks halaman ini gagal dibaca, jadi belum bisa dibacakan. Tutup lalu buka lagi dokumennya untuk mencoba lagi.';
  const LONGEST_ADDRESS = 120;

  // ---------------------------------------------------------------------------
  // Paragraf dan judul
  // ---------------------------------------------------------------------------
  const boxOf = (words) => {
    const x0 = Math.min(...words.map((w) => w.x));
    const y0 = Math.min(...words.map((w) => w.y));
    return { x: x0, y: y0, w: Math.max(...words.map((w) => w.x + w.w)) - x0, h: Math.max(...words.map((w) => w.y + w.h)) - y0 };
  };
  const BULLET = /^(?:[(]?(?:\d{1,3}|[a-z])[.)]|[•‣▪●○\-–—*])$/i;

  /** Baris ini melanjutkan paragraf di atasnya: hurufnya sama besar, rapat, dan bukan butir baru. */
  function continues(block, line, box) {
    if (block.heading || line.heading) return block.heading?.id === line.heading?.id;
    const last = block.last;
    const apart = box.y - (last.y + last.h);
    const beside = box.x > last.x + last.w || last.x > box.x + box.w;
    return !block.a && !line.a && box.y > last.y + last.h / 2 && apart < last.h * 0.5 && !beside && Math.abs(line.words[0].s - block.size) < 0.6 && !BULLET.test(line.words[0].t);
  }

  /** Baris-baris halaman menjadi paragraf dan judul, dalam urutan yang sama dengan Bacakan Teks. */
  function blocksOf(lines) {
    const blocks = [];
    for (const line of lines) {
      const box = boxOf(line.words);
      const block = blocks.at(-1);
      if (block && continues(block, line, box)) block.words.push(...line.words);
      else blocks.push({ heading: line.heading, a: line.a, size: line.words[0].s, words: [...line.words] });
      blocks.at(-1).last = box;
    }
    return blocks;
  }

  /** "per-" di akhir baris disambung lagi dengan kata sesudahnya, tanda hubungnya tetap ("anak-anak"). */
  const textOf = (words) => words.map((w) => w.t).join(' ').replace(/(\p{L}-) (?=\p{Ll})/gu, '$1');

  // ---------------------------------------------------------------------------
  // Tautan
  // ---------------------------------------------------------------------------
  function nameOf(tab, link, text) {
    const address = String(link.uri || '').replace(/^mailto:/i, '');
    const short = address.length > LONGEST_ADDRESS ? `${address.slice(0, LONGEST_ADDRESS)}…` : address;
    const goal = { page: `ke halaman ${tab.info.pages[link.targetPage]?.label}`, email: `kirim email ke ${short}`, file: 'ke file lain' }[link.kind] || `ke ${short}`;
    if (!text) return goal[0].toUpperCase() + goal.slice(1);
    // Alamat yang sudah tertulis di halaman tidak perlu disebut dua kali.
    return link.kind !== 'page' && address.replace(/\/$/, '').endsWith(text.replace(/\/$/, '')) ? short : `${text}, ${goal}`;
  }

  async function open(tab, link) {
    await R.follow(tab, link);
    // Fokus ikut ke halaman tujuan, supaya pembaca layar melanjutkan dari sana dan bukan dari tautannya.
    const page = link.kind === 'page' && tab.view.mounted.get(link.targetPage);
    if (!page) return;
    page.root.tabIndex = -1; // hanya selama dipegang: klik di halaman tidak boleh memindahkan fokus ke sini
    page.root.addEventListener('blur', () => page.root.removeAttribute('tabindex'), { once: true });
    page.root.focus({ preventScroll: true });
  }

  // Tautan yang fokusnya hanya kembali (jendela diaktifkan lagi, atau lapisannya disusun ulang) tidak menarik halaman ke tempatnya.
  let resting = null;
  /** Petunjuknya tampil di sisi tempat tautannya berada. */
  const hint = (tab, text) => (tab.owner ? R.sideHint : R.hint)(text);

  /** @param box kotak elemen pembungkusnya, dalam 0..1 halaman */
  function linkNode(tab, page, link, text, box = { x: 0, y: 0, w: 1, h: 1 }) {
    const share = (v) => `${v * 100}%`;
    return el(
      'a.dv-link',
      {
        href: '#',
        'aria-label': nameOf(tab, link, text),
        dataset: { link: link.index },
        style: { left: share((link.xNorm - box.x) / box.w), top: share((link.yNorm - box.y) / box.h), width: share(link.wNorm / box.w), height: share(link.hNorm / box.h) },
        onclick: (e) => {
          e.preventDefault();
          open(tab, link);
        },
        onfocus: (e) => {
          if (resting !== e.currentTarget) tab.view.reveal(page.index, link);
          resting = null;
          hint(tab, R.linkHint(tab, link));
        },
        onblur: (e) => {
          resting = document.activeElement === e.currentTarget ? e.currentTarget : null; // jendelanya yang ditinggalkan, bukan tautannya
          hint(tab, '');
        },
      },
      text
    );
  }

  // ---------------------------------------------------------------------------
  // Lapisan satu halaman
  // ---------------------------------------------------------------------------
  function blockNode(tab, page, block, links, used) {
    const box = boxOf(block.words);
    const linkOf = (w) => links.findIndex((l) => w.x + w.w / 2 >= l.xNorm && w.x + w.w / 2 <= l.xNorm + l.wNorm && w.y + w.h / 2 >= l.yNorm && w.y + w.h / 2 <= l.yNorm + l.hNorm);
    const runs = [];
    for (const w of block.words) {
      const at = linkOf(w);
      if (runs.at(-1)?.at === at) runs.at(-1).words.push(w);
      else runs.push({ at, words: [w] });
    }
    const parts = runs.flatMap(({ at, words }) => {
      const text = textOf(words);
      if (at < 0 || used.has(at)) return [text, ' '];
      used.add(at);
      return [linkNode(tab, page, links[at], text, box), ' '];
    });
    const role = block.heading ? { role: 'heading', 'aria-level': block.heading.level } : { role: 'paragraph' };
    const node = el('div', { ...role, style: { left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` } }, parts);
    node.normalize();
    return { node, y: box.y };
  }

  function draw(tab, page) {
    if (tab.view.mounted.get(page.index) !== page) return;
    const lines = R.textNow(tab, page.index);
    const links = R.objectsNow(tab, page.index)?.links;
    if (!lines || !links) return; // menunggu keduanya, supaya tautan tidak terbaca tanpa kata-katanya
    const old = page.words;
    if (old && old.lines === lines && JSON.stringify(old.links) === JSON.stringify(links)) return;
    const used = new Set();
    const blocks = blocksOf(lines).map((block) => blockNode(tab, page, block, links, used));
    // Tautan pada gambar atau tempat kosong tidak punya kata; urutannya mengikuti letaknya di halaman.
    links.forEach((link, i) => {
      if (used.has(i)) return;
      const before = blocks.findIndex((b) => b.y > link.yNorm);
      blocks.splice(before < 0 ? blocks.length : before, 0, { node: linkNode(tab, page, link, ''), y: link.yNorm });
    });
    if (!lines.length) blocks.push({ node: el('div', { role: 'paragraph' }, lines.failed ? FAILED : NO_TEXT) });
    const root = el('div.dv-words', {}, blocks.map((b) => b.node));
    const held = old?.root.contains(document.activeElement) ? document.activeElement.dataset.link : null;
    old?.root.remove();
    page.overlay.prepend(root);
    page.words = { root, lines, links };
    if (held !== null) {
      resting = root.querySelector(`[data-link="${held}"]`);
      (resting || tab.view.root).focus({ preventScroll: true });
    }
  }

  /** Disusun di sela pekerjaan lain, supaya menggulir tidak pernah menunggunya. */
  const drawSoon = (tab, page) => requestIdleCallback(() => draw(tab, page), { timeout: 600 });

  const pageName = (tab, i) => {
    const { pages, pageCount } = tab.info;
    const own = String(i + 1);
    return pages[i].label === own ? `Halaman ${own} dari ${pageCount}` : `Halaman ${pages[i].label}, urutan ${own} dari ${pageCount}`;
  };

  const mount = (tab, page) => {
    page.root.setAttribute('role', 'region');
    page.root.setAttribute('aria-label', pageName(tab, page.index));
  };
  /** Setiap halaman yang tampak, juga di tab yang terlihat tetapi bukan tab aktif. */
  const load = async (tab, page) => {
    if (tab.view.root.hidden) return;
    await R.text(tab, page.index);
    drawSoon(tab, page);
  };
  /** Halamannya bernomor lain, sedangkan elemennya masih yang tadi. */
  const renumber = (tab) => {
    for (const page of tab.view.mounted.values()) {
      page.root.setAttribute('aria-label', pageName(tab, page.index));
      if (page.words) page.words.lines = undefined; // tautannya menyebut nomor halaman, jadi namanya disusun lagi
    }
  };
  /** Halaman disisipkan, dihapus, atau dipindahkan. */
  const rearranged = (tab) => {
    renumber(tab);
    for (const page of tab.view.mounted.values()) load(tab, page);
  };
  /** Yang memegang fokus sedang dilepas dari layar: papan ketik tetap di dokumennya. */
  const unmount = (tab, page) => {
    const node = document.activeElement;
    if (page.root.contains(node)) tab.view.root.focus({ preventScroll: true }); // tautan, atau kolom formulir yang halamannya ditinggalkan F3
  };
  R.on('mount', mount);
  R.on('unmount', unmount);
  R.on('painted', load);
  R.on('objects', drawSoon);
  R.on('change', (tab, { structure }) => structure && rearranged(tab));

  // ---------------------------------------------------------------------------
  // Nomor halaman
  // ---------------------------------------------------------------------------
  /** Diucapkan sesudah gulirannya berhenti. Yang sudah diumumkan karena fokusnya pindah ke sana tidak diulang, begitu juga selama Bacakan Teks. */
  let told = {};
  const tellPage = debounce(() => {
    const tab = R.looking();
    if (!tab || !R.isVisible() || window.speechSynthesis.speaking) return;
    const i = tab.view.current;
    if (told.tab === tab && told.page === i) return;
    told = { tab, page: i };
    if (document.activeElement !== tab.view.mounted.get(i)?.root) say(pageName(tab, i));
  }, 700);
  /** Hanya sisi yang sedang dilihat yang diucapkan. Satu dokumen bisa tampil di kedua sisi, dan yang satunya ikut bergeser. */
  const tell = (look) => look === R.looking() && tellPage();
  R.on('page', tell);

  const nameView = (tab) => tab.view.root.setAttribute('aria-label', `Isi ${tab.fileName}`);
  R.on('tab', (tab) => {
    if (tab) nameView(tab);
    tellPage();
  });
  // Isinya dipasang ulang: Simpan Sebagai memberi nama lain, dan file yang diubah program lain bisa bernomor halaman lain.
  R.on('document', (tab) => {
    nameView(tab);
    renumber(tab); // teksnya disusun lagi begitu halamannya tergambar
  });

  R.access = { mount, unmount, load, draw: drawSoon, renumber, rearranged, tell };
})();
