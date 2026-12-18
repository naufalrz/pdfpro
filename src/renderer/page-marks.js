// ============================================================================
// PAGE MARKS — tanda di atas halaman yang bisa diklik: kata OCR yang meragukan,
// perbedaan dua dokumen, dan letak temuan. Tanda adalah objek biasa milik alat:
//   { pageIndex, rects:[{ xNorm, yNorm, wNorm, hNorm }], kind, title }
// ============================================================================
(() => {
  'use strict';
  const S = window.pdfStudio;
  const { el } = S.ui;

  class PageMarks {
    /** @param onPick(item) dipanggil saat tanda di halaman diklik */
    constructor(viewer, { onPick } = {}) {
      Object.assign(this, { viewer, onPick, items: [], now: null });
      viewer.on('mount', (page) => this.draw(page));
    }

    set(items) {
      this.items = items;
      this.now = null;
      this.redraw();
    }

    redraw() {
      for (const page of this.viewer.mounted.values()) this.draw(page);
    }

    draw(page) {
      page.overlay.querySelectorAll(':scope > .pm').forEach((n) => n.remove());
      for (const item of this.items) {
        if (item.pageIndex !== page.index) continue;
        for (const r of item.rects) {
          page.overlay.append(
            el(`button.pm.${item.kind || 'note'}${item === this.now ? '.now' : ''}`, {
              type: 'button',
              tabIndex: -1,
              title: item.title || '',
              'aria-label': item.title || 'Tanda',
              style: { left: `${r.xNorm * 100}%`, top: `${r.yNorm * 100}%`, width: `${r.wNorm * 100}%`, height: `${r.hNorm * 100}%` },
              onclick: () => this.onPick?.(item),
            })
          );
        }
      }
    }

    /** Sorot satu tanda dan bawa ke layar bila belum terlihat. null = tidak ada yang disorot. */
    show(item, { scroll = true } = {}) {
      this.now = item;
      this.redraw();
      if (item?.rects.length && scroll) this.viewer.reveal(item.pageIndex, item.rects[0]);
      else if (item && scroll) this.viewer.goTo(item.pageIndex);
    }
  }

  S.PageMarks = PageMarks;
})();
