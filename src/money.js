'use strict';
/**
 * Работа с деньгами: только целые копейки (integer).
 * Никаких плавающих точек в финансовых расчётах (ТЗ п.2.6).
 */

/** Проверка, что значение — целое число копеек (допускается 0, если разрешено) */
function isKopecks(v, { allowZero = false, allowNegative = false } = {}) {
  if (!Number.isInteger(v)) return false;
  if (!allowNegative && v < 0) return false;
  if (!allowZero && v === 0) return false;
  return true;
}

/**
 * Разбор пользовательского ввода в копейки.
 * Принимает: 1234, "1234", "1234.56", "1 234,56", "1 234", "1234,5".
 * Возвращает целое число копеек или null, если строка не является суммой.
 */
function parseAmountToKopecks(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) return null;
    // число в рублях → копейки через строковое разбиение, без float-арифметики
    return parseAmountToKopecks(String(input));
  }
  if (typeof input !== 'string') return null;
  let s = input.trim().replace(/[\s  ]/g, '');
  if (!s) return null;
  s = s.replace(',', '.');
  if (!/^-?\d+(\.\d{1,2})?$/.test(s)) return null;
  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  const [intPart, fracPart = ''] = s.split('.');
  const frac = (fracPart + '00').slice(0, 2);
  const kopecks = Number(intPart) * 100 + Number(frac);
  if (!Number.isSafeInteger(kopecks)) return null;
  return neg ? -kopecks : kopecks;
}

/** Форматирование копеек в строку вида "1 234,56" (без знака валюты) */
function formatKopecks(kopecks) {
  if (!Number.isInteger(kopecks)) return '';
  const neg = kopecks < 0;
  const abs = Math.abs(kopecks);
  const intPart = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  const grouped = String(intPart).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${neg ? '-' : ''}${grouped},${frac}`;
}

/** Форматирование в строку с валютой: "1 234,56 ₽" */
function formatRub(kopecks) {
  const s = formatKopecks(kopecks);
  return s === '' ? s : `${s} ₽`;
}

module.exports = { isKopecks, parseAmountToKopecks, formatKopecks, formatRub };
