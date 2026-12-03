-- 001_init.sql — начальная схема семейного финансового трекера.
-- Принципы:
--   * все суммы — целые копейки (INTEGER);
--   * источник истины об остатках — леджер проводок ledger_entries;
--   * переводы и резервы — парные проводки, нулевой эффект на общую сумму семьи;
--   * модель допускает несколько семей (family_id) без переделки.

CREATE TABLE families (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_members_family ON members(family_id);

-- Кошельки. owner_type='family' — места хранения семейной кубышки,
-- owner_type='member' — личные кошельки участников. kind выводится из owner_type.
CREATE TABLE wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('family', 'member')),
  owner_member_id INTEGER REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('kubyshka', 'personal')),
  name TEXT NOT NULL,
  storage_type TEXT NOT NULL CHECK (storage_type IN ('cash', 'card', 'other')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    (owner_type = 'family' AND owner_member_id IS NULL AND kind = 'kubyshka')
    OR (owner_type = 'member' AND owner_member_id IS NOT NULL AND kind = 'personal')
  )
);
CREATE INDEX idx_wallets_family ON wallets(family_id, owner_type);

-- Цели накоплений (создаются до леджера, на который ссылаются резервы).
CREATE TABLE goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  target_amount_kopecks INTEGER CHECK (target_amount_kopecks IS NULL OR target_amount_kopecks > 0),
  target_date TEXT CHECK (target_date IS NULL OR target_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  priority INTEGER NOT NULL DEFAULT 3 CHECK (priority BETWEEN 1 AND 5),
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_goals_family ON goals(family_id);

-- ЛЕДЖЕР: единственное место, где «появляются» и «исчезают» деньги.
-- Баланс кошелька = SUM(amount) по доступной корзине; зарезервированное = SUM по reserved.
-- Общая сумма денег семьи = SUM по всем проводкам всех корзин.
CREATE TABLE ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  wallet_id INTEGER NOT NULL REFERENCES wallets(id) ON DELETE CASCADE,
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks <> 0),
  bucket TEXT NOT NULL DEFAULT 'available' CHECK (bucket IN ('available', 'reserved')),
  goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
  op_type TEXT NOT NULL CHECK (op_type IN (
    'income', 'expense', 'transfer_out', 'transfer_in',
    'goal_reserve', 'goal_return', 'goal_usage', 'adjustment'
  )),
  ref_type TEXT NOT NULL CHECK (ref_type IN (
    'income', 'expense', 'transfer', 'goal_transaction', 'adjustment'
  )),
  ref_id INTEGER,
  memo TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_ledger_wallet ON ledger_entries(wallet_id, bucket);
CREATE INDEX idx_ledger_ref ON ledger_entries(ref_type, ref_id);
CREATE INDEX idx_ledger_family ON ledger_entries(family_id, created_at);
CREATE INDEX idx_ledger_goal ON ledger_entries(goal_id, bucket);

CREATE TABLE income_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  UNIQUE (family_id, name)
);

CREATE TABLE categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
  UNIQUE (family_id, name)
);

-- Доходы. Деньги попадают в леджер ТОЛЬКО при распределении:
-- distributed_at IS NULL → статус «не распределено», проводок нет, остатки не искажены.
CREATE TABLE incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  source_id INTEGER REFERENCES income_sources(id) ON DELETE SET NULL,
  received_at TEXT NOT NULL,
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  storage_type TEXT NOT NULL CHECK (storage_type IN ('cash', 'card', 'other')),
  comment TEXT,
  kept_kopecks INTEGER,
  family_kopecks INTEGER,
  distributed_at TEXT,
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (
    distributed_at IS NULL
    OR (kept_kopecks IS NOT NULL AND family_kopecks IS NOT NULL
        AND kept_kopecks >= 0 AND family_kopecks >= 0
        AND kept_kopecks + family_kopecks = amount_kopecks)
  )
);
CREATE UNIQUE INDEX idx_incomes_request ON incomes(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_incomes_family ON incomes(family_id, received_at);

-- Расходы. scope='family' — из кубышки (кошелёк обязан принадлежать семье),
-- scope='personal' — личные расходы участника (не попадают в семейную аналитику).
CREATE TABLE expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('family', 'personal')),
  member_id INTEGER NOT NULL REFERENCES members(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  spent_at TEXT NOT NULL,
  purpose TEXT,
  comment TEXT,
  obligation_period_id INTEGER, -- ссылка без FK: циклическая связь, целостность — в коде
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_expenses_request ON expenses(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_expenses_family ON expenses(family_id, spent_at);
CREATE INDEX idx_expenses_scope ON expenses(family_id, scope, spent_at);

-- Переводы между кошельками (не доход и не расход).
CREATE TABLE transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  from_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  to_wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  transferred_at TEXT NOT NULL,
  comment TEXT,
  obligation_period_id INTEGER, -- период обязательства, оплаченный этим переводом (ссылка без FK: цикл)
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (from_wallet_id <> to_wallet_id)
);
CREATE UNIQUE INDEX idx_transfers_request ON transfers(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_transfers_family ON transfers(family_id, transferred_at);

-- Операции над целями: reserve (резерв), return (возврат в свободные),
-- usage (целевое использование — деньги физически уходят).
CREATE TABLE goal_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('reserve', 'return', 'usage')),
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id),
  comment TEXT,
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_goaltx_request ON goal_transactions(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_goaltx_goal ON goal_transactions(goal_id, created_at);

-- Регулярные обязательства.
-- due_day: 1..31, 0 = последний день месяца (ТЗ: «последний день месяца»).
CREATE TABLE obligations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  planned_amount_kopecks INTEGER CHECK (planned_amount_kopecks IS NULL OR planned_amount_kopecks > 0),
  period_type TEXT NOT NULL CHECK (period_type IN ('monthly', 'annual', 'custom_days')),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day >= 0 AND due_day <= 31)),
  due_month INTEGER CHECK (due_month IS NULL OR (due_month >= 1 AND due_month <= 12)),
  interval_days INTEGER CHECK (interval_days IS NULL OR interval_days > 0),
  responsible_member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  wallet_id INTEGER REFERENCES wallets(id) ON DELETE SET NULL,
  remind_before_days INTEGER NOT NULL DEFAULT 0 CHECK (remind_before_days >= 0),
  action TEXT NOT NULL DEFAULT 'pay' CHECK (action IN ('pay', 'check')),
  pay_kind TEXT NOT NULL DEFAULT 'expense' CHECK (pay_kind IN ('expense', 'transfer')),
  transfer_storage TEXT NOT NULL DEFAULT 'card' CHECK (transfer_storage IN ('cash', 'card', 'other')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK (period_type <> 'monthly' OR due_day IS NOT NULL),
  CHECK (period_type <> 'annual' OR (due_day IS NOT NULL AND due_month IS NOT NULL)),
  CHECK (period_type <> 'custom_days' OR interval_days IS NOT NULL)
);
CREATE INDEX idx_obligations_family ON obligations(family_id, active);

-- Текущие периоды обязательств: ожидает / оплачено / проверено / пропущено.
-- Просрочено выводится как pending с прошедшей due_date (хранение статуса не дублируем).
CREATE TABLE obligation_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obligation_id INTEGER NOT NULL REFERENCES obligations(id) ON DELETE CASCADE,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  period_key TEXT NOT NULL,
  due_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'checked', 'skipped')),
  expense_id INTEGER REFERENCES expenses(id) ON DELETE SET NULL,
  paid_amount_kopecks INTEGER CHECK (paid_amount_kopecks IS NULL OR paid_amount_kopecks > 0),
  paid_at TEXT,
  checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (obligation_id, period_key)
);
CREATE INDEX idx_obperiods_family_due ON obligation_periods(family_id, due_date);
CREATE UNIQUE INDEX idx_obperiods_expense ON obligation_periods(expense_id) WHERE expense_id IS NOT NULL;

-- Напоминания внутри приложения (п.13): дата, текст, ответственный, статус.
CREATE TABLE reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  text TEXT NOT NULL,
  member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'postponed')),
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'obligation')),
  source_period_id INTEGER REFERENCES obligation_periods(id) ON DELETE CASCADE,
  original_date TEXT,
  request_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX idx_reminders_period ON reminders(source_period_id) WHERE source_period_id IS NOT NULL;
CREATE UNIQUE INDEX idx_reminders_request ON reminders(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX idx_reminders_family ON reminders(family_id, date, status);

-- Бюджетные ориентиры по категориям (п.8): без предзаполненных сумм.
CREATE TABLE budget_guides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  monthly_amount_kopecks INTEGER NOT NULL CHECK (monthly_amount_kopecks > 0),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (family_id, category_id)
);

-- Настройки семьи (горизонт планирования и т.п.).
CREATE TABLE settings (
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (family_id, key)
);
