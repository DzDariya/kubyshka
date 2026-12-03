'use strict';
/**
 * Ожидаемые поступления (ТЗ п.16): заранее заведённые поступления,
 * которые ещё не внесены. Статусы: expected → received | canceled.
 * «Внести» создаёт настоящий доход БЕЗ распределения — вся финансовая
 * логика доходов (в т.ч. распределение) остаётся прежней.
 */
const { getDb } = require('../db');
const { badRequest, notFound, requireString, requireDateISO, requireKopecks } = require('./errors');

function rowTo(e, names) {
  return {
    id: e.id,
    title: e.title,
    amount_kopecks: e.amount_kopecks,
    expected_date: e.expected_date,
    status: e.status,
    member_id: e.member_id,
    member_name: names.get(e.member_id) || null,
    income_id: e.income_id,
    created_at: e.created_at,
    updated_at: e.updated_at,
  };
}

function loadNames(familyId) {
  return new Map(getDb().prepare('SELECT id, name FROM members WHERE family_id = ?').all(familyId)
    .map((m) => [m.id, m.name]));
}

function listExpected(familyId, { status, viewer = null } = {}) {
  const where = ['family_id = ?'];
  const params = [familyId];
  if (status) {
    if (!['expected', 'received', 'canceled'].includes(status)) throw badRequest('Некорректный статус.');
    where.push('status = ?');
    params.push(status);
  }
  // обычный участник видит только свои ожидаемые поступления
  if (viewer && viewer.role !== 'admin') {
    where.push('member_id = ?');
    params.push(Number(viewer.id));
  }
  const rows = getDb().prepare(`SELECT * FROM expected_incomes WHERE ${where.join(' AND ')}
                                ORDER BY expected_date ASC, id ASC`).all(...params);
  const names = loadNames(familyId);
  return rows.map((r) => rowTo(r, names));
}

function createExpected(familyId, payload, requestId = null) {
  const title = requireString(payload.title, 'название', { maxLength: 200 });
  const expected_date = requireDateISO(payload.expected_date, 'дата поступления');
  const amount = payload.amount_kopecks === undefined || payload.amount_kopecks === null
    ? null : requireKopecks(payload.amount_kopecks, 'сумма', { allowZero: false });
  const memberId = Number(payload.member_id);
  if (!Number.isInteger(memberId)) throw badRequest('Не указан участник.');
  const db = getDb();
  if (!db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ?').get(memberId, familyId)) {
    throw notFound('Участник не найден.');
  }
  if (requestId) {
    const ex = db.prepare('SELECT id FROM expected_incomes WHERE family_id = ? AND title = ? AND expected_date = ?')
      .get(familyId, title, expected_date);
    if (ex) return { ...rowTo(db.prepare('SELECT * FROM expected_incomes WHERE id = ?').get(ex.id), loadNames(familyId)), idempotent_replay: true };
  }
  const res = db.prepare(`INSERT INTO expected_incomes (family_id, member_id, title, amount_kopecks, expected_date)
                          VALUES (?, ?, ?, ?, ?)`).run(familyId, memberId, title, amount, expected_date);
  const row = db.prepare('SELECT * FROM expected_incomes WHERE id = ?').get(Number(res.lastInsertRowid));
  return rowTo(row, loadNames(familyId));
}

function updateExpected(familyId, id, payload) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM expected_incomes WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Ожидаемое поступление не найдено.');
  const sets = [];
  const vals = [];
  if (payload.title !== undefined) {
    sets.push('title = ?');
    vals.push(requireString(payload.title, 'название', { maxLength: 200 }));
  }
  if (payload.amount_kopecks !== undefined) {
    sets.push('amount_kopecks = ?');
    vals.push(payload.amount_kopecks === null ? null : requireKopecks(payload.amount_kopecks, 'сумма'));
  }
  if (payload.expected_date !== undefined) {
    sets.push('expected_date = ?');
    vals.push(requireDateISO(payload.expected_date, 'дата поступления'));
  }
  if (payload.status !== undefined) {
    if (!['expected', 'received', 'canceled'].includes(payload.status)) throw badRequest('Некорректный статус.');
    sets.push('status = ?');
    vals.push(payload.status);
  }
  if (sets.length === 0) throw badRequest('Нет полей для изменения.');
  sets.push(`updated_at = datetime('now')`);
  vals.push(id);
  db.prepare(`UPDATE expected_incomes SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return rowTo(db.prepare('SELECT * FROM expected_incomes WHERE id = ?').get(id), loadNames(familyId));
}

function deleteExpected(familyId, id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM expected_incomes WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Ожидаемое поступление не найдено.');
  db.prepare('DELETE FROM expected_incomes WHERE id = ?').run(id);
  return { deleted: true, id };
}

/** «Внести»: создать настоящий доход (без распределения) и пометить поступление полученным. */
function receiveExpected(familyId, id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM expected_incomes WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Ожидаемое поступление не найдено.');
  if (row.status === 'received') throw badRequest('Это поступление уже внесено.');
  if (row.status === 'canceled') throw badRequest('Поступление отменено — измените статус, чтобы внести его.');
  const { createIncome } = require('./incomes');
  const { todayISO } = require('../dateutil');
  const today = todayISO();
  const income = createIncome(familyId, {
    member_id: row.member_id,
    amount_kopecks: row.amount_kopecks,
    // дата получения — плановая, но не в будущем
    received_at: row.expected_date > today ? today : row.expected_date,
    storage_type: row.storage_type || 'card',
    source_id: null,
    comment: `По плану: ${row.title}`,
  });
  db.prepare(`UPDATE expected_incomes SET status = 'received', income_id = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(income.id, id);
  return { expected: rowTo(db.prepare('SELECT * FROM expected_incomes WHERE id = ?').get(id), loadNames(familyId)), income };
}

module.exports = { listExpected, createExpected, updateExpected, deleteExpected, receiveExpected };
