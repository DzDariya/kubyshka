'use strict';
/**
 * Цели и накопления (ТЗ п.9).
 *
 * Резерв — внутреннее резервирование денег, а не расход:
 *   reserve: доступно −X, зарезервировано +X (общая сумма денег не меняется);
 *   return:  зарезервировано −X, доступно +X (деньги возвращаются в свободный остаток);
 *   usage:   зарезервировано −X (деньги физически ушли на цель; общая сумма уменьшается,
 *            расходом на потребление НЕ считается — учитывается отдельно как целевое использование).
 * Деньги на цели исключены из свободного остатка кубышки, т.к. лежат в корзине reserved.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireDateISO, requireKopecks, requireString, requireCondition } = require('./errors');
const { postEntries, deleteByRef, walletAvailable, walletReserved } = require('./ledger');

function goalTotals(familyId) {
  const db = getDb();
  const rows = db.prepare(`SELECT goal_id, COALESCE(SUM(amount_kopecks), 0) AS reserved
                           FROM ledger_entries WHERE family_id = ? AND bucket = 'reserved' AND goal_id IS NOT NULL
                           GROUP BY goal_id`).all(familyId);
  const map = new Map();
  for (const r of rows) map.set(r.goal_id, r.reserved);
  return map;
}

function rowToGoal(row, totals) {
  const saved = totals.get(row.id) || 0;
  const target = row.target_amount_kopecks;
  return {
    id: row.id,
    family_id: row.family_id,
    name: row.name,
    target_amount_kopecks: target,
    target_date: row.target_date,
    priority: row.priority,
    archived: !!row.archived,
    saved_kopecks: saved,
    progress_pct: target ? Math.min(100, Math.round((saved / target) * 1000) / 10) : null,
    remaining_kopecks: target ? Math.max(0, target - saved) : null,
    created_at: row.created_at,
  };
}

function getGoalRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM goals WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Цель не найдена.');
  return row;
}

function validateGoalPayload(payload, { partial = false } = {}) {
  const out = {};
  if (!partial || payload.name !== undefined) out.name = requireString(payload.name, 'название цели', { maxLength: 200 });
  if (payload.target_amount_kopecks !== undefined) {
    if (payload.target_amount_kopecks === null) out.target_amount_kopecks = null;
    else out.target_amount_kopecks = requireKopecks(payload.target_amount_kopecks, 'целевая сумма');
  } else if (!partial) {
    out.target_amount_kopecks = null;
  }
  if (payload.target_date !== undefined) {
    if (payload.target_date === null) out.target_date = null;
    else out.target_date = requireDateISO(payload.target_date, 'желаемый срок');
  } else if (!partial) {
    out.target_date = null;
  }
  if (payload.priority !== undefined) {
    const p = Number(payload.priority);
    if (!Number.isInteger(p) || p < 1 || p > 5) throw badRequest('Приоритет — число от 1 до 5.');
    out.priority = p;
  } else if (!partial) {
    out.priority = 3;
  }
  return out;
}

function createGoal(familyId, payload) {
  return withTransaction(() => {
    const f = validateGoalPayload(payload);
    const res = getDb().prepare(`INSERT INTO goals (family_id, name, target_amount_kopecks, target_date, priority)
                                 VALUES (?, ?, ?, ?, ?)`)
      .run(familyId, f.name, f.target_amount_kopecks, f.target_date, f.priority);
    const id = Number(res.lastInsertRowid);
    return rowToGoal(getGoalRow(familyId, id), goalTotals(familyId));
  });
}

function updateGoal(familyId, id, payload) {
  return withTransaction(() => {
    getGoalRow(familyId, id);
    const f = validateGoalPayload(payload, { partial: true });
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(f)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length === 0) return rowToGoal(getGoalRow(familyId, id), goalTotals(familyId));
    vals.push(id);
    getDb().prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return rowToGoal(getGoalRow(familyId, id), goalTotals(familyId));
  });
}

function deleteGoal(familyId, id) {
  return withTransaction(() => {
    const row = getGoalRow(familyId, id);
    const saved = goalTotals(familyId).get(row.id) || 0;
    requireCondition(saved === 0, 'Нельзя удалить цель с зарезервированными средствами. Сначала снимите резерв.');
    const db = getDb();
    // убрать возможные остаточные проводки по цели и саму цель
    db.prepare('DELETE FROM ledger_entries WHERE goal_id = ?').run(id);
    db.prepare('DELETE FROM goals WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listGoals(familyId, { includeArchived = false } = {}) {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM goals WHERE family_id = ? ${includeArchived ? '' : 'AND archived = 0'}
                           ORDER BY priority ASC, id ASC`).all(familyId);
  const totals = goalTotals(familyId);
  return rows.map((r) => rowToGoal(r, totals));
}

function getGoal(familyId, id) {
  return rowToGoal(getGoalRow(familyId, id), goalTotals(familyId));
}

function validateGoalOp(familyId, payload, type) {
  const db = getDb();
  const goal = getGoalRow(familyId, payload.goal_id);
  const walletId = payload.wallet_id;
  const w = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(walletId, familyId);
  if (!w) throw badRequest('Кошелёк не найден или архивирован.');
  const amount = requireKopecks(payload.amount_kopecks, 'сумма');
  if (type === 'reserve') {
    const available = walletAvailable(w.id);
    requireCondition(available >= amount,
      `Недостаточно доступных средств в кошельке «${w.name}»: доступно ${available} коп., резерв ${amount} коп.`);
  } else {
    const reserved = walletReserved(w.id, goal.id);
    requireCondition(reserved >= amount,
      `На цели «${goal.name}» в кошельке «${w.name}» зарезервировано ${reserved} коп., запрошено ${amount} коп.`);
  }
  return { goal, wallet: w, amount };
}

/** Резервирование денег на цель */
function reserveOnGoal(familyId, payload, requestId = null) {
  return withTransaction(() => {
    const db = getDb();
    const { goal, wallet, amount } = validateGoalOp(familyId, payload, 'reserve');
    const res = db.prepare(`INSERT INTO goal_transactions (family_id, goal_id, type, amount_kopecks, wallet_id, comment, request_id)
                            VALUES (?, ?, 'reserve', ?, ?, ?, ?)`)
      .run(familyId, goal.id, amount, wallet.id, payload.comment ?? null, requestId);
    const id = Number(res.lastInsertRowid);
    postEntries(familyId, { type: 'goal_transaction', id }, [
      { walletId: wallet.id, amountKopecks: -amount, bucket: 'available', goalId: goal.id, opType: 'goal_reserve', memo: 'Резерв на цель' },
      { walletId: wallet.id, amountKopecks: amount, bucket: 'reserved', goalId: goal.id, opType: 'goal_reserve', memo: 'Резерв на цель' },
    ]);
    return { transaction_id: id, goal: getGoal(familyId, goal.id) };
  });
}

/** Возврат резерва в свободные средства */
function returnFromGoal(familyId, payload, requestId = null) {
  return withTransaction(() => {
    const db = getDb();
    const { goal, wallet, amount } = validateGoalOp(familyId, payload, 'return');
    const res = db.prepare(`INSERT INTO goal_transactions (family_id, goal_id, type, amount_kopecks, wallet_id, comment, request_id)
                            VALUES (?, ?, 'return', ?, ?, ?, ?)`)
      .run(familyId, goal.id, amount, wallet.id, payload.comment ?? null, requestId);
    const id = Number(res.lastInsertRowid);
    postEntries(familyId, { type: 'goal_transaction', id }, [
      { walletId: wallet.id, amountKopecks: -amount, bucket: 'reserved', goalId: goal.id, opType: 'goal_return', memo: 'Возврат из резерва' },
      { walletId: wallet.id, amountKopecks: amount, bucket: 'available', goalId: goal.id, opType: 'goal_return', memo: 'Возврат из резерва' },
    ]);
    return { transaction_id: id, goal: getGoal(familyId, goal.id) };
  });
}

/** Целевое использование: деньги физически ушли на цель */
function useGoalFunds(familyId, payload, requestId = null) {
  return withTransaction(() => {
    const db = getDb();
    const { goal, wallet, amount } = validateGoalOp(familyId, payload, 'usage');
    const res = db.prepare(`INSERT INTO goal_transactions (family_id, goal_id, type, amount_kopecks, wallet_id, comment, request_id)
                            VALUES (?, ?, 'usage', ?, ?, ?, ?)`)
      .run(familyId, goal.id, amount, wallet.id, payload.comment ?? null, requestId);
    const id = Number(res.lastInsertRowid);
    postEntries(familyId, { type: 'goal_transaction', id }, [
      { walletId: wallet.id, amountKopecks: -amount, bucket: 'reserved', goalId: goal.id, opType: 'goal_usage', memo: 'Целевое использование' },
    ]);
    return { transaction_id: id, goal: getGoal(familyId, goal.id) };
  });
}

/** История операций по цели */
function goalHistory(familyId, goalId) {
  getGoalRow(familyId, goalId);
  const db = getDb();
  const rows = db.prepare(`SELECT gt.*, w.name AS wallet_name FROM goal_transactions gt
                           JOIN wallets w ON w.id = gt.wallet_id
                           WHERE gt.family_id = ? AND gt.goal_id = ?
                           ORDER BY gt.created_at DESC, gt.id DESC`).all(familyId, goalId);
  const labels = { reserve: 'Резервирование', return: 'Возврат в свободные', usage: 'Целевое использование' };
  return rows.map((r) => ({
    id: r.id,
    type: r.type,
    type_label: labels[r.type],
    amount_kopecks: r.amount_kopecks,
    wallet_id: r.wallet_id,
    wallet_name: r.wallet_name,
    comment: r.comment,
    created_at: r.created_at,
  }));
}

module.exports = { createGoal, updateGoal, deleteGoal, listGoals, getGoal, reserveOnGoal, returnFromGoal, useGoalFunds, goalHistory, goalTotals };
