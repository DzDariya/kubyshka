'use strict';
/**
 * Обязательные сценарии проверки (ТЗ п.19: А–Ж) + инварианты финансовой модели.
 * Каждый тест стартует со свежей базы (инициализация из ТЗ).
 */
process.env.DB_PATH = ':memory:';

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');

const { migrate } = require('../src/db/migrate');
const { getDb, closeDb } = require('../src/db');
const { initIfNeeded, getPrimaryFamily, listMembers, getSettings, fillExamples } = require('../src/domain/setup');
const wallets = require('../src/domain/wallets');
const incomes = require('../src/domain/incomes');
const expenses = require('../src/domain/expenses');
const transfers = require('../src/domain/transfers');
const goals = require('../src/domain/goals');
const obligations = require('../src/domain/obligations');
const reminders = require('../src/domain/reminders');
const references = require('../src/domain/references');
const summary = require('../src/domain/summary');
const analytics = require('../src/domain/analytics');
const { familyTotalMoney, walletAvailable } = require('../src/domain/ledger');
const { todayISO, addDaysISO, dueDateInMonth } = require('../src/dateutil');

migrate();

let ctx;
beforeEach(() => {
  const db = getDb();
  db.exec('DELETE FROM families'); // каскадно чистит все таблицы данных
  initIfNeeded();
  const fid = getPrimaryFamily().id;
  const members = listMembers(fid);
  const w = wallets.listWallets(fid);
  const findWallet = (ownerType, storage, memberId = null) =>
    w.find((x) => x.owner_type === ownerType && x.storage_type === storage
      && (ownerType === 'family' || x.owner_member_id === memberId));
  ctx = {
    fid,
    members,
    dar: members.find((m) => m.name === 'Дарья'),
    ale: members.find((m) => m.name === 'Александр'),
    sas: members.find((m) => m.name === 'Саша'),
    kubCash: findWallet('family', 'cash'),
    kubCard: findWallet('family', 'card'),
    w,
    findWallet,
    today: todayISO(),
  };
});

after(() => closeDb());

function income(memberId, amount, storage, { kept = null, family = null, date = null } = {}) {
  const payload = {
    member_id: memberId,
    received_at: date || ctx.today,
    amount_kopecks: amount,
    storage_type: storage,
  };
  if (kept !== null || family !== null) {
    payload.kept_kopecks = kept ?? 0;
    payload.family_kopecks = family ?? 0;
  }
  return incomes.createIncome(ctx.fid, payload);
}

function walletSum(w) {
  return { available: w.available_kopecks, total: w.total_kopecks };
}

/* ============ Сценарий А. Распределение дохода ============ */
test('А: доход20000 наличными, себе 5000, в кубышку 15000', () => {
  income(ctx.ale.id, 2000000, 'cash', { kept: 500000, family: 1500000 });

  const w = wallets.listWallets(ctx.fid);
  const alexCash = w.find((x) => x.owner_member_id === ctx.ale.id && x.storage_type === 'cash');
  const kubCash = w.find((x) => x.owner_type === 'family' && x.storage_type === 'cash');

  assert.equal(alexCash.available_kopecks, 500000, 'личный кошелёк Александра +5000');
  assert.equal(kubCash.available_kopecks, 1500000, 'кубышка +15000');
  assert.equal(familyTotalMoney(ctx.fid), 2000000, 'общая сумма выросла ровно на 20000, а не на 40000');
});

/* ============ Сценарий Б. Доход на карту ============ */
test('Б: доход10000 на карту, себе 2000, в кубышку 8000 — без повторного учёта', () => {
  const inc = income(ctx.dar.id, 1000000, 'card', { kept: 200000, family: 800000 });
  assert.equal(inc.status, 'distributed');

  const w = wallets.listWallets(ctx.fid);
  const darCard = w.find((x) => x.owner_member_id === ctx.dar.id && x.storage_type === 'card');
  const kubCard = w.find((x) => x.owner_type === 'family' && x.storage_type === 'card');

  assert.equal(darCard.available_kopecks, 200000);
  assert.equal(kubCard.available_kopecks, 800000);
  assert.equal(familyTotalMoney(ctx.fid), 1000000, 'доход учтён один раз');
});

test('Б2: повторная отправка формы (одинаковый request_id) не создаёт второй доход', () => {
  const payload = {
    member_id: ctx.dar.id, received_at: ctx.today, amount_kopecks: 1000000,
    storage_type: 'card', kept_kopecks: 200000, family_kopecks: 800000,
  };
  const first = incomes.createIncome(ctx.fid, { ...payload }, 'req-б-1');
  const second = incomes.createIncome(ctx.fid, { ...payload }, 'req-б-1');
  assert.equal(second.id, first.id, 'повторный request_id возвращает ту же запись');
  assert.equal(incomes.listIncomes(ctx.fid).length, 1, 'запись одна');
  assert.equal(familyTotalMoney(ctx.fid), 1000000, 'двойной учёт исключён');
});

/* ============ Сценарий В. Перевод карманных денег ============ */
test('В: перевод3000 из кубышки Саше — остатки меняются, доходы/расходы нет', () => {
  income(ctx.dar.id, 1000000, 'cash', { kept: 0, family: 1000000 });
  const beforeIncome = incomes.listIncomes(ctx.fid).reduce((s, i) => s + i.amount_kopecks, 0);
  const beforeExpense = expenses.listExpenses(ctx.fid).reduce((s, e) => s + e.amount_kopecks, 0);
  const beforeTotal = familyTotalMoney(ctx.fid);

  transfers.createTransfer(ctx.fid, {
    from_wallet_id: ctx.kubCash.id,
    to_wallet_id: ctx.findWallet('member', 'cash', ctx.sas.id).id,
    amount_kopecks: 300000, transferred_at: ctx.today,
  });

  const w = wallets.listWallets(ctx.fid);
  const kubCash = w.find((x) => x.id === ctx.kubCash.id);
  const sasCash = w.find((x) => x.owner_member_id === ctx.sas.id && x.storage_type === 'cash');
  assert.equal(kubCash.available_kopecks, 700000, 'кубышка −3000');
  assert.equal(sasCash.available_kopecks, 300000, 'кошелёк Саши +3000');
  assert.equal(familyTotalMoney(ctx.fid), beforeTotal, 'общая сумма не изменилась');

  const afterIncome = incomes.listIncomes(ctx.fid).reduce((s, i) => s + i.amount_kopecks, 0);
  const afterExpense = expenses.listExpenses(ctx.fid).reduce((s, e) => s + e.amount_kopecks, 0);
  assert.equal(afterIncome, beforeIncome, 'доходы не изменились');
  assert.equal(afterExpense, beforeExpense, 'расходы не изменились');
});

/* ============ Сценарий Г. Семейная покупка ============ */
test('Г: продукты850 из кубышки — семейный остаток −850, категория «Продукты»', () => {
  income(ctx.dar.id, 500000, 'card', { kept: 0, family: 500000 });
  fillExamples(ctx.fid);
  const cat = references.listCategories(ctx.fid).find((c) => c.name === 'Продукты');

  const exp = expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.dar.id, wallet_id: ctx.kubCard.id,
    category_id: cat.id, amount_kopecks: 85000, spent_at: ctx.today, purpose: 'Продукты на неделю',
  });
  assert.equal(exp.category_name, 'Продукты');

  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.id === ctx.kubCard.id).available_kopecks, 415000, 'кубышка −850');
  assert.equal(familyTotalMoney(ctx.fid), 415000);
});

/* ============ Сценарий Д. Резерв на цель ============ */
test('Д: резерв5000 на цель — общая сумма сохранна, свободный остаток −5000; возврат возвращает', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  const goal = goals.listGoals(ctx.fid).find((g) => g.name.includes('Обучение'));
  const totalBefore = familyTotalMoney(ctx.fid);

  goals.reserveOnGoal(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 500000 });

  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'общая сумма денег не исчезла');
  const w = wallets.listWallets(ctx.fid).find((x) => x.id === ctx.kubCard.id);
  assert.equal(w.available_kopecks, 500000, 'свободный остаток −5000');
  assert.equal(w.reserved_kopecks, 500000, 'зарезервировано +5000');
  assert.equal(goals.getGoal(ctx.fid, goal.id).saved_kopecks, 500000);

  // возврат резерва
  goals.returnFromGoal(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 500000 });
  const w2 = wallets.listWallets(ctx.fid).find((x) => x.id === ctx.kubCard.id);
  assert.equal(w2.available_kopecks, 1000000, 'деньги вернулись в свободные средства');
  assert.equal(w2.reserved_kopecks, 0);
  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'общая сумма не изменилась');
});

test('Д2: целевое использование уменьшает общую сумму (деньги ушли), но не расход', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  const goal = goals.listGoals(ctx.fid).find((g) => g.name.includes('Обучение'));
  goals.reserveOnGoal(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 500000 });
  const before = familyTotalMoney(ctx.fid);

  goals.useGoalFunds(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 300000 });
  assert.equal(familyTotalMoney(ctx.fid), before - 300000, 'деньги физически ушли на цель');
  assert.equal(expenses.listExpenses(ctx.fid).length, 0, 'как обычный расход не записано');
  const hist = goals.goalHistory(ctx.fid, goal.id);
  assert.equal(hist.find((h) => h.type === 'usage').amount_kopecks, 300000);
});

/* ============ Сценарий Е. Регулярный платёж ============ */
test('Е: ежемесячный платёж — одна фактическая операция, повторное нажатие без дубля', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  const settings = getSettings(ctx.fid);
  const up = obligations.upcoming(ctx.fid, { horizonDays: settings.horizon_days, lookbackDays: 400 });
  const rent = up.find((u) => u.name === 'Квартира');
  assert.ok(rent, 'платёж показан в ближайших обязательствах');
  assert.equal(rent.action, 'pay');

  const expBefore = expenses.listExpenses(ctx.fid).length;
  const first = obligations.markPaid(ctx.fid, rent.period_id, { amount_kopecks: 500000, wallet_id: ctx.kubCard.id });
  assert.equal(first.already_paid, false);
  const expAfter = expenses.listExpenses(ctx.fid).length;
  assert.equal(expAfter, expBefore + 1, 'создана ровно одна операция расхода');

  const second = obligations.markPaid(ctx.fid, rent.period_id, { amount_kopecks: 500000, wallet_id: ctx.kubCard.id });
  assert.equal(second.already_paid, true, 'повторное нажатие — идемпотентно');
  assert.equal(expenses.listExpenses(ctx.fid).length, expAfter, 'дубликата нет');
  assert.equal(second.expense_id, first.expense_id, 'связана та же операция');

  const w = wallets.listWallets(ctx.fid).find((x) => x.id === ctx.kubCard.id);
  assert.equal(w.available_kopecks, 500000, 'из кубышки списано ровно 5000');
});

test('Е2: действие «проверить» не создаёт расход', () => {
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const check = up.find((u) => u.name.includes('ВТБ'));
  assert.ok(check, 'проверка показана в списке');
  assert.equal(check.action, 'check');
  const before = expenses.listExpenses(ctx.fid).length;
  obligations.markChecked(ctx.fid, check.period_id);
  assert.equal(expenses.listExpenses(ctx.fid).length, before, 'расход не создан');
});

test('Е3: оплата-перевод (транспортная карта) создаёт перевод, а не семейный расход', () => {
  income(ctx.dar.id, 1000000, 'cash', { kept: 0, family: 1000000 });
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const transport = up.find((u) => u.name.toLowerCase().includes('транспортн'));
  assert.ok(transport, 'обязательство найдено');
  assert.equal(transport.pay_kind, 'transfer');

  const famExpBefore = expenses.listExpenses(ctx.fid).filter((e) => e.scope === 'family')
    .reduce((s, e) => s + e.amount_kopecks, 0);
  const totalBefore = familyTotalMoney(ctx.fid);

  obligations.markPaid(ctx.fid, transport.period_id, { amount_kopecks: 100000 });

  const famExpAfter = expenses.listExpenses(ctx.fid).filter((e) => e.scope === 'family')
    .reduce((s, e) => s + e.amount_kopecks, 0);
  assert.equal(famExpAfter, famExpBefore, 'семейный расход не вырос');
  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'перевод не меняет общую сумму');

  const w = wallets.listWallets(ctx.fid);
  const sasCard = w.find((x) => x.owner_member_id === ctx.sas.id && x.storage_type === 'card');
  assert.equal(sasCard.available_kopecks, 100000, 'деньги ушли Саше на карту');
  const kub = w.find((x) => x.id === ctx.kubCash.id);
  assert.equal(kub.available_kopecks, 900000, 'кубышка уменьшилась');
});

test('Е4: отмена оплаты удаляет операцию и возвращает период в «ожидает»', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const rent = up.find((u) => u.name === 'Квартира');
  const before = familyTotalMoney(ctx.fid);
  obligations.markPaid(ctx.fid, rent.period_id, { amount_kopecks: 500000, wallet_id: ctx.kubCard.id });
  assert.notEqual(familyTotalMoney(ctx.fid), before);

  obligations.undoPayment(ctx.fid, rent.period_id);
  assert.equal(familyTotalMoney(ctx.fid), before, 'средства возвращены');
  const pend = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  assert.ok(pend.find((u) => u.period_id === rent.period_id), 'период снова «ожидает»');
});

/* ============ Сценарий Ж. Исправление операции ============ */
test('Ж: изменение суммы и категории расхода корректно пересчитывает остатки', () => {
  income(ctx.dar.id, 500000, 'card', { kept: 0, family: 500000 });
  fillExamples(ctx.fid);
  const catProducts = references.listCategories(ctx.fid).find((c) => c.name === 'Продукты');
  const catNet = references.listCategories(ctx.fid).find((c) => c.name === 'Интернет');

  const exp = expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.dar.id, wallet_id: ctx.kubCard.id,
    category_id: catProducts.id, amount_kopecks: 85000, spent_at: ctx.today,
  });
  assert.equal(walletAvailable(ctx.kubCard.id), 415000);

  const updated = expenses.updateExpense(ctx.fid, exp.id, {
    amount_kopecks: 120000, category_id: catNet.id,
  });
  assert.equal(updated.amount_kopecks, 120000);
  assert.equal(updated.category_name, 'Интернет');
  assert.equal(walletAvailable(ctx.kubCard.id), 380000, 'остаток пересчитан: 5000 − 1200');

  const a = analytics.getAnalytics(ctx.fid, { monthKey: todayISO().slice(0, 7) });
  assert.equal(a.totals.family_expense_kopecks, 120000, 'аналитика видит новую сумму');
  const catRow = a.by_category.find((c) => c.name === 'Интернет');
  assert.equal(catRow.spent_kopecks, 120000);

  expenses.deleteExpense(ctx.fid, exp.id);
  assert.equal(walletAvailable(ctx.kubCard.id), 500000, 'после удаления остаток восстановлен');
  const a2 = analytics.getAnalytics(ctx.fid, { monthKey: todayISO().slice(0, 7) });
  assert.equal(a2.totals.family_expense_kopecks, 0);
});

/* ============ Нераспределённый доход ============ */
test('доход без распределения: статус «не распределено», остатки не искажены', () => {
  const inc = income(ctx.ale.id, 700000, 'cash');
  assert.equal(inc.status, 'undistributed');
  assert.equal(familyTotalMoney(ctx.fid), 0, 'деньги ещё не в кошельках');
  assert.equal(summary.getSummary(ctx.fid).totals.undistributed_income_kopecks, 700000);

  incomes.distributeIncome(ctx.fid, inc.id, { kept_kopecks: 200000, family_kopecks: 500000 });
  assert.equal(familyTotalMoney(ctx.fid), 700000, 'после распределения сумма появилась');
  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.owner_member_id === ctx.ale.id && x.storage_type === 'cash').available_kopecks, 200000);
  assert.equal(w.find((x) => x.owner_type === 'family' && x.storage_type === 'cash').available_kopecks, 500000);
});

test('изменение суммы распределённого дохода без нового распределения снимает распределение', () => {
  const inc = income(ctx.ale.id, 700000, 'cash', { kept: 200000, family: 500000 });
  assert.equal(familyTotalMoney(ctx.fid), 700000);

  const updated = incomes.updateIncome(ctx.fid, inc.id, { amount_kopecks: 900000 });
  assert.equal(updated.status, 'undistributed', 'распределение снято при изменении суммы');
  assert.equal(familyTotalMoney(ctx.fid), 0, 'проводки убраны, остатки пересчитаны');

  incomes.distributeIncome(ctx.fid, inc.id, { kept_kopecks: 400000, family_kopecks: 500000 });
  assert.equal(familyTotalMoney(ctx.fid), 900000);
});

test('удаление дохода возвращает остатки в исходное состояние', () => {
  const inc = income(ctx.dar.id, 300000, 'card', { kept: 100000, family: 200000 });
  assert.equal(familyTotalMoney(ctx.fid), 300000);
  incomes.deleteIncome(ctx.fid, inc.id);
  assert.equal(familyTotalMoney(ctx.fid), 0);
  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.id === ctx.kubCard.id).available_kopecks, 0);
});

/* ============ Защита от некорректных операций ============ */
test('нельзя потратить больше, чем есть на кошельке', () => {
  income(ctx.dar.id, 100000, 'card', { kept: 0, family: 100000 });
  assert.throws(() => expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.dar.id, wallet_id: ctx.kubCard.id,
    amount_kopecks: 150000, spent_at: ctx.today,
  }), /Недостаточно доступных средств/);

  assert.throws(() => transfers.createTransfer(ctx.fid, {
    from_wallet_id: ctx.kubCard.id, to_wallet_id: ctx.kubCash.id,
    amount_kopecks: 150000, transferred_at: ctx.today,
  }), /Недостаточно доступных средств/);

  const goal = goals.listGoals(ctx.fid)[0];
  assert.throws(() => goals.reserveOnGoal(ctx.fid, {
    goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 150000,
  }), /Недостаточно доступных средств/);
});

test('семейный расход нельзя провести с личного кошелька и наоборот', () => {
  income(ctx.ale.id, 100000, 'cash', { kept: 100000, family: 0 });
  const alexCash = ctx.findWallet('member', 'cash', ctx.ale.id);
  assert.throws(() => expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.ale.id, wallet_id: alexCash.id,
    amount_kopecks: 1000, spent_at: ctx.today,
  }), /из кошелька кубышки/);

  assert.throws(() => expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: alexCash.id,
    amount_kopecks: 1000, spent_at: ctx.today,
  }), /личного кошелька этого участника/);
});

test('некорректные суммы и даты отклоняются', () => {
  assert.throws(() => income(ctx.ale.id, -100, 'cash'), /сумма/i);
  assert.throws(() => income(ctx.ale.id, 100.5, 'cash'), /сумма/i);
  assert.throws(() => incomes.createIncome(ctx.fid, {
    member_id: ctx.ale.id, received_at: '12.05.2026', amount_kopecks: 100, storage_type: 'cash',
  }), /датой/i);
  assert.throws(() => incomes.createIncome(ctx.fid, {
    member_id: ctx.ale.id, received_at: ctx.today, amount_kopecks: 1000,
    storage_type: 'cash', kept_kopecks: 400, family_kopecks: 400,
  }), /равняться сумме дохода/);
});

/* ============ Инварианты модели ============ */
test('инвариант: общая сумма = распределённые доходы − расходы − целевые использования', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 200000, family: 800000 });
  income(ctx.ale.id, 500000, 'cash', { kept: 500000, family: 0 });
  fillExamples(ctx.fid);
  const cat = references.listCategories(ctx.fid).find((c) => c.name === 'Продукты');
  expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.dar.id, wallet_id: ctx.kubCard.id,
    category_id: cat.id, amount_kopecks: 300000, spent_at: ctx.today,
  });
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.ale.id, wallet_id: ctx.findWallet('member', 'cash', ctx.ale.id).id,
    amount_kopecks: 50000, spent_at: ctx.today,
  });
  transfers.createTransfer(ctx.fid, {
    from_wallet_id: ctx.kubCard.id, to_wallet_id: ctx.findWallet('member', 'cash', ctx.sas.id).id,
    amount_kopecks: 100000, transferred_at: ctx.today,
  });
  const goal = goals.listGoals(ctx.fid)[0];
  goals.reserveOnGoal(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 200000 });
  goals.useGoalFunds(ctx.fid, { goal_id: goal.id, wallet_id: ctx.kubCard.id, amount_kopecks: 50000 });

  const db = getDb();
  const distributed = db.prepare(`SELECT COALESCE(SUM(kept_kopecks + family_kopecks), 0) AS s FROM incomes
                                  WHERE family_id = ? AND distributed_at IS NOT NULL`).get(ctx.fid).s;
  const spent = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses WHERE family_id = ?`).get(ctx.fid).s;
  const used = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
                           WHERE family_id = ? AND type = 'usage'`).get(ctx.fid).s;

  assert.equal(familyTotalMoney(ctx.fid), distributed - spent - used,
    'модель исключает двойной учёт при любых комбинациях операций');
  // переводы и резервы не входят в формулу — значит, не искажают её
  void spent;
});

test('главная сводка: цифры соответствуют данным', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 200000, family: 800000 });
  const s = summary.getSummary(ctx.fid);
  assert.equal(s.totals.all_money_kopecks, 1000000);
  assert.equal(s.totals.kubyshka_kopecks, 800000);
  assert.equal(s.totals.personal_total_kopecks, 200000);
  assert.equal(s.totals.reserved_total_kopecks, 0);
  assert.equal(s.totals.free_after_reserves_kopecks, 1000000);
  assert.ok(s.recommendation.recommended_kopecks >= 0);
  assert.ok(Array.isArray(s.recommendation.explanation) && s.recommendation.explanation.length > 0);
});

test('личные расходы не попадают в семейную аналитику', () => {
  income(ctx.sas.id, 100000, 'cash', { kept: 100000, family: 0 });
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: ctx.findWallet('member', 'cash', ctx.sas.id).id,
    amount_kopecks: 30000, spent_at: ctx.today,
  });
  const a = analytics.getAnalytics(ctx.fid, { monthKey: todayISO().slice(0, 7) });
  assert.equal(a.totals.family_expense_kopecks, 0);
  assert.equal(a.totals.personal_expense_kopecks, 30000);
});

test('топ категорий: личные расходы видны с разбивкой (аудит «Красота/Продукты»)', () => {
  // Воспроизведение аудита: «Продукты» 1 034 ₽ семейных + 766 ₽ личных = 1 800 ₽,
  // «Одежда» полностью личная (4 000 ₽) — раньше в топ не попадала вовсе.
  income(ctx.ale.id, 500000, 'cash', { kept: 0, family: 500000 });
  income(ctx.sas.id, 1000000, 'cash', { kept: 1000000, family: 0 });
  const cats = references.listCategories(ctx.fid);
  const catFood = cats.find((c) => c.name === 'Продукты');
  const catWear = cats.find((c) => c.name === 'Одежда и обувь');
  assert.ok(catFood && catWear, 'стартовые категории на месте');

  expenses.createExpense(ctx.fid, {
    scope: 'family', member_id: ctx.ale.id, wallet_id: ctx.kubCash.id, category_id: catFood.id,
    amount_kopecks: 103400, spent_at: ctx.today,
  });
  const sasCash = ctx.findWallet('member', 'cash', ctx.sas.id).id;
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: sasCash, category_id: catFood.id,
    amount_kopecks: 76600, spent_at: ctx.today,
  });
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: sasCash, category_id: catWear.id,
    amount_kopecks: 400000, spent_at: ctx.today,
  });

  const monthKey = ctx.today.slice(0, 7);
  const a = analytics.getAnalytics(ctx.fid, { monthKey });
  assert.equal(a.totals.family_expense_kopecks, 103400, 'семейные — по-прежнему только family');
  assert.equal(a.totals.personal_expense_kopecks, 476600, 'личные — отдельной суммой');

  const food = a.by_category.find((c) => c.category_id === catFood.id);
  assert.equal(food.spent_kopecks, 180000, 'Продукты: 1 034 + 766 = 1 800 ₽');
  assert.equal(food.family_kopecks, 103400);
  assert.equal(food.personal_kopecks, 76600);

  const wear = a.by_category.find((c) => c.category_id === catWear.id);
  assert.ok(wear, 'полностью личная категория показана в топе');
  assert.equal(wear.spent_kopecks, 400000);
  assert.equal(wear.family_kopecks, 0);
  // доля — от всех расходов периода (580 000 коп.), сумма долей ≈ 100 %
  assert.equal(food.pct, 31);
  assert.equal(wear.pct, 69);

  // фильтр по участнику: и через member (так шлёт интерфейс), и через memberId
  const viewer = { id: ctx.dar.id, role: 'admin' };
  const byMember = analytics.getAnalytics(ctx.fid, { monthKey, member: ctx.sas.id }, { viewer });
  const byMemberId = analytics.getAnalytics(ctx.fid, { monthKey, memberId: ctx.sas.id }, { viewer });
  assert.deepEqual(byMemberId.by_category, byMember.by_category, 'member и memberId — один фильтр');
  assert.equal(byMember.totals.family_expense_kopecks, 0, 'семейные — только автора (у Саши нет)');
  assert.equal(byMember.totals.personal_expense_kopecks, 476600, 'личные — только Саши');
  assert.equal(
    byMember.by_category.find((c) => c.category_id === catFood.id).spent_kopecks, 76600,
    'в топе участника — его личные Продукты без чужих семейных'
  );
});

/* ============ Напоминания ============ */
test('фильтр по датам: границы «с» и «по» включительно (аудит визуального косяка)', () => {
  const w = ctx.findWallet('member', 'cash', ctx.sas.id);
  income(ctx.sas.id, 100000, 'cash', { kept: 100000, family: 0 });
  const day1 = '2020-01-15';
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: w.id,
    amount_kopecks: 111, spent_at: day1,
  });
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.sas.id, wallet_id: w.id,
    amount_kopecks: 222, spent_at: ctx.today,
  });

  // «с 15.01 по 15.01» — ровно один день
  const oneDay = expenses.listExpenses(ctx.fid, { from: day1, to: day1 });
  assert.ok(oneDay.some((e) => e.amount_kopecks === 111), 'расход 15.01 попадает в границы дня «с» и «по»');
  assert.ok(!oneDay.some((e) => e.amount_kopecks === 222), 'сегодняшний расход в старый день не попадает');

  // граница «по» включительно
  const onlyToday = expenses.listExpenses(ctx.fid, { from: ctx.today, to: ctx.today });
  assert.ok(onlyToday.some((e) => e.amount_kopecks === 222), 'расход за сегодня виден при «с = по = сегодня»');
  assert.ok(!onlyToday.some((e) => e.amount_kopecks === 111), 'старый расход в сегодняшний день не попадает');

  // сквозной диапазон включает обе границы
  const range = expenses.listExpenses(ctx.fid, { from: day1, to: ctx.today });
  assert.ok(range.some((e) => e.amount_kopecks === 111) && range.some((e) => e.amount_kopecks === 222),
    'диапазон включает обе даты-границы');
});

/* ============ Напоминания ============ */
test('напоминания создаются из обязательств и гаснут при оплате', () => {
  // напоминание за2 дня до «Квартиры»
  const obs = obligations.listObligations(ctx.fid);
  const rent = obs.find((o) => o.name === 'Квартира');
  obligations.updateObligation(ctx.fid, rent.id, { remind_before_days: 2 });

  const list = reminders.listReminders(ctx.fid, {});
  const rentReminders = list.filter((r) => r.text.includes('Квартира'));
  assert.ok(rentReminders.length > 0, 'напоминание создано');
  assert.ok(rentReminders.every((r) => r.source === 'obligation'));

  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  // берём период, у которого напоминание существует (создаётся для дат не старше 31 дня)
  const period = up.find((u) => u.name === 'Квартира' && u.due_date >= addDaysISO(ctx.today, -31));
  assert.ok(period, 'найден период с напоминанием');
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  obligations.markPaid(ctx.fid, period.period_id, { amount_kopecks: 500000, wallet_id: ctx.kubCard.id });

  const after = reminders.listReminders(ctx.fid, {});
  const paidReminder = after.find((r) => r.source_period_id === period.period_id);
  assert.ok(paidReminder, 'напоминание оплаченного периода существует');
  assert.equal(paidReminder.status, 'done', 'напоминание оплаченного платежа закрыто');
  // будущие периоды той же квартплаты остаются активными
  const futureRent = after.filter((r) => r.text.includes('Квартира') && r.id !== paidReminder.id);
  assert.ok(futureRent.length > 0, 'будущие напоминания сохранены');
  assert.ok(futureRent.every((r) => r.status !== 'done'));
});

test('ручное напоминание: создание, перенос, выполнение', () => {
  const r1 = reminders.createReminder(ctx.fid, {
    date: addDaysISO(ctx.today, 1), text: 'Проверить баланс', member_id: ctx.ale.id,
  });
  assert.equal(r1.status, 'pending');
  const postponed = reminders.postponeReminder(ctx.fid, r1.id, addDaysISO(ctx.today, 3));
  assert.equal(postponed.status, 'postponed');
  assert.equal(postponed.date, addDaysISO(ctx.today, 3));
  const done = reminders.markDone(ctx.fid, r1.id);
  assert.equal(done.status, 'done');
});

/* ============ Даты обязательств ============ */
test('день платежа ограничивается последним днём месяца; 0 = последний день', () => {
  assert.equal(dueDateInMonth(2024, 2, 31), '2024-02-29');
  assert.equal(dueDateInMonth(2026, 2, 31), '2026-02-28');
  assert.equal(dueDateInMonth(2026, 4, 31), '2026-04-30');
  assert.equal(dueDateInMonth(2026, 12, 0), '2026-12-31');
  assert.equal(dueDateInMonth(2026, 5, 0), '2026-05-31');
});

test('обязательство с последним днём месяца создаёт период с корректной датой', () => {
  const up = obligations.upcoming(ctx.fid, { horizonDays: 120, lookbackDays: 400 });
  const transport = up.find((u) => u.name.toLowerCase().includes('транспортн'));
  assert.ok(transport);
  const [y, m] = transport.due_date.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  assert.equal(Number(transport.due_date.slice(8)), lastDay, 'дата — последний день месяца');
});

/* ============ Кошельки: добавление, переименование, удаление ============ */
test('кошельки: вторая карта добавляется, пустой удаляется, использованный — только архив', () => {
  // у Дарьи уже есть карта — вторая (кредитная) теперь тоже допустима
  const debit = ctx.findWallet('member', 'card', ctx.dar.id);
  assert.ok(debit, 'стартовая карта Дарьи на месте');
  const credit = wallets.createWallet(ctx.fid, {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: ctx.dar.id, storage_type: 'card',
  });
  const darCards = wallets.listWallets(ctx.fid)
    .filter((w) => w.owner_member_id === ctx.dar.id && w.storage_type === 'card');
  assert.equal(darCards.length, 2, 'две карты у одного владельца — норма');

  // одинаковое название владельца — отказ (иначе кошельки не различить)
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: ctx.dar.id, storage_type: 'cash',
  }), /уже существует/);

  // переименование
  const renamed = wallets.updateWallet(credit.id, ctx.fid, { name: 'Кредитная карта Дарьи' });
  assert.equal(renamed.name, 'Кредитная карта Дарьи');

  // пустой и неиспользованный — удаляется физически
  const del = wallets.deleteWallet(credit.id, ctx.fid);
  assert.equal(del.deleted, true);
  assert.ok(!wallets.listWallets(ctx.fid, { includeArchived: true }).some((w) => w.id === credit.id),
    'кошелька больше нет ни в списках, ни в архиве');

  // как только кошелёк участвует в операциях — удаление запрещено (история)
  income(ctx.dar.id, 100000, 'card', { kept: 100000, family: 0 });
  const used = wallets.listWallets(ctx.fid).find((x) => x.owner_member_id === ctx.dar.id && x.storage_type === 'card');
  assert.equal(used.available_kopecks, 100000, 'деньги на карте');
  // с ненулевым остатком не удалить и не архивировать — сначала убрать деньги
  assert.throws(() => wallets.deleteWallet(used.id, ctx.fid), /Нельзя удалить кошелёк/);
  assert.throws(() => wallets.archiveWallet(used.id, ctx.fid, true), /ненулевым остатком/);

  transfers.createTransfer(ctx.fid, {
    from_wallet_id: used.id, to_wallet_id: ctx.kubCash.id, amount_kopecks: 100000, transferred_at: ctx.today,
  });
  // остаток нулевой, но история есть — удаление по-прежнему запрещено
  assert.throws(() => wallets.deleteWallet(used.id, ctx.fid), /удалить его нельзя/);
  const arch = wallets.archiveWallet(used.id, ctx.fid, true);
  assert.equal(!!arch.archived, true, 'пустой использованный кошелёк архивируется — история сохраняется');
});

test('доход с явным выбором кошелька: деньги уходят на выбранную карту', () => {
  const credit = wallets.createWallet(ctx.fid, {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: ctx.dar.id, storage_type: 'card',
  });
  const debit = ctx.findWallet('member', 'card', ctx.dar.id);

  const inc = incomes.createIncome(ctx.fid, {
    member_id: ctx.dar.id, received_at: ctx.today, amount_kopecks: 300000, storage_type: 'card',
    kept_kopecks: 300000, family_kopecks: 0, kept_wallet_id: credit.id,
  });
  assert.equal(inc.kept_wallet_id, credit.id, 'выбор кошелька сохранён в доходе');
  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.id === credit.id).available_kopecks, 300000, 'на кредитной');
  assert.equal(w.find((x) => x.id === debit.id).available_kopecks, 0, 'дебетовая не тронута');

  // проводки именно на выбранный кошелёк
  const entries = getDb().prepare('SELECT wallet_id, amount_kopecks FROM ledger_entries WHERE ref_type = ? AND ref_id = ?')
    .all('income', inc.id);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].wallet_id, credit.id);

  // неверный владелец — отказ, а не молчаливая подмена
  assert.throws(() => incomes.createIncome(ctx.fid, {
    member_id: ctx.dar.id, received_at: ctx.today, amount_kopecks: 100000, storage_type: 'card',
    kept_kopecks: 100000, family_kopecks: 0, kept_wallet_id: ctx.kubCash.id,
  }), /не принадлежит получателю/);
  assert.throws(() => incomes.createIncome(ctx.fid, {
    member_id: ctx.dar.id, received_at: ctx.today, amount_kopecks: 100000, storage_type: 'card',
    kept_kopecks: 0, family_kopecks: 100000, family_wallet_id: debit.id,
  }), /не кубышка/);
});

test('начальный остаток: кошелёк заводится с деньгами и удаляется, пока не тронут', () => {
  const before = familyTotalMoney(ctx.fid);
  const credit = wallets.createWallet(ctx.fid, {
    name: 'Дарья, кредитная карта', owner_type: 'member', owner_member_id: ctx.dar.id,
    storage_type: 'card', opening_kopecks: 13000000,
  });
  const w = wallets.listWallets(ctx.fid).find((x) => x.id === credit.id);
  assert.equal(w.available_kopecks, 13000000, '130 000,00 ₽ сразу на кошельке');
  assert.equal(w.total_kopecks, 13000000);
  assert.equal(w.has_operations, false, 'начальный остаток — не операция кошелька');
  assert.equal(familyTotalMoney(ctx.fid), before + 13000000, 'деньги вошли в общий итог семьи');

  // проводка одна, без источника операции (ref_id NULL) и с пояснением
  const entries = getDb().prepare('SELECT * FROM ledger_entries WHERE wallet_id = ?').all(credit.id);
  assert.equal(entries.length, 1, 'ровно одна проводка');
  assert.equal(entries[0].op_type, 'adjustment');
  assert.equal(entries[0].ref_id, null);
  assert.equal(entries[0].amount_kopecks, 13000000);

  // пустое поле — кошелёк рождается пустым, проводки нет
  const empty = wallets.createWallet(ctx.fid, {
    name: 'Саша, наличные дома', owner_type: 'member', owner_member_id: ctx.sas.id, storage_type: 'cash',
  });
  assert.equal(wallets.listWallets(ctx.fid).find((x) => x.id === empty.id).available_kopecks, 0);
  assert.equal(familyTotalMoney(ctx.fid), before + 13000000, 'пустой кошелёк денег не добавил');

  // некорректная сумма — отказ до создания кошелька
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'Плохой', owner_type: 'family', storage_type: 'cash', opening_kopecks: -100,
  }), /остаток на кошельке/);
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'Плохой2', owner_type: 'family', storage_type: 'cash', opening_kopecks: 12.5,
  }), /остаток на кошельке/);
  assert.ok(!wallets.listWallets(ctx.fid, { includeArchived: true }).some((x) => x.name === 'Плохой'),
    'кошелёк с ошибочной суммой не создался');

  // удалить можно: операций нет, остаток исчезает вместе с кошельком
  const del = wallets.deleteWallet(credit.id, ctx.fid);
  assert.equal(del.deleted, true);
  assert.equal(familyTotalMoney(ctx.fid), before, 'общая сумма вернулась к исходной');
  assert.ok(!wallets.listWallets(ctx.fid, { includeArchived: true }).some((x) => x.id === credit.id));

  // а после реальной операции — правило прежнее: сначала убрать деньги,
  // а опустошённый с историей — только в архив
  income(ctx.dar.id, 50000, 'card', { kept: 50000, family: 0 });
  const used = wallets.listWallets(ctx.fid).find((x) => x.owner_member_id === ctx.dar.id && x.storage_type === 'card');
  assert.throws(() => wallets.deleteWallet(used.id, ctx.fid), /Нельзя удалить кошелёк/, 'на кошельке деньги');
  transfers.createTransfer(ctx.fid, {
    from_wallet_id: used.id, to_wallet_id: ctx.kubCash.id, amount_kopecks: 50000, transferred_at: ctx.today,
  });
  assert.throws(() => wallets.deleteWallet(used.id, ctx.fid), /удалить его нельзя/, 'пустой, но с историей — только архив');
});

/* ============ Оплата обязательств с выбором кошелька ============ */
test('Е5: оплата с личного кошелька — личный расход владельца, кубышка не тронута', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 600000, family: 400000 });
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const rent = up.find((u) => u.name === 'Квартира');
  assert.ok(rent, 'платёж показан');
  const darCard = ctx.findWallet('member', 'card', ctx.dar.id);
  const kubyshkaBefore = wallets.listWallets(ctx.fid).find((x) => x.owner_type === 'family' && x.storage_type === 'card').available_kopecks;
  const totalBefore = familyTotalMoney(ctx.fid);

  const res = obligations.markPaid(ctx.fid, rent.period_id, { amount_kopecks: 500000, wallet_id: darCard.id });
  assert.equal(res.already_paid, false);
  const exp = expenses.listExpenses(ctx.fid).find((e) => e.id === res.expense_id);
  assert.equal(exp.scope, 'personal', 'с личного кошелька — личный расход');
  assert.equal(exp.member_id, ctx.dar.id, 'владелец кошелька — плательщик');
  assert.equal(exp.wallet_id, darCard.id, 'списано с выбранного кошелька');

  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.id === darCard.id).available_kopecks, 100000, 'карта Дарьи −5 000 ₽');
  assert.equal(w.find((x) => x.id === ctx.kubCard.id).available_kopecks, kubyshkaBefore, 'кубышка не изменилась');
  assert.equal(familyTotalMoney(ctx.fid), totalBefore - 500000, 'общая сумма уменьшилась ровно на расход');

  // доля обязательных платежей считается от ВСЕХ расходов периода,
  // иначе оплата с личного кошелька «терялась» бы в знаменателе
  const a = analytics.getAnalytics(ctx.fid, { monthKey: ctx.today.slice(0, 7) });
  assert.equal(a.totals.obligations_paid_kopecks, 500000);
  assert.equal(a.totals.obligations_share_pct, 100, 'оплата с личного кошелька — в доле обязательных');

  // отмена оплаты возвращает деньги на тот же кошелёк
  obligations.undoPayment(ctx.fid, rent.period_id);
  const w2 = wallets.listWallets(ctx.fid);
  assert.equal(w2.find((x) => x.id === darCard.id).available_kopecks, 600000, 'деньги вернулись на карту Дарьи');
  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'после отмены — как до оплаты');
});

test('Е6: перевод обязательства — явный кошелёк получателя (вторая карта Саши)', () => {
  income(ctx.dar.id, 1000000, 'cash', { kept: 0, family: 1000000 });
  const credit = wallets.createWallet(ctx.fid, {
    name: 'Саша, кредитная', owner_type: 'member', owner_member_id: ctx.sas.id, storage_type: 'card',
  });
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const transport = up.find((u) => u.name.toLowerCase().includes('транспортн'));
  assert.ok(transport && transport.pay_kind === 'transfer');

  obligations.markPaid(ctx.fid, transport.period_id, {
    amount_kopecks: 100000, wallet_id: ctx.kubCash.id, to_wallet_id: credit.id,
  });
  const t = getDb().prepare('SELECT * FROM transfers WHERE obligation_period_id = ?').get(transport.period_id);
  assert.ok(t, 'создан перевод');
  assert.equal(t.to_wallet_id, credit.id, 'деньги ушли на явно выбранный кошелёк');
  const w = wallets.listWallets(ctx.fid);
  assert.equal(w.find((x) => x.id === credit.id).available_kopecks, 100000, 'кредитная карта Саши пополнилась');
  assert.equal(w.find((x) => x.id === ctx.kubCash.id).available_kopecks, 900000, 'источник — кубышка');

  // чужой кошелёк получить нельзя: ответственный — Саша, а выбрана карта Дарьи
  obligations.createObligation(ctx.fid, {
    name: 'Тест: перевод', planned_amount_kopecks: 10000, period_type: 'monthly', due_day: 5,
    action: 'pay', pay_kind: 'transfer', transfer_storage: 'card', responsible_member_id: ctx.sas.id,
  });
  const up2 = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const p2 = up2.find((u) => u.name === 'Тест: перевод');
  assert.ok(p2, 'второй период-перевод создан');
  assert.throws(() => obligations.markPaid(ctx.fid, p2.period_id, {
    amount_kopecks: 10000, to_wallet_id: ctx.findWallet('member', 'card', ctx.dar.id).id,
  }), /не личный кошелёк ответственного/);
});

/* ============ Кредитная карта: лимит и учёт в общем бюджете ============ */
test('КК: лимит — доступно = остаток, потрачено = лимит − остаток; остаток вне бюджета', () => {
  const totalBefore = familyTotalMoney(ctx.fid);
  const sumBefore = summary.getSummary(ctx.fid);

  const credit = wallets.createWallet(ctx.fid, {
    name: 'КК Сбер', owner_type: 'member', owner_member_id: ctx.dar.id, storage_type: 'card',
    credit_limit_kopecks: 13000000, include_in_budget: false,
  });
  // карта открыта сразу на весь лимит: «сумма на кошельке» не указана
  assert.equal(credit.available_kopecks, 13000000, 'доступно = лимит');
  assert.equal(credit.credit_limit_kopecks, 13000000);
  assert.equal(credit.credit_limit_spent_kopecks, 0, 'потрачено 0');
  assert.equal(credit.include_in_budget, false, 'флаг сохранён и отдан API');
  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'остаток чужих денег не в «Всего»');

  // траты с карты считаются как обычно: и в остатке, и в аналитике
  fillExamples(ctx.fid);
  const cat = references.listCategories(ctx.fid).find((c) => c.name === 'Продукты');
  expenses.createExpense(ctx.fid, {
    scope: 'personal', member_id: ctx.dar.id, wallet_id: credit.id,
    category_id: cat.id, amount_kopecks: 300000, spent_at: ctx.today,
  });
  const w = wallets.listWallets(ctx.fid).find((x) => x.id === credit.id);
  assert.equal(w.available_kopecks, 12700000, 'доступно к трате уменьшилось');
  assert.equal(w.credit_limit_spent_kopecks, 300000, 'потрачено 3 000 ₽ из лимита 130 000 ₽');
  const a = analytics.getAnalytics(ctx.fid, { monthKey: ctx.today.slice(0, 7) });
  assert.equal(a.totals.personal_expense_kopecks, 300000, 'трата с карты попала в аналитику');
  assert.equal(familyTotalMoney(ctx.fid), totalBefore, 'и остаток карты по-прежнему вне «Всего»');

  // сводка: кошелёк виден в списке, но в итоги не входит
  const s = summary.getSummary(ctx.fid);
  assert.ok(s.wallets.some((x) => x.id === credit.id), 'карта видна в списке кошельков');
  assert.equal(s.totals.all_money_kopecks, sumBefore.totals.all_money_kopecks, '«Всего» без остатка карты');
  assert.equal(s.totals.personal_total_kopecks, sumBefore.totals.personal_total_kopecks, 'личные — без карты');
  assert.equal(s.free_balance.total_kopecks, s.totals.all_money_kopecks, 'свободный остаток считается от того же «Всего»');

  // вернули в бюджет — остаток появился в итоге ровно на свою величину
  const upd = wallets.updateWallet(credit.id, ctx.fid, { include_in_budget: true });
  assert.equal(upd.include_in_budget, true);
  assert.equal(familyTotalMoney(ctx.fid), totalBefore + 12700000, '130 000 − 3 000 = 127 000 ₽ в итоге');

  // валидация: лимит и флаг
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'КК с отрицательным лимитом', owner_type: 'family', storage_type: 'card',
    credit_limit_kopecks: -100,
  }), /лимит карты/);
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'КК с дробным лимитом', owner_type: 'family', storage_type: 'card',
    credit_limit_kopecks: 12.5,
  }), /лимит карты/);
  assert.throws(() => wallets.createWallet(ctx.fid, {
    name: 'КК с мусором в флаге', owner_type: 'family', storage_type: 'card',
    include_in_budget: 'yes',
  }), /да\/нет/);
  assert.throws(() => wallets.updateWallet(credit.id, ctx.fid, {}), /Нечего менять/);
  assert.throws(() => wallets.updateWallet(credit.id, ctx.fid, { credit_limit_kopecks: -1 }), /лимит карты/);
});

test('КК: лимит по умолчанию не задан, кошелёк по умолчанию в бюджете; пустой лимит снимается', () => {
  const plain = wallets.createWallet(ctx.fid, {
    name: 'Саша, наличные на работе', owner_type: 'member', owner_member_id: ctx.sas.id, storage_type: 'cash',
  });
  assert.equal(plain.include_in_budget, true, 'по умолчанию остаток в бюджете');
  assert.equal(plain.credit_limit_kopecks, null, 'лимита нет — не кредитная карта');
  assert.equal(plain.credit_limit_spent_kopecks, null);

  // лимит задали, потом сняли пустым полем
  const upd = wallets.updateWallet(plain.id, ctx.fid, { credit_limit_kopecks: 500000 });
  assert.equal(upd.credit_limit_kopecks, 500000);
  const cleared = wallets.updateWallet(plain.id, ctx.fid, { credit_limit_kopecks: null });
  assert.equal(cleared.credit_limit_kopecks, null, 'лимит снят');
});

test('Е7: период, оплаченный заранее, сразу виден в истории (аудит «оплата исчезла»)', () => {
  income(ctx.dar.id, 1000000, 'card', { kept: 0, family: 1000000 });
  const up = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  const future = up.find((u) => u.action === 'pay' && u.due_date > ctx.today);
  assert.ok(future, 'есть период со сроком позже сегодня');

  obligations.markPaid(ctx.fid, future.period_id, { amount_kopecks: 100000, wallet_id: ctx.kubCard.id });

  const after = obligations.upcoming(ctx.fid, { horizonDays: 60, lookbackDays: 400 });
  assert.ok(!after.some((u) => u.period_id === future.period_id), 'из «ожидает» убран');
  const hist = obligations.history(ctx.fid, {});
  const row = hist.find((h) => h.period_id === future.period_id);
  assert.ok(row, 'оплаченный заранее период не пропал: он сразу в истории');
  assert.equal(row.status, 'paid');
});
