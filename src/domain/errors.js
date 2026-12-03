'use strict';
/** Ошибки приложения с HTTP-статусом и понятным русским сообщением. */
class AppError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.name = 'AppError';
  }
}

function badRequest(msg) {
  return new AppError(400, msg);
}
function notFound(msg) {
  return new AppError(404, msg);
}
function forbidden(msg) {
  return new AppError(403, msg);
}
function conflict(msg) {
  return new AppError(409, msg);
}
function unauthorized(msg) {
  return new AppError(401, msg);
}
function tooManyRequests(msg) {
  return new AppError(429, msg);
}

/** Проверить условие и бросить 400, если не выполнено */
function requireCondition(cond, msg) {
  if (!cond) throw badRequest(msg);
}

/** Валидация даты ISO */
function requireDateISO(value, fieldName) {
  const { isISODate } = require('../dateutil');
  if (!isISODate(value)) throw badRequest(`Поле «${fieldName}» должно быть датой в формате ГГГГ-ММ-ДД.`);
  return value;
}

/** Валидация суммы в копейках */
function requireKopecks(value, fieldName, { allowZero = false, allowNegative = false } = {}) {
  const { isKopecks } = require('../money');
  if (!isKopecks(value, { allowZero, allowNegative })) {
    throw badRequest(`Поле «${fieldName}» должно быть целым числом копеек${allowNegative ? '' : ' больше нуля'}.`);
  }
  return value;
}

/** Непустая строка */
function requireString(value, fieldName, { maxLength = 500 } = {}) {
  if (typeof value !== 'string' || !value.trim()) {
    throw badRequest(`Поле «${fieldName}» обязательно.`);
  }
  const s = value.trim();
  if (s.length > maxLength) throw badRequest(`Поле «${fieldName}» слишком длинное (макс. ${maxLength}).`);
  return s;
}

module.exports = { AppError, badRequest, notFound, forbidden, conflict, unauthorized, tooManyRequests, requireCondition, requireDateISO, requireKopecks, requireString };
