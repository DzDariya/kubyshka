'use strict';
/* ============================================================================
   «Кубышка» — библиотека диаграмм для быстрого обзора списков, историй и
   аналитики. Без внешних зависимостей: столбчатые (SVG), круговые (SVG),
   горизонтальные полосы (HTML). Палитра приложения (#173C30 / #B99A59 /
   #E8E0D0 + служебные цвета), без сине-фиолетовых оттенков.

   Маска сумм («скрывать суммы», ТЗ п.14) учитывается: подписи значений
   берутся через fmt() приложения, поэтому при включённой маске диаграммы
   показывают только форму распределения, а суммы заменяются на «•••».
   ============================================================================ */
const Charts = (() => {
  const PALETTE = ['#B99A59', '#173C30', '#2E6B54', '#A8443C', '#96762A', '#4E7F6B', '#8C8471', '#C9B98F'];
  const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

  const esc = (s) => (typeof h === 'function' ? h(s) : String(s ?? ''));
  const money = (k) => (typeof fmt === 'function' ? fmt(k) : String(k));
  const masked = () => typeof sumsHidden === 'function' && sumsHidden();

  /** Компактная подпись значения над столбцом: «431,7 тыс», «1,2 млн» */
  function shortMoney(k) {
    if (masked()) return '•••';
    if (k === null || k === undefined || !Number.isFinite(Number(k))) return '';
    const rub = Number(k) / 100;
    const abs = Math.abs(rub);
    const sign = rub < 0 ? '−' : '';
    if (abs >= 1000000) return `${sign}${(abs / 1000000).toFixed(1)} млн`;
    if (abs >= 10000) return `${sign}${Math.round(abs / 1000)} тыс`;
    if (abs >= 1000) return `${sign}${(abs / 1000).toFixed(1)} тыс`;
    return `${sign}${Math.round(abs)} ₽`;
  }

  /** Пустое состояние диаграммы */
  function empty(text = 'Пока нет данных для диаграммы') {
    return `<p class="chart-empty">${esc(text)}</p>`;
  }

  /** Последние N месяцев: [{ key: '2026-12', label: 'дек' }] */
  function monthsBack(count) {
    const out = [];
    const now = new Date();
    for (let i = count - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      out.push({
        key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`,
        label: MONTHS_SHORT[d.getMonth()],
        year: d.getFullYear(),
      });
    }
    return out;
  }

  /** Короткая подпись ключа месяца '2026-12' → 'дек' */
  function monthLabel(key) {
    const mm = Number(String(key || '').slice(5, 7));
    return MONTHS_SHORT[mm - 1] || String(key || '');
  }

  /** Суммирование по ключу: groupSum(rows, r => r.x, r => r.amount) → Map */
  function groupSum(rows, keyOf, valOf) {
    const m = new Map();
    (rows || []).forEach((r) => {
      const k = keyOf(r);
      m.set(k, (m.get(k) || 0) + (Number(valOf(r)) || 0));
    });
    return m;
  }

  /** Топ-N групп по сумме + объединение остального в «Прочее» (для диаграмм) */
  function topGroups(rows, keyOf, valOf, limit = 6, restLabel = 'Прочее') {
    const m = groupSum(rows, keyOf, valOf);
    const all = [...m.entries()].map(([label, value]) => ({ label, value }))
      .sort((a, b) => b.value - a.value);
    if (all.length <= limit) return all;
    const head = all.slice(0, limit - 1);
    const rest = all.slice(limit - 1).reduce((s, x) => s + x.value, 0);
    return [...head, { label: `${restLabel} (${all.length - head.length})`, value: rest }];
  }

  /** Легенда для столбчатых диаграмм */
  function legend(series) {
    const keys = (series || []).map((s) =>
      `<span class="ch-key"><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join('');
    return keys ? `<div class="ch-legend">${keys}</div>` : '';
  }

  /** Карточка-обёртка диаграммы */
  function card({ title, hint = '', body = '' }) {
    return `<div class="card chart-card">
      <div class="chart-head"><h2>${esc(title)}</h2>${hint ? `<span class="muted">${esc(hint)}</span>` : ''}</div>
      ${body}
    </div>`;
  }

  /** Ряд карточек-диаграмм (адаптивная сетка) */
  function row(...cards) {
    return `<div class="charts-row">${cards.join('')}</div>`;
  }

  /* ------------------------- столбчатая диаграмма (SVG) ------------------- */
  /** columns({ labels, series: [{ name, values, color }], height, format })
      labels — подписи оси X; format — формат подписей значений (по умолчанию
      компактные деньги). Пустые данные → состояние «Нет данных». */
  function columns({ labels = [], series = [], height = 190, format = null } = {}) {
    const fmtV = format || shortMoney;
    const n = labels.length;
    const vals = series.flatMap((s) => s.values || []);
    if (!n || !series.length || !vals.some((v) => Number(v) > 0)) return empty('Нет данных за период');
    const max = Math.max(...vals.map((v) => Math.abs(Number(v) || 0)), 1);

    const W = 640;
    const PAD_T = 22;
    const PAD_B = 26;
    const PAD_X = 6;
    const plotH = height - PAD_T - PAD_B;
    const plotW = W - PAD_X * 2;
    const groupW = plotW / n;
    const barW = Math.max(5, Math.min(34, (groupW * 0.6) / series.length));
    const showValues = !masked() && groupW >= 64;

    let g = '';
    // горизонтальная сетка + подпись максимума
    [0.5, 1].forEach((f) => {
      const y = PAD_T + plotH * (1 - f);
      g += `<line x1="${PAD_X}" y1="${y.toFixed(1)}" x2="${W - PAD_X}" y2="${y.toFixed(1)}" stroke="currentColor" stroke-opacity="0.14" stroke-width="1"/>`;
      if (showValues) {
        g += `<text x="${W - PAD_X}" y="${(y - 4).toFixed(1)}" text-anchor="end" class="ch-axis">${esc(fmtV(max * f))}</text>`;
      }
    });

    labels.forEach((lb, i) => {
      const cx = PAD_X + groupW * i + groupW / 2;
      const groupWidth = barW * series.length;
      series.forEach((s, si) => {
        const raw = s.values && s.values[i];
        const v = Math.abs(Number(raw) || 0);
        const hgt = v > 0 ? Math.max(2, (v / max) * plotH) : 0;
        const x = cx - groupWidth / 2 + si * barW;
        const y = PAD_T + plotH - hgt;
        const color = s.color || PALETTE[si % PALETTE.length];
        if (hgt > 0) {
          g += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.max(2, barW - 3).toFixed(1)}" height="${hgt.toFixed(1)}" rx="3" fill="${color}">` +
            `<title>${esc(s.name)} · ${esc(lb)}: ${esc(money(raw))}</title></rect>`;
          if (showValues) {
            g += `<text x="${(x + (barW - 3) / 2).toFixed(1)}" y="${(y - 5).toFixed(1)}" text-anchor="middle" class="ch-val">${esc(fmtV(v))}</text>`;
          }
        }
      });
      g += `<text x="${cx.toFixed(1)}" y="${height - 8}" text-anchor="middle" class="ch-lbl">${esc(lb)}</text>`;
    });

    return `<svg class="chart-svg" viewBox="0 0 ${W} ${height}" role="img" aria-label="Столбчатая диаграмма">${g}</svg>`;
  }

  /* --------------------------- круговая диаграмма (SVG) ------------------- */
  /** donut({ items: [{ label, value, color?, display? }], centerLabel }) */
  function donut({ items = [], centerLabel = '' } = {}) {
    const list = (items || []).filter((it) => Number(it.value) > 0);
    const total = list.reduce((s, it) => s + (Number(it.value) || 0), 0);
    if (!list.length || total <= 0) return empty('Нет данных за период');

    const R = 58;
    const C = 2 * Math.PI * R;
    let offset = 0;
    let segs = '';
    list.forEach((it, i) => {
      const frac = (Number(it.value) || 0) / total;
      const len = frac * C;
      const color = it.color || PALETTE[i % PALETTE.length];
      const valueText = it.display || money(it.value);
      segs += `<circle cx="84" cy="84" r="${R}" fill="none" stroke="${color}" stroke-width="24" ` +
        `stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${(C - offset).toFixed(2)}" ` +
        `transform="rotate(-90 84 84)"><title>${esc(it.label)}: ${esc(valueText)} · ${Math.round(frac * 100)}%</title></circle>`;
      offset += len;
    });

    const legendRows = list.map((it, i) => {
      const frac = (Number(it.value) || 0) / total;
      const color = it.color || PALETTE[i % PALETTE.length];
      return `<div class="dl-row">
        <i style="background:${color}"></i>
        <span class="dl-name" title="${esc(it.label)}">${esc(it.label)}</span>
        <span class="dl-val">${esc(it.display || money(it.value))} <span class="dl-pct">${Math.round(frac * 100)}%</span></span>
      </div>`;
    }).join('');

    return `<div class="donut-wrap">
      <svg class="donut-svg" viewBox="0 0 168 168" role="img" aria-label="Круговая диаграмма">
        <circle cx="84" cy="84" r="${R}" fill="none" stroke="currentColor" stroke-opacity="0.10" stroke-width="24"/>
        ${segs}
        ${centerLabel ? `<text x="84" y="89" text-anchor="middle" class="donut-center">${esc(centerLabel)}</text>` : ''}
      </svg>
      <div class="donut-legend">${legendRows}</div>
    </div>`;
  }

  /* ------------------ горизонтальные полосы (HTML, адаптивно) ------------- */
  /** hbars({ items: [{ label, value, color?, display?, icon? }] }) —
      иконка перед названием, полоса, значение справа. */
  function hbars({ items = [] } = {}) {
    const list = (items || []).filter((it) => it && it.label !== undefined && it.label !== '');
    if (!list.length) return empty('Нет данных за период');
    const max = Math.max(...list.map((it) => Math.abs(Number(it.value) || 0)), 1);
    const anyValue = list.some((it) => Number(it.value) > 0);
    if (!anyValue) return empty('Нет данных за период');

    const rows = list.map((it, i) => {
      const v = Number(it.value) || 0;
      const color = it.color || PALETTE[i % PALETTE.length];
      // составная полоса: сегменты (например, «доступно» + «зарезервировано»)
      const segs = Array.isArray(it.segments) && it.segments.length
        ? it.segments.filter((s) => Number(s.value) > 0) : null;
      let track;
      if (segs && segs.length) {
        const inner = segs.map((s) => {
          const pct = (Math.abs(Number(s.value) || 0) / max) * 100;
          return `<span class="hb-fill" style="width:${pct.toFixed(1)}%;background:${s.color || color}" title="${esc(s.title || '')}: ${esc(money(s.value))}"></span>`;
        }).join('');
        track = `<span class="hb-track hb-track-stack">${inner}</span>`;
      } else {
        const pct = Math.max(v > 0 ? 2 : 0, (Math.abs(v) / max) * 100);
        track = `<span class="hb-track"><span class="hb-fill" style="width:${pct.toFixed(1)}%;background:${color}"></span></span>`;
      }
      return `<div class="hb-row">
        <span class="hb-label" title="${esc(it.label)}">${it.icon || ''}${esc(it.label)}</span>
        ${track}
        <span class="hb-val">${esc(it.display || money(v))}</span>
      </div>`;
    }).join('');
    return `<div class="hb-list">${rows}</div>`;
  }

  return {
    PALETTE, MONTHS_SHORT,
    shortMoney, empty, monthsBack, monthLabel, groupSum, topGroups,
    legend, card, row, columns, donut, hbars, masked, money,
  };
})();
