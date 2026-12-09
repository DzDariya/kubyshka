'use strict';
/**
 * REST API (ТЗ п.15): одна серверная бизнес-логика для веба, Telegram Mini App
 * и будущего бота.
 *
 * Авторизация (ТЗ-часть IV): по умолчанию AUTH_MODE=required — все /api
 * (кроме публичных: health, вход, восстановление, список участников для
 * экрана приветствия) требуют действующую сессию. Идентичность берётся из
 * сессии; X-Actor-Id сохранён для совместимости, но при наличии сессии
 * обязан совпадать с участником сессии (подмена → 403). Роли: admin (Дарья)
 * и member; разграничение личных данных выполняется на сервере для
 * viewer-а сессии. AUTH_MODE=optional — legacy-режим локального доверенного
 * окружения (только для старых тестов).
 */
const express = require('express');
const config = require('../config');
const { getDb } = require('../db');
const { badRequest, forbidden, unauthorized } = require('../domain/errors');
const wallets = require('../domain/wallets');
const incomes = require('../domain/incomes');
const expenses = require('../domain/expenses');
const transfers = require('../domain/transfers');
const goals = require('../domain/goals');
const obligations = require('../domain/obligations');
const reminders = require('../domain/reminders');
const budgets = require('../domain/budgets');
const plan = require('../domain/plan');
const references = require('../domain/references');
const profiles = require('../domain/profiles');
const setup = require('../domain/setup');
const summary = require('../domain/summary');
const analytics = require('../domain/analytics');
const expected = require('../domain/expected');
const { ICON_KEYS } = require('../domain/icons');
const auth = require('../domain/auth');
const backups = require('../domain/backups');

const router = express.Router();

/* ---------- вспомогательное ---------- */

function familyId() {
  const f = setup.getPrimaryFamily();
  if (!f) throw badRequest('Семейное пространство не инициализировано.');
  return f.id;
}

/** Кто смотрит данные (сессия). null → legacy-режим без разграничения. */
function viewer(req) {
  return req.sessionMember || null;
}

/** Актор (кто действует) обязателен для изменяющих запросов */
function actorId(req) {
  // 1) Сессия — идентичность из неё; X-Actor-Id (если прислан) обязан совпадать.
  if (req.sessionMember) {
    const h = req.get('X-Actor-Id');
    if (h !== undefined && h !== null && h !== '') {
      const n = Number(h);
      if (!Number.isInteger(n) || n !== req.sessionMember.id) {
        throw forbidden('Подмена участника: X-Actor-Id не совпадает с сессией.');
      }
    }
    return req.sessionMember.id;
  }
  // 2) Legacy X-Actor-Id (AUTH_MODE=optional).
  const h = req.get('X-Actor-Id');
  if (h === undefined || h === null || h === '') {
    throw badRequest('Заголовок X-Actor-Id обязателен для изменения данных (идентификатор участника семьи).');
  }
  const n = Number(h);
  if (!Number.isInteger(n)) throw badRequest('Некорректный X-Actor-Id.');
  const m = getDb().prepare('SELECT id, archived FROM members WHERE id = ? AND family_id = ?').get(n, familyId());
  if (!m) throw forbidden('Участник не найден.');
  if (m.archived) throw forbidden('Участник архивирован.');
  return n;
}

function requireAdminActor(req) {
  const id = actorId(req);
  setup.requireAdmin(familyId(), id);
  return id;
}

/** Серверная проверка прав (ТЗ п.10): личное видит владелец и администратор. */
function assertOwnOrAdmin(req, memberId, what = 'личные данные участника') {
  const v = viewer(req);
  if (!v || v.role === 'admin') return;
  if (memberId === undefined || memberId === null) return;
  if (Number(memberId) !== v.id) throw forbidden(`Нет доступа: ${what} другого участника.`);
}

/** Серверная проверка кошелька: обычный участник трогает только family и свой. */
function assertWalletAccess(req, walletId) {
  const v = viewer(req);
  if (!v || v.role === 'admin' || walletId === undefined || walletId === null) return;
  const w = getDb().prepare('SELECT owner_type, owner_member_id FROM wallets WHERE id = ?').get(Number(walletId));
  if (!w) return; // далее домен даст 404
  if (w.owner_type === 'member' && Number(w.owner_member_id) !== v.id) {
    throw forbidden('Это личный кошелёк другого участника.');
  }
}

/** Серверная проверка операции: личную операцию правит владелец или админ. */
function assertOperationAccess(req, row, { memberKey = 'member_id', scopeKey = 'scope', personalScopes = ['personal'] } = {}) {
  const v = viewer(req);
  if (!v || v.role === 'admin') return;
  if (scopeKey && row && personalScopes.includes(row[scopeKey])) {
    if (Number(row[memberKey]) !== v.id) throw forbidden('Это личная операция другого участника.');
  } else if (row && memberKey in row && row[scopeKey] === undefined) {
    if (Number(row[memberKey]) !== v.id) throw forbidden('Нет доступа к личным данным другого участника.');
  }
}

function getToken(req) {
  const a = req.get('authorization') || '';
  if (a.startsWith('Bearer ')) {
    const t = a.slice(7).trim();
    if (t) return t;
  }
  const t = req.get('x-session-token');
  return t || '';
}

/** Публичные (не требуют сессии даже в режиме required) */
const PUBLIC_PATHS = new Set([
  '/health', '/auth/login', '/auth/recover', '/auth/telegram/login', '/auth/members', '/auth/me',
]);

function isPublicPath(req) {
  if (PUBLIC_PATHS.has(req.path)) return true;
  // аватар нужен на экране приветствия до входа — только отдача файла
  return req.method === 'GET' && /^\/members\/\d+\/avatar$/.test(req.path);
}

/* ---------- авторизация (сессии, PIN, восстановление, Telegram) ---------- */

router.use((req, res, next) => {
  try {
    req.sessionMember = null;
    req.sessionToken = '';
    const token = getToken(req);
    if (token) {
      const parsed = auth.verifyToken(token);
      if (parsed) {
        req.sessionMember = parsed.member;
        req.sessionToken = token;
      } else if (config.authMode === 'required') {
        return res.status(401).json({ error: 'Сессия недействительна или истекла. Войдите снова.', code: 'unauthorized' });
      }
    }
    if (config.authMode === 'required' && !isPublicPath(req) && !req.sessionMember) {
      return res.status(401).json({ error: 'Требуется вход в «Кубышку» (нет действующей сессии).', code: 'unauthorized' });
    }
    return next();
  } catch (err) {
    return next(err);
  }
});

// Список участников для экрана приветствия — без финансовых данных
router.get('/auth/members', (req, res) => {
  res.json(setup.listMembers(familyId()).filter((m) => !m.archived));
});

router.get('/auth/me', (req, res) => {
  if (!req.sessionMember) return res.status(401).json({ error: 'Нет действующей сессии.', code: 'unauthorized' });
  const row = getDb().prepare('SELECT * FROM members WHERE id = ?').get(req.sessionMember.id);
  res.json({ member: profiles.toPublic(row), expires_at: null });
});

router.post('/auth/login', (req, res) => {
  const out = auth.login(familyId(), {
    member_id: req.body.member_id,
    pin: req.body.pin,
    device: req.body.device,
  });
  res.json(out);
});

router.post('/auth/logout', (req, res) => {
  if (req.sessionToken) auth.revokeToken(req.sessionToken);
  res.json({ ok: true });
});

router.get('/auth/sessions', (req, res) => {
  if (!req.sessionMember) throw unauthorized('Нет действующей сессии.');
  res.json({ items: auth.listSessions(req.sessionMember.id) });
});

// Восстановление доступа по коду: роль не меняется
router.post('/auth/recover', (req, res) => {
  res.json(auth.recoverWithCode(familyId(), req.body));
});

// Смена собственного PIN
router.post('/auth/pin', (req, res) => {
  if (!req.sessionMember) throw unauthorized('Нет действующей сессии.');
  res.json(auth.changePin(familyId(), req.sessionMember.id, req.body.current_pin, req.body.new_pin));
});

// Сброс PIN администратором (Дарья) — для любого участника семьи
router.post('/auth/members/:id/reset-pin', (req, res) => {
  requireAdminActor(req);
  res.json(auth.adminResetPin(familyId(), Number(req.params.id), req.body.new_pin));
});

// Коды восстановления — только администратор, показываются один раз
router.post('/auth/members/:id/recovery-codes', (req, res) => {
  requireAdminActor(req);
  const id = Number(req.params.id);
  if (!getDb().prepare('SELECT id FROM members WHERE id = ? AND family_id = ?').get(id, familyId())) {
    throw badRequest('Участник не найден.');
  }
  res.json({ member_id: id, codes: auth.generateRecoveryCodes(id) });
});

// Привязка Telegram к своей учётной записи (дополнительный способ входа)
router.post('/auth/telegram/link', (req, res) => {
  if (!req.sessionMember) throw unauthorized('Нет действующей сессии.');
  res.json(auth.linkTelegram(familyId(), req.sessionMember.id, req.body.init_data));
});

router.post('/auth/telegram/unlink', (req, res) => {
  if (!req.sessionMember) throw unauthorized('Нет действующей сессии.');
  res.json(auth.unlinkTelegram(familyId(), req.sessionMember.id));
});

// Вход по Telegram: только для уже привязанного аккаунта
router.post('/auth/telegram/login', (req, res) => {
  res.json(auth.loginByTelegram(familyId(), req.body.init_data));
});

/** Идемпотентность: при повторной отправке того же request_id возвращаем существующую запись */
function existingByRequestId(table, requestId) {
  if (!requestId) return null;
  const row = getDb().prepare(`SELECT id FROM ${table} WHERE request_id = ?`).get(requestId);
  return row ? row.id : null;
}

function parseQuery(query) {
  const out = {};
  if (query.from) out.from = query.from;
  if (query.to) out.to = query.to;
  if (query.member) out.memberId = Number(query.member);
  if (query.status) out.status = query.status;
  if (query.scope) out.scope = query.scope;
  if (query.category) out.categoryId = Number(query.category);
  if (query.limit) out.limit = Number(query.limit);
  return out;
}

/* ---------- bootstrap ---------- */

router.get('/bootstrap', (req, res) => {
  const fid = familyId();
  const v = viewer(req);
  res.json({
    family: setup.getFamily(fid),
    members: setup.listMembers(fid),
    wallets: wallets.listWallets(fid, { viewer: v }),
    sources: references.listSources(fid),
    categories: references.listCategories(fid),
    guides: budgets.listGuides(fid),
    goals: goals.listGoals(fid),
    settings: setup.getSettings(fid),
    viewer: v ? { id: v.id, role: v.role } : null,
    auth_mode: config.authMode,
    demo_mode: config.isDemo,
  });
});

router.get('/health', (req, res) => {
  res.json({ ok: true, demo_mode: config.isDemo, auth_mode: config.authMode });
});

/* ---------- главная, аналитика, рекомендации ---------- */

router.get('/summary', (req, res) => res.json(summary.getSummary(familyId(), { viewer: viewer(req) })));
router.get('/recommendation', (req, res) => res.json(summary.calculateRecommendation(familyId(), { viewer: viewer(req) })));
router.get('/analytics', (req, res) => res.json(analytics.getAnalytics(familyId(), req.query, { viewer: viewer(req) })));
router.get('/tips', (req, res) => res.json({ tips: analytics.getTips(familyId(), { viewer: viewer(req) }) }));

// Контроль активности (ТЗ п.16) — только администратор: чужую активность обычные участники не видят
router.get('/activity', (req, res) => {
  requireAdminActor(req);
  res.json(analytics.getActivity(familyId()));
});

/* ---------- ожидаемые поступления (ТЗ п.16) ---------- */

router.get('/expected-incomes', (req, res) => {
  res.json(expected.listExpected(familyId(), { status: req.query.status || undefined, viewer: viewer(req) }));
});

router.post('/expected-incomes', (req, res) => {
  actorId(req);
  assertOwnOrAdmin(req, req.body.member_id, 'ожидаемые поступления другого участника');
  res.status(201).json(expected.createExpected(familyId(), req.body, req.body.request_id || null));
});

router.patch('/expected-incomes/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  const row = expected.listExpected(fid, {}).find((e) => e.id === Number(req.params.id));
  if (row) assertOwnOrAdmin(req, row.member_id, 'ожидаемые поступления другого участника');
  res.json(expected.updateExpected(fid, Number(req.params.id), req.body));
});

router.post('/expected-incomes/:id/receive', (req, res) => {
  actorId(req);
  const fid = familyId();
  const row = expected.listExpected(fid, {}).find((e) => e.id === Number(req.params.id));
  if (row) assertOwnOrAdmin(req, row.member_id, 'ожидаемые поступления другого участника');
  res.json(expected.receiveExpected(fid, Number(req.params.id)));
});

router.delete('/expected-incomes/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  const row = expected.listExpected(fid, {}).find((e) => e.id === Number(req.params.id));
  if (row) assertOwnOrAdmin(req, row.member_id, 'ожидаемые поступления другого участника');
  res.json(expected.deleteExpected(fid, Number(req.params.id)));
});

/* ---------- доходы ---------- */

router.get('/incomes', (req, res) => res.json(incomes.listIncomes(familyId(), { ...parseQuery(req.query), viewer: viewer(req) })));

router.post('/incomes', (req, res) => {
  actorId(req);
  assertOwnOrAdmin(req, req.body.member_id, 'личные доходы');
  assertWalletAccess(req, req.body.kept_wallet_id);
  assertWalletAccess(req, req.body.family_wallet_id);
  const fid = familyId();
  const rid = req.body.request_id;
  const existed = existingByRequestId('incomes', rid);
  if (existed) return res.json({ ...incomes.getIncome(fid, existed), idempotent_replay: true });
  res.status(201).json(incomes.createIncome(fid, req.body, rid || null));
});

router.post('/incomes/:id/distribute', (req, res) => {
  actorId(req);
  const fid = familyId();
  assertOperationAccess(req, incomes.getIncome(fid, Number(req.params.id)), { scopeKey: null });
  assertWalletAccess(req, req.body.kept_wallet_id);
  assertWalletAccess(req, req.body.family_wallet_id);
  res.json(incomes.distributeIncome(fid, Number(req.params.id), req.body));
});

router.patch('/incomes/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  assertOperationAccess(req, incomes.getIncome(fid, Number(req.params.id)), { scopeKey: null });
  assertWalletAccess(req, req.body.kept_wallet_id);
  assertWalletAccess(req, req.body.family_wallet_id);
  res.json(incomes.updateIncome(fid, Number(req.params.id), req.body));
});

router.delete('/incomes/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  assertOperationAccess(req, incomes.getIncome(fid, Number(req.params.id)), { scopeKey: null });
  res.json(incomes.deleteIncome(fid, Number(req.params.id)));
});

/* ---------- расходы ---------- */

router.get('/expenses', (req, res) => res.json(expenses.listExpenses(familyId(), { ...parseQuery(req.query), viewer: viewer(req) })));

router.post('/expenses', (req, res) => {
  actorId(req);
  assertOwnOrAdmin(req, req.body.member_id, 'личные расходы');
  assertWalletAccess(req, req.body.wallet_id);
  const fid = familyId();
  const rid = req.body.request_id;
  const existed = existingByRequestId('expenses', rid);
  if (existed) return res.json({ ...expenses.getExpense(fid, existed), idempotent_replay: true });
  res.status(201).json(expenses.createExpense(fid, req.body, rid || null));
});

router.patch('/expenses/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  const row = expenses.getExpense(fid, Number(req.params.id));
  assertOperationAccess(req, row);
  if (req.body.wallet_id !== undefined) assertWalletAccess(req, req.body.wallet_id);
  else if (row) assertWalletAccess(req, row.wallet_id);
  res.json(expenses.updateExpense(fid, Number(req.params.id), req.body));
});

router.delete('/expenses/:id', (req, res) => {
  actorId(req);
  const fid = familyId();
  const row = expenses.getExpense(fid, Number(req.params.id));
  assertOperationAccess(req, row);
  res.json(expenses.deleteExpense(fid, Number(req.params.id)));
});

/* ---------- переводы ---------- */

router.get('/transfers', (req, res) => res.json(transfers.listTransfers(familyId(), { ...parseQuery(req.query), viewer: viewer(req) })));

router.post('/transfers', (req, res) => {
  actorId(req);
  assertWalletAccess(req, req.body.from_wallet_id);
  assertWalletAccess(req, req.body.to_wallet_id);
  const fid = familyId();
  const rid = req.body.request_id;
  const existed = existingByRequestId('transfers', rid);
  if (existed) {
    const rows = transfers.listTransfers(fid, {});
    const found = rows.find((t) => t.id === existed);
    if (found) return res.json({ ...found, idempotent_replay: true });
  }
  res.status(201).json(transfers.createTransfer(fid, req.body, rid || null));
});

router.patch('/transfers/:id', (req, res) => {
  actorId(req);
  assertWalletAccess(req, req.body.from_wallet_id);
  assertWalletAccess(req, req.body.to_wallet_id);
  res.json(transfers.updateTransfer(familyId(), Number(req.params.id), req.body));
});

router.delete('/transfers/:id', (req, res) => {
  actorId(req);
  res.json(transfers.deleteTransfer(familyId(), Number(req.params.id)));
});

/* ---------- кошельки ---------- */

router.get('/wallets', (req, res) => {
  res.json(wallets.listWallets(familyId(), {
    includeArchived: req.query.include_archived === '1',
    viewer: viewer(req),
  }));
});

router.post('/wallets', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(wallets.createWallet(familyId(), req.body));
});

router.post('/wallets/:id/archive', (req, res) => {
  requireAdminActor(req);
  res.json(wallets.archiveWallet(Number(req.params.id), familyId(), req.body.archived !== false));
});
router.patch('/wallets/:id', (req, res) => {
  requireAdminActor(req);
  res.json(wallets.updateWallet(Number(req.params.id), familyId(), req.body));
});
router.delete('/wallets/:id', (req, res) => {
  requireAdminActor(req);
  res.json(wallets.deleteWallet(Number(req.params.id), familyId()));
});

/* ---------- цели ---------- */

// Цели — общая собственность семьи: создание и правка только администратором (ТЗ п.7)
router.get('/goals', (req, res) => res.json(goals.listGoals(familyId(), { includeArchived: req.query.include_archived === '1' })));

router.post('/goals', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(goals.createGoal(familyId(), req.body));
});

router.patch('/goals/:id', (req, res) => {
  requireAdminActor(req);
  res.json(goals.updateGoal(familyId(), Number(req.params.id), req.body));
});

router.delete('/goals/:id', (req, res) => {
  requireAdminActor(req);
  res.json(goals.deleteGoal(familyId(), Number(req.params.id)));
});

router.get('/goals/:id/history', (req, res) => res.json(goals.goalHistory(familyId(), Number(req.params.id))));

function goalOp(handler) {
  return (req, res) => {
    actorId(req);
    assertWalletAccess(req, req.body.wallet_id);
    const fid = familyId();
    const rid = req.body.request_id;
    const existed = rid ? getDb().prepare('SELECT id FROM goal_transactions WHERE request_id = ?').get(rid) : null;
    if (existed) return res.json({ already_processed: true, transaction_id: existed.id });
    res.status(201).json(handler(fid, { ...req.body, goal_id: Number(req.params.id) }, rid || null));
  };
}
router.post('/goals/:id/reserve', goalOp(goals.reserveOnGoal));
router.post('/goals/:id/return', goalOp(goals.returnFromGoal));
router.post('/goals/:id/usage', goalOp(goals.useGoalFunds));

/* ---------- обязательства ---------- */

router.get('/obligations', (req, res) => {
  res.json(obligations.listObligations(familyId(), { includeInactive: req.query.include_inactive === '1' }));
});
router.get('/obligations/upcoming', (req, res) => {
  const fid = familyId();
  const settings = setup.getSettings(fid);
  res.json(obligations.upcoming(fid, { horizonDays: Number(req.query.horizon_days) || settings.horizon_days }));
});
router.get('/obligations/history', (req, res) => {
  res.json(obligations.history(familyId(), { from: req.query.from, to: req.query.to }));
});

router.post('/obligations', (req, res) => {
  actorId(req);
  assertWalletAccess(req, req.body.wallet_id);
  res.status(201).json(obligations.createObligation(familyId(), req.body));
});
router.patch('/obligations/:id', (req, res) => {
  actorId(req);
  assertWalletAccess(req, req.body.wallet_id);
  res.json(obligations.updateObligation(familyId(), Number(req.params.id), req.body));
});
router.delete('/obligations/:id', (req, res) => {
  requireAdminActor(req);
  res.json(obligations.deleteObligation(familyId(), Number(req.params.id)));
});

router.post('/obligation-periods/:id/pay', (req, res) => {
  actorId(req);
  assertWalletAccess(req, req.body.wallet_id);
  assertWalletAccess(req, req.body.to_wallet_id);
  res.json(obligations.markPaid(familyId(), Number(req.params.id), req.body, req.body.request_id || null));
});
router.post('/obligation-periods/:id/check', (req, res) => {
  actorId(req);
  res.json(obligations.markChecked(familyId(), Number(req.params.id)));
});
router.post('/obligation-periods/:id/skip', (req, res) => {
  actorId(req);
  res.json(obligations.skipPeriod(familyId(), Number(req.params.id)));
});
router.post('/obligation-periods/:id/undo', (req, res) => {
  actorId(req);
  res.json(obligations.undoPayment(familyId(), Number(req.params.id)));
});

/* ---------- напоминания ---------- */

router.get('/reminders', (req, res) => res.json(reminders.listReminders(familyId(), {
  status: req.query.status || undefined,
  from: req.query.from || undefined,
  to: req.query.to || undefined,
  includeDone: req.query.include_done !== '0',
  viewer: viewer(req),
})));

router.post('/reminders', (req, res) => {
  actorId(req);
  assertOwnOrAdmin(req, req.body.member_id, 'личные напоминания');
  const fid = familyId();
  const rid = req.body.request_id;
  const existed = existingByRequestId('reminders', rid);
  if (existed) {
    const rows = reminders.listReminders(fid, {});
    const found = rows.find((r) => r.id === existed);
    if (found) return res.json({ ...found, idempotent_replay: true });
  }
  res.status(201).json(reminders.createReminder(fid, req.body, rid || null));
});

function reminderGuard(req, id) {
  const v = viewer(req);
  if (!v || v.role === 'admin') return;
  const row = getDb().prepare('SELECT member_id, source FROM reminders WHERE id = ?').get(Number(id));
  if (!row) return;
  if (row.member_id !== null && Number(row.member_id) !== v.id) {
    throw forbidden('Это личное напоминание другого участника.');
  }
}

router.patch('/reminders/:id', (req, res) => {
  actorId(req);
  reminderGuard(req, req.params.id);
  if (req.body.member_id !== undefined) assertOwnOrAdmin(req, req.body.member_id, 'личные напоминания');
  res.json(reminders.updateReminder(familyId(), Number(req.params.id), req.body));
});
router.post('/reminders/:id/done', (req, res) => {
  actorId(req);
  reminderGuard(req, req.params.id);
  res.json(reminders.markDone(familyId(), Number(req.params.id)));
});
router.post('/reminders/:id/postpone', (req, res) => {
  actorId(req);
  reminderGuard(req, req.params.id);
  res.json(reminders.postponeReminder(familyId(), Number(req.params.id), req.body.date));
});
router.delete('/reminders/:id', (req, res) => {
  actorId(req);
  reminderGuard(req, req.params.id);
  res.json(reminders.deleteReminder(familyId(), Number(req.params.id)));
});

/* ---------- бюджетные ориентиры ---------- */

router.get('/budgets', (req, res) => res.json(budgets.listGuides(familyId())));
router.put('/budgets', (req, res) => {
  requireAdminActor(req);
  res.json(budgets.upsertGuide(familyId(), req.body));
});
router.post('/budgets/:id/enabled', (req, res) => {
  requireAdminActor(req);
  res.json(budgets.setGuideEnabled(familyId(), Number(req.params.id), !!req.body.enabled));
});
router.delete('/budgets/:id', (req, res) => {
  requireAdminActor(req);
  res.json(budgets.deleteGuide(familyId(), Number(req.params.id)));
});

/* ---------- план на месяц (прогноз повторяющихся трат) ---------- */

// GET доступен всем участникам (смотреть план — можно), изменения — только админ,
// как и у бюджетных ориентиров.
router.get('/plan', (req, res) => res.json(plan.getPlan(familyId())));
router.post('/plan', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(plan.createPlanItem(familyId(), req.body));
});
router.patch('/plan/:id', (req, res) => {
  requireAdminActor(req);
  res.json(plan.updatePlanItem(familyId(), Number(req.params.id), req.body));
});
router.post('/plan/:id/enabled', (req, res) => {
  requireAdminActor(req);
  res.json(plan.setPlanItemEnabled(familyId(), Number(req.params.id), !!req.body.enabled));
});
router.delete('/plan/:id', (req, res) => {
  requireAdminActor(req);
  res.json(plan.deletePlanItem(familyId(), Number(req.params.id)));
});

/* ---------- справочники ---------- */

// Галерея иконок (ТЗ п.20): единый список ключей для категорий и источников
router.get('/icons', (req, res) => res.json({ items: ICON_KEYS }));

router.get('/sources', (req, res) => res.json(references.listSources(familyId(), { includeArchived: req.query.include_archived === '1' })));
router.post('/sources', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(references.createSource(familyId(), req.body));
});
router.patch('/sources/:id', (req, res) => {
  requireAdminActor(req);
  res.json(references.updateSource(familyId(), Number(req.params.id), req.body));
});
router.delete('/sources/:id', (req, res) => {
  requireAdminActor(req);
  res.json(references.deleteSource(familyId(), Number(req.params.id)));
});

router.get('/categories', (req, res) => res.json(references.listCategories(familyId(), { includeArchived: req.query.include_archived === '1' })));
router.post('/categories', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(references.createCategory(familyId(), req.body));
});
router.patch('/categories/:id', (req, res) => {
  requireAdminActor(req);
  res.json(references.updateCategory(familyId(), Number(req.params.id), req.body));
});
router.delete('/categories/:id', (req, res) => {
  requireAdminActor(req);
  res.json(references.deleteCategory(familyId(), Number(req.params.id)));
});

/* ---------- семья, участники, настройки ---------- */

router.get('/family', (req, res) => res.json(setup.getFamily(familyId())));
router.patch('/family', (req, res) => {
  requireAdminActor(req);
  const db = getDb();
  const name = String(req.body.name || '').trim();
  if (!name) throw badRequest('Название семьи не может быть пустым.');
  db.prepare('UPDATE families SET name = ? WHERE id = ?').run(name, familyId());
  res.json(setup.getFamily(familyId()));
});

// Участники: чтение списка — всем авторизованным (имена/роли есть в bootstrap),
// управление (создание/правка) — только администратор
router.get('/members', (req, res) => res.json(setup.listMembers(familyId(), { includeArchived: req.query.include_archived === '1' })));
router.post('/members', (req, res) => {
  requireAdminActor(req);
  res.status(201).json(setup.addMember(familyId(), req.body));
});
router.patch('/members/:id', (req, res) => {
  requireAdminActor(req);
  res.json(setup.updateMember(familyId(), Number(req.params.id), req.body));
});

/* ---------- профили и аватары (ТЗ п.1) ---------- */

// Загрузка/замена аватара: сырые байты изображения в теле запроса
// (Content-Type: image/png | image/jpeg | image/webp), до 3 МБ.
router.post('/members/:id/avatar',
  express.raw({ type: Object.keys(profiles.ALLOWED_IMAGE_TYPES), limit: '4mb' }),
  (req, res) => {
    const actor = actorId(req);
    const id = Number(req.params.id);
    res.json(profiles.uploadAvatar(familyId(), id, {
      buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
      mime: req.get('content-type'),
      actorId: actor,
    }));
  });

// Выбор мульт-аватара из галереи
router.post('/members/:id/avatar/multi', (req, res) => {
  actorId(req);
  res.json(profiles.setMultiAvatar(familyId(), Number(req.params.id), req.body.multi_id));
});

// Удаление аватара — возврат к инициалам
router.delete('/members/:id/avatar', (req, res) => {
  actorId(req);
  res.json(profiles.clearAvatar(familyId(), Number(req.params.id)));
});

// Персональные настройки: имя отображения, цветовой акцент, скрытие сумм
router.patch('/members/:id/profile', (req, res) => {
  const actor = actorId(req);
  const id = Number(req.params.id);
  // скрытие сумм — только собственная настройка участника (ТЗ п.14)
  if (req.body.hide_balance !== undefined && actor !== id && viewer(req) && viewer(req).role !== 'admin') {
    throw forbidden('Скрытие сумм настраивает только владелец кошелька.');
  }
  if (actor !== id && !viewer(req)) {
    // legacy-режим: чужой профиль правит только администратор
    setup.requireAdmin(familyId(), actor);
  }
  res.json(profiles.updateProfile(familyId(), id, req.body, { actorId: actor }));
});

// Отдача файла аватара (храним на диске — переживает перезапуск)
router.get('/members/:id/avatar', (req, res) => {
  const file = profiles.avatarFilePath(Number(req.params.id));
  if (!file) return res.status(404).json({ error: 'Аватар не задан.' });
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file);
});

// Галерея мульт-аватаров
router.get('/mult-avatars', (req, res) => res.json({ items: profiles.listMultiAvatars() }));

// Справочники: чтение всем авторизованным (нужны в формах), правка — администратор
router.get('/settings', (req, res) => {
  requireAdminActor(req);
  res.json(setup.getSettings(familyId()));
});
router.patch('/settings', (req, res) => {
  requireAdminActor(req);
  res.json(setup.updateSettings(familyId(), req.body));
});

router.post('/setup/fill-examples', (req, res) => {
  requireAdminActor(req);
  res.json(setup.fillExamples(familyId()));
});

/* ---------- резервные копии (ТЗ п.16) — только администратор ---------- */

router.get('/backup', (req, res) => {
  requireAdminActor(req);
  res.json({ backups: backups.listBackups(), keep: backups.KEEP });
});

router.post('/backup', (req, res) => {
  requireAdminActor(req);
  const created = backups.createBackup();
  backups.pruneBackups();
  res.status(201).json({ backup: created, backups: backups.listBackups(), keep: backups.KEEP });
});

router.get('/backup/download', (req, res) => {
  requireAdminActor(req);
  const name = String(req.query.name || '');
  let file;
  try {
    file = backups.backupPath(name);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  res.setHeader('Cache-Control', 'no-store');
  res.download(file, name);
});

module.exports = router;
