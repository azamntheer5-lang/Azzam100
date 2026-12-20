'use strict';

// نقطة الدخول (Render: npm start). كل المنطق داخل src/
require('./src/app')
  .main()
  .catch((err) => {
    console.error('[fatal]', err && err.message);
    process.exit(1);
  });
