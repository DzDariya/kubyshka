-- План повторяющихся трат на месяц — прогноз обязательных расходов.
-- Примеры: «Молоко — 140 ₽ каждый день», «Сигареты — 140 ₽ каждые 2 дня»,
-- «Проезд — 100 ₽ каждый день». Это только ориентир для расчёта
-- «сколько нужно на месяц»: операции, леджер и остатки план НЕ трогает.
CREATE TABLE plan_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  amount_kopecks INTEGER NOT NULL CHECK (amount_kopecks > 0),
  -- единица повтора: день / неделя / месяц; period_n — «каждые N единиц»
  period_unit TEXT NOT NULL DEFAULT 'day' CHECK (period_unit IN ('day', 'week', 'month')),
  period_n INTEGER NOT NULL DEFAULT 1 CHECK (period_n >= 1 AND period_n <= 365),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_plan_items_family ON plan_items(family_id, enabled);
