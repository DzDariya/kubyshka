# REST API (docs/API.md)

Базовый адрес: `/api` (например `http://localhost:3000/api/health`).
Все ответы — JSON, коды: 200/201 — успех, 400 — ошибка данных,
401 — нет/не та сессия, 403 — нет прав, 404 — не найдено.

Формат ошибки: `{"error": "текст на русском", "code": "unauthorized"}`.

## Аутентификация

Заголовок запросов: `Authorization: Bearer <token>`.

**Публичные маршруты** (без сессии, всегда):

| Метод | Путь | Тело / ответ |
|---|---|---|
| GET | `/api/health` | `{ok, demo_mode, auth_mode}` |
| GET | `/api/auth/members` | участники для приветствия: `[{id, name, display_name, role, avatar…}]` — без финансовых данных |
| POST | `/api/auth/login` | `{member_id, pin, device?}` → `{token, member, session}` |
| POST | `/api/auth/recover` | `{member_id, code, new_pin}` → смена PIN по одноразовому коду; **роль не меняется** |
| POST | `/api/auth/telegram/login` | `{init_data}` → `{token, member}` — вход только для привязанного аккаунта, `init_data` проверяется HMAC-SHA256 (`WebAppData`), окно 24 ч |
| GET | `/api/auth/me` | без сессии → 401; с сессией → `{member, expires_at}` |
| GET | `/api/members/:id/avatar` | файл аватара (картинка, не JSON) |

**Сессионные маршруты** (требуют `Authorization`):

| Метод | Путь | Тело / ответ |
|---|---|---|
| POST | `/api/auth/logout` | отзывает текущую сессию → `{ok:true}` |
| GET | `/api/auth/sessions` | `{items:[{id, device, created_at, last_seen_at, expires_at, current}]}` — активные сессии (мультиустройство) |
| POST | `/api/auth/pin` | `{current_pin, new_pin}` — смена собственного PIN |
| POST | `/api/auth/members/:id/reset-pin` | `{new_pin}` — только admin; закрывает сессии участника |
| POST | `/api/auth/members/:id/recovery-codes` | только admin → `{member_id, codes:[...]}` (показываются один раз) |
| POST | `/api/auth/telegram/link` | `{init_data}` — привязка Telegram к своему аккаунту |
| POST | `/api/auth/telegram/unlink` | `{ok:true}` — отвязка |

`AUTH_MODE=required` (по умолчанию): любой непубличный путь без валидной
сессии → **401**. Подмена `X-Actor-Id` при живой сессии → **403**:
идентичность и роль определяются только токеном.

## Права (проверяются на сервере при каждом запросе)

- **admin** (Дарья): всё, включая `/api/settings`, `/api/family`,
  справочники, `/api/activity`, полную аналитику и все участники;
  управление кошельками семьи (создание, переименование, архив,
  удаление).
- **member** (Александр, Саша): своя «кубышка» (семейные кошельки,
  доходы, расходы, платежи, цели, аналитика) + строго свои личные
  кошельки/доходы/расходы. Чужие личные данные отфильтровываются в SQL
  по роли viewer — не на клиенте.
- Скрытое для member → **403**: `GET /api/activity` (активность семьи),
  `GET/POST/PATCH` `/api/settings`, `/api/family`, справочники,
  `POST /api/setup/fill-examples`, операции с чужими аватарами/профилями.

## Идемпотентность

Формы шлют `request_id` (UUID). При повторе того же `request_id` сервер
возвращает существующую запись: **200** + `idempotent_replay: true`;
при первом создании — **201**.

## Основные группы

| Методы | Путь | Назначение |
|---|---|---|
| GET | `/api/bootstrap` | всё для старта SPA: семья, участники (с `hide_balance`), настройки, кошельки, справочники |
| GET/POST/PATCH/DELETE | `/api/incomes`, `/api/incomes/:id` | доходы (`amount_kopecks`, `kept_kopecks`, `family_kopecks`, `received_at`, `storage_type`, `kept_wallet_id?`, `family_wallet_id?` — явный кошелёк распределения, `null`/не указан — «по способу получения») |
| POST | `/api/incomes/:id/distribute` | распределить «себе / в кубышку» |
| GET/POST/PATCH/DELETE | `/api/expected-incomes`, `/api/expected-incomes/:id` | ожидаемые поступления: `{title, amount_kopecks?, expected_date, status}` |
| POST | `/api/expected-incomes/:id/receive` | «Внести» → создаёт настоящий доход, статус `received` |
| GET/POST/PATCH/DELETE | `/api/expenses`, `/api/expenses/:id` | расходы (`scope`: family — только из кубышки, personal — только свой кошелёк) |
| GET/POST/PATCH/DELETE | `/api/transfers`, `/api/transfers/:id` | переводы (не доход и не расход) |
| GET/POST/PATCH/DELETE | `/api/wallets`, `/api/wallets/:id` | кошельки: остатки `{available, reserved, total}`, `has_operations`, `include_in_budget`, `credit_limit_kopecks`, `credit_limit_spent_kopecks` (= лимит − остаток); создание/правка/удаление — только admin. В POST: `name`, `owner_type` (`family`/`member`), `owner_member_id?`, `storage_type` (`cash`/`card`/`other`), `opening_kopecks?` — **начальный остаток** (целые копейки ≥ 0, не указан — пусто; у кредитной карты не указан + `credit_limit_kopecks` → карта открывается на весь лимит), `credit_limit_kopecks?` — **лимит карты** (копейки ≥ 0 или `null`), `include_in_budget?` (bool, по умолчанию true — остаток входит в «Всего»/«Свободный остаток»; false — остаток не входит, операции с кошельком считаются). В PATCH — любая комбинация `name` / `credit_limit_kopecks` / `include_in_budget` (пустое `null` снимает лимит; пустой объект — 400). Удалить можно только кошелёк без операций: пустой либо с одним начальным остатком (он исчезает вместе с кошельком); после операций — 400, остаётся архив |
| POST | `/api/wallets/:id/archive` | архивировать/вернуть кошелёк (остаток должен быть нулевым) |
| GET/POST/PATCH/DELETE | `/api/goals`, `/api/goals/:id/history` | цели и история операций |
| POST | `/api/goals/:id/{reserve,return,usage}` | резерв/возврат/целевое использование |
| GET/POST/PATCH/DELETE | `/api/obligations`, `/api/obligations/upcoming`, `/api/obligations/history` | регулярные платежи и периоды (`upcoming` отдаёт `wallet_id`, `responsible_member_id`, `pay_kind`) |
| POST | `/api/obligation-periods/:id/{pay,check,skip,undo}` | оплата (идемпотентно, одна операция): `{amount_kopecks?, wallet_id?, to_wallet_id? (для перевода), spent_at?, comment?, request_id?}` — оплата с **личного** кошелька создаёт личный расход владельца, с кубышки — семейный; проверка, пропуск, отмена |
| GET/POST/PATCH/DELETE | `/api/reminders`, `/api/reminders/:id/{done,postpone}` | напоминания |
| GET | `/api/summary` | сводка главной (`free_balance`: всего − резервы − обязательства − план на месяц, `free_balance_threshold_kopecks`, предупреждения) |
| GET | `/api/recommendation` | «сколько можно отложить»: кубышка − обязательства до горизонта − **максимум**(резерв темпа, план на месяц) → `recommended_kopecks`, `pace_reserve_kopecks`, `plan_monthly_kopecks`, `plan_reserve_kopecks`, пошаговое `explanation` |
| GET | `/api/analytics?monthKey=ГГГГ-ММ` | план/факт, динамика, прогноз, предупреждения; фильтры `monthKey`/`from`/`to` и `member` (= `memberId`); `by_category[]` — все видимые расходы периода (семейные + личные) с разбивкой `family_kopecks`/`personal_kopecks`, долей `pct` (от суммы расходов периода) и ориентиром; `balances.free_kopecks` — доступно в кубышке минус `plan_monthly_kopecks` |
| GET | `/api/tips` | финансовые подсказки (правила, без AI) |
| GET | `/api/activity` | активность семьи — **только admin** |
| GET/PUT/POST/DELETE | `/api/budgets` | месячные ориентиры (план по категориям) |
| GET/POST/PATCH/DELETE | `/api/plan`, `/api/plan/:id/enabled` | план на месяц: повторяющиеся траты `{name, amount_kopecks, period_unit: day|week|month, period_n, category_id?}` → `{items (+ spent_month_kopecks по категории), fact: {month, plan_kopecks, spent_kopecks, tracked_items} — факт текущего месяца по категориям пунктов, total_monthly_kopecks, obligations_monthly_kopecks, need_monthly_kopecks}`; GET — всем, изменения — admin |
| GET | `/api/icons` | `{items:[{key,label}]}` — галерея иконок категорий (SVG-спрайт `public/icons.svg`) |
| GET/POST/PATCH/DELETE | `/api/sources` | источники доходов: `name`, `icon` (ключ галереи), `color` |
| GET/POST/PATCH/DELETE | `/api/categories` | категории расходов: `name`, `icon`, `color`, `enabled` (admin) |
| GET/POST/PATCH/DELETE | `/api/members`, `/api/members/:id` | участники и роли (admin) |
| POST/GET/DELETE | `/api/members/:id/avatar`, `/api/members/:id/avatar/multi` | аватар: raw `image/png|jpeg|webp` ≤3 МБ / выбор из галереи |
| PATCH | `/api/members/:id/profile` | `{display_name?, accent_color?, hide_balance?}` — свои настройки (маска сумм — только у себя) |
| GET | `/api/mult-avatars` | галерея мульт-аватаров |
| GET/PATCH | `/api/family`, `/api/settings` | семья и настройки (`horizon_days`, `free_balance_threshold_kopecks`, `budget_warn_percent`) — admin |
| POST | `/api/setup/fill-examples` | «Заполнить примерами из ТЗ» — admin |
| GET/POST | `/api/backup` | список резервных копий (`backups`, `keep`) и создание новой — admin |
| GET | `/api/backup/download?name=…` | скачать копию файлом (имя валидируется внутри `data/backups/`) — admin |

## Денежные поля

Все суммы — целые копейки в полях с суффиксом `_kopecks`
(например `amount_kopecks: 150000` = 1 500,00 ₽). Клиент форматирует
«1 500,00 ₽», при включённой маске сумм — `••• •••,•• ₽`.

## Telegram

`TELEGRAM_BOT_TOKEN` не задан → `/api/auth/telegram/*` отвечает, что
Telegram не настроен (без ошибок). Схема проверки — README,
раздел «Telegram Mini App». Бот не создаётся; веб-версия от Telegram
не зависит.
