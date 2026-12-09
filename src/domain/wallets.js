'use strict';
/** Кошельки: места хранения кубышки и личные кошельки участников. */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireString, requireKopecks } = require('./errors');
const { walletBalances, postEntries } = require('./ledger');
const { formatRub } = require('../money');

const STORAGE_LABELS = { cash: 'Наличные', card: 'Карта/счёт', other: 'Другое' };

function listWallets(familyId, { includeArchived = false, viewer = null } = {}) {
  const db = getDb();
  // Разграничение (ТЗ п.8): обычный участник видит семейную кубышку и свой
  // личный кошелёк; чужие личные кошельки не отдаются вовсе.
  const scope = viewer && viewer.role !== 'admin'
    ? `AND (w.owner_type = 'family' OR w.owner_member_id = ${Number(viewer.id)})` : '';
  // «Операции кошелька» — проводки с источником (ref_id). Начальный остаток
  // (op_type 'adjustment', ref_id NULL) операцией не считается: кошелёк с одним
  // только начальным остатком можно удалить, ничего ценного не стирается.
  const rows = db
    .prepare(`SELECT w.*, m.name AS owner_name,
                     EXISTS(SELECT 1 FROM ledger_entries le
                            WHERE le.wallet_id = w.id AND le.ref_id IS NOT NULL)
                     OR EXISTS(SELECT 1 FROM expenses ex WHERE ex.wallet_id = w.id)
                     OR EXISTS(SELECT 1 FROM transfers t WHERE t.from_wallet_id = w.id OR t.to_wallet_id = w.id)
                     OR EXISTS(SELECT 1 FROM goal_transactions gt WHERE gt.wallet_id = w.id) AS has_operations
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
      has_operations: !!r.has_operations,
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
 * Найти кошелёк по владельцу и типу места хранения (для автоматических проводок,
 * когда кошелёк не выбран явно). kind: 'kubyshka' | 'personal'; ownerId — member id
 * для personal, null для kubyshka. Если кошельков несколько — берётся первый по id.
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

/**
 * Начальный остаток кошелька при создании: целые копейки ≥ 0.
 * Пусто/не указан/0 — проводки нет, кошелёк рождается пустым.
 */
function readOpeningKopecks(value) {
  if (value === undefined || value === null || value === '') return 0;
  requireKopecks(value, 'остаток на кошельке', { allowZero: true });
  return value;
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
  // Несколько кошельков одного типа у владельца допустимы (дебетовая и
  // кредитная карта, «наличные дома» и «наличные на работе»): при распределении
  // дохода нужен явный выбор кошелька. Уникально — только название владельца.
  const dup = db.prepare(`SELECT id FROM wallets WHERE family_id = ? AND COALESCE(owner_member_id, 0) = COALESCE(?, 0)
                          AND owner_type = ? AND lower(name) = lower(?)`)
    .get(familyId, ownerMemberId, ownerType, name);
  if (dup) throw badRequest(`Кошелёк «${name}» у этого владельца уже существует. Переименуйте существующий или назовите новый иначе.`);
  const opening = readOpeningKopecks(payload.opening_kopecks);

  // Кошелёк и его начальный остаток — одной операцией: не должно получиться
  // кошелька без проводки (или проводки без кошелька).
  const walletId = withTransaction((d) => {
    const res = d.prepare(`INSERT INTO wallets (family_id, owner_type, owner_member_id, kind, name, storage_type)
                           VALUES (?, ?, ?, ?, ?, ?)`)
      .run(familyId, ownerType, ownerMemberId, ownerType === 'family' ? 'kubyshka' : 'personal', name, storage);
    const id = Number(res.lastInsertRowid);
    if (opening > 0) {
      // Начальный остаток: проводка без источника операции (ref_id NULL) —
      // деньги просто есть на кошельке (например, кредитная карта на 130 000 ₽),
      // дохода за ними не стоит.
      postEntries(familyId, { type: 'adjustment', id: null }, [
        { walletId: id, amountKopecks: opening, opType: 'adjustment', memo: 'Начальный остаток' },
      ]);
    }
    return id;
  });
  // отдаём кошелёк в том же виде, что и GET /api/wallets — сразу с остатком
  return listWallets(familyId).find((x) => x.id === walletId) || getWalletOrThrow(walletId, familyId);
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

/** Переименовать кошелёк (название — единственное, что меняется: тип хранения
    закреплён за кошельком, от него зависят автоматические проводки доходов). */
function updateWallet(walletId, familyId, payload) {
  const w = getWalletOrThrow(walletId, familyId);
  const name = requireString(payload.name, 'название кошелька', { maxLength: 100 });
  getDb().prepare('UPDATE wallets SET name = ? WHERE id = ?').run(name, w.id);
  return getWalletOrThrow(walletId, familyId);
}

/**
 * Удалить кошелёк физически (не архивировать).
 * Допустимо только для кошелька, которым никогда не пользовались: иначе
 * история операций (леджере, расходы, переводы) потерялась бы — для
 * использованного кошелька остаётся архив. Начальный остаток — не операция,
 * поэтому кошелёк, заведённый с деньгами и больше не тронутый, удалить можно
 * (остаток исчезает вместе с ним), а вот после реальных операций — только архив.
 */
function deleteWallet(walletId, familyId) {
  const w = getWalletOrThrow(walletId, familyId);
  const db = getDb();
  const bal = walletBalances(familyId).get(w.id) || { total: 0 };
  const used = db.prepare(`SELECT
      (SELECT COUNT(*) FROM ledger_entries WHERE wallet_id = ? AND ref_id IS NOT NULL)
    + (SELECT COUNT(*) FROM expenses WHERE wallet_id = ?)
    + (SELECT COUNT(*) FROM transfers WHERE from_wallet_id = ? OR to_wallet_id = ?)
    + (SELECT COUNT(*) FROM goal_transactions WHERE wallet_id = ?) AS c`)
    .get(w.id, w.id, w.id, w.id, w.id).c;
  if (used > 0) {
    if (bal.total !== 0) {
      throw badRequest(`Нельзя удалить кошелёк «${w.name}»: на нём ${formatRub(bal.total)}. Сначала переведите деньги на другой кошелёк.`);
    }
    throw badRequest(
      `Кошелёк «${w.name}» уже использовался в операциях — удалить его нельзя, чтобы не потерять историю. ` +
      'Вместо этого архивируйте: история останется, а кошелёк исчезнет из списков.'
    );
  }
  // Пустой кошелёк либо только с начальным остатком (проводок с источником нет):
  // удаляется целиком, начальный остаток исчезает вместе с ним.
  // obligations.wallet_id — ON DELETE SET NULL (ссылка просто обнуляется)
  db.prepare('DELETE FROM wallets WHERE id = ? AND family_id = ?').run(w.id, familyId);
  return { deleted: true, id: w.id };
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
  updateWallet,
  archiveWallet,
  deleteWallet,
  walletSummary,
};
