'use strict';
/**
 * Калькулятор сумм в полях ввода (public/calc.js) — ТЗ-доработка:
 * в полях сумм можно писать выражения «800 + 200», «79 000 - 10 000».
 * Модуль без зависимостей — читается require-ом прямо из public/.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const Calc = require('../public/calc.js');

test('простая сумма ведёт себя как раньше', () => {
  assert.equal(Calc.parseAmountKopecks('1000'), 100000);
  assert.equal(Calc.parseAmountKopecks('1000,50'), 100050);
  assert.equal(Calc.parseAmountKopecks('1000.5'), 100050);
  assert.equal(Calc.parseAmountKopecks('  1 000 '), 100000, 'пробелы разрядов');
  assert.equal(Calc.parseAmountKopecks('1\u00A0000'), 100000, 'неразрывный пробел');
  assert.equal(Calc.parseAmountKopecks(42), 4200, 'число тоже принимается');
  assert.equal(Calc.parseAmountKopecks('0'), 0);
});

test('выражения: калькулятор в поле суммы', () => {
  assert.equal(Calc.parseAmountKopecks('800 + 200'), 100000);
  assert.equal(Calc.parseAmountKopecks('800+200'), 100000);
  assert.equal(Calc.parseAmountKopecks('79 000 - 10 000'), 6900000, 'остаток дохода без ручного счёта');
  assert.equal(Calc.parseAmountKopecks('(1000 - 200) / 2'), 40000, 'приоритет операций и скобки');
  assert.equal(Calc.parseAmountKopecks('2 * 3 + 4'), 1000);
  assert.equal(Calc.parseAmountKopecks('2 * (3 + 4)'), 1400);
  assert.equal(Calc.parseAmountKopecks('100 / 3'), 3333, 'округление до копеек');
  assert.equal(Calc.parseAmountKopecks('1000 + 50,5'), 105050, 'выражение с запятой');
  assert.equal(Calc.parseAmountKopecks('800 + 200.99'), 100099);
});

test('мусор и границы отклоняются → null', () => {
  assert.equal(Calc.parseAmountKopecks(''), null);
  assert.equal(Calc.parseAmountKopecks('   '), null);
  assert.equal(Calc.parseAmountKopecks(null), null);
  assert.equal(Calc.parseAmountKopecks(undefined), null);
  assert.equal(Calc.parseAmountKopecks('abc'), null);
  assert.equal(Calc.parseAmountKopecks('12x'), null, 'хвост после числа');
  assert.equal(Calc.parseAmountKopecks('5/0'), null, 'деление на ноль');
  assert.equal(Calc.parseAmountKopecks('-10'), null, 'отрицательные суммы не вводятся');
  assert.equal(Calc.parseAmountKopecks('10..2'), null);
  assert.equal(Calc.parseAmountKopecks('()'), null);
  assert.equal(Calc.parseAmountKopecks('1e5'), null, 'экспонента не принимается');
  assert.equal(Calc.parseAmountKopecks('DROP TABLE'), null, 'буквы и SQL — отклон');
  assert.equal(Calc.parseAmountKopecks('(800+200'), null, 'незакрытая скобка');
});
