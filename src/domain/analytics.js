'use strict';
/**
 * Аналитика и обучение на фактических данных (ТЗ п.11)
 * и финансовые подсказки на основе правил и статистики (ТЗ п.12).
 * Без AI и случайных советов: каждая подсказка содержит цифры и объяснение.
 */
const { getDb } = require('../db');
const { todayISO, monthRange, prevMonthKey, monthKeysBack, daysBetweenISO, addDaysISO } = require('../dateutil');
const { listGuides } = require('./budgets');
const { walletSummary } = require('./wallets');
const { calculateRecommendation, reservedTotal } = require('./summary');
const { monthlyTotal: planMonthlyTotal } = require('./plan');

function dateRangeOrDefault({ from, to, monthKey }) {
  if (monthKey) return monthRange(monthKey);
  if (from && to) return { from, to };
  const today = todayISO();
  return monthRange(today.slice(0, 7));
}

function prevRange(range) {
  // предыдущий период той же длины, непосредственно перед range.from
  const len = daysBetweenISO(range.from, range.to) + 1;
  const prevTo = addDaysISO(range.from, -1);
  const prevFrom = addDaysISO(prevTo, -(len - 1));
  return { from: prevFrom, to: prevTo };
}

function sumBy(sql, ...params) {
  return getDb().prepare(sql).get(...params).s;
}

function getAnalytics(familyId, query = {}, { viewer = null } = {}) {
  const db = getDb();
  const isAdmin = !viewer || viewer.role === 'admin';
  const range = dateRangeOrDefault(query);
  const prev = prevRange(range);
  // фильтр по участнику: API принимает и memberId, и member (так шлёт интерфейс)
  const rawMember = query.memberId !== undefined && query.memberId !== '' ? query.memberId : query.member;
  let memberId = rawMember ? Number(rawMember) : null;
  if (memberId !== null && !Number.isFinite(memberId)) memberId = null;
  // Разграничение (ТЗ п.8): обычный участник аналитику строит только по себе
  if (!isAdmin && memberId && memberId !== Number(viewer.id)) memberId = null;
  const personalMember = memberId || (!isAdmin ? Number(viewer.id) : null);
  const personalFilter = personalMember ? 'AND member_id = ?' : '';
  const personalParam = personalMember ? [personalMember] : [];
  // явный фильтр по автору — только для администратора
  const memberFilter = memberId && isAdmin ? 'AND member_id = ?' : '';
  const memberParam = memberId && isAdmin ? [memberId] : [];
  // Оба scope видимых расходов в одном фильтре: семейные (по автору записи)
  // и личные (только свои — для участника, все — для администратора).
  const scopeOr = `((scope = 'family'${memberFilter}) OR (scope = 'personal'${personalFilter}))`;
  const scopeParams = [...memberParam, ...personalParam];

  const incomeDistributed = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
     WHERE family_id = ? AND distributed_at IS NOT NULL AND received_at BETWEEN ? AND ? ${personalFilter}`,
    familyId, range.from, range.to, ...personalParam
  );
  const incomeUndistributed = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
     WHERE family_id = ? AND distributed_at IS NULL AND received_at BETWEEN ? AND ? ${personalFilter}`,
    familyId, range.from, range.to, ...personalParam
  );
  const familyExpense = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
     WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ? ${memberFilter}`,
    familyId, range.from, range.to, ...memberParam
  );
  const personalExpense = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
     WHERE family_id = ? AND scope = 'personal' AND spent_at BETWEEN ? AND ? ${personalFilter}`,
    familyId, range.from, range.to, ...personalParam
  );
  const prevFamilyExpense = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
     WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ? ${memberFilter}`,
    familyId, prev.from, prev.to, ...memberParam
  );

  // Расходы по категориям: семейные + личные (с разбивкой), сравнение с ориентиром.
  // Личные расходы показываем отдельной колонкой — иначе «Топ категорий»
  // не видит часть трат (аудит: «Красота» и часть «Продуктов» — личные).
  const catRows = db.prepare(`SELECT COALESCE(e.category_id, 0) AS cid,
                                     COALESCE(c.name, 'Без категории') AS name,
                                     SUM(CASE WHEN e.scope = 'family' THEN e.amount_kopecks ELSE 0 END) AS fam,
                                     SUM(CASE WHEN e.scope = 'personal' THEN e.amount_kopecks ELSE 0 END) AS per,
                                     SUM(e.amount_kopecks) AS s, COUNT(*) AS cnt
                              FROM expenses e LEFT JOIN categories c ON c.id = e.category_id
                              WHERE e.family_id = ? AND e.spent_at BETWEEN ? AND ? AND ${scopeOr}
                              GROUP BY cid ORDER BY s DESC`).all(familyId, range.from, range.to, ...scopeParams);
  const guides = listGuides(familyId);
  const guideByCat = new Map(guides.map((g) => [g.category_id, g]));
  const totalSpent = familyExpense + personalExpense;
  const byCategory = catRows.map((r) => {
    const g = r.cid ? guideByCat.get(r.cid) : null;
    const guide = g && g.enabled ? g.monthly_amount_kopecks : null;
    return {
      category_id: r.cid || null,
      name: r.name,
      spent_kopecks: r.s,
      family_kopecks: r.fam,
      personal_kopecks: r.per,
      operations: r.cnt,
      guide_kopecks: guide,
      rest_kopecks: guide !== null ? guide - r.s : null,
      over_guide: guide !== null && r.s > guide,
      pct: totalSpent > 0 ? Math.round((r.s / totalSpent) * 1000) / 10 : null,
    };
  });

  // Ориентиры без факта в этом периоде
  const catIds = new Set(catRows.map((r) => r.cid));
  for (const g of guides) {
    if (!catIds.has(g.category_id)) {
      byCategory.push({
        category_id: g.category_id,
        name: g.category_name,
        spent_kopecks: 0,
        family_kopecks: 0,
        personal_kopecks: 0,
        operations: 0,
        guide_kopecks: g.enabled ? g.monthly_amount_kopecks : null,
        rest_kopecks: g.enabled ? g.monthly_amount_kopecks : null,
        over_guide: false,
        pct: null,
      });
    }
  }
  byCategory.sort((a, b) => b.spent_kopecks - a.spent_kopecks);

  // Динамика по месяцам (6 месяцев, ending — текущий месяц диапазона)
  const endMonth = range.to.slice(0, 7);
  const months = monthKeysBack(endMonth, 6).map((m) => {
    const r = monthRange(m);
    return {
      month: m,
      income_kopecks: sumBy(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                             WHERE family_id = ? AND distributed_at IS NOT NULL AND received_at BETWEEN ? AND ? ${personalFilter}`,
        familyId, r.from, r.to, ...personalParam),
      family_expense_kopecks: sumBy(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
                                     WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ?`, familyId, r.from, r.to),
    };
  });

  // Обязательные платежи и их доля (оплачено в периоде)
  const obligationsPaid = sumBy(
    `SELECT COALESCE(SUM(paid_amount_kopecks), 0) AS s FROM obligation_periods
     WHERE family_id = ? AND status = 'paid' AND paid_at IS NOT NULL AND substr(paid_at, 1, 10) BETWEEN ? AND ?`,
    familyId, range.from, range.to
  );
  const obligationsPaidCount = db.prepare(
    `SELECT COUNT(*) AS c FROM obligation_periods
     WHERE family_id = ? AND status = 'paid' AND paid_at IS NOT NULL AND substr(paid_at, 1, 10) BETWEEN ? AND ?`
  ).get(familyId, range.from, range.to).c;

  // Накопления в периоде
  const reservedIn = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
     WHERE family_id = ? AND type = 'reserve' AND substr(created_at, 1, 10) BETWEEN ? AND ?`,
    familyId, range.from, range.to
  );
  const returnedIn = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
     WHERE family_id = ? AND type = 'return' AND substr(created_at, 1, 10) BETWEEN ? AND ?`,
    familyId, range.from, range.to
  );
  const usedIn = sumBy(
    `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
     WHERE family_id = ? AND type = 'usage' AND substr(created_at, 1, 10) BETWEEN ? AND ?`,
    familyId, range.from, range.to
  );

  // Формат сумм нужен и в прогнозе, и в предупреждениях
  const { formatRub } = require('../money');
  const settings = require('./setup').getSettings(familyId);

  // Прогноз до конца месяца (только если диапазон — текущий месяц)
  const today = todayISO();
  const isCurrentMonth = range.from <= today && range.to >= today && range.to.slice(0, 7) === today.slice(0, 7);
  let forecast = null;
  if (isCurrentMonth) {
    const day = Number(today.slice(8, 10));
    const dim = Number(range.to.slice(8, 10));
    const projected = day > 0 ? Math.round((familyExpense / day) * dim) : 0;
    forecast = {
      as_of_day: day,
      days_in_month: dim,
      projected_family_expense_kopecks: projected,
      delta_vs_prev_month_kopecks: null,
      method: `Темп ${formatRub(familyExpense)} за ${day} дн. × ${dim} дн. — линейная оценка, не гарантия.`,
    };
    const prevM = prevMonthKey(range.to.slice(0, 7));
    const pr = monthRange(prevM);
    forecast.delta_vs_prev_month_kopecks = projected - sumBy(
      `SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM expenses
       WHERE family_id = ? AND scope = 'family' AND spent_at BETWEEN ? AND ?`, familyId, pr.from, pr.to
    );
  }

  // Предупреждения: лимиты и рост расходов
  const warnPct = settings.budget_warn_percent; // порог бюджета (ТЗ п.19), % — настраивает администратор
  const warnings = [];
  for (const c of byCategory) {
    if (c.over_guide) {
      warnings.push({
        type: 'over_guide',
        text: `«${c.name}»: потрачено ${formatRub(c.spent_kopecks)} при ориентире ${formatRub(c.guide_kopecks)} (превышение ${formatRub(c.spent_kopecks - c.guide_kopecks)}).`,
      });
    } else if (c.guide_kopecks !== null && c.guide_kopecks > 0 && c.spent_kopecks >= (c.guide_kopecks * warnPct) / 100) {
      const pct = Math.round((c.spent_kopecks / c.guide_kopecks) * 100);
      warnings.push({
        type: 'budget_near',
        text: `Бюджет «${c.name}»: из ${formatRub(c.guide_kopecks)} потрачено ${formatRub(c.spent_kopecks)} (${pct} %). Порог предупреждения — ${warnPct} %.`,
      });
    }
  }
  const growthThreshold = 500000; // 5 000 ₽
  if (prevFamilyExpense > 0 && familyExpense > prevFamilyExpense) {
    const delta = familyExpense - prevFamilyExpense;
    const pct = Math.round((delta / prevFamilyExpense) * 100);
    if (delta >= growthThreshold && pct >= 20) {
      warnings.push({
        type: 'growth',
        text: `Семейные расходы выросли на ${pct}% к прошлому периоду: ${formatRub(prevFamilyExpense)} → ${formatRub(familyExpense)}.`,
      });
    }
  }
  // Рост конкретных категорий (тот же состав расходов, что и в by_category)
  const prevCats = new Map(db.prepare(`SELECT COALESCE(category_id, 0) AS cid, SUM(amount_kopecks) AS s
                                       FROM expenses WHERE family_id = ? AND spent_at BETWEEN ? AND ? AND ${scopeOr}
                                       GROUP BY cid`)
    .all(familyId, prev.from, prev.to, ...scopeParams).map((r) => [r.cid, r.s]));
  for (const c of catRows) {
    const before = prevCats.get(c.cid) || 0;
    const delta = c.s - before;
    if (before >= growthThreshold && delta >= growthThreshold && c.s >= before * 1.2) {
      warnings.push({
        type: 'category_growth',
        text: `Категория «${c.name || 'Без категории'}» выросла: ${formatRub(before)} → ${formatRub(c.s)} за сопоставимый период.`,
      });
    }
  }

  // Прогноз перерасхода по категориям (ТЗ п.19): оценка по темпу месяца, без автодействий
  if (forecast && forecast.as_of_day > 0 && forecast.as_of_day < forecast.days_in_month) {
    for (const c of byCategory) {
      if (c.guide_kopecks !== null && c.guide_kopecks > 0 && c.spent_kopecks <= c.guide_kopecks) {
        const projected = Math.round((c.spent_kopecks / forecast.as_of_day) * forecast.days_in_month);
        if (projected > c.guide_kopecks) {
          warnings.push({
            type: 'budget_forecast',
            text: `Прогноз по «${c.name}»: при текущем темпе к концу месяца ~${formatRub(projected)} при ориентире ${formatRub(c.guide_kopecks)} — возможен перерасход ${formatRub(projected - c.guide_kopecks)}. Это оценка, бюджет автоматически не меняется.`,
          });
        }
      }
    }
  }

  // Достаточность данных
  const earliest = db.prepare(`SELECT MIN(d) AS d FROM (
      SELECT MIN(received_at) AS d FROM incomes WHERE family_id = ?
      UNION ALL SELECT MIN(spent_at) FROM expenses WHERE family_id = ?
    )`).get(familyId, familyId).d;
  const dataDays = earliest ? daysBetweenISO(String(earliest).slice(0, 10), today) : 0;

  const ws = walletSummary(familyId, { viewer });
  const empty = familyExpense === 0 && incomeDistributed === 0;
  const planMonthly = planMonthlyTotal(familyId);

  return {
    range,
    prev_range: prev,
    viewer_role: isAdmin ? 'admin' : 'member',
    warn_percent: warnPct,
    totals: {
      income_kopecks: incomeDistributed,
      undistributed_income_kopecks: incomeUndistributed,
      family_expense_kopecks: familyExpense,
      personal_expense_kopecks: personalExpense,
      prev_family_expense_kopecks: prevFamilyExpense,
      obligations_paid_kopecks: obligationsPaid,
      obligations_paid_count: obligationsPaidCount,
      obligations_share_pct: (familyExpense + personalExpense) > 0
        ? Math.round((obligationsPaid / (familyExpense + personalExpense)) * 1000) / 10 : null,
      reserved_kopecks: reservedIn,
      returned_kopecks: returnedIn,
      goal_used_kopecks: usedIn,
      net_savings_kopecks: reservedIn - returnedIn,
    },
    by_category: byCategory,
    guides: guides.filter((g) => g.enabled),
    months,
    forecast,
    warnings,
    balances: {
      kubyshka: ws.kubyshka,
      personal_total: ws.personal_total,
      reserved_total_kopecks: reservedTotal(familyId),
      // «свободно сейчас» — как на главной: доступно в кубышке минус план на месяц
      plan_monthly_kopecks: planMonthly,
      free_kopecks: ws.kubyshka.available - planMonthly,
    },
    data_days: dataDays,
    confidence: dataDays >= 45 ? 'normal' : 'low',
    empty,
    empty_hint: empty
      ? 'За выбранный период операций нет. Добавьте первую операцию или настройте бюджет — статистика накопится по мере ведения учёта.'
      : null,
  };
}

/**
 * Финансовые подсказки на правилах (ТЗ п.12).
 * Каждая подсказка объясняет, на каких данных основана.
 */
function getTips(familyId, { viewer = null } = {}) {
  const db = getDb();
  const today = todayISO();
  const monthKey = today.slice(0, 7);
  const tips = [];
  const a = getAnalytics(familyId, { monthKey }, { viewer });
  const personalScope = viewer && viewer.role !== 'admin' ? `AND member_id = ${Number(viewer.id)}` : '';

  if (a.empty) {
    tips.push({
      type: 'start',
      title: 'Начните с первой операции',
      text: 'Пока нет фактических данных. Запишите доход или расход — приложение накопит статистику; первый месяц служит для сбора данных.',
      basis: 'Нет операций за текущий месяц.',
    });
    return tips;
  }

  // 1. Превышение ориентиров
  for (const c of a.by_category) {
    if (c.over_guide) {
      tips.push({
        type: 'over_guide',
        title: `«${c.name}» выше ориентира`,
        text: `Потрачено ${Math.round(c.spent_kopecks / 100)} ₽ из ориентира ${Math.round(c.guide_kopecks / 100)} ₽ — остаток ${Math.round((c.guide_kopecks - c.spent_kopecks) / 100)} ₽ (отрицательный). Можно сократить расходы или подтвердить корректировку ориентира — вручную.`,
        basis: `Факт за ${monthKey} против вашего ориентира по категории.`,
      });
    } else if (c.guide_kopecks !== null && c.guide_kopecks > 0 && c.spent_kopecks >= c.guide_kopecks * 0.8) {
      const rest = c.guide_kopecks - c.spent_kopecks;
      tips.push({
        type: 'near_guide',
        title: `«${c.name}» приближается к ориентиру`,
        text: `Потрачено ${Math.round(c.spent_kopecks / 100)} ₽ из ${Math.round(c.guide_kopecks / 100)} ₽, осталось ${Math.round(rest / 100)} ₽.`,
        basis: `Факт за ${monthKey} против ориентира.`,
      });
    }
  }

  // 2. Рост расходов к прошлому периоду
  for (const w of a.warnings) {
    if (w.type === 'growth' || w.type === 'category_growth') {
      tips.push({
        type: 'growth',
        title: 'Расходы заметно выросли',
        text: w.text,
        basis: `Сравнение ${a.range.from}–${a.range.to} с предыдущим периодом ${a.prev_range.from}–${a.prev_range.to}.`,
      });
    }
  }

  // 3. Доля обязательных платежей (оплата с личного кошелька — тоже расход,
  //    поэтому знаменатель — все расходы периода)
  const spentPeriod = a.totals.family_expense_kopecks + a.totals.personal_expense_kopecks;
  if (spentPeriod > 0 && a.totals.obligations_share_pct !== null && a.totals.obligations_share_pct >= 50) {
    tips.push({
      type: 'obligations_share',
      title: 'Высокая доля обязательных платежей',
      text: `Оплаченные обязательства — ${a.totals.obligations_share_pct}% расходов за период (${Math.round(a.totals.obligations_paid_kopecks / 100)} ₽ из ${Math.round(spentPeriod / 100)} ₽). Остаток на переменные расходы ограничен.`,
      basis: 'Оплаты обязательств против всех расходов за период (семейных и личных).',
    });
  }

  // 4. Свободные средства (из §10)
  const rec = calculateRecommendation(familyId, { viewer });
  if (rec.recommended_kopecks > 0) {
    tips.push({
      type: 'free_funds',
      title: 'Можно отложить в накопления',
      text: `Предложение: до ${Math.round(rec.recommended_kopecks / 100)} ₽. ${rec.explanation[1]} ${rec.explanation[2]}`,
      basis: `Расчёт свободных средств: кубышка − обязательства до ${rec.horizon_days} дн. − максимум из темпа расходов до конца месяца и плана на месяц.`,
    });
  } else if (rec.is_deficit) {
    tips.push({
      type: 'deficit',
      title: 'Свободных средств сейчас нет',
      text: 'После учёта ближайших обязательств и расходов до конца месяца (темп или план на месяц — что больше) свободного остатка на отложение не остаётся.',
      basis: rec.explanation.join(' '),
    });
  }

  // 5. Приоритеты целей: срок горизонта, а темп отложений недостаточен
  const goals = db.prepare('SELECT * FROM goals WHERE family_id = ? AND archived = 0 AND target_amount_kopecks IS NOT NULL AND target_date IS NOT NULL').all(familyId);
  const reservedByGoal = new Map(db.prepare(`SELECT goal_id, SUM(amount_kopecks) AS s FROM ledger_entries
                                             WHERE family_id = ? AND bucket = 'reserved' AND goal_id IS NOT NULL
                                             GROUP BY goal_id`).all(familyId).map((r) => [r.goal_id, r.s]));
  for (const g of goals) {
    const daysLeft = daysBetweenISO(today, g.target_date);
    if (daysLeft <= 0) continue;
    const saved = reservedByGoal.get(g.id) || 0;
    const remaining = g.target_amount_kopecks - saved;
    if (remaining <= 0) continue;
    const monthsLeft = Math.max(1, Math.ceil(daysLeft / 30));
    const perMonth = Math.ceil(remaining / monthsLeft);
    // фактический темп: резервы по цели за 60 дней
    const from60 = addDaysISO(today, -60);
    const pace60 = db.prepare(`SELECT COALESCE(SUM(amount_kopecks), 0) AS s FROM goal_transactions
                               WHERE family_id = ? AND goal_id = ? AND type = 'reserve'
                               AND substr(created_at, 1, 10) >= ?`).get(familyId, g.id, from60).s;
    const paceMonthly = Math.round(pace60 / 2);
    if (paceMonthly < perMonth && daysLeft < 400) {
      tips.push({
        type: 'goal_pace',
        title: `Цель «${g.name}»: темп ниже нужного`,
        text: `Нужно ~${Math.round(perMonth / 100)} ₽/мес до ${g.target_date}, за последние 60 дней отложено ${Math.round(pace60 / 100)} ₽ (≈${Math.round(paceMonthly / 100)} ₽/мес).`,
        basis: 'Остаток цели, срок и фактические резервы за 60 дней. Решение о перераспределении — за вами.',
      });
    }
  }

  // 6. Нераспределённые доходы
  const undist = db.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(amount_kopecks), 0) AS s FROM incomes
                             WHERE family_id = ? AND distributed_at IS NULL ${personalScope}`).get(familyId);
  if (undist.c > 0) {
    tips.push({
      type: 'undistributed',
      title: 'Есть нераспределённые доходы',
      text: `${undist.c} поступлений на ${Math.round(undist.s / 100)} ₽ пока не распределены. Пока распределение не задано, эти деньги не отражены в остатках — распределите их в разделе «Доходы».`,
      basis: 'Записи доходов со статусом «не распределено».',
    });
  }

  return tips;
}

/**
 * Контроль активности (ТЗ п.16).
 * Только для администратора: кто и когда последний раз вносил доход/расход,
 * дата последней активности, невнесённые ожидаемые поступления и исполнение
 * обязательств — фактический статус без оценок и обвинений.
 */
function getActivity(familyId) {
  const db = getDb();
  const today = todayISO();
  const settings = require('./setup').getSettings(familyId);
  const members = db.prepare(`SELECT id, name, display_name FROM members
                              WHERE family_id = ? AND archived = 0 ORDER BY id`).all(familyId);

  const people = members.map((m) => {
    const inc = db.prepare(`SELECT received_at, amount_kopecks FROM incomes
                            WHERE family_id = ? AND member_id = ?
                            ORDER BY received_at DESC, id DESC LIMIT 1`).get(familyId, m.id);
    const exp = db.prepare(`SELECT spent_at, amount_kopecks, scope FROM expenses
                            WHERE family_id = ? AND member_id = ?
                            ORDER BY spent_at DESC, id DESC LIMIT 1`).get(familyId, m.id);
    const dates = [inc && inc.received_at, exp && exp.spent_at].filter(Boolean).sort();
    return {
      member_id: m.id,
      name: m.display_name || m.name,
      last_income: inc ? { date: inc.received_at, amount_kopecks: inc.amount_kopecks } : null,
      last_expense: exp ? { date: exp.spent_at, amount_kopecks: exp.amount_kopecks, scope: exp.scope } : null,
      last_activity_at: dates.length ? dates[dates.length - 1] : null,
      days_since_activity: dates.length ? daysBetweenISO(dates[dates.length - 1], today) : null,
    };
  });

  // Ожидаемые поступления, которые так и не внесены (ТЗ п.16)
  const overdueExpected = db.prepare(`SELECT id, title, amount_kopecks, expected_date, member_id
                                      FROM expected_incomes
                                      WHERE family_id = ? AND status = 'expected' AND expected_date < ?
                                      ORDER BY expected_date ASC`).all(familyId, today);
  const upcomingExpected = db.prepare(`SELECT id, title, amount_kopecks, expected_date, member_id
                                       FROM expected_incomes
                                       WHERE family_id = ? AND status = 'expected' AND expected_date >= ?
                                       ORDER BY expected_date ASC`).all(familyId, today)
    .filter((e) => e.expected_date <= addDaysISO(today, settings.horizon_days));

  // Исполнение обязательств: фактические статусы периодов
  const from = addDaysISO(today, -60);
  const to = addDaysISO(today, settings.horizon_days);
  const per = db.prepare(`SELECT status, COUNT(*) AS c FROM obligation_periods
                          WHERE family_id = ? AND due_date BETWEEN ? AND ? GROUP BY status`)
    .all(familyId, from, to);
  const byStatus = Object.fromEntries(per.map((r) => [r.status, r.c]));
  const totalPeriods = per.reduce((s, r) => s + r.c, 0);

  return {
    as_of: today,
    members: people,
    expected_incomes: {
      overdue: overdueExpected,
      upcoming: upcomingExpected,
      overdue_count: overdueExpected.length,
      overdue_sum_kopecks: overdueExpected.reduce((s, e) => s + (e.amount_kopecks || 0), 0),
    },
    obligations: {
      window: { from, to },
      total: totalPeriods,
      by_status: byStatus,
      paid: byStatus.paid || 0,
      overdue: byStatus.overdue || 0,
      paid_pct: totalPeriods > 0 ? Math.round(((byStatus.paid || 0) / totalPeriods) * 100) : null,
    },
    note: 'Статусы фактические, без интерпретаций: участники не отмечаются как «хорошие» или «плохие».',
  };
}

module.exports = { getAnalytics, getTips, getActivity };
