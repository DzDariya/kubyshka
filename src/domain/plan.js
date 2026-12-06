'use strict';
/**
 * План повторяющихся трат на месяц (прогноз).
 *
 * Пользователь описывает регулярные траты («молоко 140 ₽ каждый день»,
 * «сигареты 140 ₽ каждые 2 дня», «проезд 100 ₽ каждый день»), а приложение
 * считает, сколько денег нужно в месяц, чтобы понимать прогноз:
 * сколько потратить обязательно, а сколько можно оставить.
 *
 * План НЕ создаёт операций и НЕ трогает леджер — это чистый ориентир.
 * Правила расчёта («месяц» = 30 дней, как говорит пользователь «в 30 дней»):
 *   день:   сумма × 30 / N
 *   неделя: сумма × 30 / (7 × N)
 *   месяц:  сумма / N
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireKopecks, requireString } = require('./errors');
const { listObligations } = require('./obligations');
const { todayISO, monthRange } = require('../dateutil');

const UNITS = ['day', 'week', 'month'];
const MONTH_DAYS = 30;

/** Русские числительные: 1 день, 2 дня, 5 дней */
function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

/** Человекочитаемая периодичность */
function periodLabel(unit, n) {
  if (unit === 'day') return n === 1 ? 'Каждый день' : `Каждые ${n} ${plural(n, 'день', 'дня', 'дней')}`;
  if (unit === 'week') return n === 1 ? 'Раз в неделю' : `Каждые ${n} ${plural(n, 'неделю', 'недели', 'недель')}`;
  return n === 1 ? 'Раз в месяц' : `Каждые ${n} ${plural(n, 'месяц', 'месяца', 'месяцев')}`;
}

/** Сколько раз период укладывается в 30-дневный месяц */
function monthFactor(unit, n) {
  if (unit === 'day') return MONTH_DAYS / n;
  if (unit === 'week') return MONTH_DAYS / (7 * n);
  return 1 / n;
}

/** Прогноз в месяц, копейки */
function monthlyKopecks(item) {
  return Math.round(item.amount_kopecks * monthFactor(item.period_unit, item.period_n));
}

function validatePayload(familyId, payload, { partial = false } = {}) {
  const out = {};
  if (!partial || payload.name !== undefined) {
    out.name = requireString(payload.name, 'название', { maxLength: 120 });
  }
  if (!partial || payload.amount_kopecks !== undefined) {
    out.amount_kopecks = requireKopecks(payload.amount_kopecks, 'сумма за период');
  }
  if (!partial || payload.period_unit !== undefined) {
    const unit = payload.period_unit || 'day';
    if (!UNITS.includes(unit)) throw badRequest('Периодичность: день, неделя или месяц.');
    out.period_unit = unit;
  }
  if (!partial || payload.period_n !== undefined) {
    const n = payload.period_n === undefined ? 1 : Number(payload.period_n);
    if (!Number.isInteger(n) || n < 1 || n > 365) {
      throw badRequest('Повтор «каждые N» — целое число от 1 до 365.');
    }
    out.period_n = n;
  }
  if (!partial || payload.category_id !== undefined) {
    const cid = payload.category_id === null || payload.category_id === undefined || payload.category_id === ''
      ? null : Number(payload.category_id);
    if (cid !== null) {
      const cat = getDb().prepare('SELECT id FROM categories WHERE id = ? AND family_id = ?').get(cid, familyId);
      if (!cat) throw badRequest('Категория не найдена.');
    }
    out.category_id = cid;
  }
  return out;
}

function toItem(row) {
  return {
    id: row.id,
    name: row.name,
    category_id: row.category_id,
    category_name: row.category_name || null,
    amount_kopecks: row.amount_kopecks,
    period_unit: row.period_unit,
    period_n: row.period_n,
    period_label: periodLabel(row.period_unit, row.period_n),
    monthly_kopecks: monthlyKopecks(row),
    enabled: !!row.enabled,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function listPlanItems(familyId) {
  const rows = getDb().prepare(`
    SELECT p.*, c.name AS category_name
    FROM plan_items p LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.family_id = ? ORDER BY p.enabled DESC, p.id`).all(familyId);
  return rows.map(toItem);
}

/** Итог по включённым пунктам плана, копейки (без фикс. платежей) —
    нужен сводке главной страницы для «свободного остатка». */
function monthlyTotal(familyId) {
  return listPlanItems(familyId)
    .filter((i) => i.enabled)
    .reduce((s, i) => s + i.monthly_kopecks, 0);
}

/**
 * План + сводка для карточек:
 *   total_monthly_kopecks    — итого в месяц по включённым пунктам плана;
 *   obligations_monthly_kopecks — фикс. платежи из раздела «Платежи»
 *   (ежемесячные — полная сумма, годовые — 1/12, «каждые N дней» — 30/N).
 */
function getPlan(familyId) {
  const items = listPlanItems(familyId);
  const total = items.filter((i) => i.enabled).reduce((s, i) => s + i.monthly_kopecks, 0);

  // Факт за текущий месяц по категориям пунктов плана (и семейные, и личные
  // расходы — план касается всех денег). Две позиции с одной категорией
  // в итог не задваиваются: факт складывается по уникальным категориям.
  const month = todayISO().slice(0, 7);
  const mr = monthRange(month);
  const factByCat = new Map(getDb().prepare(`
    SELECT category_id, COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
    WHERE family_id = ? AND category_id IS NOT NULL AND spent_at BETWEEN ? AND ?
    GROUP BY category_id`).all(familyId, mr.from, mr.to).map((r) => [r.category_id, r.s]));
  for (const i of items) {
    i.spent_month_kopecks = i.category_id ? (factByCat.get(i.category_id) || 0) : null;
  }
  const tracked = items.filter((i) => i.enabled && i.category_id);
  const trackedCats = [...new Set(tracked.map((i) => i.category_id))];
  const fact = {
    month,
    plan_kopecks: tracked.reduce((s, i) => s + i.monthly_kopecks, 0),
    spent_kopecks: trackedCats.reduce((s, id) => s + (factByCat.get(id) || 0), 0),
    tracked_items: tracked.length,
  };

  let obligations = 0;
  for (const ob of listObligations(familyId)) {
    if (!ob.planned_amount_kopecks) continue;
    if (ob.period_type === 'monthly') obligations += ob.planned_amount_kopecks;
    else if (ob.period_type === 'annual') obligations += Math.round(ob.planned_amount_kopecks / 12);
    else if (ob.period_type === 'custom_days' && ob.interval_days > 0) {
      obligations += Math.round(ob.planned_amount_kopecks * MONTH_DAYS / ob.interval_days);
    }
  }

  return {
    items,
    fact,
    total_monthly_kopecks: total,
    obligations_monthly_kopecks: obligations,
    need_monthly_kopecks: total + obligations,
  };
}

function createPlanItem(familyId, payload) {
  return withTransaction(() => {
    const f = validatePayload(familyId, payload);
    const res = getDb().prepare(`
      INSERT INTO plan_items (family_id, category_id, name, amount_kopecks, period_unit, period_n, enabled)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `).run(familyId, f.category_id, f.name, f.amount_kopecks, f.period_unit, f.period_n);
    return getPlan(familyId);
  });
}

function updatePlanItem(familyId, id, payload) {
  return withTransaction(() => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM plan_items WHERE id = ? AND family_id = ?').get(id, familyId);
    if (!row) throw notFound('Пункт плана не найден.');
    const f = validatePayload(familyId, payload, { partial: true });
    const merged = {
      name: f.name !== undefined ? f.name : row.name,
      category_id: f.category_id !== undefined ? f.category_id : row.category_id,
      amount_kopecks: f.amount_kopecks !== undefined ? f.amount_kopecks : row.amount_kopecks,
      period_unit: f.period_unit !== undefined ? f.period_unit : row.period_unit,
      period_n: f.period_n !== undefined ? f.period_n : row.period_n,
    };
    db.prepare(`UPDATE plan_items SET category_id = ?, name = ?, amount_kopecks = ?,
                period_unit = ?, period_n = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(merged.category_id, merged.name, merged.amount_kopecks, merged.period_unit, merged.period_n, id);
    return getPlan(familyId);
  });
}

function setPlanItemEnabled(familyId, id, enabled) {
  const db = getDb();
  const row = db.prepare('SELECT id FROM plan_items WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Пункт плана не найден.');
  db.prepare("UPDATE plan_items SET enabled = ?, updated_at = datetime('now') WHERE id = ?")
    .run(enabled ? 1 : 0, id);
  return getPlan(familyId);
}

function deletePlanItem(familyId, id) {
  const db = getDb();
  const row = db.prepare('SELECT id FROM plan_items WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Пункт плана не найден.');
  db.prepare('DELETE FROM plan_items WHERE id = ?').run(id);
  return { deleted: true, id, ...getPlan(familyId) };
}

module.exports = {
  listPlanItems, getPlan, createPlanItem, updatePlanItem, setPlanItemEnabled, deletePlanItem,
  monthlyTotal, monthlyKopecks, periodLabel, monthFactor,
};
