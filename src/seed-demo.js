'use strict';
/**
 * Демонстрационный набор данных (ТЗ п.18, Этап 2).
 * ВАЖНО: создаётся ТОЛЬКО в отдельной базе data/demo.db (или в заданной DB_PATH).
 * С рабочей базой data/treker.db не пересекается. Запуск: npm run seed:demo
 */
process.env.DB_PATH = process.env.DB_PATH || 'data/demo.db';

const config = require('./config');
const { migrate } = require('./db/migrate');
const { initIfNeeded, fillExamples, getPrimaryFamily, listMembers } = require('./domain/setup');
const incomes = require('./domain/incomes');
const expenses = require('./domain/expenses');
const transfers = require('./domain/transfers');
const goals = require('./domain/goals');
const obligations = require('./domain/obligations');
const budgets = require('./domain/budgets');
const references = require('./domain/references');
const { getDb } = require('./db');
const { pad2, todayISO, addDaysISO } = require('./dateutil');

const R = (rub) => Math.round(rub * 100); // рубли → копейки для демо-кода

function dateInMonth(offsetMonths, day) {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + offsetMonths, Math.min(day, 28));
  // корректный день месяца (не через min, а через клэмп последнего дня)
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const last = new Date(y, m, 0).getDate();
  const dd = Math.min(day, last);
  return `${y}-${pad2(m)}-${pad2(dd)}`;
}

function main() {
  migrate();
  const init = initIfNeeded();
  const family = getPrimaryFamily();
  if (!family) {
    console.error('Нет семейного пространства.');
    process.exit(1);
  }
  const fid = family.id;

  const db = getDb();
  const existing = db.prepare('SELECT COUNT(*) AS c FROM incomes WHERE family_id = ?').get(fid).c;
  if (existing > 0 && !process.argv.includes('--force')) {
    console.log(`Демо-база уже содержит данные (${existing} доходов). Для пересоздания удалите ${config.dbPath} или запустите с --force.`);
    process.exit(0);
  }

  const members = listMembers(fid);
  const byName = (n) => members.find((m) => m.name === n);
  const dar = byName('Дарья').id;
  const ale = byName('Александр').id;
  const sas = byName('Саша').id;

  fillExamples(fid);
  const cat = (name) => references.listCategories(fid).find((c) => c.name === name).id;
  const src = (name) => references.listSources(fid).find((s) => s.name === name).id;

  // Бюджетные ориентиры (демо)
  const guides = [
    ['Продукты', 30000], ['Интернет', 750], ['Подписки', 500],
    ['Жильё и коммунальные услуги', 9000], ['Расходы на животных', 400],
  ];
  for (const [name, rub] of guides) {
    budgets.upsertGuide(fid, { category_id: cat(name), monthly_amount_kopecks: R(rub) });
  }

  // Доходы за 3 месяца + текущий (распределение: часть себе, часть в кубышку)
  const monthOffsets = [-2, -1, 0];
  for (const off of monthOffsets) {
    incomes.createIncome(fid, {
      member_id: dar, source_id: src('Зарплата'), received_at: dateInMonth(off, 5),
      amount_kopecks: R(80000), storage_type: 'card',
      kept_kopecks: R(20000), family_kopecks: R(60000),
      comment: 'Зарплата (демо)',
    });
    incomes.createIncome(fid, {
      member_id: ale, source_id: src('Зарплата'), received_at: dateInMonth(off, 10),
      amount_kopecks: R(55000), storage_type: 'card',
      kept_kopecks: R(15000), family_kopecks: R(40000),
      comment: 'Зарплата (демо)',
    });
  }
  // Нераспределённый доход — для проверки статуса «не распределено»
  incomes.createIncome(fid, {
    member_id: sas, source_id: src('Подработка'), received_at: dateInMonth(0, 3),
    amount_kopecks: R(5000), storage_type: 'cash',
    comment: 'Подработка (демо) — ещё не распределён',
  });
  // Наличный доход, распределённый поровну
  incomes.createIncome(fid, {
    member_id: ale, source_id: src('Подарок'), received_at: dateInMonth(-1, 8),
    amount_kopecks: R(10000), storage_type: 'cash',
    kept_kopecks: R(5000), family_kopecks: R(5000),
  });
  // Наличная выручка в кубышку — чтобы хватало на карманные переводы
  for (const off of monthOffsets) {
    incomes.createIncome(fid, {
      member_id: ale, received_at: dateInMonth(off, 6),
      amount_kopecks: R(10000), storage_type: 'cash',
      kept_kopecks: R(2000), family_kopecks: R(8000),
      comment: 'Наличная выручка (демо)',
    });
  }

  // Семейные расходы
  const addFamilyExp = (offsetMonths, day, categoryName, rub, purpose, memberId = dar) => {
    expenses.createExpense(fid, {
      scope: 'family', member_id: memberId, wallet_id: walletsFor(fid, 'family', 'card')[0],
      category_id: cat(categoryName), amount_kopecks: R(rub),
      spent_at: dateInMonth(offsetMonths, day), purpose,
    });
  };
  for (const off of monthOffsets) {
    // продукты — еженедельно
    for (const day of [4, 11, 18, 25]) {
      addFamilyExp(off, day, 'Продукты', 4000 + ((day * 137 + (off + 3) * 511) % 3000), 'Закупка продуктов');
    }
    addFamilyExp(off, 8, 'Интернет', 750, 'Интернет');
    addFamilyExp(off, 12, 'Подписки', 500, 'Подписки');
    addFamilyExp(off, 15, 'Жильё и коммунальные услуги', 8500, 'Коммунальные услуги');
    addFamilyExp(off, 20, 'Расходы на животных', 2500, 'Корм и зоотовары');
    addFamilyExp(off, 22, 'Мобильная связь', 600, 'Мобильная связь', ale);
  }
  // Перевод: карманные Саше из кубышки (сценарий В) — до личных расходов
  for (const off of monthOffsets) {
    transfers.createTransfer(fid, {
      from_wallet_id: walletsFor(fid, 'family', 'cash')[0],
      to_wallet_id: walletsFor(fid, 'member', 'cash', sas)[0],
      amount_kopecks: R(3000), transferred_at: dateInMonth(off, 1), comment: 'Карманные (демо)',
    });
  }

  // личные расходы (не семейные)
  for (const off of monthOffsets) {
    expenses.createExpense(fid, {
      scope: 'personal', member_id: sas, wallet_id: walletsFor(fid, 'member', 'cash', sas)[0],
      category_id: null, amount_kopecks: R(800), spent_at: dateInMonth(off, 14),
      purpose: 'Карманные покупки',
    });
  }

  // Резерв на цель
  goals.reserveOnGoal(fid, {
    goal_id: goals.listGoals(fid).find((g) => g.name.includes('Обучение')).id,
    wallet_id: walletsFor(fid, 'family', 'card')[0],
    amount_kopecks: R(5000), comment: 'Отложено на обучение (демо)',
  });

  // Обязательства: оплатить квартиру за текущий месяц, проверить ВТБ, транспортная карта
  const obRows = db.prepare('SELECT * FROM obligations WHERE family_id = ? AND active = 1').all(fid);
  const obByName = (n) => obRows.find((o) => o.name.includes(n));
  const payCurrent = (obName, amountRub) => {
    const ob = obByName(obName);
    if (!ob) return;
    const p = db.prepare(`SELECT id FROM obligation_periods WHERE obligation_id = ? AND status = 'pending'
                          AND due_date <= ? ORDER BY due_date DESC LIMIT 1`).get(ob.id, todayISO());
    if (p) {
      try {
        obligations.markPaid(fid, p.id, amountRub ? { amount_kopecks: R(amountRub) } : {});
      } catch (err) {
        console.warn(`  (не удалось оплатить «${obName}»: ${err.message})`);
      }
    }
  };
  payCurrent('Квартира', 50000);
  payCurrent('Интернет', 750);
  // проверить баланс ВТБ — без расхода
  const vtb = obByName('ВТБ');
  if (vtb) {
    const p = db.prepare(`SELECT id FROM obligation_periods WHERE obligation_id = ? AND status = 'pending'
                          AND due_date <= ? ORDER BY due_date DESC LIMIT 1`).get(vtb.id, todayISO());
    if (p) {
      try {
        obligations.markChecked(fid, p.id);
      } catch (err) {
        console.warn(`  (не удалось отметить проверку ВТБ: ${err.message})`);
      }
    }
  }

  // Ещё одно обязательство из примеров ТЗ — интернет как отдельный платёж
  const catNet = cat('Интернет');
  obligations.createObligation(fid, {
    name: 'Интернет', category_id: catNet, planned_amount_kopecks: R(750),
    period_type: 'monthly', due_day: 8, responsible_member_id: dar,
    remind_before_days: 2, action: 'pay', pay_kind: 'expense',
  });

  console.log('Демо-данные созданы.');
  console.log(`База: ${config.dbPath}`);
  console.log('Запуск: npm run start:demo   (затем откройте http://localhost:3000)');
}

/** Кошельки для демо-вставок */
function walletsFor(familyId, ownerType, storage, memberId = null) {
  const db = getDb();
  const rows = ownerType === 'family'
    ? db.prepare(`SELECT id FROM wallets WHERE family_id = ? AND owner_type = 'family' AND storage_type = ? AND archived = 0`).all(familyId, storage)
    : db.prepare(`SELECT id FROM wallets WHERE family_id = ? AND owner_member_id = ? AND storage_type = ? AND archived = 0`).all(familyId, memberId, storage);
  if (rows.length === 0) throw new Error(`Нет кошелька ${ownerType}/${storage}`);
  return rows.map((r) => r.id);
}

main();
