'use strict';
/** Точка входа: миграции, первичная инициализация, запуск HTTP-сервера. */
const config = require('./config');
const { migrate } = require('./db/migrate');
const { initIfNeeded, seedMissingCatalogs } = require('./domain/setup');
const { ensurePins } = require('./domain/auth');
const { createApp } = require('./server');

try {
  const applied = migrate();
  if (applied.length > 0) console.log(`[миграции] применены: ${applied.join(', ')}`);
  const init = initIfNeeded();
  if (init.initialized) console.log('[инициализация] создано семейное пространство (Дарья, Александр, Саша).');
  const seeded = seedMissingCatalogs();
  if (seeded.families > 0) {
    console.log(`[каталог] добавлены стартовые категории (${seeded.added_categories}) и источники доходов (${seeded.added_sources}).`);
  }
  const pinned = ensurePins();
  if (pinned > 0) console.log(`[авторизация] задан стартовый PIN для ${pinned} участник(а) — смените его в профиле.`);

  const app = createApp();
  const server = app.listen(config.port, () => {
    const mode = config.isDemo ? 'ДЕМОНСТРАЦИОННЫЕ данные' : 'рабочие данные';
    console.log(`«Кубышка» — семейный финансовый трекер запущен: http://localhost:${config.port}`);
    console.log(`База данных: ${config.dbPath} (${mode}); авторизация: ${config.authMode}`);
  });

  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (err) {
  console.error('Не удалось запустить сервер:', err);
  process.exit(1);
}
