'use strict';
/**
 * Профили участников: имя отображения, аватар, цветовой акцент.
 *
 * Аватары (ТЗ п.1):
 *   - upload  — файл с устройства (PNG/JPG/WebP), хранится на диске
 *               в data/avatars/ и переживает перезапуск приложения;
 *   - multi   — выбор из галереи иллюстрированных мульт-аватаров
 *               (public/mult-avatars/*.svg), не фото реальных людей;
 *   - initials — по умолчанию: буква имени.
 * Файлы привязаны к участнику (member.id), а не к устройству.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('../config');
const { getDb } = require('../db');
const { badRequest, notFound, forbidden } = require('./errors');

const AVATARS_DIR = path.join(config.dataDir, 'avatars');
const MULT_AVATARS_DIR = path.join(config.root, 'public', 'mult-avatars');

/** Разрешённые форматы: mime → расширение и сигнатура файла (magic bytes) */
const ALLOWED_IMAGE_TYPES = {
  'image/png': { ext: 'png', signature: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  'image/jpeg': { ext: 'jpg', signature: Buffer.from([0xff, 0xd8, 0xff]) },
  'image/webp': { ext: 'webp', signature: Buffer.from('RIFF'), signature2: Buffer.from('WEBP', 'ascii') },
};
const MAX_AVATAR_BYTES = 3 * 1024 * 1024; // 3 МБ — разумное ограничение файла

/** Список мульт-аватаров галереи (имена файлов без расширения) */
function listMultiAvatars() {
  if (!fs.existsSync(MULT_AVATARS_DIR)) return [];
  return fs.readdirSync(MULT_AVATARS_DIR)
    .filter((f) => f.endsWith('.svg'))
    .map((f) => f.replace(/\.svg$/, ''))
    .sort();
}

function initialsOf(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

function memberRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM members WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Участник не найден.');
  return row;
}

/** Публичное представление участника (для bootstrap/списков) */
function toPublic(row) {
  const displayName = row.display_name || row.name;
  return {
    id: row.id,
    name: row.name,
    display_name: displayName,
    role: row.role,
    archived: !!row.archived,
    avatar_kind: row.avatar_kind,
    avatar_url: row.avatar_kind === 'upload' ? `/api/members/${row.id}/avatar` : null,
    multi_avatar: row.multi_avatar,
    multi_avatar_url: row.avatar_kind === 'multi' && row.multi_avatar
      ? `/mult-avatars/${encodeURIComponent(row.multi_avatar)}.svg` : null,
    initials: initialsOf(displayName),
    accent_color: row.accent_color,
    hide_balance: !!row.hide_balance,
    telegram_linked: !!row.telegram_id,
  };
}

/**
 * Проверка содержимого файла: mime + сигнатура + размер.
 * Возвращает { ext } либо кидает badRequest с русским сообщением.
 */
function validateImage(buffer, mime) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw badRequest('Файл не получен или пуст.');
  }
  if (buffer.length > MAX_AVATAR_BYTES) {
    throw badRequest('Файл слишком большой: максимум 3 МБ.');
  }
  const type = ALLOWED_IMAGE_TYPES[mime];
  if (!type) {
    throw badRequest('Недопустимый формат файла: нужны PNG, JPG или WebP.');
  }
  // проверка реального содержимого (не доверяем расширению/mime из запроса)
  if (!buffer.subarray(0, type.signature.length).equals(type.signature)) {
    throw badRequest('Файл не похож на изображение выбранного формата.');
  }
  if (type.signature2 && !buffer.subarray(12, 12 + type.signature2.length).equals(type.signature2)) {
    throw badRequest('Файл не похож на изображение выбранного формата.');
  }
  return { ext: type.ext };
}

/** Загрузить или заменить аватар участника. Файл сохраняется на диске. */
function uploadAvatar(familyId, memberId, { buffer, mime, actorId }) {
  const row = memberRow(familyId, memberId);
  if (actorId !== undefined && actorId !== null && actorId !== memberId) {
    // участник может менять свой аватар; чужой — только админ (модель X-Actor-Id)
    const actor = getDb().prepare('SELECT role FROM members WHERE id = ? AND family_id = ?').get(actorId, familyId);
    if (!actor || actor.role !== 'admin') throw forbidden('Можно изменять только свой аватар.');
  }
  const { ext } = validateImage(buffer, mime);

  fs.mkdirSync(AVATARS_DIR, { recursive: true });
  const old = row.avatar_file;
  const file = `member-${memberId}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(AVATARS_DIR, file), buffer);

  const db = getDb();
  db.prepare(`UPDATE members SET avatar_kind = 'upload', avatar_file = ?, multi_avatar = NULL WHERE id = ?`)
    .run(file, memberId);
  if (old && old !== file) {
    // старый файл больше не нужен; ошибка удаления не критична
    try { fs.unlinkSync(path.join(AVATARS_DIR, old)); } catch { /* уже удалён */ }
  }
  return toPublic(memberRow(familyId, memberId));
}

/** Путь к файлу аватара на диске (или null) */
function avatarFilePath(memberId) {
  const row = getDb().prepare('SELECT avatar_kind, avatar_file FROM members WHERE id = ?').get(memberId);
  if (!row || row.avatar_kind !== 'upload' || !row.avatar_file) return null;
  // защита от path traversal: имя файла не содержит разделителей
  const file = path.basename(row.avatar_file);
  const full = path.join(AVATARS_DIR, file);
  return fs.existsSync(full) ? full : null;
}

/** Выбор мульт-аватара из галереи */
function setMultiAvatar(familyId, memberId, multiId) {
  memberRow(familyId, memberId);
  const allowed = listMultiAvatars();
  const id = String(multiId || '').trim();
  if (!allowed.includes(id)) throw badRequest('Такого мульт-аватара нет в галерее.');
  const old = getDb().prepare('SELECT avatar_file FROM members WHERE id = ?').get(memberId).avatar_file;
  getDb().prepare(`UPDATE members SET avatar_kind = 'multi', multi_avatar = ?, avatar_file = NULL WHERE id = ?`)
    .run(id, memberId);
  if (old) { try { fs.unlinkSync(path.join(AVATARS_DIR, path.basename(old))); } catch { /* ignore */ } }
  return toPublic(memberRow(familyId, memberId));
}

/** Удалить аватар — вернуться к инициалам */
function clearAvatar(familyId, memberId) {
  memberRow(familyId, memberId);
  const old = getDb().prepare('SELECT avatar_file FROM members WHERE id = ?').get(memberId).avatar_file;
  getDb().prepare(`UPDATE members SET avatar_kind = 'initials', avatar_file = NULL, multi_avatar = NULL WHERE id = ?`)
    .run(memberId);
  if (old) { try { fs.unlinkSync(path.join(AVATARS_DIR, path.basename(old))); } catch { /* ignore */ } }
  return toPublic(memberRow(familyId, memberId));
}

const ACCENT_RE = /^#[0-9a-fA-F]{6}$/;

/** Персональные настройки: имя отображения, цветовой акцент, скрытие сумм */
function updateProfile(familyId, memberId, { display_name, accent_color, hide_balance } = {}, { actorId = null } = {}) {
  memberRow(familyId, memberId);
  if (actorId !== undefined && actorId !== null && Number(actorId) !== Number(memberId)) {
    const actor = getDb().prepare('SELECT role FROM members WHERE id = ? AND family_id = ?').get(actorId, familyId);
    if (!actor || actor.role !== 'admin') throw forbidden('Изменять профиль можно только свой.');
  }
  const sets = [];
  const vals = [];
  if (display_name !== undefined) {
    const n = String(display_name || '').trim();
    if (!n) throw badRequest('Имя отображения не может быть пустым.');
    if (n.length > 100) throw badRequest('Имя отображения — не длиннее 100 символов.');
    sets.push('display_name = ?');
    vals.push(n);
  }
  if (accent_color !== undefined) {
    if (accent_color !== null && !ACCENT_RE.test(String(accent_color))) {
      throw badRequest('Цветовой акцент — в формате #RRGGBB.');
    }
    sets.push('accent_color = ?');
    vals.push(accent_color);
  }
  if (hide_balance !== undefined) {
    // визуальная конфиденциальность: только у своего кошелька (ТЗ п.14)
    if (Number(actorId) !== Number(memberId)) throw forbidden('Скрытие сумм настраивает только владелец кошелька.');
    sets.push('hide_balance = ?');
    vals.push(hide_balance ? 1 : 0);
  }
  if (sets.length === 0) throw badRequest('Нет полей для изменения.');
  vals.push(memberId);
  getDb().prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return toPublic(memberRow(familyId, memberId));
}

module.exports = {
  listMultiAvatars, uploadAvatar, avatarFilePath, setMultiAvatar,
  clearAvatar, updateProfile, toPublic, initialsOf,
  ALLOWED_IMAGE_TYPES, MAX_AVATAR_BYTES,
};
