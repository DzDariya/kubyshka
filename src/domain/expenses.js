'use strict';
/**
 * Расходы (ТЗ п.6).
 *  - scope='family'  — расход из кубышки: кошелёк обязан принадлежать семье,
 *    уменьшает семейный остаток, попадает в семейную аналитику.
 *  - scope='personal' — личный расход участника из его кошелька,
 *    НЕ попадает в семейные расходы.
 * Остаток кошелька не уходит в минус: проверяем доступный остаток.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireDateISO, requireKopecks, requireString, requireCondition } = require('./errors');
const { postEntries, deleteByRef, walletAvailable } = require('./ledger');

function loadNames(familyId) {
  const db = getDb();
  const members = new Map(db.prepare('SELECT id, name FROM members WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name]));
  const categories = new Map(db.prepare('SELECT id, name FROM categories WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name]));
  return { members, categories };
}

function rowToExpense(row, names) {
  return {
    id: row.id,
    family_id: row.family_id,
    scope: row.scope,
    scope_label: row.scope === 'family' ? 'Семейный' : 'Личный',
    member_id: row.member_id,
    member_name: names.members.get(row.member_id) || '',
    wallet_id: row.wallet_id,
    category_id: row.category_id,
    category_name: row.category_id ? names.categories.get(row.category_id) || null : null,
    amount_kopecks: row.amount_kopecks,
    spent_at: row.spent_at,
    purpose: row.purpose,
    comment: row.comment,
    obligation_period_id: row.obligation_period_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function getExpenseRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM expenses WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Расход не найден.');
  return row;
}

function validateExpensePayload(familyId, payload, { partial = false, ignoreExpenseId = null } = {}) {
  const db = getDb();
  const out = {};
  if (!partial || payload.scope !== undefined) {
    if (!['family', 'personal'].includes(payload.scope)) throw badRequest('Тип расхода: семейный или личный.');
    out.scope = payload.scope;
  }
  if (!partial || payload.member_id !== undefined) {
    const m = db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ? AND archived = 0').get(payload.member_id, familyId);
    if (!m) throw badRequest('Участник не найден или архивирован.');
    out.member_id = m.id;
  }
  if (!partial || payload.wallet_id !== undefined) {
    const w = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(payload.wallet_id, familyId);
    if (!w) throw badRequest('Кошелёк не найден или архивирован.');
    out.wallet_id = w.id;
    out._wallet = w;
  }
  if (!partial || payload.category_id !== undefined) {
    if (payload.category_id === null || payload.category_id === undefined) {
      out.category_id = null;
    } else {
      const c = db.prepare('SELECT id FROM categories WHERE id = ? AND family_id = ?').get(payload.category_id, familyId);
      if (!c) throw badRequest('Категория не найдена.');
      out.category_id = c.id;
    }
  }
  if (!partial || payload.amount_kopecks !== undefined) out.amount_kopecks = requireKopecks(payload.amount_kopecks, 'сумма');
  if (!partial || payload.spent_at !== undefined) out.spent_at = requireDateISO(payload.spent_at, 'дата расхода');
  if (payload.purpose !== undefined) {
    out.purpose = payload.purpose === null || payload.purpose === '' ? null : requireString(payload.purpose, 'назначение', { maxLength: 500 });
  }
  if (payload.comment !== undefined) {
    out.comment = payload.comment === null || payload.comment === '' ? null : requireString(payload.comment, 'комментарий', { maxLength: 1000 });
  }
  return out;
}

/** Проверить, что кошелёк соответствует типу расхода и хватает доступных средств */
function checkWalletForExpense(wallet, scope, memberId, amount, ignoreExpenseId) {
  if (scope === 'family' && wallet.owner_type !== 'family') {
    throw badRequest('Семейный расход оплачивается из кошелька кубышки. Для личного кошелька выберите личный расход.');
  }
  if (scope === 'personal' && wallet.owner_member_id !== memberId) {
    throw badRequest('Личный расход списывается с личного кошелька этого участника.');
  }
  let available = walletAvailable(wallet.id);
  if (ignoreExpenseId) {
    // при редактировании учитываем, что старая проводка будет удалена
    const old = getDb().prepare('SELECT wallet_id, amount_kopecks FROM expenses WHERE id = ?').get(ignoreExpenseId);
    if (old && old.wallet_id === wallet.id) available += old.amount_kopecks;
  }
  requireCondition(
    available >= amount,
    `Недостаточно доступных средств в кошельке «${wallet.name}»: доступно ${available} коп., расход ${amount} коп.`
  );
}

function createExpense(familyId, payload, requestId = null) {
  if (requestId) {
    const existed = getDb().prepare('SELECT id FROM expenses WHERE request_id = ?').get(requestId);
    if (existed) return rowToExpense(getExpenseRow(familyId, existed.id), loadNames(familyId));
  }
  return withTransaction(() => {
    const db = getDb();
    const f = validateExpensePayload(familyId, payload);
    checkWalletForExpense(f._wallet, f.scope, f.member_id, f.amount_kopecks, null);
    const res = db.prepare(`INSERT INTO expenses
      (family_id, scope, member_id, wallet_id, category_id, amount_kopecks, spent_at, purpose, comment, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(familyId, f.scope, f.member_id, f.wallet_id, f.category_id ?? null,
        f.amount_kopecks, f.spent_at, f.purpose ?? null, f.comment ?? null, requestId);
    const id = Number(res.lastInsertRowid);
    postEntries(familyId, { type: 'expense', id }, [
      { walletId: f.wallet_id, amountKopecks: -f.amount_kopecks, opType: 'expense', memo: `Расход: ${f.amount_kopecks} коп.` },
    ]);
    return rowToExpense(getExpenseRow(familyId, id), loadNames(familyId));
  });
}

function updateExpense(familyId, id, payload) {
  return withTransaction(() => {
    const row = getExpenseRow(familyId, id);
    const f = validateExpensePayload(familyId, payload, { partial: true, ignoreExpenseId: id });
    const scope = f.scope ?? row.scope;
    const memberId = f.member_id ?? row.member_id;
    const walletId = f.wallet_id ?? row.wallet_id;
    const amount = f.amount_kopecks ?? row.amount_kopecks;
    const db = getDb();
    const wallet = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ?').get(walletId, familyId);
    if (!wallet) throw badRequest('Кошелёк не найден.');
    // Сначала убираем старые проводки, затем проверяем новый остаток
    deleteByRef('expense', id);
    checkWalletForExpense(wallet, scope, memberId, amount, id);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(f)) {
      if (k.startsWith('_')) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    sets.push("updated_at = datetime('now')");
    vals.push(id);
    db.prepare(`UPDATE expenses SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    postEntries(familyId, { type: 'expense', id }, [
      { walletId, amountKopecks: -amount, opType: 'expense', memo: `Расход: ${amount} коп.` },
    ]);
    return rowToExpense(getExpenseRow(familyId, id), loadNames(familyId));
  });
}

/**
 * Удалить расход. Если он был создан из оплаты обязательства —
 * период обязательства возвращается в статус «ожидает» (без дублей и потери связей).
 */
function deleteExpense(familyId, id) {
  return withTransaction(() => {
    const row = getExpenseRow(familyId, id);
    const db = getDb();
    if (row.obligation_period_id) {
      db.prepare(`UPDATE obligation_periods SET status = 'pending', expense_id = NULL,
                  paid_amount_kopecks = NULL, paid_at = NULL WHERE id = ? AND expense_id = ?`)
        .run(row.obligation_period_id, id);
    }
    deleteByRef('expense', id);
    db.prepare('DELETE FROM expenses WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listExpenses(familyId, { from, to, memberId, scope, categoryId, limit, viewer = null } = {}) {
  const db = getDb();
  const where = ['e.family_id = ?'];
  const params = [familyId];
  // Разграничение (ТЗ п.8): семейные расходы видят все, личные — только владелец
  if (viewer && viewer.role !== 'admin' && !memberId) {
    where.push(`(e.scope = 'family' OR e.member_id = ${Number(viewer.id)})`);
  }
  if (from) {
    requireDateISO(from, 'дата с');
    where.push('e.spent_at >= ?');
    params.push(from);
  }
  if (to) {
    requireDateISO(to, 'дата по');
    where.push('e.spent_at <= ?');
    params.push(to);
  }
  if (memberId) {
    where.push('e.member_id = ?');
    params.push(memberId);
  }
  if (scope) {
    if (!['family', 'personal'].includes(scope)) throw badRequest('Некорректный тип расхода.');
    where.push('e.scope = ?');
    params.push(scope);
  }
  if (categoryId) {
    where.push('e.category_id = ?');
    params.push(categoryId);
  }
  const lim = limit ? Math.min(Number(limit) || 100, 1000) : 1000;
  const rows = db.prepare(`SELECT e.* FROM expenses e WHERE ${where.join(' AND ')}
                           ORDER BY e.spent_at DESC, e.id DESC LIMIT ?`).all(...params, lim);
  const names = loadNames(familyId);
  return rows.map((r) => rowToExpense(r, names));
}

function getExpense(familyId, id) {
  return rowToExpense(getExpenseRow(familyId, id), loadNames(familyId));
}

module.exports = { createExpense, updateExpense, deleteExpense, listExpenses, getExpense };
