'use strict';
/**
 * Резервные копии базы данных (ТЗ п.16).
 *
 * Копия создаётся через VACUUM INTO — это согласованная копия даже при
 * работающем сервере (WAL-режим), её можно открыть отдельным файлом.
 * Файлы: <BACKUP_DIR|data/backups>/<имя базы>-ГГГГММДД-ЧЧММСС.db
 *
 * Автоматическое копирование: раз в сутки (проверка каждые 6 часов),
 * хранится KEEP последних копий, старые удаляются. Выключается
 * переменной окружения AUTO_BACKUP=0.
 *
 * Ручной запуск: `npm run backup` (см. src/backup.js) либо кнопка
 * «Скачать резервную копию» в Настройках (администратор).
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');

/** Сколько автоматических копий хранить */
const KEEP = 14;
/** Как часто проверять необходимость автокопии (каждые 6 часов) */
const CHECK_MS = 6 * 60 * 60 * 1000;
/** Насколько свежей должна быть последняя копия, чтобы новую не создавать */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

// имя файла копии: без путей и спецсимволов (первый символ — буква/цифра/подчёркивание)
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*\.db$/;
let timer = null;

function backupDir() {
  const dir = process.env.BACKUP_DIR
    ? path.resolve(process.env.BACKUP_DIR)
    : path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function baseName() {
  return path.basename(config.dbPath, '.db').replace(/[^A-Za-z0-9._-]/g, '_') || 'kubyshka';
}

/** Файл копии по имени (защита от путей вида ../../etc/passwd) */
function backupPath(name) {
  if (!NAME_RE.test(String(name || ''))) throw new Error('Некорректное имя файла копии.');
  const p = path.join(backupDir(), name);
  if (path.dirname(p) !== backupDir()) throw new Error('Некорректный путь копии.');
  if (!fs.existsSync(p)) throw new Error('Файл копии не найден.');
  return p;
}

/** Создать копию; возвращает описание файла */
function createBackup() {
  const dir = backupDir();
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  let name = `${baseName()}-${stamp}.db`;
  // защита от коллизии имени (две копии в одну секунду)
  let i = 1;
  while (fs.existsSync(path.join(dir, name))) {
    name = `${baseName()}-${stamp}-${i}.db`;
    i += 1;
  }
  const out = path.join(dir, name);
  const db = require('../db/index').getDb();
  db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
  const st = fs.statSync(out);
  return { name, size_bytes: st.size, created_at: st.mtime.toISOString() };
}

/** Список копий (новые вперёд) */
function listBackups() {
  const dir = backupDir();
  return fs.readdirSync(dir)
    .filter((f) => NAME_RE.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size_bytes: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
}

/** Оставить только KEEP свежих копий; возвращает число удалённых */
function pruneBackups(keep = KEEP) {
  const dir = backupDir();
  const all = listBackups();
  let removed = 0;
  for (const b of all.slice(Math.max(0, keep))) {
    try {
      fs.rmSync(path.join(dir, b.name));
      removed += 1;
    } catch { /* не мешаем работе из-за неудачного удаления */ }
  }
  return removed;
}

/** Последняя копия или null */
function latestBackup() {
  return listBackups()[0] || null;
}

/**
 * Шаг автокопии: создаёт копию, если последней нет или ей больше суток,
 * и подрезает список до KEEP. Идемпотентен.
 */
function autoBackupStep() {
  const latest = latestBackup();
  const age = latest ? Date.now() - Date.parse(latest.created_at) : Infinity;
  if (age < MAX_AGE_MS) return { created: false, latest };
  const created = createBackup();
  pruneBackups();
  return { created: true, latest: created };
}

/** Запуск периодического автокопия (вызывается сервером при старте) */
function startAutoBackup() {
  if (process.env.AUTO_BACKUP === '0' || process.env.AUTO_BACKUP === 'false') return false;
  if (timer) return true;
  try {
    autoBackupStep(); // свежая копия сразу при старте, если её нет
  } catch (err) {
    console.error('[бэкапы] не удалось создать первую копию:', err.message);
  }
  timer = setInterval(() => {
    try {
      const r = autoBackupStep();
      if (r.created) console.log(`[бэкапы] создана автоматическая копия: ${r.latest.name}`);
    } catch (err) {
      console.error('[бэкапы] ошибка автокопии:', err.message);
    }
  }, CHECK_MS);
  if (typeof timer.unref === 'function') timer.unref();
  return true;
}

function stopAutoBackup() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  KEEP, backupDir, backupPath, createBackup, listBackups, pruneBackups,
  latestBackup, autoBackupStep, startAutoBackup, stopAutoBackup,
};
