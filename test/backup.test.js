'use strict';
/**
 * Резервные копии (ТЗ п.16): создание, список, скачивание, права и защита.
 * Режим AUTH_MODE=required — как в боевом окружении; копии кладутся
 * во временную папку (BACKUP_DIR), рабочая база не затрагивается.
 */
process.env.DB_PATH = ':memory:';
process.env.AUTH_MODE = 'required';
process.env.BACKUP_DIR = require('node:fs').mkdtempSync(
  require('node:os').tmpdir() + require('node:path').sep + 'kubyshka-backups-'
);

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { migrate } = require('../src/db/migrate');
const { initIfNeeded, getPrimaryFamily, listMembers } = require('../src/domain/setup');
const { createApp } = require('../src/server');
const { closeDb } = require('../src/db');
const backups = require('../src/domain/backups');

let server;
let base;
let admin;    // Дарья
let member;   // Александр
let adminToken;
let memberToken;

function req(method, url, body, { token = null, actor = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(`${base}${url}`, {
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
        resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

/** Скачивание как поток байтов (кнопка «Скачать» отдаёт файл базы) */
function download(url, opts = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(`${base}${url}`, {
      method: 'GET',
      headers: {
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.actor !== null && opts.actor !== undefined ? { 'X-Actor-Id': String(opts.actor) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    r.end();
  });
}

async function login(memberId, device = 'тест-бэкапы') {
  const r = await req('POST', '/api/auth/login', { member_id: memberId, pin: '1234', device });
  assert.equal(r.status, 200, `вход участника ${memberId}: ${JSON.stringify(r.body)}`);
  return r.body.token;
}

before(async () => {
  migrate();
  initIfNeeded();
  const fam = getPrimaryFamily();
  const members = listMembers(fam.id);
  admin = members.find((m) => m.role === 'admin').id;
  member = members.find((m) => m.role !== 'admin').id;
  const app = createApp();
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await login(admin);
  memberToken = await login(member);
});

after(async () => {
  backups.stopAutoBackup();
  await new Promise((r) => server.close(r));
  closeDb();
  fs.rmSync(process.env.BACKUP_DIR, { recursive: true, force: true });
});

test('администратор создаёт копию и видит её в списке', async () => {
  const created = await req('POST', '/api/backup', null, { token: adminToken, actor: admin });
  assert.equal(created.status, 201);
  assert.ok(/\.db$/.test(created.body.backup.name), 'имя файла оканчивается на .db');
  assert.ok(created.body.backup.size_bytes > 0, 'копия не пустая');

  const list = await req('GET', '/api/backup', null, { token: adminToken, actor: admin });
  assert.equal(list.status, 200);
  assert.ok(list.body.backups.some((b) => b.name === created.body.backup.name), 'копия в списке');
  assert.ok(Number(list.body.keep) >= 1, 'лимит хранения известен клиенту');
});

test('скачивание отдаёт файл базы с корректным именем', async () => {
  const created = await req('POST', '/api/backup', null, { token: adminToken, actor: admin });
  const name = created.body.backup.name;
  const r = await download(`/api/backup/download?name=${encodeURIComponent(name)}`,
    { token: adminToken, actor: admin });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-disposition'] || '', new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(r.buffer.length > 100, 'тело файла не пустое');
  assert.equal(r.buffer.subarray(0, 15).toString('latin1'), 'SQLite format 3', 'это действительно копия SQLite');
});

test('без сессии — 401, обычный участник — 403', async () => {
  const noSession = await req('GET', '/api/backup', null, { actor: admin });
  assert.equal(noSession.status, 401);

  const memberList = await req('GET', '/api/backup', null, { token: memberToken, actor: member });
  assert.equal(memberList.status, 403, 'копии — только администратор');

  const memberCreate = await req('POST', '/api/backup', null, { token: memberToken, actor: member });
  assert.equal(memberCreate.status, 403);

  const memberDl = await download('/api/backup/download?name=x.db', { token: memberToken, actor: member });
  assert.equal(memberDl.status, 403);
});

test('имя файла защищено от выхода за папку копий', async () => {
  const evil = encodeURIComponent('../../treker.db');
  const r = await download(`/api/backup/download?name=${evil}`, { token: adminToken, actor: admin });
  assert.equal(r.status, 400);

  const missing = await download('/api/backup/download?name=no-such-file.db',
    { token: adminToken, actor: admin });
  assert.equal(missing.status, 400, 'несуществующая копия → 400, а не отдача чего попало');
});

test('подрезка списка оставляет не больше KEEP копий', async () => {
  for (let i = 0; i < backups.KEEP + 3; i += 1) backups.createBackup();
  assert.ok(backups.listBackups().length > backups.KEEP, 'копий накопилось больше лимита');
  backups.pruneBackups();
  assert.equal(backups.listBackups().length, backups.KEEP, 'осталось ровно KEEP');
});

test('автокопие не плодит дубли чаще раза в сутки', async () => {
  const first = backups.autoBackupStep();
  const second = backups.autoBackupStep();
  assert.equal(second.created, false, 'свежая копия уже есть — новая не создаётся');
  assert.ok(first.latest && first.latest.name, 'шаг автокопии возвращает копию');
});
