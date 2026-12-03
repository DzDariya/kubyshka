'use strict';
/**
 * Авторизация участников («Кубышка», ТЗ-часть IV).
 *
 * Модель:
 *   - у каждого участника собственная учётная запись: PIN-код или пароль
 *     (хранится как scrypt-хеш с индивидуальной солью — в БД нет ни пароля,
 *     ни его обратимого образа);
 *   - вход создаёт сессию (случайный токен, в БД — только SHA-256);
 *     сессии независимы: один участник может входить с разных устройств,
 *     logout отзывает текущую сессию;
 *   - восстановление доступа: одноразовые коды восстановления или сброс
 *     администратором; роль при восстановлении НЕ меняется — обычный
 *     участник не может получить административные права;
 *   - Telegram ID — только дополнительная идентификация: вход по initData
 *     возможен исключительно для уже привязанного аккаунта, привязка
 *     выполняется авторизованным пользователем (сам по себе Telegram ID
 *     доступа к финансам не даёт).
 *
 * Проверка initData Telegram — по официальной документации:
 *   data-check-string = поля key=value, отсортированные, через \n;
 *   secret_key = HMAC_SHA256(key="WebAppData", msg=<bot_token>);
 *   hash = hex(HMAC_SHA256(key=secret_key, msg=data-check-string)).
 */
const crypto = require('node:crypto');
const { getDb } = require('../db');
const config = require('../config');
const { badRequest, forbidden, unauthorized, tooManyRequests } = require('./errors');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const DEFAULT_PIN = '1234'; // стартовый PIN для первичной установки (см. README)
const MAX_ATTEMPTS = 5;
const LOCK_SECONDS = 60;

/* ---------- хеширование ---------- */

function sha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function hashSecret(value, salt) {
  return crypto.scryptSync(String(value), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('hex');
}

function createHash(value) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { salt, hash: hashSecret(value, salt) };
}

function verifySecret(value, salt, expected) {
  if (!salt || !expected) return false;
  const actual = hashSecret(value, salt);
  try {
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

function validatePin(pin, field = 'PIN-код') {
  if (typeof pin !== 'string' || pin.length < 4 || pin.length > 64) {
    throw badRequest(`${field}: от 4 до 64 символов.`);
  }
  return pin;
}

/* ---------- защита от перебора (в памяти процесса) ---------- */

const attempts = new Map(); // key → { count, until }

function throttleCheck(key) {
  const a = attempts.get(key);
  if (a && a.until > Date.now()) {
    throw tooManyRequests('Слишком много попыток входа. Попробуйте через минуту.');
  }
}

function throttleFail(key) {
  const a = attempts.get(key) || { count: 0, until: 0 };
  a.count += 1;
  if (a.count >= MAX_ATTEMPTS) {
    a.count = 0;
    a.until = Date.now() + LOCK_SECONDS * 1000;
  }
  attempts.set(key, a);
}

function throttleOk(key) {
  attempts.delete(key);
}

/* ---------- участники ---------- */

function memberRow(familyId, memberId) {
  const row = getDb().prepare('SELECT * FROM members WHERE id = ? AND family_id = ?').get(memberId, familyId);
  if (!row) throw badRequest('Участник не найден.');
  return row;
}

/**
 * Первичная установка PIN: участникам без PIN задаётся стартовый DEFAULT_PIN
 * (для баз, созданных до внедрения авторизации). Идемпотентно.
 */
function ensurePins() {
  const db = getDb();
  const rows = db.prepare('SELECT id FROM members WHERE pin_hash IS NULL OR pin_salt IS NULL').all();
  for (const r of rows) {
    const { salt, hash } = createHash(DEFAULT_PIN);
    db.prepare('UPDATE members SET pin_hash = ?, pin_salt = ? WHERE id = ?').run(hash, salt, r.id);
  }
  return rows.length;
}

/** Установить PIN участнику (используется при создании участника) */
function setInitialPin(memberId, pin = DEFAULT_PIN) {
  const { salt, hash } = createHash(validatePin(pin));
  getDb().prepare('UPDATE members SET pin_hash = ?, pin_salt = ? WHERE id = ?').run(hash, salt, memberId);
}

/* ---------- сессии ---------- */

function newExpiry() {
  const d = new Date(Date.now() + config.sessionTtlDays * 86400000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function createSession(familyId, memberId, device) {
  const token = crypto.randomBytes(32).toString('base64url');
  const db = getDb();
  db.prepare(`INSERT INTO sessions (family_id, member_id, token_hash, device, expires_at)
              VALUES (?, ?, ?, ?, ?)`)
    .run(familyId, memberId, sha256(token), device ? String(device).slice(0, 100) : null, newExpiry());
  return token;
}

/** Проверка токена → { session, member } либо null */
function verifyToken(token) {
  if (!token) return null;
  const row = getDb().prepare(`
    SELECT s.id AS session_id, s.member_id, s.expires_at, s.revoked_at, s.created_at, s.device,
           m.id, m.family_id, m.name, m.role, m.archived, m.display_name, m.avatar_kind, m.avatar_file,
           m.multi_avatar, m.accent_color, m.hide_balance, m.telegram_id
      FROM sessions s JOIN members m ON m.id = s.member_id
     WHERE s.token_hash = ?`).get(sha256(token));
  if (!row) return null;
  if (row.revoked_at) return null;
  if (row.expires_at <= new Date().toISOString().slice(0, 19).replace('T', ' ')) return null;
  if (row.archived) return null;
  getDb().prepare(`UPDATE sessions SET last_seen_at = datetime('now') WHERE id = ?`).run(row.session_id);
  return {
    session: { id: row.session_id, member_id: row.member_id, expires_at: row.expires_at, device: row.device },
    member: {
      id: row.id, family_id: row.family_id, name: row.name, role: row.role, archived: !!row.archived,
      display_name: row.display_name || row.name, hide_balance: !!row.hide_balance,
      telegram_linked: !!row.telegram_id,
    },
  };
}

function revokeToken(token) {
  if (!token) return false;
  const res = getDb().prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE token_hash = ? AND revoked_at IS NULL`)
    .run(sha256(token));
  return res.changes > 0;
}

function revokeAllSessions(memberId) {
  return getDb().prepare(`UPDATE sessions SET revoked_at = datetime('now') WHERE member_id = ? AND revoked_at IS NULL`)
    .run(memberId).changes;
}

function listSessions(memberId) {
  return getDb().prepare(`SELECT id, device, created_at, last_seen_at, expires_at FROM sessions
                          WHERE member_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`).all(memberId)
    .map((s) => ({ ...s, revoked_at: null }));
}

/* ---------- вход, смена и восстановление PIN ---------- */

function login(familyId, { member_id, pin, device } = {}) {
  const id = Number(member_id);
  if (!Number.isInteger(id)) throw badRequest('Не указан участник.');
  const row = memberRow(familyId, id);
  if (row.archived) throw forbidden('Участник архивирован.');
  const key = `${familyId}:${id}`;
  throttleCheck(key);
  const ok = row.pin_hash && verifySecret(pin, row.pin_salt, row.pin_hash);
  if (!ok) {
    throttleFail(key);
    throw unauthorized('Неверный PIN-код или пароль.');
  }
  throttleOk(key);
  const token = createSession(familyId, id, device);
  const profiles = require('./profiles');
  return {
    token,
    expires_at: getDb().prepare('SELECT expires_at FROM sessions WHERE token_hash = ?').get(sha256(token)).expires_at,
    member: profiles.toPublic(row),
  };
}

/** Смена собственного PIN (требуется текущий) */
function changePin(familyId, memberId, currentPin, newPin) {
  const row = memberRow(familyId, memberId);
  if (!verifySecret(currentPin, row.pin_salt, row.pin_hash)) throw unauthorized('Текущий PIN-код указан неверно.');
  setInitialPin(memberId, validatePin(newPin, 'Новый PIN-код'));
  return { changed: true };
}

/** Сброс PIN администратором (для любого участника семьи) */
function adminResetPin(familyId, memberId, newPin) {
  memberRow(familyId, memberId);
  setInitialPin(memberId, validatePin(newPin, 'Новый PIN-код'));
  const revoked = revokeAllSessions(memberId); // все сессии сбрасываемого — закрываем
  return { reset: true, revoked_sessions: revoked };
}

/** Генерация кодов восстановления (администратор); старые непогашенные аннулируются */
function generateRecoveryCodes(memberId) {
  const db = getDb();
  db.prepare('DELETE FROM recovery_codes WHERE member_id = ? AND used_at IS NULL').run(memberId);
  const codes = [];
  for (let i = 0; i < 5; i += 1) {
    const code = crypto.randomBytes(6).toString('hex').toUpperCase().replace(/(.{4})(?=.)/g, '$1-');
    db.prepare('INSERT INTO recovery_codes (member_id, code_hash) VALUES (?, ?)').run(memberId, sha256(code));
    codes.push(code);
  }
  return codes;
}

/**
 * Восстановление доступа по коду. Роль НЕ меняется и не может быть задана:
 * здесь меняется только PIN, поэтому обычный участник не получает админ-прав.
 */
function recoverWithCode(familyId, { member_id, code, new_pin } = {}) {
  const id = Number(member_id);
  if (!Number.isInteger(id)) throw badRequest('Не указан участник.');
  const row = memberRow(familyId, id);
  if (row.archived) throw forbidden('Участник архивирован.');
  const key = `${familyId}:${id}:recover`;
  throttleCheck(key);
  const norm = String(code || '').trim().toUpperCase();
  const rec = getDb().prepare('SELECT id FROM recovery_codes WHERE member_id = ? AND code_hash = ? AND used_at IS NULL')
    .get(id, sha256(norm));
  if (!rec) {
    throttleFail(key);
    throw unauthorized('Код восстановления не подходит или уже использован.');
  }
  throttleOk(key);
  getDb().prepare(`UPDATE recovery_codes SET used_at = datetime('now') WHERE id = ?`).run(rec.id);
  setInitialPin(id, validatePin(new_pin, 'Новый PIN-код'));
  revokeAllSessions(id);
  return { recovered: true, role: row.role };
}

/* ---------- Telegram (дополнительный способ входа) ---------- */

/** Проверка initData по официальной схеме; возвращает распарсенные данные или null */
function verifyTelegramInitData(initData, botToken) {
  if (!initData || !botToken) return null;
  const params = new URLSearchParams(String(initData));
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  params.delete('signature');
  const dataCheckString = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  if (!/^[0-9a-f]{64}$/i.test(computed)) return null;
  const a = Buffer.from(computed, 'hex');
  const b = Buffer.from(String(hash), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  // срок годности: не старше суток
  const authDate = Number(params.get('auth_date') || 0);
  if (!Number.isFinite(authDate) || authDate <= 0) return null;
  if (Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  const userRaw = params.get('user');
  if (!userRaw) return null;
  try {
    return { user: JSON.parse(userRaw), auth_date: authDate };
  } catch {
    return null;
  }
}

/** Вход по Telegram: ТОЛЬКО для уже привязанного аккаунта */
function loginByTelegram(familyId, initData) {
  const token = config.telegramBotToken;
  if (!token) throw forbidden('Telegram-вход не настроен: не задан TELEGRAM_BOT_TOKEN.');
  const parsed = verifyTelegramInitData(initData, token);
  if (!parsed) throw unauthorized('Данные Telegram не прошли проверку (initData).');
  const tgId = String(parsed.user.id);
  const row = getDb().prepare('SELECT * FROM members WHERE family_id = ? AND telegram_id = ?').get(familyId, tgId);
  if (!row) {
    throw forbidden('Telegram не привязан к учётной записи «Кубышки». Сначала войте по PIN-коду и привяжите аккаунт в профиле.');
  }
  if (row.archived) throw forbidden('Участник архивирован.');
  const sessionToken = createSession(familyId, row.id, `telegram:${parsed.user.id}`);
  const profiles = require('./profiles');
  return { token: sessionToken, member: profiles.toPublic(row) };
}

/** Привязка Telegram к учётной записи (выполняет уже авторизованный пользователь) */
function linkTelegram(familyId, memberId, initData) {
  const token = config.telegramBotToken;
  if (!token) throw forbidden('Привязка не настроена: не задан TELEGRAM_BOT_TOKEN.');
  const parsed = verifyTelegramInitData(initData, token);
  if (!parsed) throw unauthorized('Данные Telegram не прошли проверку (initData).');
  const tgId = String(parsed.user.id);
  const owner = getDb().prepare('SELECT id, name FROM members WHERE family_id = ? AND telegram_id = ?').get(familyId, tgId);
  if (owner && owner.id !== Number(memberId)) {
    throw forbidden('Этот Telegram уже привязан к другой учётной записи.');
  }
  getDb().prepare(`UPDATE members SET telegram_id = ?, telegram_linked_at = datetime('now') WHERE id = ?`)
    .run(tgId, memberId);
  const profiles = require('./profiles');
  return profiles.toPublic(memberRow(familyId, memberId));
}

function unlinkTelegram(familyId, memberId) {
  memberRow(familyId, memberId);
  getDb().prepare('UPDATE members SET telegram_id = NULL, telegram_linked_at = NULL WHERE id = ?').run(memberId);
  return { unlinked: true };
}

module.exports = {
  DEFAULT_PIN, ensurePins, setInitialPin, login, changePin, adminResetPin,
  generateRecoveryCodes, recoverWithCode, createSession, verifyToken, revokeToken,
  revokeAllSessions, listSessions, verifyTelegramInitData, loginByTelegram,
  linkTelegram, unlinkTelegram, sha256, createHash,
};
