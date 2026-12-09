'use strict';
/**
 * Главная финансовая сводка (ТЗ п.17) + расчёт свободных средств (ТЗ п.10).
 * Все цифры — из фактических операций в леджере и связанных таблиц.
 */
const { getDb } = require('../db');
const { formatRub } = require('../money');
const { todayISO, monthRange, daysBetweenISO, daysInMonth, addDaysISO } = require('../dateutil');
const { walletSummary } = require('./wallets');
const { familyTotalMoney, walletBalances } = require('./ledger');
const { listGoals } = require('./goals');
const { upcoming } = require('./obligations');
const { activeReminders, listReminders } = require('./reminders');
const { getSettings } = require('./setup');
const { listIncomes } = require('./incomes');
const { listExpenses } = require('./expenses');
const { listTransfers } = require('./transfers');
const { monthlyTotal: planMonthlyTotal } = require('./plan');

/** Общая сумма зарезервированных на цели денег (по всем кошелькам) */
function reservedTotal(familyId) {
  // Резервы кошельков вне бюджета не вычитаются из итога: их остаток и так
  // не входит во «Всего», двойного вычитания не должно быть.
  const row = getDb().prepare(`SELECT COALESCE(SUM(e.amount_kopecks), 0) AS s
                               FROM ledger_entries e
                               LEFT JOIN wallets w ON w.id = e.wallet_id
                               WHERE e.family_id = ? AND e.bucket = 'reserved'
                                 AND COALESCE(w.include_in_budget, 1) = 1`).get(familyId);
  return row.s;
}

/** Последние операции разных типов, отсортированные по убыванию даты (для viewer — только видимые ему) */
function recentOperations(familyId, limit = 15, { viewer = null } = {}) {
  const incomes = listIncomes(familyId, { viewer }).map((r) => ({
    kind: 'income',
    id: r.id,
    date: r.received_at,
    amount_kopecks: r.amount_kopecks,
    title: `Доход: ${r.member_name}${r.source_name ? ` — ${r.source_name}` : ''}`,
    subtitle: r.status === 'undistributed' ? 'Не распределено' : `Себе ${r.kept_kopecks} / кубышка ${r.family_kopecks}`,
    ref_status: r.status,
  }));
  const expenses = listExpenses(familyId, { viewer }).map((r) => ({
    kind: 'expense',
    id: r.id,
    date: r.spent_at,
    amount_kopecks: -r.amount_kopecks,
    title: `${r.scope_label} расход${r.category_name ? `: ${r.category_name}` : ''}`,
    subtitle: [r.purpose, r.member_name].filter(Boolean).join(' · '),
    ref_status: 'posted',
  }));
  const transfers = listTransfers(familyId, { viewer }).map((r) => ({
    kind: 'transfer',
    id: r.id,
    date: r.transferred_at,
    amount_kopecks: 0,
    title: `Перевод: ${r.from_wallet_name} → ${r.to_wallet_name}`,
    subtitle: 'Перемещение (не доход и не расход)',
    ref_status: 'posted',
  }));
  const goals = getDb().prepare(`SELECT gt.*, g.name AS goal_name, w.name AS wallet_name
                                  FROM goal_transactions gt
                                  JOIN goals g ON g.id = gt.goal_id
                                  JOIN wallets w ON w.id = gt.wallet_id
                                  WHERE gt.family_id = ?`).all(familyId)
    .map((r) => {
      const sign = r.type === 'reserve' ? -r.amount_kopecks : r.type === 'return' ? r.amount_kopecks : -r.amount_kopecks;
      const label = r.type === 'reserve' ? 'Резерв на цель' : r.type === 'return' ? 'Возврат из резерва' : 'Целевое использование';
      return {
        kind: 'goal',
        id: r.id,
        date: String(r.created_at).slice(0, 10),
        amount_kopecks: sign,
        title: `${label}: ${r.goal_name}`,
        subtitle: r.wallet_name,
        ref_status: 'posted',
      };
    });
  return [...incomes, ...expenses, ...transfers, ...goals]
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.id - a.id))
    .slice(0, limit);
}

function monthFacts(familyId, monthKey, { viewer = null } = {}) {
  const db = getDb();
  const { from, to } = monthRange(monthKey);
  const personalScope = viewer && viewer.role !== 'admin' ? `AND member_id = ${Number(viewer.id)}` : '';
  const inc = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                          WHERE family_id = ? AND distributed_at IS NOT NULL AND received_at BETWEEN ? AND ? ${personalScope}`)
    .get(familyId, from, to).s;
  const incUndist = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                                WHERE family_id = ? AND distributed_at IS NULL AND received_at BETWEEN ? AND ? ${personalScope}`)
    .get(familyId, from, to).s;
  const famExp = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
                             WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ?`)
    .get(familyId, from, to).s;
  const perExp = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
                             WHERE family_id = ? AND scope = 'personal' AND spent_at BETWEEN ? AND ? ${personalScope}`)
    .get(familyId, from, to).s;
  const reserved = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
                               WHERE family_id = ? AND type = 'reserve' AND substr(created_at, 1, 10) BETWEEN ? AND ?`)
    .get(familyId, from, to).s;
  const returned = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
                               WHERE family_id = ? AND type = 'return' AND substr(created_at, 1, 10) BETWEEN ? AND ?`)
    .get(familyId, from, to).s;
  return {
    month: monthKey,
    income_kopecks: inc,
    undistributed_income_kopecks: incUndist,
    family_expense_kopecks: famExp,
    personal_expense_kopecks: perExp,
    reserved_kopecks: reserved,
    returned_kopecks: returned,
    net_savings_kopecks: reserved - returned,
  };
}

/**
 * Расчёт свободных средств и рекомендации (ТЗ п.10).
 * Объяснимый, без автоматических действий и без фиксированных «10%».
 */
function calculateRecommendation(familyId, { viewer = null } = {}) {
  const db = getDb();
  const settings = getSettings(familyId);
  const today = todayISO();
  const horizonDays = settings.horizon_days;
  const ws = walletSummary(familyId, { viewer });
  const kubyshkaFree = ws.kubyshka.available;
  const reserved = reservedTotal(familyId);

  // Обязательства до горизонта (включая просроченные): оба вида уменьшают кубышку.
  const pending = upcoming(familyId, { horizonDays, lookbackDays: 3660 });
  let obligationsDue = 0;
  const obligationsUnknown = [];
  const checkTasks = [];
  let overdueCount = 0;
  for (const p of pending) {
    if (p.is_overdue) overdueCount += 1;
    if (p.action === 'check') {
      checkTasks.push({ name: p.name, due_date: p.due_date });
      continue;
    }
    if (p.planned_amount_kopecks === null || p.planned_amount_kopecks === undefined) {
      obligationsUnknown.push({ name: p.name, due_date: p.due_date });
    } else {
      obligationsDue += p.planned_amount_kopecks;
    }
  }

  // Темп семейных расходов за 30 дней и оценка до конца месяца
  const from30 = addDaysISO(today, -30);
  const famExp30 = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
                               WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ?`)
    .get(familyId, from30, today).s;
  const dayOfMonth = Number(today.slice(8, 10));
  const dim = daysInMonth(Number(today.slice(0, 4)), Number(today.slice(5, 7)));
  const daysLeft = dim - dayOfMonth;
  const dailyPace = Math.round(famExp30 / 30);
  const paceReserve = Math.round(dailyPace * daysLeft);

  // Доходы за 60 дней (только распределённые — они уже в кошельках)
  const from60 = addDaysISO(today, -60);
  const incRow = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                             WHERE family_id = ? AND distributed_at IS NOT NULL AND received_at BETWEEN ? AND ?`)
    .get(familyId, from60, today);

  // Достаточность данных
  const earliest = db.prepare(`SELECT MIN(d) AS d FROM (
      SELECT MIN(received_at) AS d FROM incomes WHERE family_id = ?
      UNION ALL SELECT MIN(spent_at) FROM expenses WHERE family_id = ?
      UNION ALL SELECT MIN(transferred_at) FROM transfers WHERE family_id = ?
    )`).get(familyId, familyId, familyId).d;
  const dataDays = earliest ? Math.max(0, daysBetweenISO(String(earliest).slice(0, 10), today)) : 0;
  const confident = dataDays >= 45 && incRow.c > 0;

  // Регулярные траты из «Плана на месяц» и темп расходов описывают одни и те же
  // будущие траты (продукты, проезд): вычитаем максимум из двух, чтобы не
  // посчитать их дважды (доработка 5а).
  const planMonthly = planMonthlyTotal(familyId);
  const planReserve = Math.max(paceReserve, planMonthly);

  let recommended = kubyshkaFree - obligationsDue - planReserve;
  const deficit = recommended < 0;
  if (recommended < 0) recommended = 0;

  const explanation = [
    `Свободно в кубышке: ${formatRub(kubyshkaFree)} (без учёта зарезервированного на цели).`,
    `Обязательные платежи за ближайшие ${horizonDays} дн.: ${formatRub(obligationsDue)}${overdueCount ? ` (включая ${overdueCount} просроченных)` : ''}.`,
    `Темп семейных расходов за 30 дней: ${formatRub(famExp30)}, до конца месяца осталось ${daysLeft} дн. → резерв темпа ${formatRub(paceReserve)}; план на месяц ${formatRub(planMonthly)} → в расчёт берётся максимум из двух: ${formatRub(planReserve)} (иначе одни и те же траты учлись бы дважды).`,
    `Уже зарезервировано на цели: ${formatRub(reserved)} (не входит в свободный остаток).`,
    deficit
      ? 'Расчёт даёт отрицательное значение: свободных средств для отложения сейчас нет.'
      : `Рекомендуется отложить до ${horizonDays} дн. не более ${formatRub(recommended)}`,
  ];
  if (obligationsUnknown.length > 0) {
    explanation.push(`У ${obligationsUnknown.length} платежей не указана сумма — они не учтены в расчёте: ${obligationsUnknown.map((o) => o.name).join(', ')}.`);
  }
  if (!confident) {
    explanation.push(`Данных пока ${dataDays} дн. (расчёт уверенный — от 45 дней и при наличии доходов). Расчёт ориентировочный, не точный прогноз.`);
  }

  return {
    horizon_days: horizonDays,
    kubyshka_free_kopecks: kubyshkaFree,
    reserved_total_kopecks: reserved,
    obligations_due_kopecks: obligationsDue,
    obligations_unknown: obligationsUnknown,
    check_tasks: checkTasks,
    pace_reserve_kopecks: paceReserve,
    plan_monthly_kopecks: planMonthly,
    plan_reserve_kopecks: planReserve,
    family_expense_30d_kopecks: famExp30,
    income_60d_kopecks: incRow.s,
    recommended_kopecks: recommended,
    is_deficit: deficit,
    confidence: confident ? 'normal' : 'low',
    data_days: dataDays,
    explanation,
    note: 'Рекомендация — предложение. Деньги переводятся только после вашего подтверждения.',
  };
}

function getSummary(familyId, { viewer = null } = {}) {
  const settings = getSettings(familyId);
  const today = todayISO();
  const monthKey = today.slice(0, 7);
  const ws = walletSummary(familyId, { viewer });
  const isAdmin = !viewer || viewer.role === 'admin';
  const visibleTotal = ws.kubyshka.total + ws.personal_total;
  const totalMoney = isAdmin ? familyTotalMoney(familyId) : visibleTotal;
  const reserved = reservedTotal(familyId);
  const db = getDb();
  const personalScope = viewer && viewer.role !== 'admin' ? `AND member_id = ${Number(viewer.id)}` : '';
  const undist = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                             WHERE family_id = ? AND distributed_at IS NULL ${personalScope}`).get(familyId);
  const obligations = upcoming(familyId, { horizonDays: settings.horizon_days, lookbackDays: 62 });
  const goals = listGoals(familyId);
  const recommendation = calculateRecommendation(familyId, { viewer });

  // Свободный остаток и предупреждение (ТЗ п.18): общая сумма − резервы − ближайшие
  // обязательства − план на месяц (регулярные траты раздела «План на месяц» —
  // деньги, которые понадобятся в этом месяце по прогнозу).
  // Порог настраивает администратор; автоматических действий нет — только объяснение.
  const obligationsDue = obligations.reduce((s, p) => s + (p.planned_amount_kopecks || 0), 0);
  const planMonthly = planMonthlyTotal(familyId);
  const freeBalance = totalMoney - reserved - obligationsDue - planMonthly;
  const threshold = settings.free_balance_threshold_kopecks;
  const warnings = [];
  if (threshold > 0 && freeBalance < threshold) {
    warnings.push({
      type: 'free_balance',
      title: 'Свободный остаток ниже порога',
      text: `Свободно ${formatRub(freeBalance)} = все деньги ${formatRub(totalMoney)} − резервы на цели ${formatRub(reserved)} − ближайшие обязательства ${formatRub(obligationsDue)} − план на месяц ${formatRub(planMonthly)}; порог предупреждения ${formatRub(threshold)}. Это не запрет действий — просто проверьте, хватит ли средств на планы. Порог настраивается администратором в настройках.`,
      free_balance_kopecks: freeBalance,
      threshold_kopecks: threshold,
    });
  }
  if (freeBalance < 0) {
    // План (или обязательства сверх плана) не покрывается деньгами — показываем всегда,
    // даже если порог не задан: это ориентир, а не запрет.
    const notCovered = planMonthly > 0 ? 'План на месяц не покрывается остатком'
      : 'Обязательства не покрываются остатком';
    warnings.push({
      type: 'plan_not_covered',
      title: notCovered,
      text: `Всего ${formatRub(totalMoney)} − резервы ${formatRub(reserved)} − ближайшие обязательства ${formatRub(obligationsDue)} − план на месяц ${formatRub(planMonthly)} = ${formatRub(freeBalance)}. Деньгам не хватает ${formatRub(-freeBalance)} — пересмотрите пункты плана, сдвиньте часть трат или пополните кубышку. Это не запрет действий, просто ориентир.`,
      deficit_kopecks: -freeBalance,
    });
  }

  return {
    today,
    month: monthKey,
    family: require('./setup').getFamily(familyId),
    totals: {
      all_money_kopecks: totalMoney,
      kubyshka_kopecks: ws.kubyshka.total,
      kubyshka_available_kopecks: ws.kubyshka.available,
      kubyshka_reserved_kopecks: ws.kubyshka.reserved,
      personal_total_kopecks: ws.personal_total,
      reserved_total_kopecks: reserved,
      free_after_reserves_kopecks: totalMoney - reserved,
      undistributed_income_kopecks: undist.s,
      undistributed_income_count: undist.c,
    },
    wallets: ws.wallets,
    personal_by_member: ws.personal_by_member,
    free_balance: {
      total_kopecks: totalMoney,
      reserved_kopecks: reserved,
      obligations_kopecks: obligationsDue,
      plan_monthly_kopecks: planMonthly,
      free_kopecks: freeBalance,
      threshold_kopecks: threshold,
      below_threshold: threshold > 0 && freeBalance < threshold,
    },
    warnings,
    month_facts: monthFacts(familyId, monthKey, { viewer }),
    upcoming_obligations: obligations.slice(0, 10),
    goals,
    recent_operations: recentOperations(familyId, 15, { viewer }),
    reminders: activeReminders(familyId, 14, { viewer }),
    recommendation,
    empty_state: totalMoney === 0 && undist.c === 0,
  };
}

module.exports = { getSummary, calculateRecommendation, monthFacts, recentOperations, reservedTotal };
