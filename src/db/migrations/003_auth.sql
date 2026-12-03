-- 003_auth.sql — авторизация и разграничение доступа («Кубышка», ТЗ-часть IV).
--   * у участников: PIN/пароль (scrypt-хеш + соль), настройка скрытия сумм,
--     опциональная привязка Telegram-аккаунта (Telegram ID — только дополнение
--     к учётной записи, самостоятельного доступа не даёт);
--   * sessions: независимые сессии (несколько устройств на участника),
--     хранится только SHA-256 токена, отзыв по logout;
--   * recovery_codes: коды восстановления доступа (роль при восстановлении
--     не меняется — обычный участник не может получить права администратора);
--   * expected_incomes: заранее заведённые ожидаемые поступления
--     (контроль активности, ТЗ п.16).
-- Все изменения — аддитивные: существующие данные и история не затрагиваются.

ALTER TABLE members ADD COLUMN pin_hash TEXT;
ALTER TABLE members ADD COLUMN pin_salt TEXT;
ALTER TABLE members ADD COLUMN hide_balance INTEGER NOT NULL DEFAULT 0
  CHECK (hide_balance IN (0, 1));
ALTER TABLE members ADD COLUMN telegram_id TEXT;
ALTER TABLE members ADD COLUMN telegram_linked_at TEXT;

CREATE TABLE sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,      -- SHA-256 токена: сам токен в БД не хранится
  device TEXT,                           -- «телефон», «ПК» — что передал клиент
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_sessions_member ON sessions(member_id);
CREATE INDEX idx_sessions_token ON sessions(token_hash);

CREATE TABLE recovery_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,               -- SHA-256 кода
  used_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_recovery_member ON recovery_codes(member_id);

CREATE TABLE expected_incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  member_id INTEGER NOT NULL REFERENCES members(id),
  title TEXT NOT NULL,
  amount_kopecks INTEGER CHECK (amount_kopecks IS NULL OR amount_kopecks > 0),
  expected_date TEXT NOT NULL CHECK (expected_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  status TEXT NOT NULL DEFAULT 'expected' CHECK (status IN ('expected', 'received', 'canceled')),
  income_id INTEGER REFERENCES incomes(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_expected_family ON expected_incomes(family_id, status);
