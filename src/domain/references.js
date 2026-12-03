'use strict';
/** Справочники: источники доходов и категории расходов (настраиваются пользователем). */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireString } = require('./errors');
const { ICON_KEYS, isValidIcon } = require('./icons');

function sourceTo(r) {
  return { id: r.id, name: r.name, icon: r.icon || null, color: r.color || null, archived: !!r.archived };
}

function listSources(familyId, { includeArchived = false } = {}) {
  const db = getDb();
  return db.prepare(`SELECT * FROM income_sources WHERE family_id = ? ${includeArchived ? '' : 'AND archived = 0'}
                     ORDER BY name`).all(familyId)
    .map(sourceTo);
}

function validateSourceIcon(icon, color) {
  const out = {};
  if (icon !== undefined) {
    if (icon === null) out.icon = null;
    else {
      const s = String(icon).trim();
      if (!isValidIcon(s)) throw badRequest('Значок: выберите из галереи иконок или укажите один эмодзи.');
      out.icon = s;
    }
  }
  if (color !== undefined) {
    if (color === null) out.color = null;
    else if (!/^#[0-9a-fA-F]{6}$/.test(String(color))) throw badRequest('Цвет — в формате #RRGGBB.');
    else out.color = String(color);
  }
  return out;
}

function createSource(familyId, payload) {
  const body = typeof payload === 'string' ? { name: payload } : (payload || {});
  const n = requireString(body.name, 'название источника дохода', { maxLength: 200 });
  const fields = validateSourceIcon(body.icon, body.color);
  try {
    const res = getDb().prepare('INSERT INTO income_sources (family_id, name, icon, color) VALUES (?, ?, ?, ?)')
      .run(familyId, n, fields.icon ?? null, fields.color ?? null);
    return sourceTo(getDb().prepare('SELECT * FROM income_sources WHERE id = ?').get(Number(res.lastInsertRowid)));
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw badRequest('Источник с таким названием уже есть.');
    throw err;
  }
}

function updateSource(familyId, id, { name, archived, icon, color }) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM income_sources WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Источник не найден.');
  const sets = [];
  const vals = [];
  if (name !== undefined) {
    sets.push('name = ?');
    vals.push(requireString(name, 'название источника', { maxLength: 200 }));
  }
  if (archived !== undefined) {
    sets.push('archived = ?');
    vals.push(archived ? 1 : 0);
  }
  const iconFields = validateSourceIcon(icon, color);
  for (const [k, v] of Object.entries(iconFields)) {
    sets.push(`${k} = ?`);
    vals.push(v);
  }
  if (sets.length === 0) return sourceTo(row);
  vals.push(id);
  try {
    db.prepare(`UPDATE income_sources SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw badRequest('Источник с таким названием уже есть.');
    throw err;
  }
  return sourceTo(db.prepare('SELECT * FROM income_sources WHERE id = ?').get(id));
}

function deleteSource(familyId, id) {
  return withTransaction(() => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM income_sources WHERE id = ? AND family_id = ?').get(id, familyId);
    if (!row) throw notFound('Источник не найден.');
    const used = db.prepare('SELECT COUNT(*) AS c FROM incomes WHERE source_id = ?').get(id).c;
    if (used > 0) {
      // чтобы не потерять смысл уже записанных доходов — только архивирование
      db.prepare('UPDATE income_sources SET archived = 1 WHERE id = ?').run(id);
      return { archived_instead: true, id, message: `Источник используется в ${used} доходах: помечен как архивный.` };
    }
    db.prepare('DELETE FROM income_sources WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listCategories(familyId, { includeArchived = false, includeDisabled = true } = {}) {
  const db = getDb();
  const cond = [`${includeArchived ? '' : 'archived = 0'}`];
  if (!includeDisabled) cond.push('enabled = 1');
  const where = cond.filter(Boolean).join(' AND ');
  return db.prepare(`SELECT * FROM categories WHERE family_id = ?${where ? ' AND ' + where : ''}
                     ORDER BY name`).all(familyId)
    .map(rowToCategory);
}

function rowToCategory(r) {
  return {
    id: r.id, name: r.name, icon: r.icon, color: r.color,
    enabled: r.enabled !== 0, archived: !!r.archived,
  };
}

/** Название, значок (символ/эмодзи), цвет (#RRGGBB), включение/отключение */
function validateCategoryFields({ name, icon, color, enabled }, { partial = false, current = null } = {}) {
  const out = {};
  if (name !== undefined || !partial) {
    out.name = requireString(name, 'название категории', { maxLength: 200 });
  }
  if (icon !== undefined) {
    if (icon === null) out.icon = null;
    else {
      const s = String(icon).trim();
      if (!s) throw badRequest('Значок категории не может быть пустым.');
      if (!isValidIcon(s)) throw badRequest('Значок: выберите из галереи иконок или укажите один эмодзи.');
      out.icon = s;
    }
  }
  if (color !== undefined) {
    if (color === null) out.color = null;
    else if (!/^#[0-9a-fA-F]{6}$/.test(String(color))) {
      throw badRequest('Цвет категории — в формате #RRGGBB.');
    } else out.color = String(color);
  }
  if (enabled !== undefined) out.enabled = enabled ? 1 : 0;
  void current;
  return out;
}

function createCategory(familyId, payload) {
  const name = typeof payload === 'string' ? payload : payload.name;
  const fields = typeof payload === 'string'
    ? { name }
    : validateCategoryFields(payload);
  if (!fields.name) fields.name = requireString(name, 'название категории', { maxLength: 200 });
  try {
    const res = getDb().prepare(`INSERT INTO categories (family_id, name, icon, color, enabled)
                                 VALUES (?, ?, ?, ?, ?)`)
      .run(familyId, fields.name, fields.icon ?? null, fields.color ?? null, fields.enabled ?? 1);
    return rowToCategory(getDb().prepare('SELECT * FROM categories WHERE id = ?').get(Number(res.lastInsertRowid)));
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw badRequest('Категория с таким названием уже есть.');
    throw err;
  }
}

function updateCategory(familyId, id, payload) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM categories WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Категория не найдена.');
  const fields = validateCategoryFields(payload, { partial: true });
  if (payload.archived !== undefined) fields.archived = payload.archived ? 1 : 0;
  const keys = Object.keys(fields);
  if (keys.length === 0) return rowToCategory(row);
  try {
    db.prepare(`UPDATE categories SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), id);
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) throw badRequest('Категория с таким названием уже есть.');
    throw err;
  }
  return rowToCategory(db.prepare('SELECT * FROM categories WHERE id = ?').get(id));
}

function deleteCategory(familyId, id) {
  return withTransaction(() => {
    const db = getDb();
    const row = db.prepare('SELECT * FROM categories WHERE id = ? AND family_id = ?').get(id, familyId);
    if (!row) throw notFound('Категория не найдена.');
    const used = db.prepare('SELECT COUNT(*) AS c FROM expenses WHERE category_id = ?').get(id).c;
    if (used > 0) {
      db.prepare('UPDATE categories SET archived = 1 WHERE id = ?').run(id);
      return { archived_instead: true, id, message: `Категория используется в ${used} расходах: помечена как архивная.` };
    }
    db.prepare('DELETE FROM budget_guides WHERE category_id = ?').run(id);
    db.prepare('DELETE FROM categories WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

module.exports = {
  listSources, createSource, updateSource, deleteSource,
  listCategories, createCategory, updateCategory, deleteCategory,
};
