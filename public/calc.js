'use strict';
/**
 * Калькулятор сумм для полей ввода (расходы, доходы, переводы, цели...).
 *
 * Вместо «800» можно написать выражение: «800 + 200», «(1000 - 200) / 2» —
 * результат посчитается при сохранении. Поддерживаются числа (запятая или
 * точка как разделитель), операции + - * /, скобки и унарный минус.
 * Возвращает целые копейки либо null, если ввод некорректен
 * (как раньше возвращал null простая сумма).
 *
 * Модуль работает и в браузере (window.Calc, подключается в index.html
 * до app.js), и в тестах (require('../public/calc.js')).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Calc = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Строка → копейки (целое) либо null */
  function parseAmountKopecks(input) {
    if (typeof input === 'number') input = String(input);
    const raw = String(input ?? '').trim().replace(/[\s\u00A0\u202F]/g, '');
    if (!raw) return null;
    // допустимые символы — цифры, разделитель, операторы и скобки; буквы/прочее отвергаются
    if (!/^[\d.,+\-*/()]+$/.test(raw)) return null;
    const s = raw.replace(/,/g, '.');
    const st = { pos: 0 };
    const peek = () => s[st.pos];

    function readNumber() {
      const m = /^(\d+(\.\d+)?|\.\d+)/.exec(s.slice(st.pos));
      if (!m) return null;
      st.pos += m[0].length;
      return Number(m[0]);
    }

    // множитель: число | (выражение) | унарный знак
    function factor() {
      const c = peek();
      if (c === '(') {
        st.pos += 1;
        const v = expression();
        if (v === null || peek() !== ')') return null;
        st.pos += 1;
        return v;
      }
      if (c === '-' || c === '+') {
        st.pos += 1;
        const v = factor();
        if (v === null) return null;
        return c === '-' ? -v : v;
      }
      return readNumber();
    }

    // произведение/деление
    function term() {
      let v = factor();
      if (v === null) return null;
      while (peek() === '*' || peek() === '/') {
        const op = s[st.pos];
        st.pos += 1;
        const r = factor();
        if (r === null) return null;
        v = op === '*' ? v * r : v / r;
      }
      return v;
    }

    // сложение/вычитание (верхний уровень)
    function expression() {
      let v = term();
      if (v === null) return null;
      while (peek() === '+' || peek() === '-') {
        const op = s[st.pos];
        st.pos += 1;
        const r = term();
        if (r === null) return null;
        v = op === '+' ? v + r : v - r;
      }
      return v;
    }

    const value = expression();
    if (value === null || st.pos !== s.length) return null;      // не разобрано до конца: «10..2», «12x»
    if (!Number.isFinite(value) || value < 0) return null;       // деление на 0, отрицательные суммы
    return Math.round(value * 100);
  }

  return { parseAmountKopecks };
}));
