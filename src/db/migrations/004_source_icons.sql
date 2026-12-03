-- 004_source_icons.sql — галерея иконок и для источников доходов (ТЗ п.20):
-- у источников доходов появляются значок и цвет, как у категорий расходов.
ALTER TABLE income_sources ADD COLUMN icon TEXT;
ALTER TABLE income_sources ADD COLUMN color TEXT;
