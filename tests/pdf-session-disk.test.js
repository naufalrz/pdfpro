// Seluruh pengujian sesi pembaca sekali lagi, dengan setiap dokumen dibaca langsung dari filenya seperti yang berukuran ratusan MB.
process.env.PDFPRO_DISK_LIMIT = '0';
require('./pdf-session.test.js');
