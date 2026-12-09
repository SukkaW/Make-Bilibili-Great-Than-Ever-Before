'use strict';

module.exports = require('eslint-config-sukka').sukka({
  node: {
    files: [
      'eslint.config.js',
      'rollup.config.ts'
    ]
  }
}, {
  rules: {
    'no-restricted-globals': [
      'error',
      'window', // use unsafeWindow instead
      'console' // use logger
    ]
  }
});
