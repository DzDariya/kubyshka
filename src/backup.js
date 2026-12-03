'use strict';
/**
 * Резервное копирование базы данных (ТЗ п.16).
 * Использует VACUUM INTO — корректную копию даже при работающем сервере (WAL).
 * Результат: data/backups/treker-ГГГГММДД-ЧЧММСС.db
 */
const fs = require('node:fs');
const path = require('node:path');
const { getDb } = require('./db/index');
const config = require('./config');

const outDir = path.join(config.dataDir, 'backups');
fs.mkdirSync(outDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const outName = `${path.basename(config.dbPath, '.db')}-${stamp}.db`;
const outPath = path.join(outDir, outName);

try {
  const db = getDb();
  db.exec(`VACUUM INTO '${outPath.replace(/'/g, "''")}'`);
  const size = fs.statSync(outPath).size;
  console.log(`Резервная копия создана: ${outPath} (${size} байт)`);
} catch (err) {
  console.error('Ошибка создания резервной копии:', err.message);
  process.exit(1);
}
