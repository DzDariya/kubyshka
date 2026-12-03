'use strict';
/**
 * Резервное копирование базы данных вручную (ТЗ п.16).
 * Использует VACUUM INTO — корректную копию даже при работающем сервере (WAL).
 * Запуск: npm run backup
 * Результат: <BACKUP_DIR|data/backups>/<имя базы>-ГГГГММДД-ЧЧММСС.db
 * Старые копии подрезаются до backups.KEEP (хранится 14 последних).
 */
const path = require('node:path');
const backups = require('./domain/backups');

try {
  const b = backups.createBackup();
  const removed = backups.pruneBackups();
  console.log(`Резервная копия создана: ${path.join(backups.backupDir(), b.name)} (${b.size_bytes} байт)`);
  if (removed > 0) console.log(`Удалено старых копий: ${removed} (хранится ${backups.KEEP} последних).`);
} catch (err) {
  console.error('Ошибка создания резервной копии:', err.message);
  process.exit(1);
}
