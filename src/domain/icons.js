'use strict';
/**
 * Единая библиотека иконок категорий (ТЗ п.20).
 * Ключи соответствуют <symbol id> в public/icons.svg — это не случайные эмодзи,
 * а целостный набор линейных иконок. Значок в БД хранится как:
 *   - ключ из ICON_KEYS  → рисуется из спрайта;
 *   - до 4 кодовых точек → легаси-эмодзи (старые категории и история сохраняются).
 */
const ICON_KEYS = [
  // еда
  'food', 'groceries', 'coffee', 'restaurant',
  // транспорт
  'transport', 'fuel', 'taxi', 'metro',
  // дом и счета
  'home', 'utilities', 'water', 'internet', 'phone',
  // здоровье и спорт
  'health', 'pharmacy', 'sport',
  // семья и образование
  'children', 'education', 'books',
  // одежда и красота
  'clothing', 'shoes', 'beauty',
  // подарки, питомцы, досуг
  'gifts', 'pets', 'movies', 'games', 'travel',
  // деньги и работа
  'finance', 'bank', 'salary', 'freelance', 'business', 'investment',
  'rental', 'cashback', 'refund', 'sale', 'savings', 'subscriptions',
  'second-job', 'gift-income',
  // прочее
  'other', 'taxes', 'credit', 'debt',
];

function isIconKey(value) {
  return ICON_KEYS.includes(String(value));
}

/** Валидный значок: ключ библиотеки или одиночное эмодзи (легаси) */
function isValidIcon(value) {
  if (value === null || value === undefined) return true;
  const s = String(value).trim();
  if (!s) return false;
  if (isIconKey(s)) return true;
  return [...s].length <= 4; // легаси-эмодзи
}

module.exports = { ICON_KEYS, isIconKey, isValidIcon };
