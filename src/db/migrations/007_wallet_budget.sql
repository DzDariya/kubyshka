-- Кошелёк в общем бюджете + лимит кредитной карты (доработка «КК Сбер»).
--
-- include_in_budget = 0 — остаток кошелька НЕ входит в «Всего» и «Свободный
-- остаток» (это чужие деньги банка), но операции с кошельком (доходы, расходы,
-- оплаты обязательств) учитываются как обычно.
--
-- credit_limit_kopecks — лимит кредитной карты: сколько банк разрешил тратить.
-- «Доступно к трате» = остаток кошелька; «потрачено» = лимит − остаток.
-- NULL — лимита нет (дебетовая карта, наличные).

ALTER TABLE wallets ADD COLUMN include_in_budget INTEGER NOT NULL DEFAULT 1
  CHECK (include_in_budget IN (0, 1));

ALTER TABLE wallets ADD COLUMN credit_limit_kopecks INTEGER
  CHECK (credit_limit_kopecks IS NULL OR credit_limit_kopecks >= 0);