'use strict';
/**
 * Бюджетные ориентиры по категориям (ТЗ п.8).
 * Без предзаполненных сумм: пользователь сам создаёт, изменяет,
 * временно отключает или удаляет ориентир. Приложение НЕ меняет их автоматически.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireKopecks } = require('./errors');

function listGuides(familyId) {
  const db = getDb();
  const rows = db.prepare(`SELECT g.*, c.name AS category_name, c.archived AS category_archived
                           FROM budget_guides g JOIN categories c ON c.id = g.category_id
                           WHERE g.family_id = ? ORDER BY c.name`).all(familyId);
  return rows.map((r) => ({
    id: r.id,
    category_id: r.category_id,
    category_name: r.category_name,
    category_archived: !!r.category_archived,
    monthly_amount_kopecks: r.monthly_amount_kopecks,
    enabled: !!r.enabled,
    updated_at: r.updated_at,
  }));
}

function upsertGuide(familyId, payload) {
  return withTransaction(() => {
    const db = getDb();
    const cat = db.prepare('SELECT id, archived FROM categories WHERE id = ? AND family_id = ?')
      .get(payload.category_id, familyId);
    if (!cat) throw badRequest('Категория не найдена.');
    const amount = requireKopecks(payload.monthly_amount_kopecks, 'месячный ориентир');
    const enabled = payload.enabled === undefined ? 1 : payload.enabled ? 1 : 0;
    db.prepare(`INSERT INTO budget_guides (family_id, category_id, monthly_amount_kopecks, enabled)
                VALUES (?, ?, ?, ?)
                ON CONFLICT (family_id, category_id) DO UPDATE SET
                  monthly_amount_kopecks = excluded.monthly_amount_kopecks,
                  enabled = excluded.enabled,
                  updated_at = datetime('now')`)
      .run(familyId, cat.id, amount, enabled);
    const row = db.prepare('SELECT id FROM budget_guides WHERE family_id = ? AND category_id = ?')
      .get(familyId, cat.id);
    return listGuides(familyId).find((g) => g.id === row.id);
  });
}

function setGuideEnabled(familyId, id, enabled) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM budget_guides WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Ориентир не найден.');
  db.prepare('UPDATE budget_guides SET enabled = ?, updated_at = datetime(\'now\') WHERE id = ?')
    .run(enabled ? 1 : 0, id);
  return listGuides(familyId).find((g) => g.id === id);
}

function deleteGuide(familyId, id) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM budget_guides WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Ориентир не найден.');
  db.prepare('DELETE FROM budget_guides WHERE id = ? AND family_id = ?').run(id, familyId);
  return { deleted: true, id };
}

module.exports = { listGuides, upsertGuide, setGuideEnabled, deleteGuide };
