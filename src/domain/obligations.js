'use strict';
/**
 * Регулярные обязательства и платежи (ТЗ п.7).
 *
 * - Периоды генерируются лениво (ensurePeriods), статусы: pending / paid / checked / skipped;
 *   «просрочено» выводится как pending с прошедшей датой.
 * - «Оплата» создаёт ровно ОДНУ фактическую операцию и связывает её с периодом:
 *   pay_kind='expense'  → расход с выбранного кошелька: кубышка — семейный
 *                         расход, личный кошелёк — личный расход владельца;
 *   pay_kind='transfer' → перевод с кубышки на личный кошелёк ответственного
 *                         (например, пополнение транспортной карты Саши).
 * - Повторное нажатие «оплачено» не создаёт дубликат (идемпотентность).
 * - «Проверить» (action='check') не создаёт расход.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireString, requireKopecks, requireDateISO, requireCondition } = require('./errors');
const { todayISO, addDaysISO, dueDateInMonth, daysBetweenISO } = require('../dateutil');
const { createExpense, deleteExpense } = require('./expenses');
const { createTransfer } = require('./transfers');

const PERIOD_TYPES = ['monthly', 'annual', 'custom_days'];
const ACTIONS = ['pay', 'check'];
const PAY_KINDS = ['expense', 'transfer'];
const STORAGES = ['cash', 'card', 'other'];

/** Дата создания обязательства (не генерируем периоды раньше неё) */
function createdISO(ob) {
  return String(ob.created_at).slice(0, 10);
}

/** Ближайшая дата срабатывания в месяце */
function dueInMonth(ob, year, month1) {
  if (ob.period_type === 'annual') {
    if (month1 !== ob.due_month) return null;
    return dueDateInMonth(year, ob.due_month, ob.due_day);
  }
  return dueDateInMonth(year, month1, ob.due_day);
}

/** Кандидаты дат периодов в интервале [from, to] */
function candidateDueDates(ob, fromISO, toISO) {
  const out = [];
  const created = createdISO(ob);
  const start = fromISO > created ? fromISO : created;
  if (start > toISO) return out;

  if (ob.period_type === 'monthly' || ob.period_type === 'annual') {
    let [y, m] = start.split('-').map(Number);
    const [ey, em] = toISO.split('-').map(Number);
    let guard = 0;
    while ((y < ey || (y === ey && m <= em)) && guard < 500) {
      guard += 1;
      const due = dueInMonth(ob, y, m);
      if (due && due >= start && due <= toISO) out.push(due);
      m += 1;
      if (m > 12) {
        m = 1;
        y += 1;
      }
    }
  } else if (ob.period_type === 'custom_days') {
    const anchor = created;
    let k = 0;
    let due = anchor;
    while (due <= toISO && k < 2000) {
      if (due >= start) out.push(due);
      k += 1;
      due = addDaysISO(anchor, ob.interval_days * k);
    }
  }
  return out;
}

/**
 * Гарантировать наличие периодов и напоминаний в интервале.
 * INSERT OR IGNORE — повторные вызовы ничего не дублируют.
 */
function ensurePeriods(familyId, ob, fromISO, toISO) {
  const db = getDb();
  const dues = candidateDueDates(ob, fromISO, toISO);
  const insertPeriod = db.prepare(`INSERT OR IGNORE INTO obligation_periods
    (obligation_id, family_id, period_key, due_date) VALUES (?, ?, ?, ?)`);
  const insertReminder = db.prepare(`INSERT OR IGNORE INTO reminders
    (family_id, date, text, member_id, status, source, source_period_id, original_date)
    VALUES (?, ?, ?, ?, 'pending', 'obligation', ?, ?)`);
  for (const due of dues) {
    const key = ob.period_type === 'monthly' ? due.slice(0, 7)
      : ob.period_type === 'annual' ? due.slice(0, 4)
      : `d${daysBetweenISO(createdISO(ob), due)}`;
    insertPeriod.run(ob.id, familyId, key, due);
    // Напоминания — только для свежих периодов (окно 31 день назад),
    // чтобы не заваливать список устаревшими напоминаниями.
    if (due < addDaysISO(todayISO(), -31)) continue;
    const period = db.prepare('SELECT id FROM obligation_periods WHERE obligation_id = ? AND period_key = ?')
      .get(ob.id, key);
    const remindDate = addDaysISO(due, -ob.remind_before_days);
    const text = `${ob.action === 'pay' ? 'Оплатить' : 'Проверить'}: ${ob.name}`;
    insertReminder.run(familyId, remindDate, text, ob.responsible_member_id, period.id, remindDate);
  }
  return dues.length;
}

/** Синхронизировать периоды всех активных обязательств семьи */
function syncFamilyPeriods(familyId, { fromDaysAgo = 400, toDaysAhead = 400 } = {}) {
  const db = getDb();
  const today = todayISO();
  const from = addDaysISO(today, -fromDaysAgo);
  const to = addDaysISO(today, toDaysAhead);
  const obs = db.prepare('SELECT * FROM obligations WHERE family_id = ? AND active = 1').all(familyId);
  for (const ob of obs) ensurePeriods(familyId, ob, from, to);
}

function validateObligationPayload(familyId, payload, { partial = false } = {}) {
  const db = getDb();
  const out = {};
  if (!partial || payload.name !== undefined) out.name = requireString(payload.name, 'название', { maxLength: 300 });
  if (payload.category_id !== undefined) {
    if (payload.category_id === null) out.category_id = null;
    else {
      const c = db.prepare('SELECT id FROM categories WHERE id = ? AND family_id = ?').get(payload.category_id, familyId);
      if (!c) throw badRequest('Категория не найдена.');
      out.category_id = c.id;
    }
  } else if (!partial) out.category_id = null;

  if (payload.planned_amount_kopecks !== undefined) {
    if (payload.planned_amount_kopecks === null) out.planned_amount_kopecks = null;
    else out.planned_amount_kopecks = requireKopecks(payload.planned_amount_kopecks, 'плановая сумма');
  } else if (!partial) out.planned_amount_kopecks = null;

  const periodType = payload.period_type ?? (partial ? null : undefined);
  void periodType;
  if (!partial || payload.period_type !== undefined) {
    if (!PERIOD_TYPES.includes(payload.period_type)) throw badRequest('Периодичность: ежемесячно, ежегодно или с интервалом в днях.');
    out.period_type = payload.period_type;
  }

  if (!partial || payload.due_day !== undefined) {
    if (payload.due_day === null || payload.due_day === undefined) {
      if (!partial) out.due_day = null;
    } else {
      const d = Number(payload.due_day);
      if (!Number.isInteger(d) || d < 0 || d > 31) throw badRequest('День платежа — от 0 до 31 (0 — последний день месяца).');
      out.due_day = d;
    }
  }
  if (payload.due_month !== undefined) {
    if (payload.due_month === null) out.due_month = null;
    else {
      const m = Number(payload.due_month);
      if (!Number.isInteger(m) || m < 1 || m > 12) throw badRequest('Месяц платежа — от 1 до 12.');
      out.due_month = m;
    }
  } else if (!partial) out.due_month = null;
  if (payload.interval_days !== undefined) {
    if (payload.interval_days === null) out.interval_days = null;
    else {
      const n = Number(payload.interval_days);
      if (!Number.isInteger(n) || n <= 0) throw badRequest('Интервал — положительное число дней.');
      out.interval_days = n;
    }
  } else if (!partial) out.interval_days = null;

  if (payload.responsible_member_id !== undefined) {
    if (payload.responsible_member_id === null) out.responsible_member_id = null;
    else {
      const m = db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ? AND archived = 0').get(payload.responsible_member_id, familyId);
      if (!m) throw badRequest('Ответственный участник не найден.');
      out.responsible_member_id = m.id;
    }
  } else if (!partial) out.responsible_member_id = null;

  if (payload.wallet_id !== undefined) {
    if (payload.wallet_id === null) out.wallet_id = null;
    else {
      const w = db.prepare('SELECT id FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(payload.wallet_id, familyId);
      if (!w) throw badRequest('Кошелёк не найден.');
      out.wallet_id = w.id;
    }
  } else if (!partial) out.wallet_id = null;

  if (!partial || payload.remind_before_days !== undefined) {
    const n = Number(payload.remind_before_days ?? (partial ? undefined : 0));
    if (!Number.isInteger(n) || n < 0) throw badRequest('За сколько дней напомнить — неотрицательное число.');
    out.remind_before_days = n;
  }
  if (!partial || payload.action !== undefined) {
    if (!ACTIONS.includes(payload.action)) throw badRequest('Тип действия: «оплатить» или «проверить».');
    out.action = payload.action;
  }
  if (payload.pay_kind !== undefined || !partial) {
    const pk = payload.pay_kind ?? 'expense';
    if (!PAY_KINDS.includes(pk)) throw badRequest('Способ оплаты: расход или перевод.');
    out.pay_kind = pk;
  }
  if (payload.transfer_storage !== undefined || !partial) {
    const st = payload.transfer_storage ?? 'card';
    if (!STORAGES.includes(st)) throw badRequest('Место хранения получателя: наличные, карта или другое.');
    out.transfer_storage = st;
  }
  if (payload.active !== undefined) {
    out.active = payload.active ? 1 : 0;
  } else if (!partial) out.active = 1;

  // Кросс-проверки по итоговому набору
  if (!partial) validateDueFields(out);
  if (out.pay_kind === 'transfer' && out.responsible_member_id === null) {
    throw badRequest('Для перевода нужен ответственный участник — на его кошелёк уйдут деньги.');
  }
  return out;
}

function validateDueFields(fields) {
  const t = fields.period_type;
  if (t === 'monthly') {
    requireCondition(fields.due_day !== undefined && fields.due_day !== null, 'Укажите день платежа (1–31, 0 — последний день месяца).');
  } else if (t === 'annual') {
    requireCondition(fields.due_day !== undefined && fields.due_day !== null, 'Укажите день платежа.');
    requireCondition(fields.due_month !== undefined && fields.due_month !== null, 'Укажите месяц платежа (1–12).');
  } else if (t === 'custom_days') {
    requireCondition(fields.interval_days !== undefined && fields.interval_days !== null, 'Укажите интервал в днях.');
  }
}

/** Проверка склейки периодических полей при обновлении */
function validateDueMerged(familyId, id, fields) {
  const row = getDb().prepare('SELECT * FROM obligations WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Обязательство не найдено.');
  const merged = { ...row, ...fields };
  const t = merged.period_type;
  if (t === 'monthly') {
    requireCondition(merged.due_day !== null && merged.due_day !== undefined, 'Укажите день платежа (1–31, 0 — последний день месяца).');
  } else if (t === 'annual') {
    requireCondition(merged.due_day !== null && merged.due_day !== undefined, 'Укажите день платежа.');
    requireCondition(merged.due_month !== null && merged.due_month !== undefined, 'Укажите месяц платежа (1–12).');
  } else if (t === 'custom_days') {
    requireCondition(merged.interval_days !== null && merged.interval_days !== undefined, 'Укажите интервал в днях.');
  }
  if (merged.pay_kind === 'transfer') {
    requireCondition(merged.responsible_member_id !== null, 'Для перевода нужен ответственный участник — на его кошелёк уйдут деньги.');
  }
  return row;
}

function rowToObligation(row, names) {
  const status = {
    id: row.id,
    family_id: row.family_id,
    name: row.name,
    category_id: row.category_id,
    category_name: row.category_id ? names.categories.get(row.category_id) || null : null,
    planned_amount_kopecks: row.planned_amount_kopecks,
    period_type: row.period_type,
    period_label: row.period_type === 'monthly' ? 'Ежемесячно'
      : row.period_type === 'annual' ? 'Ежегодно'
      : `Каждые ${row.interval_days} дн.`,
    due_day: row.due_day,
    due_month: row.due_month,
    interval_days: row.interval_days,
    due_label: row.period_type === 'annual'
      ? `${row.due_day} число, ${row.due_month} мес.`
      : row.period_type === 'monthly'
        ? (row.due_day === 0 ? 'Последний день месяца' : `${row.due_day} число`)
        : `Каждые ${row.interval_days} дн. от ${String(row.created_at).slice(0, 10)}`,
    responsible_member_id: row.responsible_member_id,
    responsible_name: row.responsible_member_id ? names.members.get(row.responsible_member_id) || null : null,
    wallet_id: row.wallet_id,
    wallet_name: row.wallet_id ? names.wallets.get(row.wallet_id) || null : null,
    remind_before_days: row.remind_before_days,
    action: row.action,
    action_label: row.action === 'pay' ? 'Оплатить' : 'Проверить',
    pay_kind: row.pay_kind,
    transfer_storage: row.transfer_storage,
    active: !!row.active,
    created_at: row.created_at,
  };
  return status;
}

function loadNames(familyId) {
  const db = getDb();
  return {
    members: new Map(db.prepare('SELECT id, name FROM members WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name])),
    categories: new Map(db.prepare('SELECT id, name FROM categories WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name])),
    wallets: new Map(db.prepare('SELECT id, name FROM wallets WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name])),
  };
}

function getObligationRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM obligations WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Обязательство не найдено.');
  return row;
}

function createObligation(familyId, payload) {
  return withTransaction(() => {
    const f = validateObligationPayload(familyId, payload);
    validateDueFields(f);
    const res = getDb().prepare(`INSERT INTO obligations
      (family_id, name, category_id, planned_amount_kopecks, period_type, due_day, due_month, interval_days,
       responsible_member_id, wallet_id, remind_before_days, action, pay_kind, transfer_storage, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(familyId, f.name, f.category_id, f.planned_amount_kopecks, f.period_type, f.due_day ?? null,
        f.due_month ?? null, f.interval_days ?? null, f.responsible_member_id, f.wallet_id,
        f.remind_before_days, f.action, f.pay_kind, f.transfer_storage, f.active);
    const id = Number(res.lastInsertRowid);
    const ob = getObligationRow(familyId, id);
    ensurePeriods(familyId, ob, todayISO(), addDaysISO(todayISO(), 400));
    return rowToObligation(ob, loadNames(familyId));
  });
}

function updateObligation(familyId, id, payload) {
  return withTransaction(() => {
    const row = getObligationRow(familyId, id);
    const f = validateObligationPayload(familyId, payload, { partial: true });
    validateDueMerged(familyId, id, f);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(f)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    if (sets.length === 0) return rowToObligation(row, loadNames(familyId));
    vals.push(id);
    getDb().prepare(`UPDATE obligations SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    const updated = getObligationRow(familyId, id);
    if (updated.active) ensurePeriods(familyId, updated, todayISO(), addDaysISO(todayISO(), 400));
    return rowToObligation(updated, loadNames(familyId));
  });
}

function deleteObligation(familyId, id) {
  return withTransaction(() => {
    const row = getObligationRow(familyId, id);
    const db = getDb();
    // связанные расходы не трогаем (они — факт); убираем только их связь
    db.prepare(`UPDATE expenses SET obligation_period_id = NULL WHERE obligation_period_id IN
                (SELECT id FROM obligation_periods WHERE obligation_id = ?)`).run(id);
    db.prepare(`UPDATE transfers SET obligation_period_id = NULL WHERE obligation_period_id IN
                (SELECT id FROM obligation_periods WHERE obligation_id = ?)`).run(id);
    db.prepare('DELETE FROM obligation_periods WHERE obligation_id = ?').run(id); // каскад удалит связанные напоминания
    db.prepare('DELETE FROM obligations WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listObligations(familyId, { includeInactive = false } = {}) {
  const db = getDb();
  const rows = db.prepare(`SELECT * FROM obligations WHERE family_id = ? ${includeInactive ? '' : 'AND active = 1'}
                           ORDER BY responsible_member_id, name`).all(familyId);
  const names = loadNames(familyId);
  return rows.map((r) => rowToObligation(r, names));
}

function getObligation(familyId, id) {
  return rowToObligation(getObligationRow(familyId, id), loadNames(familyId));
}

function periodStatusRow(p, today) {
  const effective = p.status === 'pending' && p.due_date < today ? 'overdue' : p.status;
  const labels = { pending: 'Ожидает', paid: 'Оплачено', checked: 'Проверено', skipped: 'Пропущено', overdue: 'Просрочено' };
  return { ...p, effective_status: effective, status_label: labels[effective] };
}

/**
 * Ближайшие и просроченные обязательства.
 * Окно: [сегодня − lookbackDays, сегодня + horizonDays].
 */
function upcoming(familyId, { horizonDays = 30, lookbackDays = 62 } = {}) {
  syncFamilyPeriods(familyId);
  const db = getDb();
  const today = todayISO();
  const from = addDaysISO(today, -lookbackDays);
  const to = addDaysISO(today, horizonDays);
  const rows = db.prepare(`SELECT p.*, o.name, o.action, o.pay_kind, o.planned_amount_kopecks,
                                  o.category_id, o.responsible_member_id, o.remind_before_days, o.due_day,
                                  o.period_type, o.wallet_id AS ob_wallet_id
                           FROM obligation_periods p
                           JOIN obligations o ON o.id = p.obligation_id
                           WHERE p.family_id = ? AND o.active = 1 AND p.status = 'pending'
                             AND p.due_date >= ? AND p.due_date <= ?
                           ORDER BY p.due_date ASC`).all(familyId, from, to);
  const names = loadNames(familyId);
  return rows.map((p) => {
    const s = periodStatusRow(p, today);
    return {
      period_id: p.id,
      obligation_id: p.obligation_id,
      name: p.name,
      due_date: p.due_date,
      status: s.effective_status,
      status_label: s.status_label,
      is_overdue: s.effective_status === 'overdue',
      action: p.action,
      action_label: p.action === 'pay' ? 'Оплатить' : 'Проверить',
      pay_kind: p.pay_kind,
      planned_amount_kopecks: p.planned_amount_kopecks,
      wallet_id: p.ob_wallet_id,
      category_name: p.category_id ? names.categories.get(p.category_id) || null : null,
      responsible_member_id: p.responsible_member_id,
      responsible_name: p.responsible_member_id ? names.members.get(p.responsible_member_id) || null : null,
      remind_before_days: p.remind_before_days,
      days_left: daysBetweenISO(today, p.due_date),
    };
  });
}

/** История завершённых периодов */
function history(familyId, { from, to, limit = 200 } = {}) {
  syncFamilyPeriods(familyId);
  const db = getDb();
  const today = todayISO();
  const fromISO = from || addDaysISO(today, -366);
  // Окно истории: не только прошлое — период, оплаченный заранее (срок завтра
  // и позже), обязан быть виден сразу, иначе «оплачено» исчезает из интерфейса.
  const toISO = to || addDaysISO(today, 62);
  const rows = db.prepare(`SELECT p.*, o.name, o.action, o.pay_kind, o.responsible_member_id, o.category_id
                           FROM obligation_periods p
                           JOIN obligations o ON o.id = p.obligation_id
                           WHERE p.family_id = ? AND p.status <> 'pending'
                             AND p.due_date >= ? AND p.due_date <= ?
                           ORDER BY p.due_date DESC LIMIT ?`).all(familyId, fromISO, toISO, Math.min(Number(limit) || 200, 1000));
  const names = loadNames(familyId);
  return rows.map((p) => ({
    period_id: p.id,
    obligation_id: p.obligation_id,
    name: p.name,
    due_date: p.due_date,
    status: p.status,
    status_label: { paid: 'Оплачено', checked: 'Проверено', skipped: 'Пропущено' }[p.status] || p.status,
    action: p.action,
    pay_kind: p.pay_kind,
    paid_amount_kopecks: p.paid_amount_kopecks,
    expense_id: p.expense_id,
    responsible_name: p.responsible_member_id ? names.members.get(p.responsible_member_id) || null : null,
  }));
}

function getPeriodRow(familyId, periodId) {
  const row = getDb().prepare(`SELECT p.*, o.name AS ob_name, o.family_id AS ob_family
                               FROM obligation_periods p JOIN obligations o ON o.id = p.obligation_id
                               WHERE p.id = ? AND p.family_id = ?`).get(periodId, familyId);
  if (!row) throw notFound('Период обязательства не найден.');
  return row;
}

function markReminderDoneForPeriod(db, periodId) {
  db.prepare(`UPDATE reminders SET status = 'done', updated_at = datetime('now')
              WHERE source_period_id = ? AND status IN ('pending', 'postponed')`).run(periodId);
}

/**
 * Отметить оплаченным → создаётся ровно одна фактическая операция.
 * Идемпотентно: повторный вызов возвращает уже созданную операцию без дубля.
 */
function markPaid(familyId, periodId, payload = {}, requestId = null) {
  return withTransaction(() => {
    const db = getDb();
    const p = getPeriodRow(familyId, periodId);
    if (p.status === 'paid') {
      return { already_paid: true, period_id: p.id, expense_id: p.expense_id, paid_amount_kopecks: p.paid_amount_kopecks };
    }
    const ob = getObligationRow(familyId, p.obligation_id);
    const amount = payload.amount_kopecks !== undefined && payload.amount_kopecks !== null
      ? requireKopecks(payload.amount_kopecks, 'сумма оплаты')
      : ob.planned_amount_kopecks;
    if (amount === null || amount === undefined) {
      throw badRequest('Укажите сумму оплаты: у обязательства не задана плановая сумма.');
    }
    const today = todayISO();
    const spentAt = payload.spent_at ? requireDateISO(payload.spent_at, 'дата оплаты')
      : (p.due_date <= today ? p.due_date : today);

    let expenseId = null;
    if (ob.pay_kind === 'transfer') {
      requireCondition(ob.responsible_member_id, 'Для перевода нужен ответственный участник.');
      const { resolveWallet } = require('./wallets');
      const source = payload.wallet_id
        ? (db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(payload.wallet_id, familyId)
          || (() => { throw badRequest('Кошелёк-источник не найден.'); })())
        : (ob.wallet_id
          ? (db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(ob.wallet_id, familyId)
            || (() => { throw badRequest('Кошелёк обязательства не найден.'); })())
          : db.prepare(`SELECT * FROM wallets WHERE family_id = ? AND owner_type = 'family' AND archived = 0 ORDER BY id LIMIT 1`).get(familyId));
      if (!source) throw badRequest('Нет кошелька-источника для перевода.');
      let target;
      if (payload.to_wallet_id) {
        // явный выбор кошелька получателя (например, кредитная карта ответственного)
        target = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0')
          .get(payload.to_wallet_id, familyId);
        if (!target) throw badRequest('Кошелёк получателя не найден или архивирован.');
        if (target.owner_type !== 'member' || target.owner_member_id !== ob.responsible_member_id) {
          throw badRequest(`Кошелёк «${target.name}» не личный кошелёк ответственного.`);
        }
      } else {
        target = resolveWallet(familyId, 'personal', ob.transfer_storage, ob.responsible_member_id);
      }
      const t = createTransfer(familyId, {
        from_wallet_id: source.id,
        to_wallet_id: target.id,
        amount_kopecks: amount,
        transferred_at: spentAt,
        comment: `Обязательство: ${ob.name}`,
      }, requestId);
      db.prepare('UPDATE transfers SET obligation_period_id = ? WHERE id = ?').run(p.id, t.id);
    } else {
      const walletId = payload.wallet_id ?? ob.wallet_id;
      let wallet = walletId
        ? db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(walletId, familyId)
        : db.prepare(`SELECT * FROM wallets WHERE family_id = ? AND owner_type = 'family' AND archived = 0 ORDER BY id LIMIT 1`).get(familyId);
      if (!wallet) throw badRequest('Нет кошелька для оплаты. Укажите кошелёк в обязательстве или выберите его в форме оплаты.');
      // Кошелёк кубышки → семейный расход; личный кошелёк → личный расход
      // владельца (деньги списываются с его карты/наличных), ТЗ п.5–7.
      const personal = wallet.owner_type === 'member';
      const memberId = personal
        ? wallet.owner_member_id
        : (ob.responsible_member_id
          || db.prepare('SELECT id FROM members WHERE family_id = ? AND archived = 0 ORDER BY id LIMIT 1').get(familyId).id);
      const exp = createExpense(familyId, {
        scope: personal ? 'personal' : 'family',
        member_id: memberId,
        wallet_id: wallet.id,
        category_id: ob.category_id,
        amount_kopecks: amount,
        spent_at: spentAt,
        purpose: ob.name,
        comment: payload.comment ?? (personal
          ? `Оплата обязательства: ${ob.name} — со личного кошелька «${wallet.name}»`
          : `Оплата обязательства: ${ob.name}`),
      }, requestId);
      expenseId = exp.id;
      db.prepare('UPDATE expenses SET obligation_period_id = ? WHERE id = ?').run(p.id, exp.id);
    }

    db.prepare(`UPDATE obligation_periods SET status = 'paid', paid_amount_kopecks = ?,
                paid_at = datetime('now'), expense_id = COALESCE(?, expense_id) WHERE id = ?`)
      .run(amount, expenseId, p.id);
    markReminderDoneForPeriod(db, p.id);
    return { already_paid: false, period_id: p.id, expense_id: expenseId, paid_amount_kopecks: amount };
  });
}

/** Отметить «проверил» — расход НЕ создаётся (ТЗ п.7) */
function markChecked(familyId, periodId) {
  return withTransaction(() => {
    const db = getDb();
    const p = getPeriodRow(familyId, periodId);
    if (p.status === 'paid') throw badRequest('Период уже оплачен.');
    if (p.status === 'checked') return { already_checked: true, period_id: p.id };
    db.prepare(`UPDATE obligation_periods SET status = 'checked', checked_at = datetime('now') WHERE id = ?`).run(p.id);
    markReminderDoneForPeriod(db, p.id);
    return { already_checked: false, period_id: p.id };
  });
}

/** Пропустить период */
function skipPeriod(familyId, periodId) {
  return withTransaction(() => {
    const db = getDb();
    const p = getPeriodRow(familyId, periodId);
    if (p.status !== 'pending') throw badRequest('Отметить «пропущено» можно только для ожидающего периода.');
    db.prepare(`UPDATE obligation_periods SET status = 'skipped' WHERE id = ?`).run(p.id);
    markReminderDoneForPeriod(db, p.id);
    return { period_id: p.id, status: 'skipped' };
  });
}

/** Отменить оплату: удалить созданную операцию и вернуть период в «ожидает» */
function undoPayment(familyId, periodId) {
  return withTransaction(() => {
    const db = getDb();
    const p = getPeriodRow(familyId, periodId);
    if (p.status !== 'paid') throw badRequest('Этот период не оплачен.');
    if (p.expense_id) {
      const exp = db.prepare('SELECT id FROM expenses WHERE id = ? AND family_id = ?').get(p.expense_id, familyId);
      if (exp) deleteExpense(familyId, p.expense_id);
    }
    // мог быть создан перевод (pay_kind='transfer')
    const tr = db.prepare('SELECT id FROM transfers WHERE obligation_period_id = ?').get(p.id);
    if (tr) {
      const { deleteByRef } = require('./ledger');
      deleteByRef('transfer', tr.id);
      db.prepare('DELETE FROM transfers WHERE id = ?').run(tr.id);
    }
    db.prepare(`UPDATE obligation_periods SET status = 'pending', expense_id = NULL,
                paid_amount_kopecks = NULL, paid_at = NULL, checked_at = NULL WHERE id = ?`).run(p.id);
    db.prepare(`UPDATE reminders SET status = 'pending', updated_at = datetime('now')
                WHERE source_period_id = ? AND status = 'done'`).run(p.id);
    return { undone: true, period_id: p.id };
  });
}

module.exports = {
  syncFamilyPeriods,
  ensurePeriods,
  createObligation,
  updateObligation,
  deleteObligation,
  listObligations,
  getObligation,
  upcoming,
  history,
  markPaid,
  markChecked,
  skipPeriod,
  undoPayment,
};
