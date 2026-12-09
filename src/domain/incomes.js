'use strict';
/**
 * Доходы и распределение (ТЗ п.5).
 *
 * Ключевое правило учёта: сам доход записывается один раз, а деньги попадают
 * в кошельки ТОЛЬКО через распределение:
 *   - сумма «себе» → личный кошелёк получателя;
 *   - сумма «в кубышку» → кошелёк семейной кубышки.
 * Кошелёк можно указать явно (kept_wallet_id / family_wallet_id) — например,
 * когда у участника несколько карт (дебетовая и кредитная). Если не указан —
 * «по способу получения»: личный кошелёк участника / кубышка того же типа
 * хранения (как раньше). Нераспределённый доход не создаёт проводок
 * и не искажает остатки (статус «не распределено»).
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireDateISO, requireKopecks, requireString, requireCondition } = require('./errors');
const { postEntries, deleteByRef } = require('./ledger');
const { resolveWallet } = require('./wallets');

const STORAGES = ['cash', 'card', 'other'];

function rowToIncome(row, names) {
  const distributed = row.distributed_at !== null;
  return {
    id: row.id,
    family_id: row.family_id,
    member_id: row.member_id,
    member_name: names.members.get(row.member_id) || '',
    source_id: row.source_id,
    source_name: row.source_id ? names.sources.get(row.source_id) || null : null,
    received_at: row.received_at,
    amount_kopecks: row.amount_kopecks,
    storage_type: row.storage_type,
    comment: row.comment,
    kept_kopecks: row.kept_kopecks,
    family_kopecks: row.family_kopecks,
    kept_wallet_id: row.kept_wallet_id,
    family_wallet_id: row.family_wallet_id,
    distributed_at: row.distributed_at,
    status: distributed ? 'distributed' : 'undistributed',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function loadNames(familyId) {
  const db = getDb();
  const members = new Map(db.prepare('SELECT id, name FROM members WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name]));
  const sources = new Map(db.prepare('SELECT id, name FROM income_sources WHERE family_id = ?').all(familyId).map((r) => [r.id, r.name]));
  return { members, sources };
}

function getIncomeRow(familyId, id) {
  const row = getDb().prepare('SELECT * FROM incomes WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Доход не найден.');
  return row;
}

function validateDistribution(amount, kept, family) {
  requireKopecks(kept, 'сумма «себе»', { allowZero: true });
  requireKopecks(family, 'сумма «в кубышку»', { allowZero: true });
  requireCondition(
    kept + family === amount,
    `Сумма распределения (${kept} + ${family} коп.) должна равняться сумме дохода (${amount} коп.).`
  );
}

/**
 * Проверить явно указанный кошелёк распределения (null/undefined → «по способу получения»).
 * kind: 'kept' — личный кошелёк получателя; 'family' — кошелёк кубышки.
 */
function validateWalletChoice(familyId, walletId, { kind, memberId } = {}) {
  if (walletId === null || walletId === undefined || walletId === '') return null;
  const w = getDb().prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ?').get(Number(walletId), familyId);
  if (!w) throw badRequest('Кошелёк для распределения не найден.');
  if (w.archived) throw badRequest(`Кошелёк «${w.name}» в архиве — выберите другой.`);
  if (kind === 'family') {
    if (w.owner_type !== 'family') throw badRequest(`Кошелёк «${w.name}» не кубышка: сумма «в кубышку» уходит на семейный кошелёк.`);
  } else if (w.owner_type !== 'member' || (memberId !== undefined && w.owner_member_id !== Number(memberId))) {
    throw badRequest(`Кошелёк «${w.name}» не принадлежит получателю дохода.`);
  }
  return w.id;
}

/**
 * Кошелёк для проводки распределения: явный выбор, если он задан и всё ещё
 * подходит (кошелёк могли архивировать), иначе — как раньше, по способу получения.
 */
function distributionWallet(familyId, income, explicitId, kind) {
  if (explicitId) {
    const w = getDb().prepare('SELECT * FROM wallets WHERE id = ? AND family_id = ? AND archived = 0')
      .get(explicitId, familyId);
    const ok = w && (kind === 'kubyshka'
      ? w.owner_type === 'family'
      : w.owner_type === 'member' && w.owner_member_id === income.member_id);
    if (ok) return w;
  }
  return resolveWallet(familyId, kind, income.storage_type, kind === 'kubyshka' ? null : income.member_id);
}

/**
 * Записать/перезаписать проводки распределения дохода.
 * Вызывается внутри транзакции. Гарантирует: одна операция — ровно один набор проводок.
 */
function writeDistributionEntries(familyId, income, kept, familyKopecks) {
  deleteByRef('income', income.id);
  const entries = [];
  if (kept > 0) {
    const w = distributionWallet(familyId, income, income.kept_wallet_id, 'personal');
    entries.push({ walletId: w.id, amountKopecks: kept, opType: 'income', memo: `Доход: ${kept} коп. себе` });
  }
  if (familyKopecks > 0) {
    const w = distributionWallet(familyId, income, income.family_wallet_id, 'kubyshka');
    entries.push({ walletId: w.id, amountKopecks: familyKopecks, opType: 'income', memo: `Доход: ${familyKopecks} коп. в кубышку` });
  }
  if (entries.length > 0) postEntries(familyId, { type: 'income', id: income.id }, entries);
}

function validateIncomePayload(familyId, payload, { partial = false } = {}) {
  const db = getDb();
  const out = {};
  if (!partial || payload.member_id !== undefined) {
    const m = db.prepare('SELECT id FROM members WHERE id = ? AND family_id = ? AND archived = 0').get(payload.member_id, familyId);
    if (!m) throw badRequest('Участник не найден или архивирован.');
    out.member_id = m.id;
  }
  if (!partial || payload.received_at !== undefined) out.received_at = requireDateISO(payload.received_at, 'дата получения');
  if (!partial || payload.amount_kopecks !== undefined) out.amount_kopecks = requireKopecks(payload.amount_kopecks, 'сумма');
  if (!partial || payload.storage_type !== undefined) {
    if (!STORAGES.includes(payload.storage_type)) throw badRequest('Способ получения: наличные, карта или другое.');
    out.storage_type = payload.storage_type;
  }
  if (payload.source_id !== undefined && payload.source_id !== null) {
    const s = db.prepare('SELECT id FROM income_sources WHERE id = ? AND family_id = ?').get(payload.source_id, familyId);
    if (!s) throw badRequest('Источник дохода не найден.');
    out.source_id = s.id;
  } else if (!partial) {
    out.source_id = null;
  }
  if (payload.comment !== undefined) {
    out.comment = payload.comment === null || payload.comment === '' ? null : requireString(payload.comment, 'комментарий', { maxLength: 1000 });
  }
  if (payload.kept_wallet_id !== undefined) {
    out.kept_wallet_id = validateWalletChoice(familyId, payload.kept_wallet_id, { kind: 'kept', memberId: out.member_id });
  }
  if (payload.family_wallet_id !== undefined) {
    out.family_wallet_id = validateWalletChoice(familyId, payload.family_wallet_id, { kind: 'family' });
  }
  return out;
}

/** Создать доход. Если передано распределение — применить сразу. Идемпотентно по requestId. */
function createIncome(familyId, payload, requestId = null) {
  if (requestId) {
    const existed = getDb().prepare('SELECT id FROM incomes WHERE request_id = ?').get(requestId);
    if (existed) return rowToIncome(getIncomeRow(familyId, existed.id), loadNames(familyId));
  }
  return withTransaction(() => {
    const db = getDb();
    const fields = validateIncomePayload(familyId, payload);
    const hasDist = payload.kept_kopecks !== undefined || payload.family_kopecks !== undefined;
    let kept = null;
    let fam = null;
    if (hasDist) {
      kept = payload.kept_kopecks ?? 0;
      fam = payload.family_kopecks ?? 0;
      validateDistribution(fields.amount_kopecks, kept, fam);
    }
    const res = db.prepare(`INSERT INTO incomes
      (family_id, member_id, source_id, received_at, amount_kopecks, storage_type, comment,
       kept_kopecks, family_kopecks, distributed_at, request_id, kept_wallet_id, family_wallet_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        familyId, fields.member_id, fields.source_id ?? null, fields.received_at,
        fields.amount_kopecks, fields.storage_type, fields.comment ?? null,
        kept, fam, hasDist ? new Date().toISOString() : null, requestId,
        fields.kept_wallet_id ?? null, fields.family_wallet_id ?? null
      );
    const id = Number(res.lastInsertRowid);
    const row = getIncomeRow(familyId, id);
    if (hasDist) writeDistributionEntries(familyId, row, kept, fam);
    return rowToIncome(getIncomeRow(familyId, id), loadNames(familyId));
  });
}

/** Установить/изменить распределение дохода. Суммы должны равняться сумме дохода.
    Кошельки можно уточнить (kept_wallet_id / family_wallet_id) — иначе остаются прежние. */
function distributeIncome(familyId, id, { kept_kopecks, family_kopecks, kept_wallet_id, family_wallet_id } = {}) {
  return withTransaction(() => {
    const row = getIncomeRow(familyId, id);
    const kept = kept_kopecks ?? 0;
    const fam = family_kopecks ?? 0;
    validateDistribution(row.amount_kopecks, kept, fam);
    const sets = ['kept_kopecks = ?', 'family_kopecks = ?', 'distributed_at = ?', "updated_at = datetime('now')"];
    const vals = [kept, fam, new Date().toISOString()];
    if (kept_wallet_id !== undefined) {
      sets.push('kept_wallet_id = ?');
      vals.push(validateWalletChoice(familyId, kept_wallet_id, { kind: 'kept', memberId: row.member_id }));
    }
    if (family_wallet_id !== undefined) {
      sets.push('family_wallet_id = ?');
      vals.push(validateWalletChoice(familyId, family_wallet_id, { kind: 'family' }));
    }
    vals.push(id);
    getDb().prepare(`UPDATE incomes SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    const updated = getIncomeRow(familyId, id);
    writeDistributionEntries(familyId, updated, kept, fam);
    return rowToIncome(updated, loadNames(familyId));
  });
}

/**
 * Исправление дохода (ТЗ п.5, сценарий Ж).
 * При изменении суммы без указания распределения — доход становится «не распределённым»,
 * его прежние проводки убираются, остатки пересчитываются.
 */
function updateIncome(familyId, id, payload) {
  return withTransaction(() => {
    const row = getIncomeRow(familyId, id);
    const db = getDb();
    const fields = validateIncomePayload(familyId, payload, { partial: true });
    // В частичном обновлении member_id может не быть в payload — тогда личный
    // кошелёк «себе» сверяем с действительным получателем дохода.
    if (fields.kept_wallet_id) {
      fields.kept_wallet_id = validateWalletChoice(familyId, fields.kept_wallet_id,
        { kind: 'kept', memberId: fields.member_id ?? row.member_id });
    }
    const newAmount = fields.amount_kopecks ?? row.amount_kopecks;
    const hasDist = payload.kept_kopecks !== undefined || payload.family_kopecks !== undefined;
    const wasDistributed = row.distributed_at !== null;

    let kept = row.kept_kopecks;
    let fam = row.family_kopecks;
    let distributedAt = row.distributed_at;

    if (hasDist) {
      kept = payload.kept_kopecks ?? 0;
      fam = payload.family_kopecks ?? 0;
      validateDistribution(newAmount, kept, fam);
      distributedAt = new Date().toISOString();
    } else if (wasDistributed && fields.amount_kopecks !== undefined && fields.amount_kopecks !== row.amount_kopecks) {
      // Сумма изменилась, новое распределение не задано → снимаем распределение,
      // чтобы не хранить некорректные проводки. Пользователь распределит заново.
      kept = null;
      fam = null;
      distributedAt = null;
    }

    const sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(fields)) {
      sets.push(`${k} = ?`);
      vals.push(v);
    }
    sets.push('kept_kopecks = ?', 'family_kopecks = ?', 'distributed_at = ?', "updated_at = datetime('now')");
    vals.push(kept, fam, distributedAt, id);
    db.prepare(`UPDATE incomes SET ${sets.join(', ')} WHERE id = ?`).run(...vals);

    const updated = getIncomeRow(familyId, id);
    if (distributedAt) {
      writeDistributionEntries(familyId, updated, kept, fam);
    } else {
      deleteByRef('income', id); // убрать прежние проводки распределения
    }
    return rowToIncome(getIncomeRow(familyId, id), loadNames(familyId));
  });
}

/** Удалить доход вместе с его проводками (остатки пересчитываются автоматически) */
function deleteIncome(familyId, id) {
  return withTransaction(() => {
    getIncomeRow(familyId, id);
    deleteByRef('income', id);
    getDb().prepare('DELETE FROM incomes WHERE id = ? AND family_id = ?').run(id, familyId);
    return { deleted: true, id };
  });
}

function listIncomes(familyId, { from, to, memberId, status, viewer = null } = {}) {
  const db = getDb();
  const where = ['family_id = ?'];
  const params = [familyId];
  // Разграничение (ТЗ п.8): обычный участник видит только собственные доходы
  if (viewer && viewer.role !== 'admin' && !memberId) {
    where.push('member_id = ?');
    params.push(Number(viewer.id));
  }
  if (from) {
    requireDateISO(from, 'дата с');
    where.push('received_at >= ?');
    params.push(from);
  }
  if (to) {
    requireDateISO(to, 'дата по');
    where.push('received_at <= ?');
    params.push(to);
  }
  if (memberId) {
    where.push('member_id = ?');
    params.push(memberId);
  }
  if (status === 'undistributed') where.push('distributed_at IS NULL');
  if (status === 'distributed') where.push('distributed_at IS NOT NULL');
  const rows = db.prepare(`SELECT * FROM incomes WHERE ${where.join(' AND ')} ORDER BY received_at DESC, id DESC`).all(...params);
  const names = loadNames(familyId);
  return rows.map((r) => rowToIncome(r, names));
}

function getIncome(familyId, id) {
  return rowToIncome(getIncomeRow(familyId, id), loadNames(familyId));
}

module.exports = { createIncome, distributeIncome, updateIncome, deleteIncome, listIncomes, getIncome };
