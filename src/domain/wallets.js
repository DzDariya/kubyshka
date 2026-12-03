'use strict';
/** Кошельки: места хранения кубышки и личные кошельки участников. */
const { getDb } = require('../db');
const { badRequest, notFound, requireString } = require('./errors');
const { walletBalances } = require('./ledger');

const STORAGE_LABELS = { cash: 'Наличные', card: 'Карта/счёт', other: 'Другое' };

function listWallets(familyId, { includeArchived = false, viewer = null } = {}) {
  const db = getDb();
  // Разграничение (ТЗ п.8): обычный участник видит семейную кубышку и свой
  // личный кошелёк; чужие личные кошельки не отдаются вовсе.
  const scope = viewer && viewer.role !== 'admin'
    ? `AND (w.owner_type = 'family' OR w.owner_member_id = ${Number(viewer.id)})` : '';
  const rows = db
    .prepare(`SELECT w.*, m.name AS owner_name
              FROM wallets w LEFT JOIN members m ON m.id = w.owner_member_id
              WHERE w.family_id = ? ${includeArchived ? '' : 'AND w.archived = 0'} ${scope}
              ORDER BY w.owner_type DESC, m.name, w.storage_type`)
    .all(familyId);
  const balances = walletBalances(familyId);
  return rows.map((r) => {
    const b = balances.get(r.id) || { available: 0, reserved: 0, total: 0 };
    return {
      id: r.id,
      family_id: r.family_id,
      owner_type: r.owner_type,
      owner_member_id: r.owner_member_id,
      owner_name: r.owner_type === 'family' ? 'Семья (кубышка)' : r.owner_name,
      kind: r.kind,
      name: r.name,
      storage_type: r.storage_type,
      storage_label: STORAGE_LABELS[r.storage_type] || r.storage_type,
      archived: !!r.archived,
      available_kopecks: b.available,
      reserved_kopecks: b.reserved,
      total_kopecks: b.total,
    };
  });
}

function getWalletOrThrow(walletId, familyId) {
  const db = getDb();
  const w = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ?').get(walletId, familyId);
  if (!w) throw notFound('Кошелёк не найден.');
  return w;
}

/**
 * Найти кошелёк по владельцу и типу места хранения.
 * kind: 'kubyshka' | 'personal'; ownerId: member id для personal, null для kubyshka.
 */
function resolveWallet(familyId, kind, storageType, ownerId = null) {
  const db = getDb();
  const w = kind === 'kubyshka'
    ? db.prepare(`SELECT * FROM wallets WHERE family_id = ? AND owner_type = 'family'
                  AND storage_type = ? AND archived = 0 ORDER BY id LIMIT 1`).get(familyId, storageType)
    : db.prepare(`SELECT * FROM wallets WHERE family_id = ? AND owner_member_id = ?
                  AND storage_type = ? AND archived = 0 ORDER BY id LIMIT 1`).get(familyId, ownerId, storageType);
  if (!w) {
    const owner = kind === 'kubyshka' ? 'кубышки' : 'участника';
    throw badRequest(`Не найден кошелёк (${STORAGE_LABELS[storageType] || storageType}) у ${owner}. Создайте его в разделе «Кошельки».`);
  }
  return w;
}

function createWallet(familyId, payload) {
  const db = getDb();
  const name = requireString(payload.name, 'название кошелька', { maxLength: 100 });
  const storage = payload.storage_type;
  if (!['cash', 'card', 'other'].includes(storage)) throw badRequest('Некорректный тип места хранения.');
  const ownerType = payload.owner_type;
  let ownerMemberId = null;
  if (ownerType === 'family') {
    // ok
  } else if (ownerType === 'member') {
    const m = db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ?').get(payload.owner_member_id, familyId);
    if (!m) throw notFound('Участник не найден.');
    ownerMemberId = m.id;
  } else {
    throw badRequest('Некорректный владелец кошелька.');
  }
  const dup = db.prepare(`SELECT id FROM wallets WHERE family_id = ? AND COALESCE(owner_member_id, 0) = COALESCE(?, 0)
                          AND owner_type = ? AND storage_type = ? AND archived = 0`)
    .get(familyId, ownerMemberId, ownerType, storage);
  if (dup) throw badRequest('Такой кошелёк у этого владельца уже существует.');
  const res = db.prepare(`INSERT INTO wallets (family_id, owner_type, owner_member_id, kind, name, storage_type)
                          VALUES (?, ?, ?, ?, ?, ?)`)
    .run(familyId, ownerType, ownerMemberId, ownerType === 'family' ? 'kubyshka' : 'personal', name, storage);
  return getWalletOrThrow(Number(res.lastInsertRowid), familyId);
}

function archiveWallet(walletId, familyId, archived = true) {
  const w = getWalletOrThrow(walletId, familyId);
  const bal = walletBalances(familyId).get(w.id) || { total: 0 };
  if (archived && bal.total !== 0) {
    throw badRequest('Нельзя архивировать кошелёк с ненулевым остатком. Сначала переведите или уберите деньги.');
  }
  getDb().prepare('UPDATE wallets SET archived = ? WHERE id = ?').run(archived ? 1 : 0, w.id);
  return getWalletOrThrow(walletId, familyId);
}

/** Итоги по кошелькам для главной страницы (для viewer — только видимые ему) */
function walletSummary(familyId, { viewer = null } = {}) {
  const wallets = listWallets(familyId, { viewer });
  const byOwner = new Map(); // key: 'family' | memberId
  let kubyshka = { available: 0, reserved: 0, total: 0 };
  let personalTotal = 0;
  const membersMap = new Map();
  for (const w of wallets) {
    if (w.owner_type === 'family') {
      kubyshka = {
        available: kubyshka.available + w.available_kopecks,
        reserved: kubyshka.reserved + w.reserved_kopecks,
        total: kubyshka.total + w.total_kopecks,
      };
    } else {
      personalTotal += w.total_kopecks;
      const cur = byOwner.get(w.owner_member_id) || { available: 0, reserved: 0, total: 0 };
      byOwner.set(w.owner_member_id, {
        available: cur.available + w.available_kopecks,
        reserved: cur.reserved + w.reserved_kopecks,
        total: cur.total + w.total_kopecks,
      });
    }
  }
  const db = getDb();
  const membersVisible = viewer && viewer.role !== 'admin'
    ? db.prepare('SELECT id, name FROM members WHERE family_id = ? AND archived = 0 AND id = ?').all(familyId, Number(viewer.id))
    : db.prepare('SELECT id, name FROM members WHERE family_id = ? AND archived = 0').all(familyId);
  for (const m of membersVisible) {
    membersMap.set(m.id, { member_id: m.id, name: m.name, ...(byOwner.get(m.id) || { available: 0, reserved: 0, total: 0 }) });
  }
  return {
    kubyshka,
    personal_total: personalTotal,
    personal_by_member: [...membersMap.values()],
    wallets,
  };
}

module.exports = {
  STORAGE_LABELS,
  listWallets,
  getWalletOrThrow,
  resolveWallet,
  createWallet,
  archiveWallet,
  walletSummary,
};
