'use strict';
/** Тесты работы с деньгами: разбор и форматирование копеек. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseAmountToKopecks, formatKopecks, formatRub, isKopecks } = require('../src/money');

test('разбор сумм в копейки', () => {
  assert.equal(parseAmountToKopecks('1234'), 123400);
  assert.equal(parseAmountToKopecks('1234.56'), 123456);
  assert.equal(parseAmountToKopecks('1234,5'), 123450);
  assert.equal(parseAmountToKopecks('1 234,56'), 123456);
  assert.equal(parseAmountToKopecks('1 234'), 123400);
  assert.equal(parseAmountToKopecks(850), 85000);
  assert.equal(parseAmountToKopecks('0,01'), 1);
  assert.equal(parseAmountToKopecks('10 000,00'), 1000000);
  assert.equal(parseAmountToKopecks('abc'), null);
  assert.equal(parseAmountToKopecks('1.234.56'), null);
  assert.equal(parseAmountToKopecks(''), null);
  assert.equal(parseAmountToKopecks('1.999'), null); // не более 2 знаков
});

test('форматирование копеек', () => {
  assert.equal(formatKopecks(123456), '1 234,56');
  assert.equal(formatKopecks(0), '0,00');
  assert.equal(formatKopecks(5), '0,05');
  assert.equal(formatKopecks(-123456), '-1 234,56');
  assert.equal(formatRub(123456), '1 234,56 ₽');
});

test('округление исключено: формат→разбор→формат', () => {
  const samples = [1, 99, 100, 123456789, 10000000];
  for (const k of samples) {
    assert.equal(parseAmountToKopecks(formatKopecks(k)), k);
  }
});

test('валидация копеек', () => {
  assert.ok(isKopecks(100));
  assert.ok(!isKopecks(100.5));
  assert.ok(!isKopecks(-1));
  assert.ok(isKopecks(0, { allowZero: true }));
  assert.ok(isKopecks(-5, { allowNegative: true }));
});
