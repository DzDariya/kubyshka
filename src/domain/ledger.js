'use strict';
/**
 * Леджер проводок — единственная операция, изменяющая «деньги».
 * Правила:
 *   - каждая финансовая операция оставляет полный набор проводок, ссылающийся на неё (ref);
 *   - исправление операции = удалить её проводки и записать новые (в одной транзакции);
 *   - переводы и резервы дают парные проводки с нулевой суммой по семье.
 */
const { getDb } = require('../db');

/**
 * Записать проводки.
 * entries: [{ walletId, amountKopecks (≠0, знак = направление), bucket?, goalId?, opType, memo? }]
 * ref: { type, id }
 */
function postEntries(familyId, ref, entries) {
  const db = getDb();
  const stmt = db.prepare(`INSERT INTO ledger_entries
    (family_id, wallet_id, amount_kopecks, bucket, goal_id, op_type, ref_type, ref_id, memo)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const ids = [];
  for (const e of entries) {
    if (!Number.isInteger(e.amountKopecks) || e.amountKopecks === 0) {
      throw new Error(`Проводка должна быть ненулевым целым числом копеек: ${JSON.stringify(e)}`);
    }
    const res = stmt.run(
      familyId,
      e.walletId,
      e.amountKopecks,
      e.bucket || 'available',
      e.goalId ?? null,
      e.opType,
      ref.type,
      ref.id,
      e.memo ?? null
    );
    ids.push(Number(res.lastInsertRowid));
  }
  return ids;
}

/** Удалить все проводки операции (перед перезаписью или при удалении операции) */
function deleteByRef(refType, refId) {
  const db = getDb();
  db.prepare('DELETE FROM ledger_entries WHERE ref_type = ? AND ref_id = ?').run(refType, refId);
}

/** Проводки операции (для отладки/просмотра) */
function byRef(refType, refId) {
  const db = getDb();
  return db.prepare('SELECT * FROM ledger_entries WHERE ref_type = ? AND ref_id = ?').all(refType, refId);
}

/** Доступный (нерезервированный) остаток кошелька */
function walletAvailable(walletId) {
  const db = getDb();
  const row = db
    .prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM ledger_entries
              WHERE wallet_id = ? AND bucket = 'available'`)
    .get(walletId);
  return row.s;
}

/** Зарезервированный остаток кошелька (опционально — по конкретной цели) */
function walletReserved(walletId, goalId = null) {
  const db = getDb();
  const row = goalId
    ? db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM ledger_entries
                  WHERE wallet_id = ? AND bucket = 'reserved' AND goal_id = ?`).get(walletId, goalId)
    : db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM ledger_entries
                  WHERE wallet_id = ? AND bucket = 'reserved'`).get(walletId);
  return row.s;
}

/**
 * Сводка по кошелькам семьи.
 * returns: Map walletId -> { available, reserved, total }
 */
function walletBalances(familyId) {
  const db = getDb();
  const rows = db
    .prepare(`SELECT wallet_id,
                     COALESCE(SUM(CASE WHEN bucket = 'available' THEN amount_kopecks ELSE 0 END), 0) AS available,
                     COALESCE(SUM(CASE WHEN bucket = 'reserved' THEN amount_kopecks ELSE 0 END), 0) AS reserved
              FROM ledger_entries WHERE family_id = ? GROUP BY wallet_id`)
    .all(familyId);
  const map = new Map();
  for (const r of rows) {
    map.set(r.wallet_id, { available: r.available, reserved: r.reserved, total: r.available + r.reserved });
  }
  return map;
}

/**
 * Общая сумма денег семьи = SUM всех проводок (все кошельки, все корзины).
 * Инвариант: доходы − расходы − целевые использования = эта сумма.
 */
function familyTotalMoney(familyId) {
  const db = getDb();
  // Кошельки с include_in_budget = 0 (кредитная карта) не входят в «Всего»:
  // это чужие деньги банка. Сами операции с кошельком остаются в расходах,
  // доходах и аналитике — из общего итога исключается только остаток.
  const row = db
    .prepare(`SELECT COALESCE(SUM(e.amount_kopecks), 0) AS s
              FROM ledger_entries e
              LEFT JOIN wallets w ON w.id = e.wallet_id
              WHERE e.family_id = ? AND COALESCE(w.include_in_budget, 1) = 1`)
    .get(familyId);
  return row.s;
}

module.exports = {
  postEntries,
  deleteByRef,
  byRef,
  walletAvailable,
  walletReserved,
  walletBalances,
  familyTotalMoney,
};
