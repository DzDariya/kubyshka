'use strict';
/**
 * Конфигурация приложения.
 * Читает .env (если есть) и переменные окружения. Никаких секретов в коде.
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function loadDotEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) return;
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const key = m[1];
      let val = m[2];
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    /* .env не обязателен */
  }
}

loadDotEnv();

const args = process.argv.slice(2);
const demoByFlag = args.includes('--demo');
const demoByEnv = process.env.DEMO === '1' || process.env.DEMO === 'true';
const isDemo = demoByFlag || demoByEnv;

const dbPath = process.env.DB_PATH === ':memory:'
  ? ':memory:'
  : process.env.DB_PATH
    ? path.resolve(ROOT, process.env.DB_PATH)
    : path.join(ROOT, 'data', isDemo ? 'demo.db' : 'treker.db');

/**
 * Режим авторизации API:
 *   required (по умолчанию) — все /api, кроме публичных (login/recover/health), требуют сессию;
 *   optional — локальное доверенное окружение (legacy X-Actor-Id), используется только тестами.
 */
const authMode = (process.env.AUTH_MODE === 'optional') ? 'optional' : 'required';

const config = {
  root: ROOT,
  port: Number(process.env.PORT) || 3000,
  isDemo,
  dbPath,
  /** Режим авторизации API: required | optional (см. выше) */
  authMode,
  /** Токен бота — нужен только для проверки Telegram Mini App initData (бот пока не создаётся) */
  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  /** Срок жизни сессии, дней (несколько устройств на участника) */
  sessionTtlDays: Number(process.env.SESSION_TTL_DAYS) || 30,
  /** Необязательный токен для будущего бота (Authorization: Bearer ...) */
  apiToken: process.env.API_TOKEN || '',
  /** Горизонт планирования обязательств, дней (настраивается в настройках семьи) */
  defaultHorizonDays: 30,
  /** Сколько дней статистики нужно, чтобы считать расчёт уверенным */
  minDaysForForecast: 45,
  dataDir: path.join(ROOT, 'data'),
};

module.exports = config;
