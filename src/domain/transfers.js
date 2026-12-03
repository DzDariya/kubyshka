'use strict';
/**
 * Переводы между кошельками (ТЗ п.4.3).
 * Парные проводки: −amount источнику, +amount получателю. Нулевой эффект на
 * доходы, расходы и общую сумму денег семьи.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireDateISO, requireKopecks } = require('./errors');
const { postEntries, deleteByRef, walletAvailable } = require('./ledger');

function loadWalletNames(familyId) {
  const rows = getDb().prepare('SELECT id, name FROM wallets WHERE family_id = ?').all(familyId);
  return new Map(rows.map((r) => [r.id, r.name]));
}

function rowToTransfer(row, names) {
  return {
    id: row.id,
    family_id: row.family_id,
    from_wallet_id: row.from_wallet_id,
    from_wallet_name: names.get(row.from_wallet_id) || '',
    to_wallet_id: row.to_wallet_id,
    to_wallet_name: names.get(row.to_wallet_id) || '',
    amount_kopecks: row.amount_kopecks,
    transferred_at: row.transferred_at,
    comment: row.comment,
    created_at: row.created_at,
  };
}

function getTransferRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM transfers WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Перевод не найден.');
  return row;
}

function validateTransferPayload(familyId, payload, { partial = false, ignoreTransferId = null } = {}) {
  const db = getDb();
  const out = {};
  const needWallets = !partial || payload.from_wallet_id !== undefined || payload.to_wallet_id !== undefined;
  if (needWallets) {
    const fromId = payload.from_wallet_id;
    const toId = payload.to_wallet_id;
    if (fromId === undefined || toId === undefined) throw badRequest('Укажите кошелёк-источник и кошелёк-получатель.');
    const from = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(fromId, familyId);
    const to = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0').get(toId, familyId);
    if (!from) throw badRequest('Кошелёк-источник не найден или архивирован.');
    if (!to) throw badRequest('Кошелёк-получатель не найден или архивирован.');
    if (from.id === to.id) throw badRequest('Источник и получатель должны быть разными кошельками.');
    out.from_wallet_id = from.id;
    out.to_wallet_id = to.id;
    out._from = from;
  }
  if (!partial || payload.amount_kopecks !== undefined) out.amount_kopecks = requireKopecks(payload.amount_kopecks, 'сумма');
  if (!partial || payload.transferred_at !== undefined) out.transferred_at = requireDateISO(payload.transferred_at, 'дата перевода');
  if (payload.comment !== undefined) {
    out.comment = payload.comment === null || payload.comment === '' ? null : String(payload.comment).trim().slice(0, 1000) || null;
  }
  return out;
}

function checkSourceBalance(fromWallet, amount, ignoreTransferId) {
  let available = walletAvailable(fromWallet.id);
  if (ignoreTransferId) {
    const old = getDb().prepare('SELECT from_wallet_id, amount_kopecks FROM transfers WHERE id = ?').get(ignoreTransferId);
    if (old && old.from_wallet_id === fromWallet.id) available += old.amount_kopecks;
  }
  if (available < amount) {
    throw badRequest(`Недостаточно доступных средств в кошельке «${fromWallet.name}»: доступно ${available} коп., перевод ${amount} коп.`);
  }
}

function writeTransferEntries(familyId, t) {
  postEntries(familyId, { type: 'transfer', id: t.id }, [
    { walletId: t.from_wallet_id, amountKopecks: -t.amount_kopecks, opType: 'transfer_out', memo: 'Перевод' },
    { walletId: t.to_wallet_id, amountKopecks: t.amount_kopecks, opType: 'transfer_in', memo: 'Перевод' },
  ]);
}

function createTransfer(familyId, payload, requestId = null) {
  if (requestId) {
    const existed = getDb().prepare('SELECT id FROM transfers WHERE request_id = ?').get(requestId);
    if (existed) {
      const found = listTransfers(familyId, {}).find((t) => t.id === existed.id);
      if (found) return found;
    }
  }
  return withTransaction(() => {
    const db = getDb();
    const f = validateTransferPayload(familyId, payload);
    checkSourceBalance(f._from, f.amount_kopecks, null);
    const res = db.prepare(`INSERT INTO transfers
      (family_id, from_wallet_id, to_wallet_id, amount_kopecks, transferred_at, comment, request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(familyId, f.from_wallet_id, f.to_wallet_id, f.amount_kopecks, f.transferred_at, f.comment ?? null, requestId);
    const id = Number(res.lastInsertRowid);
    writeTransferEntries(familyId, getTransferRow(familyId, id));
    return rowToTransfer(getTransferRow(familyId, id), loadWalletNames(familyId));
  });
}

function updateTransfer(familyId, id, payload) {
  return withTransaction(() => {
    const row = getTransferRow(familyId, id);
    const f = validateTransferPayload(familyId, payload, { partial: true, ignoreTransferId: id });
    const fromId = f.from_wallet_id ?? row.from_wallet_id;
    const toId = f.to_wallet_id ?? row.to_wallet_id;
    if (fromId === toId) throw badRequest('Источник и получатель должны быть разными кошельками.');
    const amount = f.amount_kopecks ?? row.amount_kopecks;
    const db = getDb();
    const from = db.prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ?').get(fromId, familyId);
    if (!from) throw badRequest('Кошелёк-источник не найден.');
    deleteByRef('transfer', id);
    checkSourceBalance(from, amount, id);
    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(f)) {
      if (k.startsWith('_')) continue;
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    sets.push("updated_at = datetime('now')");
    vals.push(id);
    db.prepare(`UPDATE transfers SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    writeTransferEntries(familyId, getTransferRow(familyId, id));
    return rowToTransfer(getTransferRow(familyId, id), loadWalletNames(familyId));
  });
}

function deleteTransfer(familyId, id) {
  return withTransaction(() => {
    getTransferRow(familyId, id);
    deleteByRef('transfer', id);
    getDb().prepare('DELETE FROM transfers WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listTransfers(familyId, { from, to, limit, viewer = null } = {}) {
  const db = getDb();
  const where = ['family_id = ?'];
  const params = [familyId];
  // Разграничение (ТЗ п.8): участник видит переводы с участием кубышки
  // или собственных кошельков; чужие личные переводы — нет.
  if (viewer && viewer.role !== 'admin') {
    where.push(`(EXISTS (SELECT 1 FROM wallets w WHERE w.id = transfers.from_wallet_id
                          AND (w.owner_type = 'family' OR w.owner_member_id = ?))
              OR EXISTS (SELECT 1 FROM wallets w WHERE w.id = transfers.to_wallet_id
                          AND (w.owner_type = 'family' OR w.owner_member_id = ?)))`);
    params.push(Number(viewer.id), Number(viewer.id));
  }
  if (from) {
    requireDateISO(from, 'дата с');
    where.push('transferred_at >= ?');
    params.push(from);
  }
  if (to) {
    requireDateISO(to, 'дата по');
    where.push('transferred_at <= ?');
    params.push(to);
  }
  const lim = limit ? Math.min(Number(limit) || 100, 1000) : 1000;
  const rows = db.prepare(`SELECT * FROM transfers WHERE ${where.join(' AND ')}
                           ORDER BY transferred_at DESC, id DESC LIMIT ?`).all(...params, lim);
  const names = loadWalletNames(familyId);
  return rows.map((r) => rowToTransfer(r, names));
}

module.exports = { createTransfer, updateTransfer, deleteTransfer, listTransfers };
