'use strict';
/**
 * Серверная авторизация и разграничение прав (ТЗ-часть IV):
 *  - вход по PIN, независимые сессии (несколько устройств), выход;
 *  - запрет прямых API-запросов без сессии и подмены участника;
 *  - права по таблице: admin (Дарья) и обычный участник;
 *  - восстановление доступа без смены роли;
 *  - персональная настройка скрытия сумм;
 *  - Telegram: проверка initData и вход только для привязанного аккаунта;
 *  - ожидаемые поступления и контроль активности.
 *
 * Режим AUTH_MODE=required (по умолчанию) — как в боевом окружении.
 */
process.env.DB_PATH = ':memory:';
process.env.TELEGRAM_BOT_TOKEN = '123456:TEST-BOT-TOKEN';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

const { migrate } = require('../src/db/migrate');
const { initIfNeeded, getPrimaryFamily, listMembers } = require('../src/domain/setup');
const { createApp } = require('../src/server');
const { closeDb } = require('../src/db');

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

let server;
let base;
let admin;      // id Дарьи
let memberA;    // Александр
let memberB;    // Саша

/** Официальная схема подписи initData (core.telegram.org/bots/webapps) */
function makeInitData(user, authDate = Math.floor(Date.now() / 1000)) {
  const params = { user: JSON.stringify(user), auth_date: String(authDate), query_id: 'q' };
  const dataCheckString = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  const qs = new URLSearchParams(params);
  qs.set('hash', hash);
  return qs.toString();
}

function req(method, path, body, { token = null, actor = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(data ? { 'content-length': Buffer.byteLength(data) } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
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

async function login(memberId, pin = '1234', device = 'тест') {
  const r = await req('POST', '/api/auth/login', { member_id: memberId, pin, device });
  assert.equal(r.status, 200, `вход участника ${memberId}: ${JSON.stringify(r.body)}`);
  return r.body.token;
}

before(async () => {
  migrate();
  initIfNeeded();
  const members = listMembers(getPrimaryFamily().id);
  admin = members.find((m) => m.role === 'admin').id;
  const ord = members.filter((m) => m.role !== 'admin');
  memberA = ord[0].id;
  memberB = ord[1].id;
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
});

/* ---------- вход и сессии ---------- */

test('список участников для приветствия публичен и не содержит финансовых данных', async () => {
  const r = await req('GET', '/api/auth/members', null, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 3);
  assert.ok(r.body.every((m) => !('pin' in m) && !('pin_hash' in m)));
});

test('без сессии к данным API не обращаться — 401', async () => {
  const r = await req('GET', '/api/bootstrap', null, {});
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'unauthorized');
});

test('неверный PIN → 401, верный → токен и профиль', async () => {
  const bad = await req('POST', '/api/auth/login', { member_id: memberB, pin: '9999' });
  assert.equal(bad.status, 401);
  const ok = await req('POST', '/api/auth/login', { member_id: memberB, pin: '1234', device: 'ПК' });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  assert.equal(ok.body.member.role, 'member');
  assert.equal(ok.body.member.pin_hash, undefined);
});

test('две независимые сессии (два устройства); выход из одной не закрывает другую', async () => {
  const t1 = await login(memberA, '1234', 'телефон');
  const t2 = await login(memberA, '1234', 'ноутбук');
  assert.notEqual(t1, t2);
  const out = await req('POST', '/api/auth/logout', {}, { token: t1 });
  assert.equal(out.status, 200);
  const after1 = await req('GET', '/api/bootstrap', null, { token: t1 });
  assert.equal(after1.status, 401, 'отозванная сессия не работает');
  const after2 = await req('GET', '/api/bootstrap', null, { token: t2 });
  assert.equal(after2.status, 200, 'второе устройство продолжает работать');
});

test('подмена участника через X-Actor-Id при живой сессии → 403', async () => {
  const token = await login(memberA);
  const r = await req('POST', '/api/expenses', {
    wallet_id: 1, amount_kopecks: 100, spent_at: '2026-12-01', scope: 'family',
  }, { token, actor: admin });
  assert.equal(r.status, 403);
  assert.match(String(r.body.error), /подмен/i);
});

/* ---------- права по таблице ---------- */

test('обычный участник не видит чужие личные кошельки', async () => {
  const adminToken = await login(admin);
  // администратор создаёт ещё один личный кошелёк
  const created = await req('POST', '/api/wallets', {
    name: 'Личный кошелёк Дарьи 2', owner_type: 'member', owner_member_id: admin, storage_type: 'other',
  }, { token: adminToken, actor: admin });
  assert.equal(created.status, 201, JSON.stringify(created.body));

  const memberToken = await login(memberA);
  const r = await req('GET', '/api/wallets', null, { token: memberToken });
  assert.equal(r.status, 200);
  const ids = r.body.map((w) => w.id);
  assert.ok(ids.includes(created.body.id) === false, 'чужой личный кошелёк скрыт');
  assert.ok(r.body.some((w) => w.owner_type === 'family'), 'кубышка видна всем');
  const ownOrFamily = r.body.every((w) => w.owner_type === 'family' || w.owner_member_id === memberA);
  assert.ok(ownOrFamily, 'видны только семейный и собственный кошельки');
});

test('обычный участник не видит чужие доходы и личные расходы', async () => {
  const adminToken = await login(admin);
  await req('POST', '/api/incomes', {
    member_id: admin, amount_kopecks: 500000, received_at: '2026-12-01', storage_type: 'card',
    source_id: null, kept_kopecks: 100000, family_kopecks: 400000,
  }, { token: adminToken, actor: admin });
  // личный кошелёк администратора из предыдущего теста + перевод из кубышки
  const adminWallets = await req('GET', '/api/wallets?include_archived=1', null, { token: adminToken });
  const personal = adminWallets.body.find((w) => w.owner_type === 'member' && w.owner_member_id === admin);
  assert.ok(personal, 'личный кошелёк администратора существует');
  const familyCard = adminWallets.body.find((w) => w.owner_type === 'family' && w.storage_type === 'card');
  const tr = await req('POST', '/api/transfers', {
    from_wallet_id: familyCard.id, to_wallet_id: personal.id, amount_kopecks: 100000, transferred_at: '2026-12-02',
  }, { token: adminToken, actor: admin });
  assert.equal(tr.status, 201, JSON.stringify(tr.body));
  const expCreate = await req('POST', '/api/expenses', {
    wallet_id: personal.id, amount_kopecks: 70000, spent_at: '2026-12-02', scope: 'personal', member_id: admin,
    purpose: 'Личная трата Дарьи',
  }, { token: adminToken, actor: admin });
  assert.equal(expCreate.status, 201, JSON.stringify(expCreate.body));

  const memberToken = await login(memberA);
  const inc = await req('GET', '/api/incomes', null, { token: memberToken });
  assert.equal(inc.status, 200);
  assert.equal(inc.body.length, 0, 'чужие доходы не отдаются');

  const exp = await req('GET', '/api/expenses?scope=personal', null, { token: memberToken });
  assert.equal(exp.status, 200);
  assert.ok(exp.body.every((e) => e.member_id === memberA), 'видны только свои личные расходы');

  const adminView = await req('GET', '/api/incomes', null, { token: adminToken });
  assert.ok(adminView.body.length >= 1, 'администратор видит все доходы');
});

test('обычный участник получает сводку, подсказки и аналитику — 200 (viewer-скоуп SQL)', async () => {
  // регрессия: склейка `${personalScope}` без пробела давала «NULLAND member_id» → 500
  const token = await login(memberA);
  const summary = await req('GET', '/api/summary', null, { token });
  assert.equal(summary.status, 200, JSON.stringify(summary.body));
  assert.ok(typeof summary.body.totals?.all_money_kopecks === 'number');
  const tips = await req('GET', '/api/tips', null, { token });
  assert.equal(tips.status, 200, JSON.stringify(tips.body));
  const an = await req('GET', '/api/analytics?monthKey=2026-12', null, { token });
  assert.equal(an.status, 200, JSON.stringify(an.body).slice(0, 300));
  const boot = await req('GET', '/api/bootstrap', null, { token });
  assert.equal(boot.status, 200);
});

test('обычный участник не имеет доступа к админ-разделам (403)', async () => {
  const token = await login(memberA);
  for (const path of ['/api/settings', '/api/activity']) {
    const read = await req('GET', path, null, { token });
    assert.equal(read.status, 403, `${path} чтение → 403, получено ${read.status}`);
  }
  const write = await req('POST', '/api/members', { name: 'Новый' }, { token, actor: memberA });
  assert.equal(write.status, 403);
  const cat = await req('POST', '/api/categories', { name: 'Хитрости' }, { token, actor: memberA });
  assert.equal(cat.status, 403, 'справочники правит только администратор');
  const reset = await req('POST', `/api/auth/members/${admin}/reset-pin`, { new_pin: '2222' }, { token, actor: memberA });
  assert.equal(reset.status, 403, 'участник не может сбросить чужой PIN');
});

test('администратор управляет: пороги настроек, активность семьи', async () => {
  const token = await login(admin);
  const s = await req('PATCH', '/api/settings', { free_balance_threshold_kopecks: 250000, budget_warn_percent: 70 }, { token, actor: admin });
  assert.equal(s.status, 200);
  assert.equal(s.body.free_balance_threshold_kopecks, 250000);
  assert.equal(s.body.budget_warn_percent, 70);

  const act = await req('GET', '/api/activity', null, { token });
  assert.equal(act.status, 200);
  assert.equal(act.body.members.length, 3);
  assert.ok(act.body.members.every((m) => 'last_activity_at' in m));
  assert.ok(act.body.note);
});

test('обычный участник не видит чужую активность: /api/activity → 403', async () => {
  const token = await login(memberB);
  const r = await req('GET', '/api/activity', null, { token });
  assert.equal(r.status, 403);
});

/* ---------- восстановление доступа ---------- */

test('восстановление по коду: PIN меняется, роль участника не растёт до админа', async () => {
  const adminToken = await login(admin);
  const codes = await req('POST', `/api/auth/members/${memberB}/recovery-codes`, {}, { token: adminToken, actor: admin });
  assert.equal(codes.status, 200);
  assert.equal(codes.body.codes.length, 5);

  const rec = await req('POST', '/api/auth/recover', {
    member_id: memberB, code: codes.body.codes[0], new_pin: '4321',
  }, {});
  assert.equal(rec.status, 200);
  assert.equal(rec.body.role, 'member', 'роль не изменилась');

  const oldPin = await req('POST', '/api/auth/login', { member_id: memberB, pin: '1234' });
  assert.equal(oldPin.status, 401, 'старый PIN закрыт');
  const newPin = await req('POST', '/api/auth/login', { member_id: memberB, pin: '4321' });
  assert.equal(newPin.status, 200);

  // код одноразовый
  const reuse = await req('POST', '/api/auth/recover', {
    member_id: memberB, code: codes.body.codes[0], new_pin: '1111',
  }, {});
  assert.equal(reuse.status, 401);

  const me = await req('GET', '/api/activity', null, { token: newPin.body.token });
  assert.equal(me.status, 403, 'по-прежнему без админ-доступа');
});

test('смена собственного PIN требует текущий PIN', async () => {
  const token = await login(memberA, '1234');
  const wrong = await req('POST', '/api/auth/pin', { current_pin: '0000', new_pin: '7777' }, { token });
  assert.equal(wrong.status, 401);
  const ok = await req('POST', '/api/auth/pin', { current_pin: '1234', new_pin: '7777' }, { token });
  assert.equal(ok.status, 200);
  const loginNew = await req('POST', '/api/auth/login', { member_id: memberA, pin: '7777' });
  assert.equal(loginNew.status, 200);
});

/* ---------- скрытие сумм ---------- */

test('настройка «скрывать суммы» персональная и сохраняется между входами', async () => {
  const token = await login(memberA, '7777');
  const me = await req('GET', '/api/auth/me', null, { token });
  assert.equal(me.body.member.hide_balance, false);
  const upd = await req('PATCH', `/api/members/${memberA}/profile`, { hide_balance: true }, { token, actor: memberA });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.hide_balance, true);

  // с другого устройства настройка та же
  const token2 = await login(memberA, '7777', 'второе устройство');
  const me2 = await req('GET', '/api/auth/me', null, { token: token2 });
  assert.equal(me2.body.member.hide_balance, true);
});

/* ---------- Telegram ---------- */

test('Telegram: initData с некорректной подписью отклоняется', async () => {
  const r = await req('POST', '/api/auth/telegram/login', {
    init_data: 'user=%7B%22id%22%3A777%7D&auth_date=1&hash=deadbeef',
  }, {});
  assert.equal(r.status, 401);
});

test('Telegram: привязка авторизованным пользователем и вход по привязке', async () => {
  const token = await login(memberA, '7777', 'телеграм');
  const initData = makeInitData({ id: 777001, first_name: 'Alex' });
  const link = await req('POST', '/api/auth/telegram/link', { init_data: initData }, { token });
  assert.equal(link.status, 200);
  assert.equal(link.body.telegram_linked, true);

  const out = await req('POST', '/api/auth/logout', {}, { token });
  assert.equal(out.status, 200);

  const tgLogin = await req('POST', '/api/auth/telegram/login', { init_data: initData }, {});
  assert.equal(tgLogin.status, 200);
  assert.equal(tgLogin.body.member.id, memberA);

  // чужой (непривязанный) аккаунт по Telegram не войдёт
  const other = makeInitData({ id: 777002, first_name: 'Other' });
  const denied = await req('POST', '/api/auth/telegram/login', { init_data: other }, {});
  assert.equal(denied.status, 403);
});

/* ---------- иконки категорий (ТЗ п.20) ---------- */

test('галерея иконок: список ключей отдаётся, ключ сохраняется в категории', async () => {
  const token = await login(admin);
  const icons = await req('GET', '/api/icons', null, { token });
  assert.equal(icons.status, 200);
  assert.ok(icons.body.items.includes('groceries') && icons.body.items.includes('salary'));

  const cat = await req('POST', '/api/categories', { name: 'Иконочная', icon: 'groceries', color: '#B99A59' }, { token, actor: admin });
  assert.equal(cat.status, 201, JSON.stringify(cat.body));
  assert.equal(cat.body.icon, 'groceries');

  const bad = await req('POST', '/api/categories', { name: 'Плохая', icon: 'no-such-icon-key' }, { token, actor: admin });
  assert.equal(bad.status, 400, 'ключ вне библиотеки отклоняется');

  // легаси-эмодзи по-прежнему допустим (история не ломается)
  const legacy = await req('POST', '/api/categories', { name: 'Легаси', icon: '☕' }, { token, actor: admin });
  assert.equal(legacy.status, 201);
});

test('источник дохода со значком и цветом сохраняется и отдаётся', async () => {
  const token = await login(admin);
  const s = await req('POST', '/api/sources', { name: 'Проект', icon: 'freelance', color: '#173C30' }, { token, actor: admin });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  assert.equal(s.body.icon, 'freelance');
  const list = await req('GET', '/api/sources', null, { token });
  assert.ok(list.body.some((x) => x.id === s.body.id && x.icon === 'freelance' && x.color === '#173C30'));
});


test('ожидаемые поступления: свои видит участник, чужие — нет; «Внести» создаёт доход', async () => {
  const tokenA = await login(memberA, '7777');
  const created = await req('POST', '/api/expected-incomes', {
    member_id: memberA, title: 'Аванс', amount_kopecks: 120000, expected_date: '2026-12-05',
  }, { token: tokenA, actor: memberA });
  assert.equal(created.status, 201);

  const tokenB = await login(memberB, '4321');
  const seenB = await req('GET', '/api/expected-incomes', null, { token: tokenB });
  assert.equal(seenB.body.length, 0, 'чужие ожидаемые поступления скрыты');
  const seenA = await req('GET', '/api/expected-incomes', null, { token: tokenA });
  assert.equal(seenA.body.length, 1);

  const rec = await req('POST', `/api/expected-incomes/${created.body.id}/receive`, {}, { token: tokenA, actor: memberA });
  assert.equal(rec.status, 200);
  assert.ok(rec.body.income && rec.body.income.id, 'создан настоящий доход');
  assert.equal(rec.body.expected.status, 'received');

  const incomes = await req('GET', '/api/incomes', null, { token: tokenA });
  assert.ok(incomes.body.some((i) => i.id === rec.body.income.id));
});
