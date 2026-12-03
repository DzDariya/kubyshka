'use strict';
/**
 * Подключение к SQLite через встроенный модуль node:sqlite.
 * Один процесс — одно соединение. Все остатки выводятся из леджера,
 * хранениея отдельных «текущих остатков» в кошельках нет.
 */
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');

let db = null;

function getDb() {
  if (db) return db;
  const dir = path.dirname(config.dbPath);
  fs.mkdirSync(dir, { recursive: true });
  db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  return db;
}

function closeDb() {
  if (db) {
    try {
      db.close();
    } catch {
      /* уже закрыто */
    }
    db = null;
  }
}

/**
 * Выполнить fn внутри транзакции. При ошибке — откат.
 * Вложенные вызовы включаются во внешнюю транзакцию (без двойного BEGIN).
 * Синхронный SQLite, поэтому вся бизнес-логика синхронная.
 */
let txDepth = 0;

function withTransaction(fn) {
  const d = getDb();
  if (txDepth > 0) return fn(d); // вложенный вызов — часть внешней транзакции
  d.exec('BEGIN');
  txDepth += 1;
  try {
    const result = fn(d);
    d.exec('COMMIT');
    txDepth -= 1;
    return result;
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      /* транзакция уже откатилась */
    }
    txDepth -= 1;
    throw err;
  }
}

module.exports = { getDb, closeDb, withTransaction };
