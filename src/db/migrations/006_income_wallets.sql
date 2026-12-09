-- Явный выбор кошельков при распределении дохода.
-- Нужен, когда у участника несколько кошельков одного типа хранения
-- (например, дебетовая и кредитная карта): без выбора деньги уходили
-- на первый подходящий кошелёк. NULL — «по способу получения»
-- (как раньше: личный кошелёк участника / кубышка того же типа).
ALTER TABLE incomes ADD COLUMN kept_wallet_id INTEGER REFERENCES wallets(id) ON DELETE SET NULL;
ALTER TABLE incomes ADD COLUMN family_wallet_id INTEGER REFERENCES wallets(id) ON DELETE SET NULL;
