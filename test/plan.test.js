'use strict';
/**
 * План на месяц (прогноз повторяющихся трат) — ТЗ-доработка.
 *
 * Проверяем: математику «сколько нужно в месяц» (день/неделя/месяца, «каждые N»),
 * валидацию, что выключенные пункты не входят в итог, что фикс. платежи из
 * раздела «Платежи» учитываются в общей цифре «нужно в месяц», и HTTP API
 * (права: изменения — только администратор).
 *
 * Режим AUTH_MODE=optional — как в test/api.test.js; рабочая база не используется
 * (DB_PATH=:memory:).
 */
process.env.DB_PATH = ':memory:';
process.env.AUTH_MODE = 'optional';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { migrate } = require('../src/db/migrate');
const { initIfNeeded, getPrimaryFamily, listMembers } = require('../src/domain/setup');
const { closeDb } = require('../src/db');
const plan = require('../src/domain/plan');
const references = require('../src/domain/references');
const { createObligation } = require('../src/domain/obligations');

let fid;
let server;
let base;
let admin;
let member;

function req(method, path, body, actor = admin) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(data ? { 'content-length': Buffer.byteLength(data) } : {}),
        ...(actor !== null ? { 'X-Actor-Id': String(actor) } : {}),
      },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf); } catch { json = buf; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

before(async () => {
  migrate();
  initIfNeeded();
  fid = getPrimaryFamily().id;
  const members = listMembers(fid);
  admin = members.find((m) => m.role === 'admin').id;
  member = members.find((m) => m.role === 'member').id;
  const { createApp } = require('../src/server');
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
});

/* ============ Математика «сколько нужно на месяц» ============ */

test('прогноз в месяц: месяц = 30 дней', () => {
  // «каждый день 140 ₽» → 4 200 ₽ в месяц (как в примере с молоком)
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 14000, period_unit: 'day', period_n: 1 }), 420000);
  // «каждые 2 дня 140 ₽» (сигареты) → 2 100 ₽ в месяц
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 14000, period_unit: 'day', period_n: 2 }), 210000);
  // раз в неделю 1 000 ₽ → 1000 × 30/7 = 4 285,71 ₽
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 100000, period_unit: 'week', period_n: 1 }), 428571);
  // каждые 2 недели 1 000 ₽ → 2 142,86 ₽
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 100000, period_unit: 'week', period_n: 2 }), 214286);
  // раз в месяц 50 000 ₽ → 50 000 ₽
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 5000000, period_unit: 'month', period_n: 1 }), 5000000);
  // каждые 2 месяца 100 000 ₽ → 50 000 ₽
  assert.equal(plan.monthlyKopecks({ amount_kopecks: 10000000, period_unit: 'month', period_n: 2 }), 5000000);
});

test('подписи периодичности по-русски', () => {
  assert.equal(plan.periodLabel('day', 1), 'Каждый день');
  assert.equal(plan.periodLabel('day', 2), 'Каждые 2 дня');
  assert.equal(plan.periodLabel('day', 5), 'Каждые 5 дней');
  assert.equal(plan.periodLabel('week', 1), 'Раз в неделю');
  assert.equal(plan.periodLabel('week', 3), 'Каждые 3 недели');
  assert.equal(plan.periodLabel('month', 1), 'Раз в месяц');
  assert.equal(plan.periodLabel('month', 4), 'Каждые 4 месяца');
});

/* ============ CRUD и валидация ============ */

test('создание, список, итог, выключение и удаление', () => {
  const cat = references.listCategories(fid).find((c) => !c.archived);

  const created = plan.createPlanItem(fid, {
    name: 'Молоко', amount_kopecks: 14000, period_unit: 'day', period_n: 1, category_id: cat.id,
  });
  assert.equal(created.items.length, 1);
  assert.equal(created.total_monthly_kopecks, 420000);
  assert.equal(created.items[0].monthly_kopecks, 420000);
  assert.equal(created.items[0].category_name, cat.name);
  assert.equal(created.items[0].period_label, 'Каждый день');

  const second = plan.createPlanItem(fid, {
    name: 'Проезд', amount_kopecks: 10000, period_unit: 'day', period_n: 1,
  });
  assert.equal(second.total_monthly_kopecks, 420000 + 300000, 'итог = сумма включённых пунктов');
  assert.equal(second.items.find((i) => i.name === 'Проезд').category_name, null);

  // выключенный пункт не участвует в прогнозе, но остаётся в списке
  const milk = second.items.find((i) => i.name === 'Молоко');
  const off = plan.setPlanItemEnabled(fid, milk.id, false);
  assert.equal(off.items.find((i) => i.id === milk.id).enabled, false);
  assert.equal(off.total_monthly_kopecks, 300000);

  const upd = plan.updatePlanItem(fid, milk.id, { amount_kopecks: 20000, period_n: 2 });
  const milk2 = upd.items.find((i) => i.id === milk.id);
  assert.equal(milk2.amount_kopecks, 20000);
  assert.equal(milk2.period_n, 2);
  assert.equal(milk2.monthly_kopecks, 300000, 'выключенный пункт посчитан, но в итог не входит');

  const del = plan.deletePlanItem(fid, milk.id);
  assert.equal(del.deleted, true);
  assert.equal(del.items.length, 1);
  assert.equal(del.total_monthly_kopecks, 300000);
});

test('валидация: плохие данные отклоняются', () => {
  assert.throws(() => plan.createPlanItem(fid, { name: '  ', amount_kopecks: 100, period_unit: 'day', period_n: 1 }), /название/i);
  assert.throws(() => plan.createPlanItem(fid, { name: 'X', amount_kopecks: 0, period_unit: 'day', period_n: 1 }), /сумма/i);
  assert.throws(() => plan.createPlanItem(fid, { name: 'X', amount_kopecks: 100, period_unit: 'year', period_n: 1 }), /Периодичность/i);
  assert.throws(() => plan.createPlanItem(fid, { name: 'X', amount_kopecks: 100, period_unit: 'day', period_n: 0 }), /каждые N/i);
  assert.throws(() => plan.createPlanItem(fid, { name: 'X', amount_kopecks: 100, period_unit: 'day', period_n: 1000 }), /каждые N/i);
  assert.throws(() => plan.createPlanItem(fid, { name: 'X', amount_kopecks: 100, period_unit: 'day', period_n: 1, category_id: 999999 }), /Категория/i);
  assert.throws(() => plan.updatePlanItem(fid, 999999, { name: 'Y' }), /не найден/);
  assert.throws(() => plan.deletePlanItem(fid, 999999), /не найден/);
});

test('в итог «нужно в месяц» входят фикс. платежи раздела «Платежи»', () => {
  // ориентир до добавления платежей (в базе уже может быть стартовые платежи)
  const base = plan.getPlan(fid);
  const obBase = base.obligations_monthly_kopecks;

  createObligation(fid, {
    name: 'Аренда', planned_amount_kopecks: 3000000, period_type: 'monthly', due_day: 5, category_id: null,
    action: 'pay',
  });
  const withOb = plan.getPlan(fid);
  assert.equal(withOb.obligations_monthly_kopecks, obBase + 3000000, 'ежемесячный платёж — полная сумма');
  assert.equal(withOb.need_monthly_kopecks, withOb.total_monthly_kopecks + obBase + 3000000);

  createObligation(fid, {
    name: 'Годовая страховка', planned_amount_kopecks: 1200000, period_type: 'annual',
    due_day: 1, due_month: 3, category_id: null, action: 'pay',
  });
  const withAnnual = plan.getPlan(fid);
  assert.equal(withAnnual.obligations_monthly_kopecks, obBase + 3000000 + 100000, 'годовое — 1/12 в месяц');
  assert.equal(withAnnual.need_monthly_kopecks, withAnnual.total_monthly_kopecks + obBase + 3100000);
});

/* ============ Свободный остаток на главной ============ */

test('свободный остаток на главной уменьшается на план на месяц', () => {
  const summary = require('../src/domain/summary');
  const before = summary.getSummary(fid).free_balance;
  const basePlan = before.plan_monthly_kopecks; // в тестовой базе уже есть пункт из проверки CRUD

  // 100 ₽ каждый день → 3 000 ₽ в месяц
  const created = plan.createPlanItem(fid, {
    name: 'Проезд (проверка)', amount_kopecks: 10000, period_unit: 'day', period_n: 1,
  });
  const after = summary.getSummary(fid).free_balance;
  assert.equal(after.plan_monthly_kopecks, basePlan + 300000);
  assert.equal(after.free_kopecks, before.free_kopecks - 300000,
    'свободный остаток = деньги − резервы − обязательства − план на месяц');

  // выключенный пункт в расчёт не идёт
  const id = created.items.find((i) => i.name === 'Проезд (проверка)').id;
  plan.setPlanItemEnabled(fid, id, false);
  assert.equal(summary.getSummary(fid).free_balance.plan_monthly_kopecks, basePlan,
    'выключенный пункт не уменьшает остаток');
  plan.deletePlanItem(fid, id);
});

test('факт за месяц по категориям плана и предупреждение о непокрытии', () => {
  const db = require('../src/db').getDb();
  const { createIncome } = require('../src/domain/incomes');
  const { createExpense } = require('../src/domain/expenses');
  const { todayISO } = require('../src/dateutil');
  const summary = require('../src/domain/summary');
  const cat = references.listCategories(fid).find((c) => c.name === 'Продукты');
  const w = db.prepare("SELECT id FROM wallets WHERE family_id = ? AND kind = 'kubyshka' AND storage_type = 'card'").get(fid);

  // деньги в кубышке, чтобы семейный расход прошёл проверку остатка
  createIncome(fid, {
    member_id: admin, received_at: todayISO(), amount_kopecks: 1000000,
    storage_type: 'card', kept_kopecks: 0, family_kopecks: 1000000,
  });

  const created = plan.createPlanItem(fid, {
    name: 'Молоко (факт)', amount_kopecks: 14000, period_unit: 'day', period_n: 1, category_id: cat.id,
  });
  const id = created.items.find((i) => i.name === 'Молоко (факт)').id;
  let p = plan.getPlan(fid);
  assert.equal(p.items.find((i) => i.id === id).spent_month_kopecks, 0, 'расходов ещё нет');
  assert.equal(p.fact.tracked_items, 1);

  createExpense(fid, {
    scope: 'family', member_id: admin, wallet_id: w.id, category_id: cat.id,
    amount_kopecks: 5000, spent_at: todayISO(),
  });

  // вторая позиция в той же категории — факт не задваивается
  const second = plan.createPlanItem(fid, {
    name: 'Хлеб', amount_kopecks: 3000, period_unit: 'day', period_n: 1, category_id: cat.id,
  });
  const secondId = second.items.find((i) => i.name === 'Хлеб').id;
  p = plan.getPlan(fid);
  assert.equal(p.items.find((i) => i.id === id).spent_month_kopecks, 5000, 'факт по категории пункта');
  assert.equal(p.fact.spent_kopecks, 5000, 'факт по уникальной категории один раз');
  assert.equal(p.fact.plan_kopecks, 420000 + 90000, 'в план-факта только пункты с категориями');
  assert.equal(p.fact.tracked_items, 2);

  // выключенный пункт в «план» не входит
  plan.setPlanItemEnabled(fid, id, false);
  assert.equal(plan.getPlan(fid).fact.plan_kopecks, 90000);
  plan.setPlanItemEnabled(fid, id, true);

  // непокрытие: огромный план → свободный остаток меньше нуля → предупреждение на главной
  const huge = plan.createPlanItem(fid, {
    name: 'Непокрытие', amount_kopecks: 100000000, period_unit: 'day', period_n: 1,
  });
  const s = summary.getSummary(fid);
  assert.ok(s.free_balance.free_kopecks < 0, 'остаток в минусе');
  assert.ok(s.warnings.some((w2) => w2.type === 'plan_not_covered'), 'предупреждение показано');

  // чистим за собой
  plan.deletePlanItem(fid, huge.items.find((i) => i.name === 'Непокрытие').id);
  plan.deletePlanItem(fid, id);
  plan.deletePlanItem(fid, secondId);
});

/* ============ Рекомендация «сколько можно отложить» (доработка 5а) ============ */

test('рекомендация вычитает максимум из «резерва темпа» и «плана на месяц»', () => {
  const summary = require('../src/domain/summary');
  const { createIncome } = require('../src/domain/incomes');
  const { todayISO } = require('../src/dateutil');
  // крупный доход, чтобы рекомендация не упёрлась в ноль (обязательства в базе уже есть)
  createIncome(fid, {
    member_id: admin, received_at: todayISO(), amount_kopecks: 50000000,
    storage_type: 'card', kept_kopecks: 0, family_kopecks: 50000000,
  });

  const before = summary.calculateRecommendation(fid);
  assert.equal(before.plan_reserve_kopecks, Math.max(before.pace_reserve_kopecks, before.plan_monthly_kopecks));
  assert.equal(
    before.recommended_kopecks,
    Math.max(0, before.kubyshka_free_kopecks - before.obligations_due_kopecks - before.plan_reserve_kopecks),
    'рекомендация = кубышка − обязательства − максимум(темп, план)'
  );
  assert.ok(before.recommended_kopecks > 100000, 'средств достаточно, чтобы проверить вычет');

  // план 1 000 ₽/мес больше темпа → вычитается план, а не сумма плана и темпа
  const created = plan.createPlanItem(fid, { name: 'Тест 5а', amount_kopecks: 100000, period_unit: 'month', period_n: 1 });
  const after = summary.calculateRecommendation(fid);
  assert.equal(after.plan_monthly_kopecks, before.plan_monthly_kopecks + 100000);
  assert.ok(after.pace_reserve_kopecks < after.plan_monthly_kopecks, 'темп расходов меньше плана');
  assert.equal(
    before.recommended_kopecks - after.recommended_kopecks, 100000,
    'вычтен максимум из двух — одни и те же траты не считаются дважды'
  );
  assert.ok(after.recommended_kopecks >= 0);
  assert.ok(after.explanation.some((e) => e.includes('максимум из двух')), 'объяснение показывает правило расчёта');

  plan.deletePlanItem(fid, created.items.find((i) => i.name === 'Тест 5а').id);
});

test('аналитика: «свободно сейчас» учитывает план на месяц (доработка 6)', () => {
  const analytics = require('../src/domain/analytics');
  const { walletSummary } = require('../src/domain/wallets');
  const { todayISO } = require('../src/dateutil');
  const monthKey = todayISO().slice(0, 7);

  const avail = walletSummary(fid).kubyshka.available;
  const planBase = plan.monthlyTotal(fid);
  const a = analytics.getAnalytics(fid, { monthKey });
  assert.equal(a.balances.plan_monthly_kopecks, planBase);
  assert.equal(a.balances.free_kopecks, avail - planBase, 'свободно = доступно в кубышке − план на месяц');

  const created = plan.createPlanItem(fid, { name: 'Тест 6', amount_kopecks: 200000, period_unit: 'month', period_n: 1 });
  const a2 = analytics.getAnalytics(fid, { monthKey });
  assert.equal(a2.balances.free_kopecks, avail - planBase - 200000, 'план уменьшает «свободно сейчас»');
  assert.ok(a2.balances.free_kopecks < a.balances.free_kopecks);

  plan.deletePlanItem(fid, created.items.find((i) => i.name === 'Тест 6').id);
});

/* ============ HTTP API ============ */

test('GET /api/plan доступен всем, изменения — только админу', async () => {
  const get = await req('GET', '/api/plan', null, member);
  assert.equal(get.status, 200);
  assert.ok(Array.isArray(get.body.items));
  assert.ok(typeof get.body.total_monthly_kopecks === 'number');

  const denied = await req('POST', '/api/plan', {
    name: 'Чужой пункт', amount_kopecks: 10000, period_unit: 'day', period_n: 1,
  }, member);
  assert.equal(denied.status, 403, 'участник не меняет план');
});

test('API: создание, правка, включение/выключение, удаление', async () => {
  const before = (await req('GET', '/api/plan')).body.items.length;

  const created = await req('POST', '/api/plan', {
    name: 'Сигареты мужа', amount_kopecks: 14000, period_unit: 'day', period_n: 2, category_id: null,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.items.length, before + 1);
  const item = created.body.items.find((i) => i.name === 'Сигареты мужа');
  assert.equal(item.monthly_kopecks, 210000, '140 ₽ каждые 2 дня → 2 100 ₽ в месяц');

  const bad = await req('POST', '/api/plan', { name: '', amount_kopecks: 100, period_unit: 'day', period_n: 1 });
  assert.equal(bad.status, 400, 'пустое имя — 400');

  const patched = await req('PATCH', `/api/plan/${item.id}`, { amount_kopecks: 28000 });
  assert.equal(patched.status, 200);
  const patchedItem = patched.body.items.find((i) => i.id === item.id);
  assert.equal(patchedItem.amount_kopecks, 28000);
  assert.equal(patchedItem.monthly_kopecks, 420000, '280 ₽ каждые 2 дня → 4 200 ₽ в месяц');

  const disabled = await req('POST', `/api/plan/${item.id}/enabled`, { enabled: false });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.body.items.find((i) => i.id === item.id).enabled, false);

  const del = await req('DELETE', `/api/plan/${item.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);
  assert.equal(del.body.items.find((i) => i.id === item.id), undefined);
});
