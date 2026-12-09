'use strict';
/**
 * Проверка HTTP API: авторизация заголовком, права админа, основные сценарии.
 *
 * Режим AUTH_MODE=optional: эти тесты проверяют бизнес-логику и legacy-модель
 * X-Actor-Id (доверенное локальное окружение). Серверная авторизация
 * по сессиям и разграничение личных данных проверяются в test/auth.test.js.
 */
process.env.DB_PATH = ':memory:';
process.env.AUTH_MODE = 'optional';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { migrate } = require('../src/db/migrate');
const { initIfNeeded, getPrimaryFamily, listMembers } = require('../src/domain/setup');
const { createApp } = require('../src/server');
const { closeDb } = require('../src/db');
const { todayISO } = require('../src/dateutil');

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
  const fid = getPrimaryFamily().id;
  const members = listMembers(fid);
  admin = members.find((m) => m.role === 'admin').id;
  member = members.find((m) => m.role === 'member').id;
  const app = createApp();
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
});

test('GET /api/health', async () => {
  const r = await req('GET', '/api/health', null, null);
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
});

test('GET /api/bootstrap отдаёт участников и кошельки', async () => {
  const r = await req('GET', '/api/bootstrap', null, null);
  assert.equal(r.status, 200);
  assert.equal(r.body.members.length, 3);
  assert.ok(r.body.wallets.length >= 8);
  assert.ok(r.body.goals.length >= 3);
});

test('изменяющий запрос без X-Actor-Id отклоняется', async () => {
  const r = await req('POST', '/api/incomes', {
    member_id: admin, received_at: todayISO(), amount_kopecks: 100000, storage_type: 'cash',
  }, null);
  assert.equal(r.status, 400);
});

test('не-админ не может создавать категории (серверная проверка прав)', async () => {
  const r = await req('POST', '/api/categories', { name: 'Тест' }, member);
  assert.equal(r.status, 403);
});

test('админ создаёт категорию, справочник работает', async () => {
  const r = await req('POST', '/api/categories', { name: 'Тестовый справочник' }, admin);
  assert.equal(r.status, 201);
  assert.equal(r.body.name, 'Тестовый справочник');
  // дубликат названия не принимается (в базе уже есть стартовый каталог)
  const dup = await req('POST', '/api/categories', { name: 'Продукты' }, admin);
  assert.equal(dup.status, 400);
});

test('стартовый каталог: категории и источники созданы при инициализации', async () => {
  const cats = await req('GET', '/api/categories', null, null);
  assert.ok(cats.body.some((c) => c.name === 'Продукты' && c.icon === 'groceries'),
    'категория «Продукты» есть сразу после первого запуска');
  assert.ok(cats.body.length >= 10, 'стартовый набор категорий заполнен');
  assert.ok(cats.body.every((c) => c.enabled && !c.archived), 'стартовые категории активны');
  const boot = await req('GET', '/api/bootstrap', null, null);
  const sources = (boot.body.sources || []);
  assert.ok(sources.some((s) => s.name === 'Зарплата'), 'источники доходов тоже заведены');
});

test('сценарий А через API: доход с распределением', async () => {
  const membersR = await req('GET', '/api/members', null, null);
  const alex = membersR.body.find((m) => m.name === 'Александр');
  const walletsR = await req('GET', '/api/wallets', null, null);
  const alexCash = walletsR.body.find((w) => w.owner_member_id === alex.id && w.storage_type === 'cash');
  const kubCash = walletsR.body.find((w) => w.owner_type === 'family' && w.storage_type === 'cash');

  const r = await req('POST', '/api/incomes', {
    member_id: alex.id, received_at: todayISO(), amount_kopecks: 2000000,
    storage_type: 'cash', kept_kopecks: 500000, family_kopecks: 1500000,
    request_id: 'api-a-1',
  }, admin);
  assert.equal(r.status, 201);

  // повтор той же формы (request_id) — без дубля
  const dup = await req('POST', '/api/incomes', {
    member_id: alex.id, received_at: todayISO(), amount_kopecks: 2000000,
    storage_type: 'cash', kept_kopecks: 500000, family_kopecks: 1500000,
    request_id: 'api-a-1',
  }, admin);
  assert.equal(dup.status, 200);
  assert.equal(dup.body.id, r.body.id);
  assert.equal(dup.body.idempotent_replay, true);

  const sum = await req('GET', '/api/summary', null, null);
  assert.equal(sum.body.totals.all_money_kopecks, 2000000);
  const w = sum.body.wallets.find((x) => x.id === alexCash.id);
  const k = sum.body.wallets.find((x) => x.id === kubCash.id);
  assert.equal(w.available_kopecks, 500000);
  assert.equal(k.available_kopecks, 1500000);
});

test('POST /api/transfers и проверка остатка', async () => {
  const walletsR = await req('GET', '/api/wallets', null, null);
  const kubCard = walletsR.body.find((w) => w.owner_type === 'family' && w.storage_type === 'card');
  const kubCash = walletsR.body.find((w) => w.owner_type === 'family' && w.storage_type === 'cash');

  const tooMuch = await req('POST', '/api/transfers', {
    from_wallet_id: kubCard.id, to_wallet_id: kubCash.id,
    amount_kopecks: 999999999, transferred_at: todayISO(),
  }, admin);
  assert.equal(tooMuch.status, 400);

  const ok = await req('POST', '/api/transfers', {
    from_wallet_id: kubCash.id, to_wallet_id: kubCard.id,
    amount_kopecks: 100000, transferred_at: todayISO(),
  }, admin);
  assert.equal(ok.status, 201);
  // нет дохода — общая сумма не изменилась
  const sum = await req('GET', '/api/summary', null, null);
  assert.equal(sum.body.totals.all_money_kopecks, 2000000);
});

test('кошельки через API: админ добавляет/переименовывает/удаляет, не-админ — 403', async () => {
  const membersR = await req('GET', '/api/members', null, null);
  const dar = membersR.body.find((m) => m.name === 'Дарья');

  // не-админ не управляет кошельками семьи
  const denied = await req('POST', '/api/wallets', {
    name: 'Чужой', owner_type: 'member', owner_member_id: dar.id, storage_type: 'cash',
  }, member);
  assert.equal(denied.status, 403);

  // админ добавляет Дарье вторую карту (кредитную)
  const created = await req('POST', '/api/wallets', {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: dar.id, storage_type: 'card',
  }, admin);
  assert.equal(created.status, 201);
  assert.equal(created.body.owner_member_id, dar.id);
  assert.equal(created.body.name, 'Дарья, кредитная карта');

  // одинаковое название у того же владельца — 400
  const dup = await req('POST', '/api/wallets', {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: dar.id, storage_type: 'cash',
  }, admin);
  assert.equal(dup.status, 400);

  // переименование
  const renamed = await req('PATCH', `/api/wallets/${created.body.id}`, { name: 'Кредитка Дарьи' }, admin);
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.name, 'Кредитка Дарьи');
  const deniedRename = await req('PATCH', `/api/wallets/${created.body.id}`, { name: 'X' }, member);
  assert.equal(deniedRename.status, 403);

  // пустой неиспользованный кошелёк удаляется
  const del = await req('DELETE', `/api/wallets/${created.body.id}`, null, admin);
  assert.equal(del.status, 200);
  assert.equal(del.body.deleted, true);

  // создание с начальным остатком: деньги на кошельке сразу
  const rich = await req('POST', '/api/wallets', {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: dar.id,
    storage_type: 'card', opening_kopecks: 13000000,
  }, admin);
  assert.equal(rich.status, 201);
  assert.equal(rich.body.available_kopecks, 13000000, '130 000,00 ₽ уже на кошельке');
  assert.equal(rich.body.has_operations, false, 'начальный остаток — не операция');
  const badOpening = await req('POST', '/api/wallets', {
    name: 'Плохой', owner_type: 'family', storage_type: 'cash', opening_kopecks: -5,
  }, admin);
  assert.equal(badOpening.status, 400);
  // операций нет — кошелёк с начальным остатком удаляется
  const delRich = await req('DELETE', `/api/wallets/${rich.body.id}`, null, admin);
  assert.equal(delRich.status, 200);

  // кошелёк с операциями (кубышка) удалить нельзя — 400, остаётся архив
  const walletsR = await req('GET', '/api/wallets', null, admin);
  const kubCash = walletsR.body.find((w) => w.owner_type === 'family' && w.storage_type === 'cash');
  const used = await req('DELETE', `/api/wallets/${kubCash.id}`, null, admin);
  assert.equal(used.status, 400);
});

test('кошелёк через API: лимит кредитной карты и учёт в общем бюджете', async () => {
  const sum0 = await req('GET', '/api/summary', null, null);
  const before = sum0.body.totals.all_money_kopecks;

  const created = await req('POST', '/api/wallets', {
    name: 'КК Сбер', owner_type: 'family', storage_type: 'card',
    credit_limit_kopecks: 13000000, include_in_budget: false,
  }, admin);
  assert.equal(created.status, 201);
  assert.equal(created.body.credit_limit_kopecks, 13000000, 'лимит принят');
  assert.equal(created.body.credit_limit_spent_kopecks, 0, 'потрачено 0');
  assert.equal(created.body.include_in_budget, false, 'кошелёк вне бюджета');
  assert.equal(created.body.available_kopecks, 13000000, 'карта открыта сразу на весь лимит');

  // остаток «вне бюджета» не увеличил «Всего», но кошелёк виден в списке
  const sum1 = await req('GET', '/api/summary', null, null);
  assert.equal(sum1.body.totals.all_money_kopecks, before, 'лимит кредитки — не деньги семьи');
  assert.ok(sum1.body.wallets.some((w) => w.id === created.body.id), 'карта видна в списке кошельков');

  // вернули в бюджет и подняли лимит
  const patched = await req('PATCH', `/api/wallets/${created.body.id}`, {
    include_in_budget: true, credit_limit_kopecks: 15000000,
  }, admin);
  assert.equal(patched.status, 200);
  assert.equal(patched.body.include_in_budget, true);
  assert.equal(patched.body.credit_limit_kopecks, 15000000);
  const sum2 = await req('GET', '/api/summary', null, null);
  assert.equal(sum2.body.totals.all_money_kopecks, before + 13000000, 'остаток вернулся в «Всего»');

  // валидация флага, лимита и пустого PATCH
  assert.equal((await req('PATCH', `/api/wallets/${created.body.id}`, { include_in_budget: 'yes' }, admin)).status, 400);
  assert.equal((await req('PATCH', `/api/wallets/${created.body.id}`, { credit_limit_kopecks: -1 }, admin)).status, 400);
  assert.equal((await req('PATCH', `/api/wallets/${created.body.id}`, {}, admin)).status, 400);
  // не-админ не переключает настройки кошелька
  assert.equal((await req('PATCH', `/api/wallets/${created.body.id}`, { include_in_budget: false }, member)).status, 403);

  // прибираем за собой: пустой неиспользованный кошелёк удаляется
  const del = await req('DELETE', `/api/wallets/${created.body.id}`, null, admin);
  assert.equal(del.status, 200);
});

test('настройки: не-админ не может изменить горизонт планирования', async () => {
  const denied = await req('PATCH', '/api/settings', { horizon_days: 45 }, member);
  assert.equal(denied.status, 403);
  const ok = await req('PATCH', '/api/settings', { horizon_days: 45 }, admin);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.horizon_days, 45);
});

test('аналитика и подсказки доступны', async () => {
  const a = await req('GET', '/api/analytics?monthKey=' + todayISO().slice(0, 7), null, null);
  assert.equal(a.status, 200);
  assert.ok(Array.isArray(a.body.by_category));
  const t = await req('GET', '/api/tips', null, null);
  assert.equal(t.status, 200);
  assert.ok(Array.isArray(t.body.tips));
});
