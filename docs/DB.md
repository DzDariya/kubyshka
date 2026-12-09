# База данных (docs/DB.md)

Движок: встроенный `node:sqlite` (Node.js 26), файловый SQLite.
Файлы: `data/treker.db` (рабочая), `data/demo.db` (демо, изолирована),
`data/backups/*.db` (копии). Миграции: `src/db/migrations/*.sql`
(`001_init`, `002_profiles_categories`, `003_auth`, `004_source_icons`,
`005_plan`, `006_income_wallets`, `007_wallet_budget`), применяются
автоматически при старте (журнал в таблице `schema_migrations`), вручную —
`npm run migrate`.

**Правило сумм: все денежные колонки — целые копейки (INTEGER), суффикс
`_kopecks`. Денежных колонок с плавающей точкой в схеме нет.**

## Таблицы

### Справочники и структура

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `families` | семейное пространство (модель допускает несколько семей) | `name` |
| `members` | участники | `name`, `role` (admin/member), `archived`, `display_name`, `avatar_kind` (initials/upload/multi), `avatar_file`, `multi_avatar`, `accent_color`, `pin_hash`/`pin_salt` (scrypt), `hide_balance` (0/1, персональная маска сумм), `telegram_id`/`telegram_linked_at` (дополнительная идентификация, не устройство) |
| `wallets` | кошельки: `owner_type='family'` — кубышка, `'member'` — личный | `kind` (kubyshka/personal), `storage_type` (cash/card/other), `archived`, `include_in_budget` (0/1, миграция 007 — остаток входит в «Всего»/«Свободный остаток»; 0 — обычно кредитная карта: остаток не считается, операции с кошельком считаются), `credit_limit_kopecks` (INTEGER ≥ 0 или NULL — лимит кредитной карты; доступно = остаток, потрачено = лимит − остаток). У одного владельца может быть несколько кошельков одного `storage_type` (дебетовая и кредитная карта) — уникально только `name` у владельца. При создании возможен начальный остаток (`opening_kopecks` → проводка `adjustment`); без него при заданном лимите кошелёк открывается на весь лимит. Физическое удаление (`DELETE /api/wallets/:id`) — только если кошелёк без операций: пуст или в нём лишь начальный остаток; `ledger_entries.wallet_id` — `ON DELETE CASCADE`, поэтому стёрла бы историю |
| `income_sources` | источники доходов (справочник) | `name` UNIQUE, `icon` (ключ галереи), `color` |
| `categories` | категории расходов (справочник) | `name` UNIQUE, `icon`, `color`, `enabled` |
| `settings` | настройки семьи key/value (`horizon_days`, `free_balance_threshold_kopecks` — порог свободного остатка, `budget_warn_percent` — порог бюджета, %) | PK (family_id, key) |

Стартовый каталог справочников (`src/domain/setup.js`): при первичной
инициализации создаются 13 категорий расходов и 6 источников доходов.
Для базы, где семья уже есть, а справочники пусты, при старте сервера
вызывается `seedMissingCatalogs()` — он дозаполняет только пустые
справочники и не дублирует существующие названия.

### Авторизация (миграция 003)

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `sessions` | независимые сессии (мультиустройство) | `token_hash` UNIQUE (SHA-256 токена — сам токен не хранится), `device`, `expires_at`, `revoked_at` (logout), индексы по `member_id`/`token_hash` |
| `recovery_codes` | одноразовые коды восстановления доступа | `code_hash` (SHA-256), `used_at`; выдаются администратором, смена PIN по коду не меняет роль |
| `expected_incomes` | ожидаемые поступления (ТЗ п.16) | `title`, `amount_kopecks` (может быть NULL), `expected_date`, `status` (expected/received/canceled), `income_id` (ссылка на созданный доход «Внести») |

### Леджер (источник истины об остатках)

**`ledger_entries`** — каждая проводка денег:

| Колонка | Значение |
|---|---|
| `wallet_id` | кошелёк |
| `amount_kopecks` | знак суммы (отрицательная — списание) |
| `bucket` | `available` (свободно) / `reserved` (зарезервировано на цель) |
| `goal_id` | для проводок резервов целей |
| `op_type` | income, expense, transfer_out, transfer_in, goal_reserve, goal_return, goal_usage, adjustment |
| `ref_type`, `ref_id` | ссылка на операцию-источник (income/expense/transfer/goal_transaction); у **начального остатка кошелька** — `op_type='adjustment'`, `ref_id NULL`: источника операции нет, деньги просто есть на кошельке. «Операции кошелька» (важно для удаления) — только проводки с непустым `ref_id` |

Остатки не хранятся: `SUM(amount)` по кошельку и корзине. Общая сумма
семьи — `SUM` по всем проводкам всех корзин. Удаление операции = удаление
её проводок → остатки сходятся автоматически.

### Операции

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `incomes` | доход + распределение | `amount_kopecks`, `kept_kopecks`, `family_kopecks`, `distributed_at` (NULL = «не распределено», проводок нет), `kept_wallet_id`/`family_wallet_id` (миграция 006 — явный кошелёк распределения, NULL = «по способу получения»), CHECK: kept+family=amount, `request_id` UNIQUE |
| `expenses` | расходы | `scope` (family/personal), `wallet_id`, `category_id`, `obligation_period_id` (без FK — цикл), `request_id` UNIQUE |
| `transfers` | переводы (не доход/не расход) | `from_wallet_id`/`to_wallet_id` (CHECK ≠), `obligation_period_id`, `request_id` UNIQUE |
| `goal_transactions` | операции над целями | `type` (reserve/return/usage), `wallet_id`, `request_id` UNIQUE |

### Обязательные платежи и напоминания

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `obligations` | шаблон регулярного платежа | `period_type` (monthly/annual/custom_days), `due_day` (0 = последний день месяца), `due_month`, `interval_days`, `planned_amount_kopecks` (ориентир, может быть NULL), `action` (pay/check), `pay_kind` (expense/transfer), `transfer_storage`, `wallet_id`, `remind_before_days`, `active` |
| `obligation_periods` | конкретные периоды (ленивая генерация) | `period_key` UNIQUE с obligation_id, `due_date`, `status` (pending/paid/checked/skipped), `expense_id` UNIQUE (не NULL = оплачено), `paid_amount_kopecks`. «Просрочено» = pending с прошедшей датой (отдельный статус не хранится) |
| `reminders` | напоминания | `date`, `text`, `member_id`, `status` (pending/done/postponed), `source` (manual/obligation), `source_period_id` UNIQUE (одно напоминание на период), `original_date` |
| `budget_guides` | месячные ориентиры (план) | `category_id`, `monthly_amount_kopecks`, `enabled`, UNIQUE (family, category) |

### План на месяц (миграция 005)

| Таблица | Назначение | Ключевые поля |
|---|---|---|
| `plan_items` | прогноз регулярных трат — операций и леджера не создаёт | `name`, `amount_kopecks` (> 0), `period_unit` (day/week/month), `period_n` («каждые N»), `category_id` (SET NULL), `enabled`. Прогноз в месяц: день — `× 30 / N`, неделя — `× 30 / (7·N)`, месяц — `÷ N`; месяц считается за 30 дней |

## Целостность (помимо FK)

- `CHECK`-ограничения на суммы (> 0), роли, статусы, принадлежность
  кошелька (family ↔ kubyshka, member ↔ personal).
- `incomes`: CHECK `kept + family = amount` только при `distributed_at`.
- Частичные UNIQUE-индексы: `request_id` операций (идемпотентность),
  `expense_id` периода (одна оплата на период), `source_period_id`
  напоминания.
- Транзакции: `withTransaction` в `src/db/index.js` поддерживает вложенные
  вызовы (счётчик `txDepth`) — доменные операции атомарны.

## Индексы

По датам и владельцам: `idx_ledger_wallet`, `idx_ledger_ref`,
`idx_ledger_family`, `idx_incomes_family`, `idx_expenses_family`,
`idx_expenses_scope`, `idx_transfers_family`, `idx_obperiods_family_due`,
`idx_reminders_family`, а также по `family_id` для справочников.

## Стартовое состояние (первый запуск, строго по ТЗ)

- Семья «Семья»; участники: Дарья (admin), Александр, Саша.
- Кубышка: «Кубышка — наличные», «Кубышка — карта»; личные кошельки
  каждого участника (наличные + карта).
- Цели: «Обучение Саши к сентябрю 2027» (200 000,00 ₽, 2027-09-01),
  «Резерв на здоровье», «Финансовая подушка безопасности» (без сумм).
- Обязательства-примеры: Квартира (10-е, Дарья), Кредит Альфа-Банка
  (15-е, Дарья), Проверить баланс кредита ВТБ (3-е, Александр,
  ориентир 6 000,00 ₽, action=check), Пополнить транспортную карту Саши
  (последний день месяца, pay_kind=transfer).
- Категории/источники/бюджеты **не создаются** — в Настройках есть
  кнопка «Заполнить примерами из ТЗ».

## Резервное копирование и перенос

Три способа создать копию (результат один — согласованная копия через
`VACUUM INTO`, корректная даже при работающем сервере):

```bash
npm run backup                    # вручную из консоли
```

- **Автоматически**: при старте сервера и далее раз в сутки (проверка каждые
  6 часов) — хранится 14 последних копий, старые удаляются. Выключается
  переменной `AUTO_BACKUP=0`, своя папка — `BACKUP_DIR`.
- **Из интерфейса**: Настройки → «Резервное копирование» → «Создать копию
  сейчас» и «Скачать резервную копию» (только для администратора, API:
  `GET/POST /api/backup`, `GET /api/backup/download?name=...`).

Файлы копий: `data/backups/treker-<дата>.db` (`npm run backup`).

Остановите сервер и скопируйте файл `.db` целиком — это полноценная копия.
