'use strict';
/** CLI: применить миграции к текущей БД. */
const { migrate } = require('./migrate');
const config = require('../config');

try {
  const applied = migrate();
  if (applied.length === 0) {
    console.log(`База данных актуальна: ${config.dbPath}`);
  } else {
    console.log(`Применены миграции: ${applied.join(', ')}\nБД: ${config.dbPath}`);
  }
} catch (err) {
  console.error('Ошибка миграции:', err.message);
  process.exit(1);
}
