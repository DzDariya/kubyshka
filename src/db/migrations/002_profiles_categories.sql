-- 002_profiles_categories.sql — персонализация участников и оформление категорий.
--   * участники: имя отображения, аватар (файл/мульт/инициалы), цветовой акцент;
--     тема оформления хранится на устройстве (настройка профиля), не в БД;
--   * категории: значок, цвет, включение/отключение (архив уже есть);
--   * файлы аватаров лежат в data/avatars/ и переживают перезапуск приложения.

ALTER TABLE members ADD COLUMN display_name TEXT;
ALTER TABLE members ADD COLUMN avatar_kind TEXT NOT NULL DEFAULT 'initials'
  CHECK (avatar_kind IN ('initials', 'upload', 'multi'));
ALTER TABLE members ADD COLUMN avatar_file TEXT;
ALTER TABLE members ADD COLUMN multi_avatar TEXT;
ALTER TABLE members ADD COLUMN accent_color TEXT;

ALTER TABLE categories ADD COLUMN icon TEXT;
ALTER TABLE categories ADD COLUMN color TEXT;
ALTER TABLE categories ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1));
