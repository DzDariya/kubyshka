'use strict';
/** Даты: хранение — строки ISO 'YYYY-MM-DD', отображение — русский формат на клиенте. */

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Сегодняшняя дата в локальной таймзоне сервера (семьи) */
function todayISO(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function isISODate(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
}

function addDaysISO(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  const dt = new Date(y, m - 1, d + days);
  return todayISO(dt);
}

/** Разница в днях: b - a */
function daysBetweenISO(a, b) {
  const [ya, ma, da] = a.split('-').map(Number);
  const [yb, mb, db] = b.split('-').map(Number);
  return Math.round((Date.UTC(yb, mb - 1, db) - Date.UTC(ya, ma - 1, da)) / 86400000);
}

function daysInMonth(year, month1) {
  return new Date(year, month1, 0).getDate();
}

/**
 * Дата срабатывания в месяце: day=0 означает последний день месяца,
 * day=31 в феврале clamp'ится к последнему дню (ТЗ п.7).
 */
function dueDateInMonth(year, month1, day) {
  const last = daysInMonth(year, month1);
  const d = day === 0 || day > last ? last : Math.max(1, day);
  return `${year}-${pad2(month1)}-${pad2(d)}`;
}

/** Ключ периода для обязательства */
function periodKey(periodType, dateISO, anchorISO) {
  if (periodType === 'monthly') return dateISO.slice(0, 7); // YYYY-MM
  if (periodType === 'annual') return dateISO.slice(0, 4); // YYYY
  if (periodType === 'custom_days') {
    // порядковый номер периода от даты создания
    return `d${Math.floor(daysBetweenISO(anchorISO, dateISO) / 1)}`;
  }
  return dateISO;
}

/** Начало и конец месяца по ключу 'YYYY-MM' */
function monthRange(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const last = daysInMonth(y, m);
  return { from: `${y}-${pad2(m)}-01`, to: `${y}-${pad2(m)}-${pad2(last)}` };
}

function prevMonthKey(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${pad2(m - 1)}`;
}

/** Список ключей месяцев: n месяцев, ending включительно (ending = 'YYYY-MM') */
function monthKeysBack(ending, n) {
  const [y, m] = ending.split('-').map(Number);
  const out = [];
  let cy = y;
  let cm = m;
  for (let i = 0; i < n; i++) {
    out.unshift(`${cy}-${pad2(cm)}`);
    cm -= 1;
    if (cm === 0) {
      cm = 12;
      cy -= 1;
    }
  }
  return out;
}

module.exports = {
  todayISO,
  isISODate,
  addDaysISO,
  daysBetweenISO,
  daysInMonth,
  dueDateInMonth,
  periodKey,
  monthRange,
  prevMonthKey,
  monthKeysBack,
  pad2,
};
