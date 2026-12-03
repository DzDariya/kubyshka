'use strict';
/** Напоминания внутри приложения (ТЗ п.13). */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireDateISO, requireString } = require('./errors');
const { todayISO, addDaysISO } = require('../dateutil');
const { syncFamilyPeriods } = require('./obligations');

const ACTIVE = "('pending', 'postponed')";

function loadNames(familyId) {
  const db = getDb();
  return {
    members: new Map(db.prepare('SELECT id, name FROM members WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name])),
  };
}

function rowToReminder(row, names) {
  const labels = { pending: 'Ожидает', done: 'Выполнено', postponed: 'Перенесено' };
  return {
    id: row.id,
    family_id: row.family_id,
    date: row.date,
    text: row.text,
    member_id: row.member_id,
    member_name: row.member_id ? names.members.get(row.member_id) || null : null,
    status: row.status,
    status_label: labels[row.status] || row.status,
    source: row.source,
    source_period_id: row.source_period_id,
    original_date: row.original_date,
    is_overdue: row.status !== 'done' && row.date < todayISO(),
    created_at: row.created_at,
  };
}

function getReminderRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM reminders WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Напоминание не найдено.');
  return row;
}

function listReminders(familyId, { status, from, to, includeDone = true, viewer = null } = {}) {
  syncFamilyPeriods(familyId); // подтянуть напоминания из обязательств
  const db = getDb();
  const where = ['family_id = ?'];
  const params = [familyId];
  // Разграничение: личные напоминания видят владелец и администратор;
  // семейные (без участника) и напоминания обязательств — всем.
  if (viewer && viewer.role !== 'admin') {
    where.push(`(member_id IS NULL OR member_id = ${Number(viewer.id)} OR source = 'obligation')`);
  }
  if (status) {
    if (!['pending', 'done', 'postponed'].includes(status)) throw badRequest('Некорректный статус.');
    where.push('status = ?');
    params.push(status);
  } else if (!includeDone) {
    where.push(`status IN ${ACTIVE}`);
  }
  if (from) {
    requireDateISO(from, 'дата с');
    where.push('date >= ?');
    params.push(from);
  }
  if (to) {
    requireDateISO(to, 'дата по');
    where.push('date <= ?');
    params.push(to);
  }
  const rows = db.prepare(`SELECT * FROM reminders WHERE ${where.join(' AND ')}
                           ORDER BY CASE status WHEN 'done' THEN 1 ELSE 0 END, date ASC, id ASC`).all(...params);
  const names = loadNames(familyId);
  return rows.map((r) => rowToReminder(r, names));
}

function createReminder(familyId, payload, requestId = null) {
  const db = getDb();
  const date = requireDateISO(payload.date, 'дата напоминания');
  const text = requireString(payload.text, 'текст напоминания', { maxLength: 500 });
  let memberId = null;
  if (payload.member_id !== undefined && payload.member_id !== null) {
    const m = db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ? AND archived = 0').get(payload.member_id, familyId);
    if (!m) throw badRequest('Ответственный участник не найден.');
    memberId = m.id;
  }
  const res = db.prepare(`INSERT INTO reminders (family_id, date, text, member_id, status, source, request_id)
                          VALUES (?, ?, ?, ?, 'pending', 'manual', ?)`)
    .run(familyId, date, text, memberId, requestId);
  return rowToReminder(getReminderRow(familyId, Number(res.lastInsertRowid)), loadNames(familyId));
}

function markDone(familyId, id) {
  return withTransaction(() => {
    const row = getReminderRow(familyId, id);
    if (row.status === 'done') return rowToReminder(row, loadNames(familyId));
    getDb().prepare(`UPDATE reminders SET status = 'done', updated_at = datetime('now') WHERE id = ?`).run(id);
    return rowToReminder(getReminderRow(familyId, id), loadNames(familyId));
  });
}

function postponeReminder(familyId, id, newDate) {
  return withTransaction(() => {
    const row = getReminderRow(familyId, id);
    if (row.status === 'done') throw badRequest('Выполненное напоминание нельзя перенести.');
    const date = requireDateISO(newDate, 'новая дата');
    getDb().prepare(`UPDATE reminders SET date = ?, original_date = COALESCE(original_date, ?),
                     status = 'postponed', updated_at = datetime('now') WHERE id = ?`)
      .run(date, row.date, id);
    return rowToReminder(getReminderRow(familyId, id), loadNames(familyId));
  });
}

function updateReminder(familyId, id, payload) {
  return withTransaction(() => {
    const row = getReminderRow(familyId, id);
    if (row.source === 'obligation') {
      throw badRequest('Напоминание создано из обязательства: можно отметить выполненным или перенести. Для изменения — отредактируйте обязательство.');
    }
    const sets = [];
    const vals = [];
    if (payload.text !== undefined) {
      sets.push('text = ?');
      vals.push(requireString(payload.text, 'текст напоминания', { maxLength: 500 }));
    }
    if (payload.date !== undefined) {
      sets.push('date = ?');
      vals.push(requireDateISO(payload.date, 'дата'));
    }
    if (payload.member_id !== undefined) {
      if (payload.member_id === null) {
        sets.push('member_id = NULL');
      } else {
        const m = getDb().prepare('SELECT id FROM members WHERE id = ? AND family_id = ?').get(payload.member_id, familyId);
        if (!m) throw badRequest('Участник не найден.');
        sets.push('member_id = ?');
        vals.push(m.id);
      }
    }
    if (sets.length === 0) return rowToReminder(row, loadNames(familyId));
    sets.push("updated_at = datetime('now')");
    vals.push(id);
    getDb().prepare(`UPDATE reminders SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return rowToReminder(getReminderRow(familyId, id), loadNames(familyId));
  });
}

function deleteReminder(familyId, id) {
  return withTransaction(() => {
    const row = getReminderRow(familyId, id);
    if (row.source === 'obligation') {
      throw badRequest('Напоминание обязательства удаляется вместе с обязательством.');
    }
    getDb().prepare('DELETE FROM reminders WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

/** Краткая сводка для главной: активные напоминания на ближайшие дни */
function activeReminders(familyId, daysAhead = 14, { viewer = null } = {}) {
  const from = todayISO();
  const to = addDaysISO(todayISO(), daysAhead);
  return listReminders(familyId, { from, to, viewer }).filter((r) => r.status !== 'done');
}

module.exports = { listReminders, createReminder, markDone, postponeReminder, updateReminder, deleteReminder, activeReminders };
