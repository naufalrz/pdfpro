// Alat yang bekerja langsung di pembaca. Tampilannya di sini hanya kartu pilih file.
(() => {
  'use strict';
  const S = window.pdfStudio;
  const R = S.reader;

  S.tool('organize', {
    startTitle: 'Pilih PDF yang halamannya akan diatur',
    viewer: false,
    async redirect(t, filePath, options) {
      await R.open(filePath, options);
      R.organize(true);
    },
  });
})();
