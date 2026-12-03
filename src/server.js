'use strict';
/** Фабрика Express-приложения (вызывается сервером и тестами). */
const path = require('node:path');
const express = require('express');
const config = require('./config');
const { AppError } = require('./domain/errors');
const apiRoutes = require('./api/routes');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '200kb' }));

  // Необязательный API-токен для будущего бота
  app.use('/api', (req, res, next) => {
    if (config.apiToken) {
      const auth = req.get('authorization') || '';
      if (auth !== `Bearer ${config.apiToken}`) {
        return res.status(401).json({ error: 'Требуется авторизация (API-токен).' });
      }
    }
    next();
  });

  app.use('/api', apiRoutes);

  // API-404
  app.use('/api', (req, res) => res.status(404).json({ error: 'Неизвестный метод API.' }));

  // Статика интерфейса + SPA-fallback
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(express.static(publicDir));
  // Фирменная монограмма хранится в корне проекта (monogramma.png) — отдаём её
  // отдельным маршрутом, иначе SPA-fallback вернул бы HTML вместо картинки
  app.get('/monogramma.png', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'monogramma.png'));
  });
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  // Централизованная обработка ошибок
  app.use((err, req, res, next) => {
    handleError(err, res);
  });

  return app;
}

function handleError(err, res) {
  if (err instanceof AppError) {
    return res.status(err.status).json({ error: err.message });
  }
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Некорректный JSON в запросе.' });
  }
  if (err && String(err.message || '').includes('UNIQUE constraint failed')) {
    return res.status(409).json({ error: 'Такая запись уже существует (повторная отправка формы).' });
  }
  if (err && String(err.message || '').includes('CHECK constraint failed')) {
    return res.status(400).json({ error: `Нарушение ограничения данных: ${err.message}` });
  }
  if (err && String(err.message || '').includes('FOREIGN KEY constraint failed')) {
    return res.status(400).json({ error: 'Связанная запись не найдена.' });
  }
  console.error('[ошибка]', err);
  return res.status(500).json({ error: 'Внутренняя ошибка сервера. Подробности — в консоли сервера.' });
}

module.exports = { createApp, handleError };
