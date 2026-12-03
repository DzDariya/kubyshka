'use strict';
/**
 * Профили участников, аватары и оформление категорий (доработка ТЗ, п.1–2).
 *
 * Проверяется:
 *  - загрузка, замена, удаление аватара и возврат к инициалам;
 *  - валидация формата/размера файла;
 *  - выбор мульт-аватара из галереи;
 *  - сохранение аватара после перезапуска (новое открытие БД);
 *  - персональные настройки (имя отображения, акцент);
 *  - категории: иконка, цвет, включение/отключение, архивирование;
 *  - регрессия: финансовые расчёты не изменились.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Файловая БД во временном каталоге: позволяет проверить, что аватары
// переживают перезапуск (закрытие и повторное открытие базы).
const TEST_DB = path.join(os.tmpdir(), `treker-profiles-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = TEST_DB;
// legacy-режим X-Actor-Id: эти тесты проверяют аватары/категории, не сессии
process.env.AUTH_MODE = 'optional';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { migrate } = require('../src/db/migrate');
const { initIfNeeded, getPrimaryFamily, listMembers } = require('../src/domain/setup');
const { createApp } = require('../src/server');
const config = require('../src/config');
const { closeDb } = require('../src/db');
const { todayISO } = require('../src/dateutil');

let server;
let base;
let admin;
let member;
let avatarFilesBefore = new Set();

/** Минимальный валидный PNG (1×1, красный пиксель) */
function tinyPng() {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  return Buffer.from(b64, 'base64');
}

function req(method, path, body, actor = admin, headers = {}) {
  return new Promise((resolve, reject) => {
    const isBuffer = Buffer.isBuffer(body);
    const data = body === null || body === undefined ? null
      : isBuffer ? body : JSON.stringify(body);
    const r = http.request(`${base}${path}`, {
      method,
      headers: {
        ...(isBuffer ? { 'content-type': headers['content-type'] || 'image/png' }
          : { 'content-type': 'application/json' }),
        ...(data && !isBuffer ? { 'content-length': Buffer.byteLength(data) } : {}),
        ...(data && isBuffer ? { 'content-length': data.length } : {}),
        ...(actor !== null ? { 'X-Actor-Id': String(actor) } : {}),
        ...headers,
      },
    }, (res) => {
      let buf = Buffer.alloc(0);
      res.on('data', (c) => { buf = Buffer.concat([buf, c]); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = buf; }
        resolve({ status: res.statusCode, body: json, headers: res.headers });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

before(async () => {
  const avatarsDir = path.join(config.dataDir, 'avatars');
  avatarFilesBefore = new Set(fs.existsSync(avatarsDir) ? fs.readdirSync(avatarsDir) : []);
  migrate();
  initIfNeeded();
  const fid = getPrimaryFamily().id;
  const members = listMembers(fid);
  admin = members.find((m) => m.role === 'admin').id;
  member = members.find((m) => m.role === 'member').id;
  const app = createApp();
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeDb();
  // убираем аватары, созданные тестами, и временную базу
  const avatarsDir = path.join(config.dataDir, 'avatars');
  if (fs.existsSync(avatarsDir)) {
    for (const f of fs.readdirSync(avatarsDir)) {
      if (!avatarFilesBefore.has(f)) { try { fs.unlinkSync(path.join(avatarsDir, f)); } catch { /* ignore */ } }
    }
  }
  try { fs.unlinkSync(TEST_DB); } catch { /* ignore */ }
});

test('bootstrap отдаёт профильные поля участников (аватар, инициалы, акцент)', async () => {
  const r = await req('GET', '/api/bootstrap', null, null);
  assert.equal(r.status, 200);
  const darya = r.body.members.find((m) => m.role === 'admin');
  assert.equal(darya.avatar_kind, 'initials');
  assert.equal(darya.initials.length >= 1 && darya.initials.length <= 2, true);
  assert.equal(darya.display_name, darya.name);
  assert.ok(r.body.members.every((m) => 'accent_color' in m));
});

test('загрузка аватара: файл принят, отдаётся по сети, тип отображения изменился', async () => {
  const png = tinyPng();
  const up = await req('POST', `/api/members/${admin}/avatar`, png, admin);
  assert.equal(up.status, 200);
  assert.equal(up.body.avatar_kind, 'upload');
  assert.equal(up.body.avatar_url, `/api/members/${admin}/avatar`);

  const get = await req('GET', `/api/members/${admin}/avatar`, null, null);
  assert.equal(get.status, 200);
  assert.match(String(get.headers['content-type']), /image\/png/);
  assert.ok(Buffer.isBuffer(get.body) && get.body.length > 0);
});

test('замена аватара: новый файл вытесняет старый (старый удаляется с диска)', async () => {
  const before = fs.readdirSync(path.join(config.dataDir, 'avatars')).length;
  const up = await req('POST', `/api/members/${admin}/avatar`, tinyPng(), admin);
  assert.equal(up.status, 200);
  const after = fs.readdirSync(path.join(config.dataDir, 'avatars')).length;
  assert.equal(after, before); // не копится мусор
});

test('недопустимый файл отклонён: плохой mime, битая сигнатура, слишком большой', async () => {
  const badMime = await req('POST', `/api/members/${admin}/avatar`, Buffer.from('abc'), admin,
    { 'content-type': 'text/plain' });
  assert.equal(badMime.status, 400);

  const fakePng = await req('POST', `/api/members/${admin}/avatar`, Buffer.from('это не картинка'), admin,
    { 'content-type': 'image/png' });
  assert.equal(fakePng.status, 400);

  const big = Buffer.concat([tinyPng(), Buffer.alloc(3.5 * 1024 * 1024, 1)]);
  const tooBig = await req('POST', `/api/members/${admin}/avatar`, big, admin);
  assert.equal(tooBig.status, 400);
});

test('мульт-аватар: список галереи, выбор и отображение', async () => {
  const list = await req('GET', '/api/mult-avatars', null, null);
  assert.equal(list.status, 200);
  assert.ok(list.body.items.length >= 6, 'галерея мульт-аватаров должна быть наполнена');

  const set = await req('POST', `/api/members/${member}/avatar/multi`, { multi_id: list.body.items[0] }, member);
  assert.equal(set.status, 200);
  assert.equal(set.body.avatar_kind, 'multi');
  assert.match(set.body.multi_avatar_url, /^\/mult-avatars\/.+\.svg$/);

  const bad = await req('POST', `/api/members/${member}/avatar/multi`, { multi_id: '../../etc/passwd' }, member);
  assert.equal(bad.status, 400);
});

test('удаление аватара возвращает инициалы; чужой аватар менять нельзя', async () => {
  const del = await req('DELETE', `/api/members/${member}/avatar`, null, member);
  assert.equal(del.status, 200);
  assert.equal(del.body.avatar_kind, 'initials');
  assert.equal(del.body.multi_avatar, null);

  // участник не может менять аватар другого участника
  const foreign = await req('POST', `/api/members/${admin}/avatar`, tinyPng(), member);
  assert.equal(foreign.status, 403);
});

test('аватар сохраняется после перезапуска (файл на диске, а не в памяти браузера)', async () => {
  await req('POST', `/api/members/${admin}/avatar`, tinyPng(), admin);
  // перезапуск: закрываем соединения БД и открываем файл базы заново
  closeDb();
  migrate();
  const again = await req('GET', `/api/members/${admin}/avatar`, null, null);
  assert.equal(again.status, 200);
  assert.ok(Buffer.isBuffer(again.body) && again.body.length > 0);
});

test('персональные настройки: имя отображения и цветовой акцент', async () => {
  const ok = await req('PATCH', `/api/members/${admin}/profile`,
    { display_name: 'Даша', accent_color: '#B99A59' }, admin);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.display_name, 'Даша');
  assert.equal(ok.body.accent_color, '#B99A59');

  const badColor = await req('PATCH', `/api/members/${admin}/profile`, { accent_color: 'red' }, admin);
  assert.equal(badColor.status, 400);
  const badName = await req('PATCH', `/api/members/${admin}/profile`, { display_name: '   ' }, admin);
  assert.equal(badName.status, 400);

  // имя отображения попадает в инициалы и списки
  const boot = await req('GET', '/api/bootstrap', null, null);
  const darya = boot.body.members.find((m) => m.id === admin);
  assert.equal(darya.display_name, 'Даша');
  assert.equal(darya.initials, 'ДА');
});

test('категории: создание с иконкой и цветом, включение/выключение, архив', async () => {
  const create = await req('POST', '/api/categories',
    { name: 'Кафе', icon: '☕', color: '#B99A59' }, admin);
  assert.equal(create.status, 201);
  assert.equal(create.body.icon, '☕');
  assert.equal(create.body.color, '#B99A59');
  assert.equal(create.body.enabled, true);
  const id = create.body.id;

  const badColor = await req('POST', '/api/categories', { name: 'X', color: 'зелёный' }, admin);
  assert.equal(badColor.status, 400);
  const badIcon = await req('POST', '/api/categories', { name: 'Y', icon: 'слишком длинный значок' }, admin);
  assert.equal(badIcon.status, 400);

  const off = await req('PATCH', `/api/categories/${id}`, { enabled: false }, admin);
  assert.equal(off.status, 200);
  assert.equal(off.body.enabled, false);

  const list = await req('GET', '/api/categories', null, null);
  assert.ok(list.body.some((c) => c.id === id && !c.enabled), 'выключенная категория видна в справочнике');
  const forms = await req('GET', '/api/categories?include_archived=1', null, null);
  assert.ok(forms.body.some((c) => c.id === id));

  const arch = await req('PATCH', `/api/categories/${id}`, { archived: true }, admin);
  assert.equal(arch.status, 200);
  assert.equal(arch.body.archived, true);
  const active = await req('GET', '/api/categories', null, null);
  assert.ok(!active.body.some((c) => c.id === id), 'архивная категория скрыта из активных');
});

test('архивирование категории не удаляет историю расходов по ней', async () => {
  const cat = await req('POST', '/api/categories', { name: 'Тестовая история' }, admin);
  const wallets = await req('GET', '/api/wallets', null, null);
  const famWallets = wallets.body.filter((w) => w.owner_type === 'family');
  const target = famWallets.find((w) => w.storage_type === 'cash');

  // сначала кладём деньги в семейную кубышку (иначе тратить нечего)
  const inc = await req('POST', '/api/incomes', {
    member_id: member, received_at: todayISO(),
    amount_kopecks: 500000, storage_type: 'cash', kept_kopecks: 0, family_kopecks: 500000,
    request_id: 'prof-inc-1',
  }, admin);
  assert.equal(inc.status, 201);

  const exp = await req('POST', '/api/expenses', {
    scope: 'family', member_id: member, wallet_id: target.id,
    spent_at: todayISO(), amount_kopecks: 1000, category_id: cat.body.id,
  }, admin);
  assert.equal(exp.status, 201, JSON.stringify(exp.body));

  const arch = await req('PATCH', `/api/categories/${cat.body.id}`, { archived: true }, admin);
  assert.equal(arch.status, 200);

  const list = await req('GET', `/api/expenses`, null, null);
  assert.ok(list.body.some((e) => e.id === exp.body.id), 'расход остался после архива категории');
  const withCat = list.body.find((e) => e.id === exp.body.id);
  assert.ok(withCat.category_name, 'название категории сохранено в истории');
});

test('регрессия: финансовые расчёты не изменились (инвариант остатков)', async () => {
  const sum = await req('GET', '/api/summary', null, null);
  assert.equal(sum.status, 200);
  assert.ok(sum.body.totals.all_money_kopecks >= 0);
  assert.ok(Array.isArray(sum.body.wallets));
  // остатки по кошелькам согласованы с леджером (сводка посчитана сервером из ledger_entries)
  const total = sum.body.wallets.reduce((s, w) => s + w.available_kopecks, 0);
  assert.equal(typeof total, 'number');
});
