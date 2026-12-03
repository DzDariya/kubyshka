'use strict';
/**
 * Первичная инициализация семейного пространства и настройки.
 *
 * Стартовые данные (см. README, раздел «Первый запуск»):
 *  - семья и три участника из ТЗ (Дарья — администратор, Александр, Саша);
 *  - кошельки: кубышка (наличные, карта) + личные кошельки участников;
 *  - цели из ТЗ (п.9): обучение Саши с указанной суммой и сроком,
 *    резерв на здоровье и подушка — без выдуманных сумм и сроков;
 *  - обязательства из ТЗ (п.7) — редактируемые и удаляемые примеры;
 *  - стартовые категории расходов и источники доходов (иначе формы операций
 *    пусты, а аналитика по категориям не формируется). Список расширяется
 *    кнопкой «заполнить примерами из ТЗ» в настройках.
 */
const { getDb, withTransaction } = require('../db');
const { badRequest, notFound, requireString, forbidden } = require('./errors');

const DEFAULT_SETTINGS = {
  horizon_days: '30',
  // порог предупреждения о свободном остатке (ТЗ п.18), копейки; настраивает администратор
  free_balance_threshold_kopecks: '100000',
  // при каком % исполнения бюджета предупреждать о приближении/прогнозе перерасхода (ТЗ п.19)
  budget_warn_percent: '80',
};

/** Стартовые источники доходов (ТЗ п.5) */
const DEFAULT_SOURCES = ['Зарплата', 'Подработка', 'Фриланс', 'Разовый заработок', 'Подарок', 'Другое'];

/**
 * Стартовые категории расходов (ТЗ п.6): название + значок из галереи иконок + цвет.
 * Это ядро списка; кнопка «заполнить примерами из ТЗ» добавляет оставшиеся примеры.
 */
const DEFAULT_CATEGORIES = [
  { name: 'Продукты', icon: 'groceries', color: '#B99A59' },
  { name: 'Жильё и коммунальные услуги', icon: 'home', color: '#173C30' },
  { name: 'Интернет', icon: 'internet', color: '#2E6B54' },
  { name: 'Мобильная связь', icon: 'phone', color: '#4F7A63' },
  { name: 'Транспорт', icon: 'transport', color: '#8A6D3B' },
  { name: 'Дети и образование', icon: 'education', color: '#C08A4A' },
  { name: 'Здоровье', icon: 'health', color: '#5B7F6E' },
  { name: 'Кафе и рестораны', icon: 'restaurant', color: '#A6743F' },
  { name: 'Одежда и обувь', icon: 'clothing', color: '#6E6350' },
  { name: 'Подписки', icon: 'subscriptions', color: '#3E5C4E' },
  { name: 'Расходы на животных', icon: 'pets', color: '#7A6A55' },
  { name: 'Кредиты', icon: 'credit', color: '#7C4A3A' },
  { name: 'Прочее', icon: 'other', color: '#55524B' },
];

function getFamily(familyId = 1) {
  const row = getDb().prepare('SELECT * FROM families WHERE id = ?').get(familyId);
  if (!row) throw notFound('Семейное пространство не найдено.');
  return { id: row.id, name: row.name, created_at: row.created_at };
}

/** Первая семья в базе (в MVP их может быть несколько, но интерфейс работает с одной) */
function getPrimaryFamily() {
  const row = getDb().prepare('SELECT * FROM families ORDER BY id LIMIT 1').get();
  return row ? { id: row.id, name: row.name, created_at: row.created_at } : null;
}

function listMembers(familyId, { includeArchived = false } = {}) {
  const db = getDb();
  const profiles = require('./profiles');
  return db.prepare(`SELECT * FROM members WHERE family_id = ?
                     ${includeArchived ? '' : 'AND archived = 0'} ORDER BY id`).all(familyId)
    .map(profiles.toPublic);
}

function addMember(familyId, { name, role = 'member' }) {
  const n = requireString(name, 'имя участника', { maxLength: 100 });
  if (!['admin', 'member'].includes(role)) throw badRequest('Роль: admin или member.');
  const res = getDb().prepare('INSERT INTO members (family_id, name, role) VALUES (?, ?, ?)').run(familyId, n, role);
  const id = Number(res.lastInsertRowid);
  // у нового участника сразу есть собственный PIN (стартовый — см. README)
  require('./auth').setInitialPin(id);
  return require('./profiles').toPublic(getDb().prepare('SELECT * FROM members WHERE id = ?').get(id));
}

function updateMember(familyId, id, { name, role, archived }) {
  const db = getDb();
  const row = db.prepare('SELECT * FROM members WHERE id = ? AND family_id = ?').get(id, familyId);
  if (!row) throw notFound('Участник не найден.');
  const sets = [];
  const vals = [];
  if (name !== undefined) {
    sets.push('name = ?');
    vals.push(requireString(name, 'имя участника', { maxLength: 100 }));
  }
  if (role !== undefined) {
    if (!['admin', 'member'].includes(role)) throw badRequest('Роль: admin или member.');
    sets.push('role = ?');
    vals.push(role);
  }
  if (archived !== undefined) {
    if (archived) {
      const admins = db.prepare(`SELECT COUNT(*) AS c FROM members WHERE family_id = ? AND role = 'admin' AND archived = 0`).get(familyId).c;
      if (row.role === 'admin' && admins <= 1) throw badRequest('Нельзя архивировать последнего администратора.');
      const hasOps = db.prepare(`SELECT
        (SELECT COUNT(*) FROM incomes WHERE member_id = ?) +
        (SELECT COUNT(*) FROM expenses WHERE member_id = ?) +
        (SELECT COUNT(*) FROM wallets WHERE owner_member_id = ? AND archived = 0) AS c`)
        .get(id, id, id).c;
      if (hasOps > 0) {
        sets.push('archived = 1');
      } else {
        sets.push('archived = 1');
      }
    } else {
      sets.push('archived = 0');
    }
  }
  if (sets.length === 0) return listMembers(familyId, { includeArchived: true }).find((m) => m.id === id);
  vals.push(id);
  db.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return listMembers(familyId, { includeArchived: true }).find((m) => m.id === id);
}

function getSettings(familyId) {
  const rows = getDb().prepare('SELECT key, value FROM settings WHERE family_id = ?').all(familyId);
  const out = { ...DEFAULT_SETTINGS };
  for (const r of rows) out[r.key] = r.value;
  return {
    horizon_days: Number(out.horizon_days) || 30,
    free_balance_threshold_kopecks: Number(out.free_balance_threshold_kopecks) || 0,
    budget_warn_percent: Math.min(200, Number(out.budget_warn_percent) || 80),
  };
}

function updateSettings(familyId, payload) {
  const db = getDb();
  if (payload.horizon_days !== undefined) {
    const n = Number(payload.horizon_days);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw badRequest('Горизонт планирования — от 1 до 365 дней.');
    db.prepare(`INSERT INTO settings (family_id, key, value) VALUES (?, 'horizon_days', ?)
                ON CONFLICT (family_id, key) DO UPDATE SET value = excluded.value`)
      .run(familyId, String(n));
  }
  if (payload.free_balance_threshold_kopecks !== undefined) {
    const n = Number(payload.free_balance_threshold_kopecks);
    if (!Number.isInteger(n) || n < 0) throw badRequest('Порог свободного остатка — неотрицательное число копеек.');
    db.prepare(`INSERT INTO settings (family_id, key, value) VALUES (?, 'free_balance_threshold_kopecks', ?)
                ON CONFLICT (family_id, key) DO UPDATE SET value = excluded.value`)
      .run(familyId, String(n));
  }
  if (payload.budget_warn_percent !== undefined) {
    const n = Number(payload.budget_warn_percent);
    if (!Number.isFinite(n) || n < 1 || n > 200) throw badRequest('Порог бюджета — от 1 до 200 %.');
    db.prepare(`INSERT INTO settings (family_id, key, value) VALUES (?, 'budget_warn_percent', ?)
                ON CONFLICT (family_id, key) DO UPDATE SET value = excluded.value`)
      .run(familyId, String(n));
  }
  return getSettings(familyId);
}

/**
 * Первичная инициализация (один раз при пустой базе).
 * Вызывается сервером при старте.
 */
function initIfNeeded() {
  const db = getDb();
  const existing = db.prepare('SELECT COUNT(*) AS c FROM families').get().c;
  if (existing > 0) return { initialized: false };

  return withTransaction(() => {
    const famId = Number(db.prepare('INSERT INTO families (name) VALUES (?)').run('Семья').lastInsertRowid);
    const dar = Number(db.prepare(`INSERT INTO members (family_id, name, role) VALUES (?, 'Дарья', 'admin')`).run(famId).lastInsertRowid);
    const ale = Number(db.prepare(`INSERT INTO members (family_id, name, role) VALUES (?, 'Александр', 'member')`).run(famId).lastInsertRowid);
    const sas = Number(db.prepare(`INSERT INTO members (family_id, name, role) VALUES (?, 'Саша', 'member')`).run(famId).lastInsertRowid);

    // собственные PIN каждого участника (стартовый — 1234, см. README)
    const auth = require('./auth');
    auth.setInitialPin(dar);
    auth.setInitialPin(ale);
    auth.setInitialPin(sas);

    const addWallet = (ownerType, memberId, kind, name, storage) =>
      Number(db.prepare(`INSERT INTO wallets (family_id, owner_type, owner_member_id, kind, name, storage_type)
                         VALUES (?, ?, ?, ?, ?, ?)`)
        .run(famId, ownerType, memberId, kind, name, storage).lastInsertRowid);
    addWallet('family', null, 'kubyshka', 'Кубышка — наличные', 'cash');
    addWallet('family', null, 'kubyshka', 'Кубышка — карта', 'card');
    for (const [mid, name] of [[dar, 'Дарья'], [ale, 'Александр'], [sas, 'Саша']]) {
      addWallet('member', mid, 'personal', `Личные — наличные (${name})`, 'cash');
      addWallet('member', mid, 'personal', `Личные — карта (${name})`, 'card');
    }

    // Цели из ТЗ п.9 (параметры здоровья и подушки — без выдуманных сумм)
    db.prepare(`INSERT INTO goals (family_id, name, target_amount_kopecks, target_date, priority)
                VALUES (?, 'Обучение Саши к сентябрю 2027', 20000000, '2027-09-01', 1)`).run(famId);
    db.prepare(`INSERT INTO goals (family_id, name, target_amount_kopecks, target_date, priority)
                VALUES (?, 'Резерв на здоровье', NULL, NULL, 2)`).run(famId);
    db.prepare(`INSERT INTO goals (family_id, name, target_amount_kopecks, target_date, priority)
                VALUES (?, 'Финансовая подушка безопасности', NULL, NULL, 2)`).run(famId);

    // Обязательства из ТЗ п.7 — редактируемые примеры.
    // pay_kind: expense — семейный платёж (квартира, кредиты);
    //           transfer — перевод на личный кошелёк (пополнение транспортной карты).
    const insOb = db.prepare(`INSERT INTO obligations
      (family_id, name, category_id, planned_amount_kopecks, period_type, due_day, due_month, interval_days,
       responsible_member_id, wallet_id, remind_before_days, action, pay_kind, transfer_storage, active)
      VALUES (?, ?, NULL, ?, 'monthly', ?, NULL, NULL, ?, NULL, 0, ?, ?, 'card', 1)`);
    insOb.run(famId, 'Квартира', null, 10, dar, 'pay', 'expense');
    insOb.run(famId, 'Положить деньги на кредит Альфа-Банка', null, 15, dar, 'pay', 'expense');
    insOb.run(famId, 'Проверить баланс кредита ВТБ (ориентир)', 600000, 3, ale, 'check', 'expense');
    insOb.run(famId, 'Пополнить транспортную карту Саши', null, 0, sas, 'pay', 'transfer');

    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
      db.prepare('INSERT INTO settings (family_id, key, value) VALUES (?, ?, ?)').run(famId, k, v);
    }

    // стартовый каталог: категории расходов и источники доходов,
    // чтобы формы операций и аналитика работали сразу после первого запуска
    seedDefaultCatalog(db, famId, { full: false });

    return { initialized: true, family_id: famId };
  });
}

/**
 * Заполнить справочники примерами из ТЗ (по кнопке пользователя, не автоматически).
 * Идемпотентно: уже существующие названия не дублируются.
 */
function fillExamples(familyId) {
  return withTransaction(() => seedDefaultCatalog(getDb(), familyId, { full: true }));
}

/**
 * Заполнение каталога (источники + категории) с учётом уже существующих записей.
 * @param full=true — добавить весь список примеров; false — только стартовый набор,
 *                    и только там, где соответствующего справочника нет вовсе.
 */
function seedDefaultCatalog(db, familyId, { full = true } = {}) {
  let addedSources = 0;
  let addedCategories = 0;

  const hasSources = db.prepare('SELECT COUNT(*) AS c FROM income_sources WHERE family_id = ?').get(familyId).c > 0;
  const hasCategories = db.prepare('SELECT COUNT(*) AS c FROM categories WHERE family_id = ?').get(familyId).c > 0;
  const needSources = full || !hasSources;
  const needCategories = full || !hasCategories;

  if (needSources) {
    const existsSource = db.prepare('SELECT COUNT(*) AS c FROM income_sources WHERE family_id = ? AND LOWER(name) = LOWER(?)');
    for (const s of DEFAULT_SOURCES) {
      if (existsSource.get(familyId, s).c === 0) {
        db.prepare('INSERT INTO income_sources (family_id, name) VALUES (?, ?)').run(familyId, s);
        addedSources += 1;
      }
    }
  }
  if (needCategories) {
    const existsCat = db.prepare('SELECT COUNT(*) AS c FROM categories WHERE family_id = ? AND LOWER(name) = LOWER(?)');
    for (const c of DEFAULT_CATEGORIES) {
      if (existsCat.get(familyId, c.name).c === 0) {
        db.prepare('INSERT INTO categories (family_id, name, icon, color, enabled) VALUES (?, ?, ?, ?, 1)')
          .run(familyId, c.name, c.icon, c.color);
        addedCategories += 1;
      }
    }
  }
  return { added_sources: addedSources, added_categories: addedCategories };
}

/**
 * Дозаполнить семьи, у которых справочник пуст (например, база была создана
 * до появления стартового каталога). Вызывается сервером при каждом старте,
 * идемпотентно: семьи с заполненными справочниками не трогаются.
 */
function seedMissingCatalogs() {
  const db = getDb();
  return withTransaction(() => {
    let families = 0;
    let added_sources = 0;
    let added_categories = 0;
    const ids = db.prepare('SELECT id FROM families').all().map((r) => r.id);
    for (const fid of ids) {
      const r = seedDefaultCatalog(db, fid, { full: false });
      if (r.added_sources || r.added_categories) {
        families += 1;
        added_sources += r.added_sources;
        added_categories += r.added_categories;
      }
    }
    return { families, added_sources, added_categories };
  });
}

/** Проверка прав: изменение настроек и справочников — только админ (ТЗ п.3) */
function requireAdmin(familyId, actorId) {
  const db = getDb();
  if (actorId === undefined || actorId === null) {
    // локальное доверенное окружение: без заголовка действует «система»
    return true;
  }
  const m = db.prepare('SELECT role, archived FROM members WHERE id = ? AND family_id = ?').get(actorId, familyId);
  if (!m || m.archived) throw forbidden('Актор не найден или архивирован.');
  if (m.role !== 'admin') throw forbidden('Только администратор семьи может изменять настройки и справочники.');
  return true;
}

module.exports = {
  getFamily, getPrimaryFamily, listMembers, addMember, updateMember,
  getSettings, updateSettings, initIfNeeded, fillExamples, requireAdmin, DEFAULT_SETTINGS,
  seedMissingCatalogs, DEFAULT_CATEGORIES, DEFAULT_SOURCES,
};
