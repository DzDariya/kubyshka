'use strict';
/* «Кубышка» — клиентская часть (vanilla JS, без сборки).
   Вся финансовая логика — на сервере (src/domain), здесь только отображение и формы.
   Авторизация: сессионный токен (Bearer), идентичность берётся из сессии на сервере. */

/* ===================== вспомогательное ===================== */

const state = { boot: null, actor: null, me: null, revealed: false, icons: [], walletEditId: null };

const TOKEN_KEY = 'session_token';

function authToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
function setAuthToken(t) { if (t) localStorage.setItem(TOKEN_KEY, t); else localStorage.removeItem(TOKEN_KEY); }

/** Сервер сообщает, что сессия истекла: убираем токен и уходим на приветствие */
function sessionExpired() {
  setAuthToken('');
  state.me = null;
  state.boot = null;
  state.actor = null;
  location.hash = '#/welcome';
  toast('Сессия завершена — войдите снова.', 'error');
}

/* ===================== профили, аватары, темы ===================== */

/** Участник по имени (для строк истории, где приходит только member_name) */
function memberByName(name) {
  if (!name || !state.boot) return null;
  return state.boot.members.find((m) => m.name === name || m.display_name === name) || null;
}

function memberById(id) {
  if (!state.boot || id === null || id === undefined) return null;
  return state.boot.members.find((m) => m.id === Number(id)) || null;
}

function categoryByName(name) {
  if (!name || !state.boot) return null;
  return state.boot.categories.find((c) => c.name === name) || null;
}

/**
 * Аватар участника: загруженное фото, мульт-аватар или инициалы.
 * Привязан к профилю (member.id), поэтому обновляется везде автоматически.
 */
function avatarHtml(member, size = '') {
  if (!member) return '';
  const cls = size ? ` avatar-${size}` : '';
  const name = member.display_name || member.name;
  const acc = member.accent_color ? ` style="--accent-member:${h(member.accent_color)}"` : '';
  if (member.avatar_kind === 'upload' && member.avatar_url) {
    return `<span class="avatar${cls}"${acc}><img src="${h(member.avatar_url)}" alt="${h(name)}" loading="lazy"></span>`;
  }
  if (member.avatar_kind === 'multi' && member.multi_avatar_url) {
    return `<span class="avatar${cls}"${acc}><img src="${h(member.multi_avatar_url)}" alt="${h(name)}" loading="lazy"></span>`;
  }
  const initials = member.initials || (member.display_name || member.name || '?').slice(0, 2).toUpperCase();
  return `<span class="avatar avatar-initials${cls}"${acc}>${h(initials)}</span>`;
}

/** «аватар + имя» для строк истории */
function withAvatar(member, name) {
  if (!member) return h(name || '');
  return `<span class="with-avatar">${avatarHtml(member, 'sm')}${h(name || member.display_name || member.name)}</span>`;
}

/* Темы: light / dark / system — настройка хранится отдельно для каждого участника на устройстве */
const THEME_MODES = [
  { id: 'light', label: 'Светлая', icon: '☀' },
  { id: 'dark', label: 'Тёмная', icon: '☾' },
  { id: 'system', label: 'Системная', icon: '◐' },
];
const themeKey = (memberId) => `theme:${memberId ?? 'anon'}`;

function getThemeMode(memberId) {
  const v = localStorage.getItem(themeKey(memberId));
  return THEME_MODES.some((t) => t.id === v) ? v : 'system';
}

function resolvedTheme(mode) {
  if (mode === 'system') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  return mode;
}

function applyTheme(mode) {
  const root = document.documentElement;
  const resolved = resolvedTheme(mode);
  // плавное переключение темы через переход CSS-переменных
  root.dataset.theme = resolved;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0B1F1A' : '#173C30');
  const btn = $('#theme-btn');
  if (btn) {
    const m = THEME_MODES.find((t) => t.id === mode);
    btn.textContent = m ? m.icon : '◐';
    btn.title = `Тема: ${m ? m.label.toLowerCase() : mode} (нажать, чтобы переключить)`;
  }
}

function setThemeMode(mode, memberId = state.actor) {
  localStorage.setItem(themeKey(memberId), mode);
  applyTheme(mode);
}

function cycleTheme() {
  const cur = getThemeMode(state.actor);
  const next = THEME_MODES[(THEME_MODES.findIndex((t) => t.id === cur) + 1) % THEME_MODES.length].id;
  setThemeMode(next);
  const m = THEME_MODES.find((t) => t.id === next);
  toast(`Тема: ${m.label.toLowerCase()}`);
}

// системная тема подхватывается на лету
if (window.matchMedia) {
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (getThemeMode(state.actor) === 'system') applyTheme('system');
  });
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function h(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

/** Копейки → «1 234,56 ₽». Если включено «скрывать суммы» — маска
    (настройка участника хранится на сервере и действует на всех устройствах;
    администратор всегда видит реальные суммы, ТЗ п.14). */
function sumsHidden() {
  return !!(state.me && state.me.role !== 'admin' && state.me.hide_balance) && !state.revealed;
}

function fmt(k) {
  if (sumsHidden()) return '•••\u00A0•••,••\u00A0₽';
  if (k === null || k === undefined || !Number.isFinite(Number(k))) return '—';
  const n = Math.trunc(Number(k));
  const neg = n < 0;
  const abs = Math.abs(n);
  // разделитель разрядов — неразрывный пробел, чтобы «3 700 ₽» не переносилось строкой
  const int = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0');
  const frac = String(abs % 100).padStart(2, '0');
  return `${neg ? '−' : ''}${int},${frac}\u00A0₽`;
}

/**
 * Пользовательский ввод суммы → копейки (как на сервере).
 * Калькулятор (public/calc.js): «800 + 200», «(1000 - 200) / 2» → готовая сумма.
 */
function parseAmount(input) {
  return Calc.parseAmountKopecks(input);
}

/** Русские числительные: 1 расход, 2 расхода, 5 расходов */
function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const [y, m, d] = String(iso).slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
}

function todayISO() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `r-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

let toastTimer = null;
function toast(msg, kind = 'ok') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 4200);
}

async function api(path, { method = 'GET', body, auth = true } = {}) {
  // Любая запись (не GET) меняет данные на сервере: кэш bootstrap устаревает,
  // и следующий loadBoot() подтянет свежие кошельки/остатки. Иначе, например,
  // только что созданный кошелёк не появится в форме оплаты до перезагрузки.
  if (method !== 'GET') state.boot = null;
  const headers = { 'content-type': 'application/json' };
  const token = authToken();
  if (auth && token) headers['Authorization'] = `Bearer ${token}`;
  if (state.actor) headers['X-Actor-Id'] = String(state.actor);
  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch { data = {}; }
  if (!res.ok) {
    const err = new Error(data.error || `Ошибка сервера (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

function fail(err) {
  if (err && err.status === 401) { sessionExpired(); return; }
  toast(err && err.message ? err.message : 'Ошибка', 'error');
  console.error(err);
}

/** Формат размера файла для списка копий */
function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} Б`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} КБ`;
  return `${(n / (1024 * 1024)).toFixed(2)} МБ`;
}

/** Скачать файл резервной копии (запрос с токеном сессии → blob → сохранение) */
async function saveBackupFile(name) {
  const headers = {};
  const token = authToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (state.actor) headers['X-Actor-Id'] = String(state.actor);
  const res = await fetch(`/api/backup/download?name=${encodeURIComponent(name)}`, { headers });
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* не JSON */ }
    throw new Error(data.error || `Не удалось скачать копию (${res.status})`);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/* ===================== навигация ===================== */

const NAV = [
  ['main', 'Главная'],
  ['incomes', 'Доходы'],
  ['expenses', 'Расходы'],
  ['wallets', 'Кошельки и переводы'],
  ['obligations', 'Платежи'],
  ['plan', 'План на месяц'],
  ['goals', 'Цели и накопления'],
  ['analytics', 'Аналитика'],
  ['reminders', 'Напоминания'],
  ['settings', 'Настройки'],
];

const PAGES = {}; // заполняется ниже

function renderNav(active) {
  $('#nav').innerHTML = NAV.map(([key, label]) =>
    `<a href="#/${key}" class="${key === active ? 'active' : ''}">${label}</a>`).join('');
}

/** Кнопка «☰»: список разделов отдельной кнопкой (ТЗ: шапка с меню разделов) */
function renderSectionsMenu(active) {
  const box = $('#sections-menu');
  if (!box) return;
  box.innerHTML = `<div class="sections-title">Разделы</div>` + NAV.map(([key, label]) =>
    `<a href="#/${key}" class="${key === active ? 'active' : ''}">${label}</a>`).join('');
}

function closeMenus() {
  $('#sections-menu')?.classList.add('hidden');
  $('#profile-menu')?.classList.add('hidden');
}

async function route() {
  const key = (location.hash.replace(/^#\/?/, '') || 'main');
  // защита: без действующей сессии в приложение не попасть
  if (!state.me && !['welcome', 'login'].includes(key)) {
    location.hash = '#/welcome';
    return;
  }
  const page = PAGES[key] || PAGES.main;
  const active = PAGES[key] ? key : 'main';
  const isAuthScreen = active === 'welcome' || active === 'login' || active === 'members';
  renderNav(active);
  renderSectionsMenu(active);
  // на экранах входа прячем навигацию и чип профиля — глава экрана монограмма
  document.body.classList.toggle('auth', !state.me || isAuthScreen);
  const menuBtn = $('#menu-btn');
  if (menuBtn) menuBtn.classList.toggle('hidden', !state.me || isAuthScreen);
  const themeBtn = $('#theme-btn');
  if (themeBtn) themeBtn.classList.toggle('hidden', !state.me || isAuthScreen);
  const chip = $('#profile-chip');
  if (chip) chip.classList.toggle('hidden', !state.me || isAuthScreen);
  closeMenus();
  // новый узел приложения — убираем обработчики предыдущего рендера
  const old = $('#app');
  const app = old.cloneNode(false);
  old.replaceWith(app);
  app.classList.remove('page-enter');
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  try {
    await page(app);
    // плавное появление раздела
    void app.offsetWidth;
    app.classList.add('page-enter');
  } catch (err) {
    if (err.status === 401) { sessionExpired(); return; }
    app.innerHTML = `<div class="card"><b>Не удалось загрузить раздел.</b><p class="muted">${h(err.message)}</p>
      <button class="btn" onclick="location.reload()">Повторить</button></div>`;
    console.error(err);
  }
}

window.addEventListener('hashchange', route);

/** Повторный рендер текущей страницы без наработки обработчиков */
async function rerender(page) {
  const old = $('#app');
  const fresh = old.cloneNode(false);
  old.replaceWith(fresh);
  fresh.classList.add('page-enter');
  await page(fresh);
}

/* ===================== общие элементы ===================== */

function memberSelect(name, selected, { includeAll = false, allLabel = 'Все участники' } = {}) {
  const ms = state.boot.members;
  const opts = (includeAll ? `<option value="">${allLabel}</option>` : '')
    + ms.map((m) => `<option value="${m.id}" ${String(m.id) === String(selected) ? 'selected' : ''}>${h(m.name)}</option>`).join('');
  return `<select name="${name}">${opts}</select>`;
}

function walletSelect(name, wallets, selected, { filter = null, placeholder = null, withOwner = false } = {}) {
  const list = filter ? wallets.filter(filter) : wallets;
  const head = placeholder !== null ? `<option value="">${placeholder}</option>` : '';
  // с владельцем: в списке легко различить «кубышку» и личные кошельки
  const label = (w) => (withOwner
    ? `${w.owner_type === 'family' ? 'Кубышка' : h(w.owner_name)}: ${h(w.name)}`
    : h(w.name));
  const opts = list.map((w) =>
    `<option value="${w.id}" ${String(w.id) === String(selected) ? 'selected' : ''}>${label(w)} — ${fmt(w.available_kopecks)}</option>`).join('');
  return `<select name="${name}">${head}${opts}</select>`;
}

function categorySelect(name, cats, selected, { allowNone = true, noneLabel = 'Без категории', activeOnly = false } = {}) {
  // в формы новых операций попадают только включённые неархивные категории
  const list = activeOnly ? cats.filter((c) => c.enabled !== false && !c.archived) : cats;
  const head = allowNone ? `<option value="">${noneLabel}</option>` : '<option value="">— выберите —</option>';
  const opts = list.map((c) =>
    `<option value="${c.id}" ${String(c.id) === String(selected) ? 'selected' : ''}>${c.icon ? `${isIconKey(c.icon) ? '● ' : `${h(c.icon)} `}` : ''}${h(c.name)}</option>`).join('');
  return `<select name="${name}">${head}${opts}</select>`;
}

/** Чип категории со значком и цветом (история, аналитика) */
function categoryChip(cat, fallbackName = null) {
  if (!cat && !fallbackName) return '<span class="muted">без категории</span>';
  const name = cat ? cat.name : fallbackName;
  const icon = cat?.icon ? `<span class="cat-icon">${iconHtml(cat.icon)}</span>` : '';
  const dot = cat?.color ? `<span class="cat-dot" style="--cat-color:${h(cat.color)}"></span>` : '';
  return `<span class="cat-chip">${icon}${dot}${h(name)}</span>`;
}

function sourceSelect(name, sources, selected) {
  const opts = sources.map((s) =>
    `<option value="${s.id}" ${String(s.id) === String(selected) ? 'selected' : ''}>${h(s.name)}</option>`).join('');
  return `<select name="${name}"><option value="">— не указан —</option>${opts}</select>`;
}

function statusBadge(refStatus) {
  if (refStatus === 'undistributed') return '<span class="badge badge-warn">не распределено</span>';
  if (refStatus === 'posted') return '<span class="badge badge-ok">проведено</span>';
  return '';
}

function emptyBox(text) {
  return `<div class="empty">${text}</div>`;
}

/* ===================== галерея иконок (ТЗ п.20) ===================== */

function isIconKey(v) {
  return !!v && Array.isArray(state.icons) && state.icons.includes(String(v));
}

/** Значок: ключ из библиотеки → SVG из /icons.svg; иначе — легаси-эмодзи как есть */
function iconHtml(icon, cls = '') {
  if (!icon) return '';
  if (isIconKey(icon)) return `<svg class="ic ${cls}" aria-hidden="true"><use href="/icons.svg#${h(icon)}"></use></svg>`;
  return `<span class="emoji ${cls}">${h(icon)}</span>`;
}

/** Сетка выбора иконки: нажатием, с выделением выбранной */
function iconGalleryHtml(name, selected) {
  const keys = state.icons && state.icons.length ? state.icons : [];
  return `
    <div class="icon-gallery" data-icon-gallery="${h(name)}">
      <input type="hidden" name="${h(name)}" value="${h(selected || '')}">
      ${keys.map((k) => `
        <button type="button" class="icon-cell ${k === selected ? 'active' : ''}" data-icon-key="${h(k)}"
          title="${h(k)}" aria-label="Иконка ${h(k)}">${iconHtml(k)}</button>`).join('')}
    </div>
    <p class="form-hint">Нажмите на иконку, чтобы выбрать. Старые категории с эмодзи сохраняются без изменений.</p>`;
}

function wireIconGalleries(root) {
  $$('[data-icon-gallery]', root).forEach((g) => {
    g.addEventListener('click', (e) => {
      const cell = e.target.closest('.icon-cell');
      if (!cell) return;
      $$('.icon-cell', g).forEach((c) => c.classList.toggle('active', c === cell));
      $('input[type="hidden"]', g).value = cell.dataset.iconKey;
    });
  });
}

/** Коды восстановления показываются один раз — в модальном окне */
function showCodesModal(codes) {
  const modal = document.createElement('div');
  modal.className = 'modal';
  modal.innerHTML = `
    <div class="modal-card">
      <h3>Коды восстановления</h3>
      <p class="form-hint">Сохраните коды в надёжном месте — каждый код работает один раз.
        Старые непогашенные коды аннулированы. Коды выдаются только администратором
        и не меняют роль участника.</p>
      <ul class="codes-list">${codes.map((c) => `<li><code>${h(c)}</code></li>`).join('')}</ul>
      <div class="crop-actions">
        <button class="btn" type="button" id="codes-close">Закрыть</button>
        <button class="btn btn-primary" type="button" id="codes-copy">Скопировать все</button>
      </div>
    </div>`;
  document.body.appendChild(modal);
  const close = () => modal.remove();
  modal.querySelector('#codes-close').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  modal.querySelector('#codes-copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(codes.join('\n')); toast('Коды скопированы'); } catch { toast('Скопируйте вручную', 'error'); }
  });
}

/* ===================== Главная ===================== */

PAGES.main = async function (app) {
  const s = await api('/api/summary');
  const an = await api('/api/analytics').catch(() => null); // диаграммы: динамика 6 месяцев
  const t = s.totals;
  const rec = s.recommendation;

  const personalRows = s.personal_by_member.map((p) => `
    <div class="list-item">
      <span class="title with-avatar">${avatarHtml(memberByName(p.name), 'sm')}${h(p.name)}</span>
      <span>${fmt(p.total)}</span>
    </div>`).join('');

  const goalRows = s.goals.map((g) => {
    const pct = g.progress_pct ?? 0;
    return `
    <div class="list-item" style="display:block">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap">
        <span class="title">${h(g.name)}</span>
        <span>${fmt(g.saved_kopecks)}${g.target_amount_kopecks ? ` из ${fmt(g.target_amount_kopecks)}` : ''}</span>
      </div>
      <div class="progress ${pct >= 100 ? 'done' : ''}"><div style="width:${Math.min(100, pct)}%"></div></div>
      <div class="sub">${g.target_amount_kopecks ? `${pct}% · остаток ${fmt(g.remaining_kopecks)}` : 'цель без заданной суммы — заполните в разделе целей'}
      ${g.target_date ? ` · срок ${fmtDate(g.target_date)}` : ''}</div>
    </div>`;
  }).join('');

  const obRows = s.upcoming_obligations.length ? s.upcoming_obligations.map((o) => `
    <div class="list-item">
      <span>
        <span class="title">${h(o.name)}</span>
        <span class="sub"> · ${fmtDate(o.due_date)}${o.responsible_name ? ` · ${withAvatar(memberByName(o.responsible_name), o.responsible_name)}` : ''}</span>
        ${o.is_overdue ? '<span class="badge badge-danger">просрочено</span>' : ''}
        ${o.planned_amount_kopecks !== null ? `<span class="sub"> · ${fmt(o.planned_amount_kopecks)}</span>` : ''}
      </span>
      <span class="badge ${o.action === 'pay' ? 'badge-info' : ''}">${o.action_label}</span>
    </div>`).join('') : '<p class="muted">Ближайших обязательств нет.</p>';

  const remRows = s.reminders.length ? s.reminders.map((r) => `
    <div class="list-item">
      <span><span class="title">${h(r.text)}</span>
        <span class="sub"> · ${fmtDate(r.date)}${r.member_name ? ` · ${withAvatar(memberByName(r.member_name), r.member_name)}` : ''}</span>
        ${r.is_overdue ? '<span class="badge badge-danger">просрочено</span>' : ''}</span>
      <span class="badge">${r.status_label}</span>
    </div>`).join('') : '<p class="muted">Активных напоминаний на ближайшие 2 недели нет.</p>';

  const opRows = s.recent_operations.length ? s.recent_operations.map((op) => `
    <tr>
      <td>${fmtDate(op.date)}</td>
      <td>${h(op.title)}<div class="sub muted" style="font-size:12px">${h(op.subtitle || '')}</div></td>
      <td class="num">${op.kind === 'transfer' ? '<span class="muted">перемещение</span>' : fmt(op.amount_kopecks)}</td>
      <td>${statusBadge(op.ref_status)}</td>
    </tr>`).join('') : '';

  // диаграммы быстрого обзора: динамика по месяцам + распределение по кошелькам
  const mainSeries = an ? [
    { name: 'Доходы', color: '#2E6B54', values: an.months.map((m) => m.income_kopecks) },
    { name: 'Семейные расходы', color: '#A8443C', values: an.months.map((m) => m.family_expense_kopecks) },
  ] : [];
  const mainCharts = Charts.row(
    Charts.card({
      title: 'Доходы и расходы по месяцам',
      hint: '6 месяцев',
      body: an
        ? Charts.columns({ labels: an.months.map((m) => Charts.monthLabel(m.month)), series: mainSeries }) + Charts.legend(mainSeries)
        : Charts.empty('Нет данных за период'),
    }),
    Charts.card({
      title: 'Деньги по кошелькам',
      hint: 'всего',
      body: Charts.donut({
        // только кошельки «в бюджете»: их сумма должна совпадать с центром
        // «Всего» (кредитные карты вне бюджета сюда не входят)
        items: (s.wallets || []).filter((w) => w.include_in_budget !== false && Number(w.total_kopecks) > 0)
          .map((w) => ({ label: w.name, value: w.total_kopecks })),
        centerLabel: Charts.shortMoney(s.totals.all_money_kopecks),
      }),
    })
  );

  app.innerHTML = `
    <h1>Финансовая сводка${s.empty_state ? '' : ` · ${fmtDate(s.today)}`}</h1>

    ${mainCharts}

    ${(s.warnings || []).map((w) => `
      <div class="callout callout-warn">
        <b>${h(w.title)}</b>
        <p>${h(w.text)}</p>
      </div>`).join('')}

    ${s.empty_state ? emptyBox('Пока нет ни доходов, ни расходов. Начните с раздела «Доходы» — запишите первое поступление и распределите его, либо добавьте перевод остатка в кошельках.') : ''}

    <div class="grid grid-4 mb">
      <div class="card">
        <div class="stat-label">Семейная кубышка (всего)</div>
        <div class="stat-value">${fmt(t.kubyshka_kopecks)}</div>
        <div class="stat-sub">доступно ${fmt(t.kubyshka_available_kopecks)} · зарезервировано ${fmt(t.kubyshka_reserved_kopecks)}</div>
      </div>
      <div class="card">
        <div class="stat-label">Личные кошельки</div>
        <div class="stat-value">${fmt(t.personal_total_kopecks)}</div>
        <div class="stat-sub">${s.personal_by_member.map((p) => `${h(p.name)}: ${fmt(p.total)}`).join('<br>') || '—'}</div>
      </div>
      <div class="card">
        <div class="stat-label">Всего денег семьи</div>
        <div class="stat-value">${fmt(t.all_money_kopecks)}</div>
        <div class="stat-sub">зарезервировано на цели ${fmt(t.reserved_total_kopecks)} · свободно ${fmt(t.free_after_reserves_kopecks)}</div>
      </div>
      <div class="card">
        <div class="stat-label">Не распределено</div>
        <div class="stat-value">${fmt(t.undistributed_income_kopecks)}</div>
        <div class="stat-sub">${t.undistributed_income_count > 0
          ? `<a href="#/incomes">Распределить ${t.undistributed_income_count} поступл.</a>`
          : 'все доходы распределены'}</div>
      </div>
      <div class="card">
        <div class="stat-label">Свободный остаток</div>
        <div class="stat-value">${fmt(s.free_balance.free_kopecks)}</div>
        <div class="stat-sub">всего ${fmt(s.free_balance.total_kopecks)} − резервы ${fmt(s.free_balance.reserved_kopecks)}
          − обязательства ${fmt(s.free_balance.obligations_kopecks)} − план на месяц ${fmt(s.free_balance.plan_monthly_kopecks)}
          ${s.free_balance.below_threshold ? '· <b>ниже порога</b>' : ''}</div>
        ${s.free_balance.plan_monthly_kopecks > 0
          ? '<div class="stat-sub"><a href="#/plan">План на месяц — регулярные траты</a></div>' : ''}
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Рекомендация по распределению</h2>
        <div class="stat-value ${rec.is_deficit ? '' : ''}">${rec.is_deficit ? 'Отложить нечего' : `Можно предложить отложить ${fmt(rec.recommended_kopecks)}`}</div>
        <ul class="explain">${rec.explanation.map((line) => `<li>${h(line)}</li>`).join('')}</ul>
        <p class="form-hint">${h(rec.note)} ${rec.confidence === 'low' ? '⚠ Расчёт ориентировочный — данных мало.' : ''}</p>
        <div class="form-actions">
          <a class="btn btn-primary" href="#/goals">Распределить вручную в цели</a>
          <a class="btn" href="#/analytics">Подробнее в аналитике</a>
        </div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Ближайшие обязательства (${rec.horizon_days} дн.)</h2>
        ${obRows}
        <div class="form-actions"><a class="btn" href="#/obligations">Все платежи</a></div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Цели и накопления</h2>
        ${goalRows || '<p class="muted">Целей пока нет.</p>'}
        <div class="form-actions"><a class="btn" href="#/goals">Управление целями</a></div>
      </div>
      <div class="card">
        <h2 style="margin-top:0">Напоминания</h2>
        ${remRows}
        <div class="form-actions"><a class="btn" href="#/reminders">Все напоминания</a></div>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Последние операции</h2>
      ${opRows ? `<table>
        <thead><tr><th>Дата</th><th>Операция</th><th class="num">Сумма</th><th>Статус</th></tr></thead>
        <tbody>${opRows}</tbody></table>` : '<p class="muted">Операций пока нет.</p>'}
    </div>

    <div class="card">
      <h2 style="margin-top:0">Итоги месяца (${fmtDate(s.month_facts.month + '-01').slice(3)})</h2>
      <div class="grid grid-3">
        <div><div class="stat-label">Распределённые доходы</div><div class="stat-value small">${fmt(s.month_facts.income_kopecks)}</div></div>
        <div><div class="stat-label">Семейные расходы</div><div class="stat-value small">${fmt(s.month_facts.family_expense_kopecks)}</div></div>
        <div><div class="stat-label">Личные расходы</div><div class="stat-value small">${fmt(s.month_facts.personal_expense_kopecks)}</div></div>
        <div><div class="stat-label">Отложено на цели (нетто)</div><div class="stat-value small">${fmt(s.month_facts.net_savings_kopecks)}</div></div>
        <div><div class="stat-label">Не распределено за месяц</div><div class="stat-value small">${fmt(s.month_facts.undistributed_income_kopecks)}</div></div>
      </div>
    </div>`;
};

/* ===================== Доходы ===================== */

let incomesEditId = null;

PAGES.incomes = async function (app) {
  const incFilters = state.incomesFilters || {};
  const incQs = new URLSearchParams();
  if (incFilters.from) incQs.set('from', incFilters.from);
  if (incFilters.to) incQs.set('to', incFilters.to);
  const [incomes, expected, boot] = await Promise.all([
    api(`/api/incomes?${incQs.toString()}`), api('/api/expected-incomes').catch(() => []), loadBoot(),
  ]);
  const cats = boot.categories;
  void cats;
  const isAdmin = currentActor()?.role === 'admin';

  const rows = incomes.map((i) => `
    <tr data-id="${i.id}">
      <td>${fmtDate(i.received_at)}</td>
      <td><span class="with-avatar">${avatarHtml(memberByName(i.member_name), 'sm')}${h(i.member_name)}</span>${i.source_name ? `<div class="sub muted" style="font-size:12px">${h(i.source_name)}</div>` : ''}</td>
      <td class="num">${fmt(i.amount_kopecks)}</td>
      <td>${i.status === 'distributed'
        ? `себе ${fmt(i.kept_kopecks)}<br>кубышка ${fmt(i.family_kopecks)}`
        : '<span class="badge badge-warn">не распределено</span>'}</td>
      <td>${i.storage_type === 'cash' ? 'Наличные' : i.storage_type === 'card' ? 'Карта/счёт' : 'Другое'}</td>
      <td>${h(i.comment || '')}</td>
      <td class="actions-cell">
        ${i.status === 'undistributed'
          ? `<button class="btn btn-sm btn-primary" data-act="dist" data-id="${i.id}">Распределить</button>` : ''}
        <button class="btn btn-sm" data-act="edit" data-id="${i.id}">Изменить</button>
        <button class="btn btn-sm btn-danger" data-act="del" data-id="${i.id}">Удалить</button>
        <div class="dist-slot"></div>
      </td>
    </tr>`).join('');

  const expRows = expected.map((e) => `
    <tr data-id="${e.id}">
      <td>${h(e.title)}</td>
      <td>${fmtDate(e.expected_date)}</td>
      <td>${e.amount_kopecks !== null ? fmt(e.amount_kopecks) : '<span class="muted">сумма не указана</span>'}</td>
      <td>${e.status === 'expected'
        ? (e.expected_date < todayISO() ? '<span class="badge badge-danger">не внесено</span>' : '<span class="badge badge-info">ожидается</span>')
        : e.status === 'received' ? '<span class="badge badge-ok">внесено</span>' : '<span class="badge">отменено</span>'}</td>
      <td class="actions-cell">
        ${e.status === 'expected' ? `<button class="btn btn-sm btn-primary" data-act="exp-receive" data-id="${e.id}">Внести</button>
          <button class="btn btn-sm" data-act="exp-cancel" data-id="${e.id}">Отменить</button>` : ''}
        ${e.status !== 'received' ? `<button class="btn btn-sm btn-danger" data-act="exp-del" data-id="${e.id}">Удалить</button>` : ''}
      </td>
    </tr>`).join('');

  // диаграммы: динамика доходов по месяцам + структура по источникам
  const incMonths = Charts.monthsBack(6);
  const incByMonth = Charts.groupSum(incomes, (i) => String(i.received_at || '').slice(0, 7), (i) => i.amount_kopecks);
  const incSeries = [{ name: 'Доходы', color: '#2E6B54', values: incMonths.map((m) => incByMonth.get(m.key) || 0) }];
  const incCharts = Charts.row(
    Charts.card({
      title: 'Доходы по месяцам',
      hint: '6 месяцев',
      body: Charts.columns({ labels: incMonths.map((m) => m.label), series: incSeries }) + Charts.legend(incSeries),
    }),
    Charts.card({
      title: 'По источникам',
      hint: 'все время',
      body: Charts.donut({ items: Charts.topGroups(incomes, (i) => i.source_name || 'Без источника', (i) => i.amount_kopecks, 6) }),
    })
  );

  // итоговая строка списка (итого за выбранный период)
  const incTotal = incomes.reduce((s, i) => s + i.amount_kopecks, 0);
  const incPeriodLabel = (incFilters.from || incFilters.to) ? 'Итого за выбранный период' : 'Итого в списке';

  app.innerHTML = `
    <h1>Доходы</h1>

    ${incCharts}
    <div class="card">
      <h2 style="margin-top:0" id="income-form-title">Новый доход</h2>
      <form id="income-form">
        <div class="form-grid">
          <div class="field"><label>Получатель *</label>${memberSelect('member_id', state.actor)}</div>
          <div class="field"><label>Дата *</label><input type="date" name="received_at" value="${todayISO()}" required></div>
          <div class="field"><label>Сумма, ₽ *</label><input name="amount" inputmode="decimal" placeholder="0,00 · можно 79 000 - 10 000" required></div>
          <div class="field"><label>Источник</label>${sourceSelect('source_id', boot.sources)}</div>
          <div class="field"><label>Способ получения *</label>
            <select name="storage_type">
              <option value="cash">Наличные</option>
              <option value="card">Карта/счёт</option>
              <option value="other">Другое</option>
            </select></div>
          <div class="field"><label>Комментарий</label><input name="comment" maxlength="500"></div>
        </div>
        <h3>Распределение (необязательно)</h3>
        <div class="form-grid">
          <div class="field"><label>Оставить себе, ₽</label><input name="kept" inputmode="decimal" placeholder="0,00"></div>
          <div class="field"><label>Передать в кубышку, ₽</label><input name="family" inputmode="decimal" placeholder="0,00"></div>
          <div class="field"><label>Кошелёк «себе»</label><select name="kept_wallet_id" id="kept-wallet"></select></div>
          <div class="field"><label>Кошелёк «в кубышку»</label>${walletSelect('family_wallet_id', boot.wallets.filter((w) => w.owner_type === 'family' && !w.archived), null, { placeholder: 'по способу получения' })}</div>
        </div>
        <p class="form-hint">Введите сумму дохода и «оставить себе» — остаток автоматически посчитается
        в «передать в кубышку» (и наоборот: ввели «в кубышку» — «себе» посчитается само).
        Кошельки можно не выбирать — тогда деньги уйдут «по способу получения» (личный кошелёк
        получателя / кубышка того же типа). Выберите кошелёк явно, если, например, у вас
        дебетовая и кредитная карта. Если оба поля сумм пустые — доход получит статус
        «не распределено» и не попадёт в остатки до распределения. В полях сумм можно писать выражения: «800 + 200».</p>
        <div class="form-error" id="income-error"></div>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit">Сохранить</button>
          <button class="btn" type="button" id="income-reset">Очистить</button>
          <span class="form-hint" id="income-quick">
            <button class="btn btn-sm" type="button" data-q="self">Всё себе</button>
            <button class="btn btn-sm" type="button" data-q="family">Всё в кубышку</button>
            <button class="btn btn-sm" type="button" data-q="half">Поровну</button>
          </span>
        </div>
      </form>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Ожидаемые поступления</h2>
      <p class="form-hint">Планируемые поступления (аванс, возврат, аренда). Пока не внесены — видны здесь
      и в контроле активности администратора. «Внести» создаёт настоящий доход: его всё ещё нужно
      распределить как обычно.</p>
      ${expRows ? `<table>
        <thead><tr><th>Что</th><th>Дата</th><th class="num">Сумма</th><th>Статус</th><th></th></tr></thead>
        <tbody>${expRows}</tbody></table>` : '<p class="muted">Ожидаемых поступлений нет.</p>'}
      <form id="expected-form" class="form-grid mt">
        <div class="field"><label>Что ожидаем *</label><input name="title" maxlength="200" required placeholder="Например: Аванс"></div>
        <div class="field"><label>Дата *</label><input type="date" name="expected_date" value="${todayISO()}" required></div>
        <div class="field"><label>Сумма, ₽</label><input name="amount" inputmode="decimal" placeholder="можно пусто"></div>
        ${isAdmin ? `<div class="field"><label>Кто получит</label>${memberSelect('member_id', state.actor)}</div>` : ''}
        <div class="field"><button class="btn" type="submit">Запланировать</button></div>
      </form>
      <div class="form-error" id="expected-error"></div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Фильтры</h2>
      <form id="inc-filters" class="filters">
        <div class="field"><label>С</label><input type="date" name="from" value="${incFilters.from || ''}"></div>
        <div class="field"><label>По</label><input type="date" name="to" value="${incFilters.to || ''}"></div>
        <button class="btn" type="submit">Применить</button>
        <button class="btn" type="button" id="inc-filters-reset">Сбросить</button>
      </form>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Список доходов</h2>
      ${rows ? `<table>
        <thead><tr><th>Дата</th><th>Получатель</th><th class="num">Сумма</th><th>Распределение</th><th>Способ</th><th>Комментарий</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr>
          <th colspan="2">${incPeriodLabel} — ${incomes.length} ${plural(incomes.length, 'доход', 'дохода', 'доходов')}</th>
          <th class="num">${fmt(incTotal)}</th><th colspan="4"></th>
        </tr></tfoot></table>`
        : emptyBox('Доходов пока нет. Запишите первое поступление и укажите распределение.')}
    </div>`;

  const form = $('#income-form');
  const errBox = $('#income-error');

  // быстрое распределение
  $('#income-quick').addEventListener('click', (e) => {
    const q = e.target.dataset.q;
    if (!q) return;
    const amount = parseAmount(form.amount.value);
    if (amount === null) { errBox.textContent = 'Сначала укажите сумму дохода.'; return; }
    if (q === 'self') { form.kept.value = (amount / 100).toString().replace('.', ','); form.family.value = '0'; }
    if (q === 'family') { form.kept.value = '0'; form.family.value = (amount / 100).toString().replace('.', ','); }
    if (q === 'half') {
      const half = Math.floor(amount / 2);
      const rest = amount - half;
      form.kept.value = (half / 100).toString().replace('.', ',');
      form.family.value = (rest / 100).toString().replace('.', ',');
    }
    errBox.textContent = '';
  });

  // Калькулятор распределения: сумма + «оставить себе» → остаток сам уходит
  // в кубышку (и наоборот: ввели «в кубышку» → «себе» посчитается само).
  function autoSplit(changed) {
    const amount = parseAmount(form.amount.value);
    if (amount === null) return;
    const setPart = (el, k) => { el.value = (k / 100).toString().replace('.', ','); };
    if (changed === 'amount') {
      if (form.kept.value.trim()) {
        const kept = parseAmount(form.kept.value);
        if (kept !== null && kept <= amount) setPart(form.family, amount - kept);
      } else if (form.family.value.trim()) {
        const fam = parseAmount(form.family.value);
        if (fam !== null && fam <= amount) setPart(form.kept, amount - fam);
      }
    } else if (changed === 'kept') {
      const kept = parseAmount(form.kept.value);
      if (kept !== null && kept <= amount) setPart(form.family, amount - kept);
    } else if (changed === 'family') {
      const fam = parseAmount(form.family.value);
      if (fam !== null && fam <= amount) setPart(form.kept, amount - fam);
    }
  }
  form.amount.addEventListener('input', () => autoSplit('amount'));
  form.kept.addEventListener('input', () => autoSplit('kept'));
  form.family.addEventListener('input', () => autoSplit('family'));

  // Кошелёк «себе» — личные кошельки выбранного получателя (у участника может
  // быть несколько мест хранения: дебетовая и кредитная карта, наличные).
  function fillKeptWallets(selected = '') {
    const sel = form.kept_wallet_id;
    const mid = Number(form.member_id.value);
    const list = boot.wallets.filter((w) => !w.archived && w.owner_type === 'member' && w.owner_member_id === mid);
    sel.innerHTML = '<option value="">по способу получения</option>'
      + list.map((w) => `<option value="${w.id}">${h(w.name)} — ${fmt(w.available_kopecks)}</option>`).join('');
    if (selected && list.some((w) => String(w.id) === String(selected))) sel.value = String(selected);
  }
  fillKeptWallets();
  form.member_id.addEventListener('change', () => fillKeptWallets(form.kept_wallet_id.value));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.textContent = '';
    const amount = parseAmount(form.amount.value);
    if (amount === null) { errBox.textContent = 'Некорректная сумма.'; return; }
    const keptRaw = form.kept.value.trim();
    const familyRaw = form.family.value.trim();
    const body = {
      member_id: Number(form.member_id.value),
      received_at: form.received_at.value,
      amount_kopecks: amount,
      storage_type: form.storage_type.value,
      source_id: form.source_id.value ? Number(form.source_id.value) : null,
      comment: form.comment.value.trim() || null,
      kept_wallet_id: form.kept_wallet_id.value ? Number(form.kept_wallet_id.value) : null,
      family_wallet_id: form.family_wallet_id.value ? Number(form.family_wallet_id.value) : null,
    };
    try {
      if (keptRaw || familyRaw) {
        const kept = parseAmount(keptRaw || '0') ?? 0;
        const fam = parseAmount(familyRaw || '0') ?? 0;
        if (kept + fam !== amount) { errBox.textContent = `Сумма распределения (${fmt(kept + fam)}) не равна сумме дохода (${fmt(amount)}).`; return; }
        body.kept_kopecks = kept;
        body.family_kopecks = fam;
      }
      if (incomesEditId) {
        await api(`/api/incomes/${incomesEditId}`, { method: 'PATCH', body });
        toast('Доход изменён, остатки пересчитаны');
      } else {
        body.request_id = uuid();
        await api('/api/incomes', { method: 'POST', body });
        toast('Доход записан');
      }
      incomesEditId = null;
      await rerender(PAGES.incomes);
    } catch (err) { errBox.textContent = err.message; }
  });

  $('#income-reset').addEventListener('click', () => {
    incomesEditId = null;
    $('#income-form-title').textContent = 'Новый доход';
    PAGES.incomes(app);
  });

  // фильтр списка доходов по датам (как в расходах)
  $('#inc-filters').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    state.incomesFilters = { from: f.get('from'), to: f.get('to') };
    PAGES.incomes(app);
  });
  $('#inc-filters-reset').addEventListener('click', () => {
    state.incomesFilters = null;
    PAGES.incomes(app);
  });

  /* --- ожидаемые поступления (ТЗ п.16) --- */
  const expForm = $('#expected-form');
  expForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#expected-error');
    err.textContent = '';
    const amount = expForm.amount.value.trim() ? parseAmount(expForm.amount.value) : null;
    if (expForm.amount.value.trim() && amount === null) { err.textContent = 'Некорректная сумма.'; return; }
    try {
      await api('/api/expected-incomes', { method: 'POST', body: {
        title: expForm.title.value.trim(),
        expected_date: expForm.expected_date.value,
        amount_kopecks: amount,
        member_id: Number(expForm.member_id ? expForm.member_id.value : state.actor),
      } });
      toast('Ожидаемое поступление запланировано');
      await rerender(PAGES.incomes);
    } catch (ex) { err.textContent = ex.message; }
  });

  // действия в таблице
  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    try {
      if (act === 'exp-receive') {
        const res = await api(`/api/expected-incomes/${id}/receive`, { method: 'POST', body: {} });
        toast('Доход внесён — распределите его как обычно');
        await rerender(PAGES.incomes);
        void res;
      } else if (act === 'exp-cancel') {
        await api(`/api/expected-incomes/${id}`, { method: 'PATCH', body: { status: 'canceled' } });
        toast('Поступление отменено');
        await rerender(PAGES.incomes);
      } else if (act === 'exp-del') {
        if (!confirm('Удалить ожидаемое поступление?')) return;
        await api(`/api/expected-incomes/${id}`, { method: 'DELETE' });
        toast('Удалено');
        await rerender(PAGES.incomes);
      } else if (act === 'del') {
        if (!confirm('Удалить доход? Остатки будут пересчитаны.')) return;
        await api(`/api/incomes/${id}`, { method: 'DELETE' });
        toast('Доход удалён');
        await rerender(PAGES.incomes);
      } else if (act === 'edit') {
        const inc = incomes.find((x) => x.id === id);
        incomesEditId = id;
        $('#income-form-title').textContent = `Изменение дохода №${id}`;
        form.member_id.value = inc.member_id;
        form.received_at.value = inc.received_at;
        form.amount.value = (inc.amount_kopecks / 100).toString().replace('.', ',');
        form.storage_type.value = inc.storage_type;
        form.source_id.value = inc.source_id || '';
        form.comment.value = inc.comment || '';
        form.kept.value = inc.kept_kopecks !== null ? (inc.kept_kopecks / 100).toString().replace('.', ',') : '';
        form.family.value = inc.family_kopecks !== null ? (inc.family_kopecks / 100).toString().replace('.', ',') : '';
        fillKeptWallets(inc.kept_wallet_id || '');
        form.family_wallet_id.value = inc.family_wallet_id || '';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else if (act === 'dist') {
        const slot = btn.closest('td').querySelector('.dist-slot');
        const inc = incomes.find((x) => x.id === id);
        slot.innerHTML = `
          <details class="row-form" open>
            <summary>Распределение дохода ${fmt(inc.amount_kopecks)}</summary>
            <form class="dist-form form-grid mt" data-id="${id}">
              <div class="field"><label>Себе, ₽</label><input name="kept" inputmode="decimal" value="${(inc.amount_kopecks / 100).toString().replace('.', ',')}"></div>
              <div class="field"><label>В кубышку, ₽</label><input name="family" inputmode="decimal" value="0"></div>
              <div class="field"><button class="btn btn-primary" type="submit">Применить</button></div>
            </form>
            <p class="form-hint">Сумма частей = ${fmt(inc.amount_kopecks)}</p>
          </details>`;
        slot.querySelector('.dist-form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const kept = parseAmount(ev.target.kept.value) ?? 0;
          const fam = parseAmount(ev.target.family.value) ?? 0;
          try {
            await api(`/api/incomes/${id}/distribute`, { method: 'POST', body: { kept_kopecks: kept, family_kopecks: fam } });
            toast('Распределение применено');
            await rerender(PAGES.incomes);
          } catch (err) { toast(err.message, 'error'); }
        });
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Расходы ===================== */

let expensesEditId = null;

PAGES.expenses = async function (app) {
  const boot = await loadBoot();
  const filters = state.expensesFilters || {};
  const qs = new URLSearchParams();
  if (filters.from) qs.set('from', filters.from);
  if (filters.to) qs.set('to', filters.to);
  if (filters.member) qs.set('member', filters.member);
  if (filters.scope) qs.set('scope', filters.scope);
  const expenses = await api(`/api/expenses?${qs.toString()}`);

  const walletByScope = (scope) => scope === 'family'
    ? (w) => w.owner_type === 'family'
    : (w) => w.owner_type === 'member' && String(w.owner_member_id) === String(state.actor);

  const rows = expenses.map((x) => `
    <tr>
      <td>${fmtDate(x.spent_at)}</td>
      <td><span class="badge ${x.scope === 'family' ? 'badge-info' : ''}">${x.scope_label}</span></td>
      <td>${categoryChip(categoryByName(x.category_name), x.category_name)}</td>
      <td><span class="with-avatar">${avatarHtml(memberByName(x.member_name), 'sm')}${h(x.member_name)}</span></td>
      <td>${h(boot.wallets.find((w) => w.id === x.wallet_id)?.name || '—')}</td>
      <td>${h(x.purpose || '')}</td>
      <td class="num">${fmt(x.amount_kopecks)}</td>
      <td>
        <button class="btn btn-sm" data-act="edit" data-id="${x.id}">Изменить</button>
        <button class="btn btn-sm btn-danger" data-act="del" data-id="${x.id}">Удалить</button>
      </td>
    </tr>`).join('');

  // диаграммы: динамика расходов по месяцам + топ категорий (по текущему фильтру)
  const expMonths = Charts.monthsBack(6);
  const expByMonth = Charts.groupSum(expenses, (x) => String(x.spent_at || '').slice(0, 7), (x) => x.amount_kopecks);
  const expSeries = [{ name: 'Расходы', color: '#A8443C', values: expMonths.map((m) => expByMonth.get(m.key) || 0) }];
  const expCharts = Charts.row(
    Charts.card({
      title: 'Расходы по месяцам',
      hint: Object.keys(filters).length ? 'по текущему фильтру' : '6 месяцев',
      body: Charts.columns({ labels: expMonths.map((m) => m.label), series: expSeries }) + Charts.legend(expSeries),
    }),
    Charts.card({
      title: 'Топ категорий',
      hint: 'по текущей выборке',
      body: Charts.hbars({
        items: Charts.topGroups(expenses, (x) => x.category_name || 'Без категории', (x) => x.amount_kopecks, 8)
          .map((it) => ({ ...it, icon: iconHtml((categoryByName(it.label) || {}).icon, 'ic') })),
      }),
    })
  );

  // итоговая строка списка (итого за выбранный период)
  const expTotal = expenses.reduce((s, x) => s + x.amount_kopecks, 0);
  const expPeriodLabel = (filters.from || filters.to || filters.member || filters.scope)
    ? 'Итого за выбранный период' : 'Итого в списке';

  app.innerHTML = `
    <h1>Расходы</h1>

    ${expCharts}
    <div class="card">
      <h2 style="margin-top:0" id="expense-form-title">Новый расход</h2>
      <form id="expense-form">
        <div class="form-grid">
          <div class="field"><label>Тип *</label>
            <select name="scope" id="exp-scope">
              <option value="family">Семейный (из кубышки)</option>
              <option value="personal">Личный (свои деньги)</option>
            </select></div>
          <div class="field"><label>Категория</label>${categorySelect('category_id', boot.categories, null, { activeOnly: true })}</div>
          <div class="field"><label>Кошелёк *</label><select name="wallet_id" id="exp-wallet"></select></div>
          <div class="field"><label>Кто платил *</label>${memberSelect('member_id', state.actor)}</div>
          <div class="field"><label>Сумма, ₽ *</label><input name="amount" inputmode="decimal" placeholder="0,00 · можно 800 + 200" required></div>
          <div class="field"><label>Дата *</label><input type="date" name="spent_at" value="${todayISO()}" required></div>
          <div class="field"><label>Назначение</label><input name="purpose" maxlength="300"></div>
          <div class="field"><label>Комментарий</label><input name="comment" maxlength="500"></div>
        </div>
        <p class="form-hint">Семейный расход списывается только с кошелька кубышки и уменьшает семейный остаток. Личные расходы не попадают в семейную аналитику.</p>
        <div class="form-error" id="expense-error"></div>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit">Сохранить</button>
          <button class="btn" type="button" id="expense-reset">Очистить</button>
        </div>
      </form>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Фильтры</h2>
      <form id="exp-filters" class="filters">
        <div class="field"><label>С</label><input type="date" name="from" value="${filters.from || ''}"></div>
        <div class="field"><label>По</label><input type="date" name="to" value="${filters.to || ''}"></div>
        <div class="field"><label>Участник</label>${memberSelect('member', filters.member, { includeAll: true })}</div>
        <div class="field"><label>Тип</label>
          <select name="scope">
            <option value="">Все</option>
            <option value="family" ${filters.scope === 'family' ? 'selected' : ''}>Семейные</option>
            <option value="personal" ${filters.scope === 'personal' ? 'selected' : ''}>Личные</option>
          </select></div>
        <button class="btn" type="submit">Применить</button>
        <button class="btn" type="button" id="exp-filters-reset">Сбросить</button>
      </form>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Список расходов</h2>
      ${rows ? `<table>
        <thead><tr><th>Дата</th><th>Тип</th><th>Категория</th><th>Платил</th><th>Кошелёк</th><th>Назначение</th><th class="num">Сумма</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr>
          <th colspan="6">${expPeriodLabel} — ${expenses.length} ${plural(expenses.length, 'расход', 'расхода', 'расходов')}</th>
          <th class="num">${fmt(expTotal)}</th><th></th>
        </tr></tfoot></table>`
        : emptyBox('Расходов по фильтру нет. Добавьте первый расход — он сразу попадёт в аналитику.')}
    </div>`;

  const form = $('#expense-form');
  const errBox = $('#expense-error');
  const walletSel = $('#exp-wallet');

  function fillWallets() {
    const scope = form.scope.value;
    const cur = walletSel.value;
    const list = boot.wallets.filter(walletByScope(scope));
    walletSel.innerHTML = list.map((w) =>
      `<option value="${w.id}">${h(w.name)} — ${fmt(w.available_kopecks)}</option>`).join('')
      || '<option value="">нет подходящих кошельков</option>';
    if ([...walletSel.options].some((o) => o.value === cur)) walletSel.value = cur;
  }
  fillWallets();
  form.scope.addEventListener('change', fillWallets);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.textContent = '';
    const amount = parseAmount(form.amount.value);
    if (amount === null) { errBox.textContent = 'Некорректная сумма.'; return; }
    const body = {
      scope: form.scope.value,
      member_id: Number(form.member_id.value),
      wallet_id: Number(form.wallet_id.value),
      category_id: form.category_id.value ? Number(form.category_id.value) : null,
      amount_kopecks: amount,
      spent_at: form.spent_at.value,
      purpose: form.purpose.value.trim() || null,
      comment: form.comment.value.trim() || null,
    };
    if (!body.wallet_id) { errBox.textContent = 'Выберите кошелёк.'; return; }
    try {
      if (expensesEditId) {
        await api(`/api/expenses/${expensesEditId}`, { method: 'PATCH', body });
        toast('Расход изменён, остатки пересчитаны');
      } else {
        body.request_id = uuid();
        await api('/api/expenses', { method: 'POST', body });
        toast('Расход записан');
      }
      expensesEditId = null;
      await rerender(PAGES.expenses);
    } catch (err) { errBox.textContent = err.message; }
  });

  $('#expense-reset').addEventListener('click', () => {
    expensesEditId = null;
    PAGES.expenses(app);
  });

  $('#exp-filters').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    state.expensesFilters = {
      from: f.get('from'), to: f.get('to'),
      member: f.get('member'), scope: f.get('scope'),
    };
    PAGES.expenses(app);
  });
  $('#exp-filters-reset').addEventListener('click', () => {
    state.expensesFilters = null;
    PAGES.expenses(app);
  });

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    try {
      if (btn.dataset.act === 'del') {
        if (!confirm('Удалить расход? Остатки и аналитика будут пересчитаны.')) return;
        await api(`/api/expenses/${id}`, { method: 'DELETE' });
        toast('Расход удалён');
        await rerender(PAGES.expenses);
      } else if (btn.dataset.act === 'edit') {
        const x = expenses.find((v) => v.id === id);
        expensesEditId = id;
        $('#expense-form-title').textContent = `Изменение расхода №${id}`;
        form.scope.value = x.scope;
        fillWallets();
        form.wallet_id.value = x.wallet_id;
        form.member_id.value = x.member_id;
        // выключенные/архивные категории не участвуют в форме — добавляем текущую вручную
        if (x.category_id && !form.category_id.querySelector(`option[value="${x.category_id}"]`)) {
          const c = (state.boot?.categories || []).find((k) => k.id === x.category_id);
          if (c) form.category_id.insertAdjacentHTML('beforeend',
            `<option value="${c.id}">${c.icon ? `${h(c.icon)} ` : ''}${h(c.name)} (выключена)</option>`);
        }
        form.category_id.value = x.category_id || '';
        form.amount.value = (x.amount_kopecks / 100).toString().replace('.', ',');
        form.spent_at.value = x.spent_at;
        form.purpose.value = x.purpose || '';
        form.comment.value = x.comment || '';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Кошельки и переводы ===================== */

PAGES.wallets = async function (app) {
  const [wallets, transfers, boot] = await Promise.all([
    api('/api/wallets?include_archived=1'), api('/api/transfers'), loadBoot(),
  ]);
  const isAdmin = currentActor()?.role === 'admin';

  const editId = state.walletEditId;
  const wRows = wallets.map((w) => {
    const acts = [];
    if (isAdmin) {
      acts.push(`<button class="btn btn-sm" data-act="edit-w" data-id="${w.id}">${editId === w.id ? 'Закрыть' : 'Настроить'}</button>`);
      if (w.archived) acts.push(`<button class="btn btn-sm" data-act="unarchive" data-id="${w.id}">Вернуть</button>`);
      else if (w.total_kopecks === 0) acts.push(`<button class="btn btn-sm" data-act="archive" data-id="${w.id}">В архив</button>`);
      // удаление — только кошелька без операций (иначе потеряется история);
      // начальный остаток операцией не считается, его удаляет вместе с собой
      if (!w.has_operations) acts.push(`<button class="btn btn-sm btn-danger" data-act="del-w" data-id="${w.id}">Удалить</button>`);
    }
    const note = w.has_operations
      ? (w.total_kopecks !== 0 ? 'остаток — сначала переведите' : 'есть операции — можно только архивировать')
      : (w.total_kopecks !== 0 ? 'начальный остаток' : '');
    // кредитная карта: лимит банка, потрачено и доступно к трате
    const limitLine = w.credit_limit_kopecks !== null
      ? `<div class="w-sub">Лимит ${fmt(w.credit_limit_kopecks)} · потрачено ${fmt(w.credit_limit_spent_kopecks)} · доступно ${fmt(w.available_kopecks)}</div>` : '';
    const outBadge = !w.include_in_budget ? '<span class="badge">вне бюджета</span>' : '';
    const row = `
    <tr>
      <td>
        <div class="w-name">${h(w.name)} ${w.archived ? '<span class="badge">архив</span>' : ''} ${outBadge}</div>
        <div class="w-sub">${h(w.owner_name)} · ${h(w.storage_label)}</div>
        ${limitLine}
        ${note ? `<div class="w-sub w-note">${note}</div>` : ''}
      </td>
      <td class="num">${fmt(w.available_kopecks)}</td>
      <td class="num">${fmt(w.reserved_kopecks)}</td>
      <td class="num"><b>${fmt(w.total_kopecks)}</b></td>
      <td class="w-acts">${acts.join('')}</td>
    </tr>`;
    // открытая панель настройки кошелька (название, лимит, учёт в бюджете)
    if (editId !== w.id) return row;
    return row + `
    <tr class="w-edit-row">
      <td colspan="5">
        <form class="w-edit-form" data-id="${w.id}">
          <div class="form-grid">
            <div class="field"><label>Название *</label><input name="name" maxlength="100" required value="${h(w.name)}"></div>
            <div class="field"><label>Лимит карты, ₽</label><input name="limit" inputmode="decimal" placeholder="пусто — без лимита"
              value="${w.credit_limit_kopecks !== null ? (w.credit_limit_kopecks / 100).toString().replace('.', ',') : ''}">
              <span class="form-hint">сколько банк разрешил тратить (для кредитной карты). Доступно к трате — текущий остаток.</span></div>
            <div class="field"><label><input type="checkbox" name="inbudget" ${w.include_in_budget ? 'checked' : ''}> Учитывать остаток в общем бюджете</label>
              <span class="form-hint">снимите галочку у кредитной карты: её остаток — деньги банка, в «Всего» и «Свободный остаток» он не войдёт; траты с карты считаются как обычно</span></div>
          </div>
          <div class="form-error"></div>
          <div class="form-actions">
            <button class="btn btn-primary" type="submit">Сохранить</button>
            <button class="btn" type="button" data-act="edit-w" data-id="${w.id}">Отмена</button>
          </div>
        </form>
      </td>
    </tr>`;
  }).join('');

  const tRows = transfers.map((t) => `
    <tr>
      <td>${fmtDate(t.transferred_at)}</td>
      <td>${h(t.from_wallet_name)} → ${h(t.to_wallet_name)}</td>
      <td class="num">${fmt(t.amount_kopecks)}</td>
      <td>${h(t.comment || '')}</td>
      <td><button class="btn btn-sm btn-danger" data-act="del-t" data-id="${t.id}">Удалить</button></td>
    </tr>`).join('');

  // диаграммы: балансы кошельков + динамика переводов
  const trMonths = Charts.monthsBack(6);
  const trByMonth = Charts.groupSum(transfers, (t) => String(t.transferred_at || '').slice(0, 7), (t) => t.amount_kopecks);
  const trSeries = [{ name: 'Переводы', color: '#4E7F6B', values: trMonths.map((m) => trByMonth.get(m.key) || 0) }];
  const balCharts = Charts.row(
    Charts.card({
      title: 'Балансы кошельков',
      hint: 'итого = доступно + зарезервировано',
      body: Charts.hbars({
        items: wallets.filter((w) => !w.archived).map((w) => ({
          label: w.name,
          value: w.total_kopecks,
          segments: [
            { value: w.available_kopecks, color: '#B99A59', title: 'доступно' },
            { value: w.reserved_kopecks, color: '#2E6B54', title: 'зарезервировано на цели' },
          ],
        })),
      }) + Charts.legend([
        { name: 'Доступно', color: '#B99A59' },
        { name: 'Зарезервировано на цели', color: '#2E6B54' },
      ]),
    }),
    Charts.card({
      title: 'Переводы по месяцам',
      hint: '6 месяцев',
      body: Charts.columns({ labels: trMonths.map((m) => m.label), series: trSeries }) + Charts.legend(trSeries),
    })
  );

  app.innerHTML = `
    <h1>Кошельки и переводы</h1>

    ${balCharts}
    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Остатки по кошелькам</h2>
        <table class="table-wallets">
          <thead><tr><th>Кошелёк</th><th class="num">Доступно</th><th class="num">Резерв</th><th class="num">Итого</th><th></th></tr></thead>
          <tbody>${wRows}</tbody>
        </table>
        <p class="form-hint">Перевод между кошельками — перемещение: уменьшает источник и увеличивает получателя на ту же сумму. Доходы и расходы при этом не меняются.</p>
        <p class="form-hint">Кнопка <b>«Настроить»</b>: переименовать кошелёк, задать <b>лимит кредитной карты</b> (видно лимит, потрачено и доступно) и решить, <b>учитывать ли остаток в общем бюджете</b>. У кошелька «вне бюджета» (кредитная карта) остаток не входит в «Всего» и «Свободный остаток» — это деньги банка, — а траты и оплаты с него считаются как обычно. Кошелёк также можно <b>архивировать</b> (остаток должен быть нулевым — история сохранится) или <b>удалить</b>: удалить получается только кошелёк, которым не пользовались.</p>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Новый перевод</h2>
        <form id="transfer-form">
          <div class="form-grid">
            <div class="field"><label>Откуда *</label>${walletSelect('from_wallet_id', wallets.filter((w) => !w.archived), null, { placeholder: '— выберите —' })}</div>
            <div class="field"><label>Куда *</label>${walletSelect('to_wallet_id', wallets.filter((w) => !w.archived), null, { placeholder: '— выберите —' })}</div>
            <div class="field"><label>Сумма, ₽ *</label><input name="amount" inputmode="decimal" placeholder="0,00" required></div>
            <div class="field"><label>Дата *</label><input type="date" name="transferred_at" value="${todayISO()}" required></div>
            <div class="field"><label>Комментарий</label><input name="comment" maxlength="500"></div>
          </div>
          <div class="form-error" id="transfer-error"></div>
          <div class="form-actions"><button class="btn btn-primary" type="submit">Перевести</button></div>
        </form>

        ${isAdmin ? `
        <h3>Новый кошелёк</h3>
        <form id="wallet-form">
          <div class="form-grid">
            <div class="field"><label>Владелец *</label>
              <select name="owner">
                <option value="family">Семья (кубышка)</option>
                ${boot.members.map((m) => `<option value="member:${m.id}">${h(m.name)} (личный)</option>`).join('')}
              </select></div>
            <div class="field"><label>Место хранения *</label>
              <select name="storage_type">
                <option value="cash">Наличные</option>
                <option value="card">Карта/счёт</option>
                <option value="other">Другое</option>
              </select></div>
            <div class="field"><label>Название *</label><input name="name" maxlength="100" placeholder="Например: Карта Т-Банк"></div>
            <div class="field"><label>Сумма на кошельке, ₽</label><input name="opening" inputmode="decimal" placeholder="0,00" aria-describedby="wallet-opening-hint">
              <span class="form-hint" id="wallet-opening-hint">сколько денег уже лежит — например, 130&nbsp;000 на кредитной карте. Можно оставить пустым.</span></div>
            <div class="field"><label>Лимит карты, ₽</label><input name="limit" inputmode="decimal" placeholder="пусто — без лимита" aria-describedby="wallet-limit-hint">
              <span class="form-hint" id="wallet-limit-hint">для кредитной карты: сколько банк разрешил тратить. Если «Сумма на кошельке» пустая, кошелёк откроется сразу на весь лимит.</span></div>
            <div class="field"><label><input type="checkbox" name="inbudget" checked> Учитывать остаток в общем бюджете</label>
              <span class="form-hint">для кредитной карты обычно снимают галочку: остаток — деньги банка, в «Всего» он не войдёт, а траты с карты считаются</span></div>
          </div>
          <div class="form-error" id="wallet-error"></div>
          <div class="form-actions"><button class="btn" type="submit">Добавить кошелёк</button></div>
        </form>` : ''}
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">История переводов</h2>
      ${tRows ? `<table>
        <thead><tr><th>Дата</th><th>Маршрут</th><th class="num">Сумма</th><th>Комментарий</th><th></th></tr></thead>
        <tbody>${tRows}</tbody></table>`
        : emptyBox('Переводов пока нет. Переводите деньги между кубышкой и личными кошельками — на доходы и расходы это не влияет.')}
    </div>`;

  $('#transfer-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const amount = parseAmount(f.amount.value);
    const err = $('#transfer-error');
    err.textContent = '';
    if (amount === null) { err.textContent = 'Некорректная сумма.'; return; }
    try {
      await api('/api/transfers', { method: 'POST', body: {
        from_wallet_id: Number(f.from_wallet_id.value),
        to_wallet_id: Number(f.to_wallet_id.value),
        amount_kopecks: amount,
        transferred_at: f.transferred_at.value,
        comment: f.comment.value.trim() || null,
        request_id: uuid(),
      } });
      toast('Перевод выполнен');
      await rerender(PAGES.wallets);
    } catch (ex) { err.textContent = ex.message; }
  });

  const wf = $('#wallet-form');
  if (wf) {
    wf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const err = $('#wallet-error');
      err.textContent = '';
      const owner = f.owner.value;
      const rawOpening = (f.opening?.value || '').trim();
      const opening = rawOpening ? parseAmount(rawOpening) : 0;
      if (opening === null) { err.textContent = 'Некорректная сумма на кошельке.'; return; }
      const rawLimit = (f.limit?.value || '').trim();
      const limit = rawLimit ? parseAmount(rawLimit) : null;
      if (rawLimit && limit === null) { err.textContent = 'Некорректный лимит карты.'; return; }
      const body = {
        name: f.name.value.trim(),
        storage_type: f.storage_type.value,
        owner_type: owner === 'family' ? 'family' : 'member',
        owner_member_id: owner === 'family' ? null : Number(owner.split(':')[1]),
        include_in_budget: f.inbudget ? f.inbudget.checked : true,
      };
      // пустое поле «суммы» не шлём вовсе: сервер в этом случае открывает
      // кошелёк на весь лимит кредитной карты (а не на ноль)
      if (rawOpening) body.opening_kopecks = opening;
      if (rawLimit) body.credit_limit_kopecks = limit;
      try {
        await api('/api/wallets', { method: 'POST', body });
        toast(opening ? `Кошелёк добавлен, на нём ${fmt(opening)}` : 'Кошелёк добавлен');
        await rerender(PAGES.wallets);
      } catch (ex) { err.textContent = ex.message; }
    });
  }

  // панель настройки кошелька: название, лимит кредитной карты, учёт в бюджете
  $$('.w-edit-form', app).forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = form.querySelector('.form-error');
      err.textContent = '';
      const name = form.name.value.trim();
      if (!name) { err.textContent = 'Название не может быть пустым.'; return; }
      const rawLimit = (form.limit.value || '').trim();
      const limit = rawLimit ? parseAmount(rawLimit) : null;
      if (rawLimit && limit === null) { err.textContent = 'Некорректный лимит карты.'; return; }
      try {
        await api(`/api/wallets/${form.dataset.id}`, { method: 'PATCH', body: {
          name,
          include_in_budget: form.inbudget.checked,
          credit_limit_kopecks: limit,
        } });
        state.walletEditId = null;
        toast('Кошелёк изменён');
        await rerender(PAGES.wallets);
      } catch (ex) { err.textContent = ex.message; }
    });
  });

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    try {
      if (btn.dataset.act === 'archive') {
        if (!confirm('Архивировать кошелёк? (остаток должен быть нулевым)')) return;
        await api(`/api/wallets/${btn.dataset.id}/archive`, { method: 'POST', body: { archived: true } });
        toast('Кошелёк в архиве');
        await rerender(PAGES.wallets);
      } else if (btn.dataset.act === 'unarchive') {
        await api(`/api/wallets/${btn.dataset.id}/archive`, { method: 'POST', body: { archived: false } });
        toast('Кошелёк возвращён из архива');
        await rerender(PAGES.wallets);
      } else if (btn.dataset.act === 'edit-w') {
        // открыть/закрыть панель настройки: название, лимит карты, учёт в бюджете
        const id = Number(btn.dataset.id);
        state.walletEditId = state.walletEditId === id ? null : id;
        await rerender(PAGES.wallets);
      } else if (btn.dataset.act === 'del-w') {
        const w = wallets.find((x) => x.id === Number(btn.dataset.id));
        const ask = w && w.total_kopecks !== 0
          ? `Удалить кошелёк «${w.name}»? Операций в нём не было — на нём только начальный остаток ${fmt(w.total_kopecks)}, он исчезнет вместе с кошельком.`
          : 'Удалить кошелёк? Он пуст и операций в нём нет — удаляется без возможности вернуть.';
        if (!confirm(ask)) return;
        await api(`/api/wallets/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Кошелёк удалён');
        await rerender(PAGES.wallets);
      } else if (btn.dataset.act === 'del-t') {
        if (!confirm('Удалить перевод? Остатки пересчитаются.')) return;
        await api(`/api/transfers/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Перевод удалён');
        await rerender(PAGES.wallets);
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Обязательные платежи ===================== */

PAGES.obligations = async function (app) {
  const tab = state.obTab || 'upcoming';
  const [upcoming, history, obligations, boot] = await Promise.all([
    api('/api/obligations/upcoming'), api('/api/obligations/history'), api('/api/obligations'), loadBoot(),
  ]);

  const upRows = upcoming.map((o) => `
    <div class="list-item" data-period="${o.period_id}">
      <span>
        <span class="title">${h(o.name)}</span>
        <span class="sub"> · ${fmtDate(o.due_date)} · ${o.action_label}${o.responsible_name ? ` · ${withAvatar(memberByName(o.responsible_name), o.responsible_name)}` : ''}</span>
        ${o.is_overdue ? '<span class="badge badge-danger">просрочено</span>' : `<span class="badge">${o.status_label}</span>`}
        ${o.planned_amount_kopecks !== null ? `<span class="badge badge-info">${fmt(o.planned_amount_kopecks)}</span>` : '<span class="badge">сумма не указана</span>'}
        ${o.category_name ? categoryChip(categoryByName(o.category_name), o.category_name) : ''}
      </span>
      <span class="actions">
        ${o.action === 'pay' ? `<button class="btn btn-sm btn-primary" data-act="pay" data-period="${o.period_id}">Оплатить</button>` : ''}
        ${o.action === 'check' ? `<button class="btn btn-sm btn-primary" data-act="check" data-period="${o.period_id}">Проверил</button>` : ''}
        <button class="btn btn-sm" data-act="skip" data-period="${o.period_id}">Пропустить</button>
      </span>
      <div class="pay-slot" style="flex-basis:100%"></div>
    </div>`).join('');

  const hisRows = history.map((o) => `
    <div class="list-item">
      <span>
        <span class="title">${h(o.name)}</span>
        <span class="sub"> · срок ${fmtDate(o.due_date)}${o.responsible_name ? ` · ${withAvatar(memberByName(o.responsible_name), o.responsible_name)}` : ''}</span>
        <span class="badge ${o.status === 'paid' ? 'badge-ok' : ''}">${o.status_label}</span>
        ${o.paid_amount_kopecks ? `<span class="badge badge-info">${fmt(o.paid_amount_kopecks)}</span>` : ''}
      </span>
      <span class="actions">
        ${o.status === 'paid' ? `<button class="btn btn-sm btn-danger" data-act="undo" data-period="${o.period_id}">Отменить оплату</button>` : ''}
      </span>
    </div>`).join('');

  const obRows = obligations.map((o) => `
    <tr>
      <td>${h(o.name)} ${o.active ? '' : '<span class="badge">отключено</span>'}</td>
      <td>${h(o.period_label)}</td>
      <td>${h(o.due_label)}</td>
      <td>${o.planned_amount_kopecks !== null ? fmt(o.planned_amount_kopecks) : '<span class="muted">—</span>'}</td>
      <td>${o.responsible_name ? `<span class="with-avatar">${avatarHtml(memberByName(o.responsible_name), 'sm')}${h(o.responsible_name)}</span>` : '—'}</td>
      <td>${o.category_name ? categoryChip(categoryByName(o.category_name), o.category_name) : '—'}</td>
      <td>${o.action_label}${o.pay_kind === 'transfer' ? ' (перевод)' : ''}</td>
      <td>${h(o.wallet_name || 'по умолчанию')}</td>
      <td>${o.remind_before_days > 0 ? `за ${o.remind_before_days} дн.` : 'в день платежа'}</td>
      <td>
        <button class="btn btn-sm" data-act="edit-ob" data-id="${o.id}">Изменить</button>
        <button class="btn btn-sm" data-act="toggle-ob" data-id="${o.id}">${o.active ? 'Отключить' : 'Включить'}</button>
        <button class="btn btn-sm btn-danger" data-act="del-ob" data-id="${o.id}">Удалить</button>
      </td>
    </tr>`).join('');

  // диаграммы: статусы истории платежей + ближайшие платежи по сумме
  const histCounts = Charts.groupSum(history, (o) => o.status_label || '—', () => 1);
  const statusItems = [...histCounts.entries()].map(([label, value]) => ({ label, value, display: String(value) }));
  const upItems = upcoming.filter((o) => o.planned_amount_kopecks != null).slice(0, 8)
    .map((o) => ({
      label: `${o.name} · ${fmtDate(o.due_date)}`,
      value: o.planned_amount_kopecks,
      color: o.is_overdue ? '#A8443C' : undefined,
    }));
  const obCharts = Charts.row(
    Charts.card({
      title: 'История: статусы',
      hint: 'периоды платежей',
      body: Charts.donut({ items: statusItems, centerLabel: String(history.length) }),
    }),
    Charts.card({
      title: 'Ближайшие платежи',
      hint: 'суммы по периодам',
      body: Charts.hbars({ items: upItems }),
    })
  );

  app.innerHTML = `
    <h1>Обязательные платежи</h1>

    ${obCharts}
    <div class="tabs">
      <button class="tab ${tab === 'upcoming' ? 'active' : ''}" data-tab="upcoming">Предстоящие и просроченные</button>
      <button class="tab ${tab === 'history' ? 'active' : ''}" data-tab="history">История</button>
      <button class="tab ${tab === 'all' ? 'active' : ''}" data-tab="all">Список обязательств</button>
      <button class="tab ${tab === 'new' ? 'active' : ''}" data-tab="new">Добавить</button>
    </div>

    ${tab === 'upcoming' ? `<div class="card">
      ${upRows || emptyBox('Предстоящих обязательств нет. Добавьте регулярный платёж во вкладке «Список обязательств».')}
    </div>` : ''}

    ${tab === 'history' ? `<div class="card">
      ${hisRows || emptyBox('История платежей пуста — здесь появятся оплаченные, проверенные и пропущенные периоды.')}
    </div>` : ''}

    ${tab === 'all' ? `<div class="card">
      <h2 style="margin-top:0">Регулярные обязательства</h2>
      ${obRows ? `<table>
        <thead><tr><th>Название</th><th>Периодичность</th><th>День</th><th>Сумма</th><th>Ответственный</th><th>Категория</th><th>Действие</th><th>Кошелёк</th><th>Напоминание</th><th></th></tr></thead>
        <tbody>${obRows}</tbody></table>`
        : emptyBox('Обязательств пока нет.')}
    </div>` : ''}

    ${tab === 'new' || tab === 'edit' ? obligationFormHtml(obligations.find((o) => o.id === state.obEditId), boot) : ''}`;

  // вкладки
  $$('.tab', app).forEach((t) => t.addEventListener('click', () => {
    state.obTab = t.dataset.tab;
    if (t.dataset.tab !== 'new') state.obEditId = null;
    PAGES.obligations(app);
  }));

  // формы оплаты/проверки
  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const periodId = Number(btn.dataset.period);
    const act = btn.dataset.act;
    try {
      if (act === 'pay') {
        const item = upcoming.find((u) => u.period_id === periodId);
        const slot = btn.closest('.list-item').querySelector('.pay-slot');
        // все доступные кошельки (кубышка + свои личные): оплата с личного
        // кошелька создаёт личный расход владельца
        const payWallets = boot.wallets.filter((w) => !w.archived);
        const defWallet = payWallets.find((w) => w.id === item.wallet_id)
          || payWallets.find((w) => w.owner_type === 'family')
          || payWallets[0];
        slot.innerHTML = `
          <form class="pay-form form-grid mt" data-period="${periodId}">
            <div class="field"><label>Сумма, ₽</label><input name="amount" inputmode="decimal"
              value="${item.planned_amount_kopecks !== null ? (item.planned_amount_kopecks / 100).toString().replace('.', ',') : ''}"
              placeholder="обязательна, если нет плановой"></div>
            <div class="field"><label>Кошелёк</label>${walletSelect('wallet_id', payWallets, defWallet ? defWallet.id : null, { withOwner: true })}</div>
            ${item.pay_kind === 'transfer' ? `<div class="field"><label>Куда перевести</label>${walletSelect('to_wallet_id', boot.wallets.filter((w) => !w.archived && w.owner_type === 'member' && (!item.responsible_member_id || w.owner_member_id === item.responsible_member_id)), null, { placeholder: 'по способу получения', withOwner: true })}</div>` : ''}
            <div class="field"><label>Дата оплаты</label><input type="date" name="spent_at" value="${todayISO()}"></div>
            <div class="field"><button class="btn btn-primary" type="submit">Подтвердить оплату</button></div>
          </form>
          <p class="form-hint">${item.pay_kind === 'transfer'
            ? 'Будет создан ровно один перевод с выбранного кошелька на личный кошелёк ответственного.'
            : 'Кошелёк кубышки — семейный расход; личный кошелёк — личный расход владельца, деньги спишутся с его карты или наличных.'}
            Одна операция за подтверждение, повторное нажатие дубликата не создаёт.</p>`;
        slot.querySelector('.pay-form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const f = ev.target;
          const body = { request_id: uuid() };
          const amount = parseAmount(f.amount.value);
          if (amount !== null) body.amount_kopecks = amount;
          if (f.wallet_id.value) body.wallet_id = Number(f.wallet_id.value);
          if (f.to_wallet_id && f.to_wallet_id.value) body.to_wallet_id = Number(f.to_wallet_id.value);
          if (f.spent_at.value) body.spent_at = f.spent_at.value;
          try {
            const res = await api(`/api/obligation-periods/${periodId}/pay`, { method: 'POST', body });
            toast(res.already_paid ? 'Уже было оплачено — дубликат не создан' : 'Оплата записана');
            await rerender(PAGES.obligations);
          } catch (err) { toast(err.message, 'error'); }
        });
      } else if (act === 'check') {
        await api(`/api/obligation-periods/${periodId}/check`, { method: 'POST' });
        toast('Отмечено: проверено (расход не создан)');
        await rerender(PAGES.obligations);
      } else if (act === 'skip') {
        if (!confirm('Отметить период пропущенным?')) return;
        await api(`/api/obligation-periods/${periodId}/skip`, { method: 'POST' });
        toast('Период пропущен');
        await rerender(PAGES.obligations);
      } else if (act === 'undo') {
        if (!confirm('Отменить оплату? Операция расхода будет удалена, остаток вернётся.')) return;
        await api(`/api/obligation-periods/${periodId}/undo`, { method: 'POST' });
        toast('Оплата отменена');
        await rerender(PAGES.obligations);
      } else if (act === 'edit-ob') {
        state.obEditId = Number(btn.dataset.id);
        state.obTab = 'edit';
        PAGES.obligations(app);
      } else if (act === 'toggle-ob') {
        const ob = obligations.find((o) => o.id === Number(btn.dataset.id));
        await api(`/api/obligations/${ob.id}`, { method: 'PATCH', body: { active: !ob.active } });
        toast(ob.active ? 'Обязательство отключено' : 'Обязательство включено');
        await rerender(PAGES.obligations);
      } else if (act === 'del-ob') {
        if (!confirm('Удалить обязательство? Его история платежей сохранится в расходах.')) return;
        await api(`/api/obligations/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Обязательство удалено');
        await rerender(PAGES.obligations);
      }
    } catch (err) { fail(err); }
  });

  // форма создания/редактирования обязательства
  const obForm = $('#obligation-form');
  if (obForm) wireObligationForm(obForm, boot, app);
};

function obligationFormHtml(ob, boot) {
  const isEdit = !!ob;
  const periodType = ob?.period_type || 'monthly';
  return `
  <div class="card">
    <h2 style="margin-top:0">${isEdit ? `Изменение: ${h(ob.name)}` : 'Новое обязательство'}</h2>
    <form id="obligation-form" data-id="${isEdit ? ob.id : ''}">
      <div class="form-grid">
        <div class="field"><label>Название *</label><input name="name" maxlength="300" required value="${h(ob?.name || '')}"></div>
        <div class="field"><label>Категория</label>${categorySelect('category_id', boot.categories, ob?.category_id, { activeOnly: true })}</div>
        <div class="field"><label>Плановая сумма, ₽ (ориентир)</label><input name="planned" inputmode="decimal" placeholder="можно оставить пустым"
          value="${ob?.planned_amount_kopecks !== null && ob?.planned_amount_kopecks !== undefined ? (ob.planned_amount_kopecks / 100).toString().replace('.', ',') : ''}"></div>
        <div class="field"><label>Периодичность *</label>
          <select name="period_type">
            <option value="monthly" ${periodType === 'monthly' ? 'selected' : ''}>Ежемесячно</option>
            <option value="annual" ${periodType === 'annual' ? 'selected' : ''}>Ежегодно</option>
            <option value="custom_days" ${periodType === 'custom_days' ? 'selected' : ''}>С интервалом в днях</option>
          </select></div>
        <div class="field" data-for="day"><label>День платежа * (0 — последний день месяца)</label>
          <input name="due_day" type="number" min="0" max="31" value="${ob?.due_day ?? 10}"></div>
        <div class="field hidden" data-for="month"><label>Месяц платежа (1–12)</label>
          <input name="due_month" type="number" min="1" max="12" value="${ob?.due_month ?? ''}"></div>
        <div class="field hidden" data-for="interval"><label>Интервал, дней *</label>
          <input name="interval_days" type="number" min="1" value="${ob?.interval_days ?? ''}"></div>
        <div class="field"><label>Ответственный</label>${memberSelect('responsible_member_id', ob?.responsible_member_id ?? state.actor, { includeAll: true, allLabel: '— не указан —' })}</div>
        <div class="field"><label>Кошелёк для оплаты</label>${walletSelect('wallet_id', boot.wallets.filter((w) => !w.archived), ob?.wallet_id, { placeholder: 'по умолчанию (кубышка)', withOwner: true })}</div>
        <div class="field"><label>Напомнить за, дней</label><input name="remind_before_days" type="number" min="0" value="${ob?.remind_before_days ?? 0}"></div>
        <div class="field"><label>Тип действия *</label>
          <select name="action">
            <option value="pay" ${ob?.action !== 'check' ? 'selected' : ''}>Оплатить (создаёт расход)</option>
            <option value="check" ${ob?.action === 'check' ? 'selected' : ''}>Проверить (без расхода)</option>
          </select></div>
        <div class="field"><label>Способ оплаты</label>
          <select name="pay_kind">
            <option value="expense" ${ob?.pay_kind !== 'transfer' ? 'selected' : ''}>Расход с выбранного кошелька</option>
            <option value="transfer" ${ob?.pay_kind === 'transfer' ? 'selected' : ''}>Перевод на личный кошелёк ответственного</option>
          </select></div>
        <div class="field" data-for="tstorage"><label>Куда переводить (для перевода)</label>
          <select name="transfer_storage">
            <option value="card" ${ob?.transfer_storage !== 'cash' ? 'selected' : ''}>Карта/счёт</option>
            <option value="cash" ${ob?.transfer_storage === 'cash' ? 'selected' : ''}>Наличные</option>
          </select></div>
      </div>
      <p class="form-hint">«Оплатить» при подтверждении создаёт одну операцию (расход или перевод). Выбранный кошелёк — источник денег: кубышка даёт семейный расход, личный кошелёк участника — его личный расход. «Проверить» — только статус, без списания. Все поля редактируемы.</p>
      <div class="form-error" id="obligation-error"></div>
      <div class="form-actions">
        <button class="btn btn-primary" type="submit">${isEdit ? 'Сохранить изменения' : 'Добавить обязательство'}</button>
        <button class="btn" type="button" id="obligation-cancel">${isEdit ? 'Отмена' : 'Очистить'}</button>
      </div>
    </form>
  </div>`;
}

function wireObligationForm(form, boot, app) {
  const err = $('#obligation-error');
  const sync = () => {
    const t = form.period_type.value;
    form.querySelector('[data-for="day"]').classList.toggle('hidden', t !== 'monthly' && t !== 'annual');
    form.querySelector('[data-for="month"]').classList.toggle('hidden', t !== 'annual');
    form.querySelector('[data-for="interval"]').classList.toggle('hidden', t !== 'custom_days');
    form.querySelector('[data-for="tstorage"]').classList.toggle('hidden', form.pay_kind.value !== 'transfer');
  };
  form.period_type.addEventListener('change', sync);
  form.pay_kind.addEventListener('change', sync);
  sync();

  $('#obligation-cancel').addEventListener('click', () => {
    state.obEditId = null;
    state.obTab = 'all';
    PAGES.obligations(app);
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    const planned = parseAmount(form.planned.value);
    const body = {
      name: form.name.value.trim(),
      category_id: form.category_id.value ? Number(form.category_id.value) : null,
      planned_amount_kopecks: form.planned.value.trim() ? planned : null,
      period_type: form.period_type.value,
      due_day: form.period_type.value !== 'custom_days' && form.due_day.value !== '' ? Number(form.due_day.value) : null,
      due_month: form.period_type.value === 'annual' && form.due_month.value !== '' ? Number(form.due_month.value) : null,
      interval_days: form.period_type.value === 'custom_days' && form.interval_days.value !== '' ? Number(form.interval_days.value) : null,
      responsible_member_id: form.responsible_member_id.value ? Number(form.responsible_member_id.value) : null,
      wallet_id: form.wallet_id.value ? Number(form.wallet_id.value) : null,
      remind_before_days: Number(form.remind_before_days.value || 0),
      action: form.action.value,
      pay_kind: form.pay_kind.value,
      transfer_storage: form.transfer_storage.value,
    };
    if (planned === null && form.planned.value.trim()) { err.textContent = 'Некорректная плановая сумма.'; return; }
    try {
      const id = form.dataset.id;
      if (id) {
        await api(`/api/obligations/${id}`, { method: 'PATCH', body });
        toast('Обязательство изменено');
      } else {
        await api('/api/obligations', { method: 'POST', body });
        toast('Обязательство добавлено');
      }
      state.obEditId = null;
      state.obTab = 'all';
      await rerender(PAGES.obligations);
    } catch (ex) { err.textContent = ex.message; }
  });
}

/* ===================== Цели и накопления ===================== */

PAGES.goals = async function (app) {
  const [goals, boot] = await Promise.all([api('/api/goals?include_archived=1'), loadBoot()]);
  const isAdmin = currentActor()?.role === 'admin';

  function monthsLeft(targetDate) {
    if (!targetDate) return null;
    const ms = Date.parse(targetDate) - Date.parse(todayISO());
    return Math.max(1, Math.ceil(ms / (1000 * 60 * 60 * 24 * 30)));
  }

  const cards = goals.map((g) => {
    const pct = g.progress_pct ?? 0;
    const ml = monthsLeft(g.target_date);
    const perMonth = g.target_amount_kopecks && g.remaining_kopecks > 0 && ml
      ? Math.ceil(g.remaining_kopecks / ml) : null;
    return `
    <div class="card">
      <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;align-items:baseline">
        <h2 style="margin:0">${h(g.name)} ${g.archived ? '<span class="badge">архив</span>' : ''}</h2>
        <span class="muted">приоритет ${g.priority}</span>
      </div>
      <div class="stat-value">${fmt(g.saved_kopecks)}${g.target_amount_kopecks ? ` из ${fmt(g.target_amount_kopecks)}` : ''}</div>
      <div class="progress ${pct >= 100 ? 'done' : ''}"><div style="width:${Math.min(100, pct)}%"></div></div>
      <div class="stat-sub">
        ${g.target_amount_kopecks ? `${pct}% · остаток ${fmt(g.remaining_kopecks)}` : 'целевая сумма не задана — укажите её, чтобы видеть прогресс'}
        ${g.target_date ? ` · срок ${fmtDate(g.target_date)}` : ''}
        ${perMonth ? ` · нужно ~${fmt(perMonth)}/мес` : ''}
      </div>
      <div class="form-actions">
        <button class="btn btn-sm btn-primary" data-act="reserve" data-id="${g.id}">Пополнить (резерв)</button>
        <button class="btn btn-sm" data-act="return" data-id="${g.id}">Снять резерв</button>
        <button class="btn btn-sm" data-act="usage" data-id="${g.id}">Целевое использование</button>
        <button class="btn btn-sm" data-act="history" data-id="${g.id}">История</button>
        <button class="btn btn-sm" data-act="edit" data-id="${g.id}">Изменить</button>
        ${isAdmin && g.saved_kopecks === 0 ? `<button class="btn btn-sm btn-danger" data-act="del" data-id="${g.id}">Удалить</button>` : ''}
      </div>
      <div class="goal-slot"></div>
      <div class="goal-history"></div>
    </div>`;
  }).join('');

  const editing = state.goalEditId ? goals.find((g) => g.id === state.goalEditId) : null;

  // диаграммы: собрано/остаток по целям + прогресс каждой цели
  const goalWithTarget = goals.filter((g) => !g.archived && g.target_amount_kopecks > 0);
  const gSaved = goalWithTarget.reduce((s2, g) => s2 + (Number(g.saved_kopecks) || 0), 0);
  const gRest = goalWithTarget.reduce((s2, g) => s2 + Math.max(0, Number(g.remaining_kopecks) || 0), 0);
  const goalCharts = Charts.row(
    Charts.card({
      title: 'Собрано и остаток',
      hint: 'по целям с суммой',
      body: Charts.donut({
        items: [
          { label: 'Собрано', value: gSaved, color: '#B99A59' },
          { label: 'Остаток', value: gRest, color: '#2E6B54' },
        ],
        centerLabel: Charts.shortMoney(gSaved + gRest),
      }),
    }),
    Charts.card({
      title: 'Прогресс по целям',
      hint: '% от цели',
      body: Charts.hbars({
        items: goals.filter((g) => !g.archived).map((g) => {
          const pct = Math.min(100, Math.round(Number(g.progress_pct) || 0));
          return {
            label: g.name,
            value: pct,
            display: Charts.masked() ? '•••' : `${pct}%`,
            color: pct >= 100 ? '#2E7D57' : '#B99A59',
          };
        }),
      }),
    })
  );

  app.innerHTML = `
    <h1>Цели и накопления</h1>

    ${goalCharts}
    <div class="card">
      <div class="grid grid-2">
        <div>
          <h2 style="margin-top:0">${editing ? `Изменение: ${h(editing.name)}` : 'Новая цель'}</h2>
          <form id="goal-form" data-id="${editing?.id || ''}">
            <div class="form-grid">
              <div class="field"><label>Название *</label><input name="name" maxlength="200" required value="${h(editing?.name || '')}"></div>
              <div class="field"><label>Целевая сумма, ₽</label><input name="target" inputmode="decimal" placeholder="можно пусто"
                value="${editing?.target_amount_kopecks ? (editing.target_amount_kopecks / 100).toString().replace('.', ',') : ''}"></div>
              <div class="field"><label>Желаемый срок</label><input type="date" name="target_date" value="${editing?.target_date || ''}"></div>
              <div class="field"><label>Приоритет (1–5)</label><input type="number" name="priority" min="1" max="5" value="${editing?.priority || 3}"></div>
            </div>
            <div class="form-error" id="goal-error"></div>
            <div class="form-actions">
              <button class="btn btn-primary" type="submit">${editing ? 'Сохранить' : 'Создать цель'}</button>
              ${editing ? '<button class="btn" type="button" id="goal-cancel">Отмена</button>' : ''}
            </div>
          </form>
        </div>
        <div>
          <h2 style="margin-top:0">Операции с резервом</h2>
          <p class="form-hint">Пополнение — внутреннее резервирование: общая сумма денег семьи не меняется, а свободный остаток уменьшается.
          Снятие возвращает деньги в свободные средства. Целевое использование — деньги физически ушли на цель (не расход на потребление).</p>
          <p class="form-hint">Деньги на цели уже исключены из свободного остатка кубышки — они показаны отдельно.</p>
        </div>
      </div>
    </div>
    ${cards || emptyBox('Целей пока нет. Создайте первую цель — например, накопления на обучение или подушку безопасности.')}
  `;

  const gForm = $('#goal-form');
  gForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#goal-error');
    err.textContent = '';
    const target = parseAmount(gForm.target.value);
    if (gForm.target.value.trim() && target === null) { err.textContent = 'Некорректная целевая сумма.'; return; }
    const body = {
      name: gForm.name.value.trim(),
      target_amount_kopecks: gForm.target.value.trim() ? target : null,
      target_date: gForm.target_date.value || null,
      priority: Number(gForm.priority.value || 3),
    };
    try {
      if (gForm.dataset.id) {
        await api(`/api/goals/${gForm.dataset.id}`, { method: 'PATCH', body });
        toast('Цель изменена');
      } else {
        await api('/api/goals', { method: 'POST', body });
        toast('Цель создана');
      }
      state.goalEditId = null;
      await rerender(PAGES.goals);
    } catch (ex) { err.textContent = ex.message; }
  });
  const gCancel = $('#goal-cancel');
  if (gCancel) gCancel.addEventListener('click', () => { state.goalEditId = null; PAGES.goals(app); });

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    const goal = goals.find((g) => g.id === id);
    try {
      if (act === 'del') {
        if (!confirm(`Удалить цель «${goal.name}»?`)) return;
        await api(`/api/goals/${id}`, { method: 'DELETE' });
        toast('Цель удалена');
        await rerender(PAGES.goals);
      } else if (act === 'edit') {
        state.goalEditId = id;
        await rerender(PAGES.goals);
        window.scrollTo({ top: 0, behavior: 'smooth' });
      } else if (act === 'history') {
        const slot = btn.closest('.card').querySelector('.goal-history');
        if (slot.dataset.open === '1') { slot.innerHTML = ''; slot.dataset.open = '0'; return; }
        const hist = await api(`/api/goals/${id}/history`);
        slot.dataset.open = '1';
        slot.innerHTML = `<h3>История операций</h3>` + (hist.length
          ? `<table><thead><tr><th>Дата</th><th>Операция</th><th>Кошелёк</th><th class="num">Сумма</th><th>Комментарий</th></tr></thead><tbody>
              ${hist.map((x) => `<tr><td>${fmtDate(String(x.created_at).slice(0, 10))}</td><td>${h(x.type_label)}</td>
                <td>${h(x.wallet_name)}</td><td class="num">${fmt(x.amount_kopecks)}</td><td>${h(x.comment || '')}</td></tr>`).join('')}
            </tbody></table>` : '<p class="muted">Операций пока нет.</p>');
      } else if (act === 'reserve' || act === 'return' || act === 'usage') {
        const slot = btn.closest('.card').querySelector('.goal-slot');
        const labels = { reserve: 'Пополнить (зарезервировать)', return: 'Снять резерв в свободные средства', usage: 'Целевое использование' };
        slot.innerHTML = `
          <form class="goal-op form-grid mt" data-op="${act}" data-id="${id}">
            <div class="field"><label>Кошелёк</label>${walletSelect('wallet_id', boot.wallets.filter((w) => !w.archived), null, { placeholder: '— выберите —' })}</div>
            <div class="field"><label>Сумма, ₽ *</label><input name="amount" inputmode="decimal" placeholder="0,00" required></div>
            <div class="field"><label>Комментарий</label><input name="comment" maxlength="300"></div>
            <div class="field"><button class="btn btn-primary" type="submit">${labels[act]}</button></div>
          </form>`;
        slot.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          const f = ev.target;
          const amount = parseAmount(f.amount.value);
          if (amount === null) { toast('Некорректная сумма', 'error'); return; }
          try {
            await api(`/api/goals/${id}/${act}`, { method: 'POST', body: {
              wallet_id: Number(f.wallet_id.value),
              amount_kopecks: amount,
              comment: f.comment.value.trim() || null,
              request_id: uuid(),
            } });
            toast(act === 'reserve' ? 'Резерв создан' : act === 'return' ? 'Резерв снят' : 'Целевое использование записано');
            await rerender(PAGES.goals);
          } catch (err) { toast(err.message, 'error'); }
        });
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== План на месяц (прогноз повторяющихся трат) ===================== */

/** Шаблоны быстрого добавления плана (п.3 доработок): подставляют название,
    повтор и категорию — остаётся ввести сумму. */
const PLAN_TEMPLATES = [
  { key: 'milk', label: 'Молоко', name: 'Молоко', unit: 'day', n: 1, cat: 'Продукты' },
  { key: 'transport', label: 'Проезд', name: 'Проезд', unit: 'day', n: 1, cat: 'Транспорт' },
  { key: 'smoke', label: 'Сигареты', name: 'Сигареты', unit: 'day', n: 2, cat: null },
  { key: 'phone', label: 'Связь', name: 'Мобильная связь', unit: 'month', n: 1, cat: 'Мобильная связь' },
  { key: 'internet', label: 'Интернет', name: 'Интернет', unit: 'month', n: 1, cat: 'Интернет' },
];

PAGES.plan = async function (app) {
  const isAdmin = currentActor()?.role === 'admin';
  const thisMonth = todayISO().slice(0, 7);
  const [pl, summary, an, boot] = await Promise.all([
    api('/api/plan'), api('/api/summary'),
    api(`/api/analytics?monthKey=${thisMonth}`).catch(() => null), loadBoot(),
  ]);

  // Доход «за месяц»: точка отчёта — начало использования приложения (первый месяц
  // с операциями). Пока завершённых месяцев нет — берём факт текущего месяца,
  // дальше — среднее за последние 3 завершённых месяца (не раньше первого месяца).
  const months = (an && an.months) || [];
  const hasData = (m) => m.income_kopecks > 0 || m.family_expense_kopecks > 0;
  const startMonth = (months.find(hasData) || {}).month || '';
  const doneMonths = months
    .filter((m) => m.month < thisMonth && m.month >= startMonth && hasData(m)).slice(-3);
  const curMonth = months.find((m) => m.month === thisMonth);
  let avgIncome = null;
  let incomeSub;
  if (doneMonths.length) {
    avgIncome = Math.round(doneMonths.reduce((s, m) => s + m.income_kopecks, 0) / doneMonths.length);
    incomeSub = `среднее по ${doneMonths.map((m) => h(`${m.month.split('-')[1]}.${m.month.split('-')[0]}`)).join(', ')}`;
  } else if (curMonth) {
    avgIncome = curMonth.income_kopecks;
    incomeSub = 'факт за текущий месяц (первый месяц приложения)';
  } else {
    incomeSub = 'нет данных — появятся после доходов';
  }
  const need = pl.need_monthly_kopecks;
  const canLeave = avgIncome === null ? null : avgIncome - need;
  const kub = summary.totals.kubyshka_kopecks;
  const editing = state.planEditId ? pl.items.find((i) => i.id === state.planEditId) : null;

  // факт за месяц по категории пункта: число + полоска (план/факт)
  const factCell = (i) => {
    if (!i.enabled || i.spent_month_kopecks === null || i.spent_month_kopecks === undefined) {
      return '<span class="muted">—</span>';
    }
    const pct = i.monthly_kopecks > 0
      ? Math.min(100, Math.round(i.spent_month_kopecks * 100 / i.monthly_kopecks)) : 0;
    return `${fmt(i.spent_month_kopecks)}<div class="progress" style="height:5px;margin-top:3px"><div style="width:${pct}%"></div></div>`;
  };

  const rows = pl.items.map((i) => `
    <tr class="${i.enabled ? '' : 'muted'}">
      <td>${h(i.name)}</td>
      <td>${i.category_name ? categoryChip(categoryByName(i.category_name), i.category_name) : '<span class="muted">без категории</span>'}</td>
      <td>${i.period_label}</td>
      <td class="num">${fmt(i.amount_kopecks)}</td>
      <td class="num">${i.enabled ? fmt(i.monthly_kopecks) : '<span class="muted">выключен</span>'}</td>
      <td class="num">${factCell(i)}</td>
      <td class="actions-cell">${isAdmin ? `
        <button class="btn btn-sm" data-act="edit-plan" data-id="${i.id}">Изменить</button>
        <button class="btn btn-sm" data-act="toggle-plan" data-id="${i.id}" data-enabled="${i.enabled ? 0 : 1}">${i.enabled ? 'Выключить' : 'Включить'}</button>
        <button class="btn btn-sm btn-danger" data-act="del-plan" data-id="${i.id}">Удалить</button>` : ''}</td>
    </tr>`).join('');

  const enabledCount = pl.items.filter((i) => i.enabled).length;

  // карточка «план и факт за месяц» (по категориям пунктов плана)
  const fact = pl.fact || { plan_kopecks: 0, spent_kopecks: 0, tracked_items: 0, month: thisMonth };
  const factPct = fact.plan_kopecks > 0
    ? Math.min(100, Math.round(fact.spent_kopecks * 100 / fact.plan_kopecks)) : 0;
  const factOver = fact.spent_kopecks > fact.plan_kopecks;
  const dayOfMonth = Number(todayISO().slice(8, 10));
  const factCard = fact.tracked_items > 0 ? `
    <div class="card mb">
      <div class="stat-label">План и факт за месяц · ${h(fact.month || thisMonth).replace('-', '.')}</div>
      <div class="stat-value small">${fmt(fact.spent_kopecks)} <span class="muted">из ${fmt(fact.plan_kopecks)} по плану</span></div>
      <div class="progress"><div style="width:${factPct}%"></div></div>
      <div class="stat-sub">прошло ${dayOfMonth} дн. из 30 · ${fact.tracked_items} ${plural(fact.tracked_items, 'пункт', 'пункта', 'пунктов')} с категориями
        ${factOver ? ` · <b style="color:var(--danger)">превышение ${fmt(fact.spent_kopecks - fact.plan_kopecks)}</b>`
          : ` · в пределах плана, осталось ${fmt(fact.plan_kopecks - fact.spent_kopecks)}`}</div>
    </div>` : '';

  app.innerHTML = `
    <h1>План на месяц</h1>
    <p class="form-hint" style="margin-top:-4px">Регулярные траты («молоко 140 ₽ каждый день», «сигареты каждые 2 дня»,
      «проезд») — чтобы заранее видеть, сколько денег нужно на месяц, какой неприкосновенный запас
      оставить и сколько свободно. План ничего не списывает — это ориентир. Месяц считаем за 30 дней.</p>

    <div class="grid grid-4 mb">
      <div class="card">
        <div class="stat-label">Нужно в месяц</div>
        <div class="stat-value">${fmt(need)}</div>
        <div class="stat-sub">план ${fmt(pl.total_monthly_kopecks)} + фикс. платежи ${fmt(pl.obligations_monthly_kopecks)}</div>
      </div>
      <div class="card">
        <div class="stat-label">Доход в месяц</div>
        <div class="stat-value">${avgIncome === null ? '—' : fmt(avgIncome)}</div>
        <div class="stat-sub">${incomeSub}</div>
      </div>
      <div class="card">
        <div class="stat-label">Можно оставить</div>
        <div class="stat-value" ${canLeave !== null && canLeave < 0 ? 'style="color:var(--danger)"' : ''}>${canLeave === null ? '—' : fmt(canLeave)}</div>
        <div class="stat-sub">${canLeave === null
          ? 'доход за прошлые месяцы пока не посчитан'
          : canLeave >= 0 ? 'доход минус обязательные траты' : 'обязательные траты выше дохода'}</div>
      </div>
      <div class="card">
        <div class="stat-label">Остаток кубышки сейчас</div>
        <div class="stat-value">${fmt(kub)}</div>
        <div class="stat-sub">если держать план: свободно ${fmt(kub - need)}</div>
      </div>
    </div>

    ${factCard}

    <div class="card">
      <h2 style="margin-top:0">Регулярные траты</h2>
      ${rows ? `<table>
        <thead><tr><th>Название</th><th>Категория</th><th>Периодичность</th><th class="num">Сумма за период</th><th class="num">В месяц</th><th class="num">Факт за месяц</th><th></th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr>
          <th colspan="4">Итого в месяц — ${enabledCount} ${plural(enabledCount, 'пункт', 'пункта', 'пунктов')} включено</th>
          <th class="num">${fmt(pl.total_monthly_kopecks)}</th>
          <th class="num">${fact.tracked_items ? fmt(fact.spent_kopecks) : '<span class="muted">—</span>'}</th><th></th>
        </tr></tfoot></table>`
        : emptyBox('План пока не задан. Добавьте первую регулярную трату — например, «Молоко» 140 ₽ каждый день — и сразу увидите, сколько нужно на месяц.')}

      ${isAdmin ? `
      <p class="form-hint mt">Быстро добавить: ${PLAN_TEMPLATES.map((t) => `<button class="btn btn-sm" type="button" data-tpl="${t.key}">${t.label}</button>`).join(' ')}</p>
      <form id="plan-form" class="form-grid mt">
        <div class="field"><label>Название *</label><input name="name" maxlength="120" placeholder="Молоко" required value="${editing ? h(editing.name) : ''}"></div>
        <div class="field"><label>Категория</label>${categorySelect('category_id', boot.categories, editing ? editing.category_id : null, { allowNone: true, activeOnly: true })}</div>
        <div class="field"><label>Повторять</label>
          <select name="period_unit">
            <option value="day" ${editing && editing.period_unit === 'day' ? 'selected' : ''}>каждый день</option>
            <option value="week" ${editing && editing.period_unit === 'week' ? 'selected' : ''}>раз в неделю</option>
            <option value="month" ${editing && editing.period_unit === 'month' ? 'selected' : ''}>раз в месяц</option>
          </select></div>
        <div class="field"><label>Каждые N (дней/недель/мес.)</label><input name="period_n" type="number" min="1" max="365" inputmode="numeric" value="${editing ? editing.period_n : 1}"></div>
        <div class="field"><label>Сумма за период, ₽ *</label><input name="amount" inputmode="decimal" placeholder="0,00 · можно 140 * 2" required
          value="${editing ? String(editing.amount_kopecks / 100).replace('.', ',') : ''}"></div>
        <div class="field"><label> </label><button class="btn" type="submit">${editing ? 'Сохранить' : 'Добавить в план'}</button></div>
      </form>
      ${editing ? '<p class="form-hint">Правится пункт — <button class="btn btn-sm" type="button" id="plan-cancel">Отменить правку</button></p>' : ''}
      <p class="form-hint" id="plan-preview"></p>
      <p class="form-hint">Пример: «Молоко», повторять <b>каждый день</b>, сумма за период 140 ₽ → 4 200 ₽ в месяц.
        «Сигареты» — <b>каждые 2 дня</b>, сумма за 2 дня 140 ₽ → 2 100 ₽ в месяц.
        Сумму можно писать выражением: «140 * 2».</p>` : '<p class="form-hint">План добавляет и правит только администратор семьи — смотреть могут все.</p>'}
    </div>`;

  const form = $('#plan-form');
  if (form) {
    const preview = () => {
      const el = $('#plan-preview');
      const amount = parseAmount(form.amount.value);
      const unit = form.period_unit.value;
      const n = Math.max(1, Number(form.period_n.value) || 1);
      if (amount === null) { el.textContent = 'Укажите сумму — сразу покажем прогноз на месяц.'; return; }
      const factor = unit === 'day' ? 30 / n : unit === 'week' ? 30 / (7 * n) : 1 / n;
      el.innerHTML = `Прогноз: <b>${fmt(Math.round(amount * factor))} в месяц</b> · за неделю ≈ ${fmt(Math.round(amount * factor * 7 / 30))}`;
    };
    ['input', 'change'].forEach((ev) => form.addEventListener(ev, preview));
    preview();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const amount = parseAmount(form.amount.value);
      if (amount === null) { toast('Некорректная сумма', 'error'); return; }
      const body = {
        name: form.name.value.trim(),
        category_id: form.category_id.value ? Number(form.category_id.value) : null,
        period_unit: form.period_unit.value,
        period_n: Number(form.period_n.value) || 1,
        amount_kopecks: amount,
      };
      try {
        if (state.planEditId) {
          await api(`/api/plan/${state.planEditId}`, { method: 'PATCH', body });
          toast('Пункт плана обновлён');
        } else {
          await api('/api/plan', { method: 'POST', body });
          toast('Добавлено в план на месяц');
        }
        state.planEditId = null;
        await rerender(PAGES.plan);
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  $('#plan-cancel')?.addEventListener('click', async () => {
    state.planEditId = null;
    await rerender(PAGES.plan);
  });

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act], button[data-tpl]');
    if (!btn) return;
    try {
      if (btn.dataset.tpl) {
        // шаблон: подставляем название, повтор и категорию — остаётся сумма
        const tpl = PLAN_TEMPLATES.find((x) => x.key === btn.dataset.tpl);
        if (!tpl) return;
        if (state.planEditId) { state.planEditId = null; await rerender(PAGES.plan); }
        const f = $('#plan-form');
        if (!f) return;
        f.name.value = tpl.name;
        f.period_unit.value = tpl.unit;
        f.period_n.value = String(tpl.n);
        if (tpl.cat) {
          const opt = [...f.category_id.options].find((o) => o.text.includes(tpl.cat));
          if (opt) f.category_id.value = opt.value;
        }
        f.amount.value = '';
        f.amount.dispatchEvent(new Event('input', { bubbles: true }));
        f.amount.focus();
        toast(`Шаблон «${tpl.label}» подставлен — введите сумму`);
        return;
      }
      if (btn.dataset.act === 'edit-plan') {
        state.planEditId = Number(btn.dataset.id);
        await rerender(PAGES.plan);
        $('#plan-form')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (btn.dataset.act === 'toggle-plan') {
        await api(`/api/plan/${btn.dataset.id}/enabled`, { method: 'POST', body: { enabled: btn.dataset.enabled === '1' } });
        toast('Статус пункта изменён');
        await rerender(PAGES.plan);
      } else if (btn.dataset.act === 'del-plan') {
        if (!confirm('Удалить пункт плана?')) return;
        await api(`/api/plan/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Пункт удалён');
        await rerender(PAGES.plan);
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Бюджеты и аналитика ===================== */

PAGES.analytics = async function (app) {
  const month = state.anMonth || todayISO().slice(0, 7);
  const member = state.anMember || '';
  const qs = new URLSearchParams({ monthKey: month });
  if (member) qs.set('member', member);
  const [a, tips, guides, boot] = await Promise.all([
    api(`/api/analytics?${qs.toString()}`), api('/api/tips'), api('/api/budgets'), loadBoot(),
  ]);
  const isAdmin = currentActor()?.role === 'admin';
  // контроль активности семьи — только для администратора (ТЗ п.16, чужую активность участники не видят)
  const activity = isAdmin ? await api('/api/activity').catch(() => null) : null;
  const usedCatIds = new Set(guides.map((g) => g.category_id));
  const freeCats = boot.categories.filter((c) => !usedCatIds.has(c.id));

  const catRows = a.by_category.map((c) => `
    <tr>
      <td>${categoryChip(categoryByName(c.name), c.name)}</td>
      <td class="num">${c.operations}</td>
      <td class="num">${fmt(c.spent_kopecks)}</td>
      <td class="num">${c.personal_kopecks > 0
        ? `<span title="личные расходы">${fmt(c.personal_kopecks)}</span>`
        : '<span class="muted">—</span>'}</td>
      <td class="num">${c.guide_kopecks !== null ? fmt(c.guide_kopecks) : '<span class="muted">—</span>'}</td>
      <td class="num">${c.rest_kopecks !== null
        ? (c.rest_kopecks < 0 ? `<b style="color:var(--danger)">${fmt(c.rest_kopecks)}</b>` : fmt(c.rest_kopecks))
        : '<span class="muted">—</span>'}</td>
      <td class="num">${c.pct !== null && c.pct !== undefined ? `${c.pct}%` : ''}</td>
      <td>${c.over_guide ? '<span class="badge badge-danger">лимит превышен</span>' : ''}</td>
    </tr>`).join('');

  const monthRows = a.months.map((m) => `
    <tr>
      <td>${m.month.split('-')[1]}.${m.month.split('-')[0]}</td>
      <td class="num">${fmt(m.income_kopecks)}</td>
      <td class="num">${fmt(m.family_expense_kopecks)}</td>
      <td class="num">${m.income_kopecks - m.family_expense_kopecks >= 0 ? '+' : ''}${fmt(m.income_kopecks - m.family_expense_kopecks)}</td>
    </tr>`).join('');

  const guideRows = guides.map((g) => `
    <tr>
      <td>${categoryChip(categoryByName(g.category_name), g.category_name)}</td>
      <td class="num">${fmt(g.monthly_amount_kopecks)}</td>
      <td>${g.enabled ? '<span class="badge badge-ok">включён</span>' : '<span class="badge">выключен</span>'}</td>
      <td>
        <button class="btn btn-sm" data-act="toggle-guide" data-id="${g.id}" data-enabled="${g.enabled ? 0 : 1}">${g.enabled ? 'Отключить' : 'Включить'}</button>
        <button class="btn btn-sm btn-danger" data-act="del-guide" data-id="${g.id}">Удалить</button>
      </td>
    </tr>`).join('');

  const t = a.totals;

  const actHtml = activity ? `
    <div class="card">
      <h2 style="margin-top:0">Активность семьи <span class="badge badge-info">только для администратора</span></h2>
      <p class="form-hint">${h(activity.note)} Данные нужны, чтобы вовремя заметить забытое поступление
        или незакрытое обязательство — приложение ничего не меняет автоматически.</p>
      <table>
        <thead><tr><th>Участник</th><th>Последний доход</th><th>Последний расход</th><th>Последняя активность</th></tr></thead>
        <tbody>${activity.members.map((m) => `
          <tr>
            <td>${withAvatar(memberById(m.member_id), m.name)}</td>
            <td>${m.last_income ? `${fmtDate(m.last_income.date)} · ${fmt(m.last_income.amount_kopecks)}` : '<span class="muted">не было</span>'}</td>
            <td>${m.last_expense ? `${fmtDate(m.last_expense.date)} · ${fmt(m.last_expense.amount_kopecks)}` : '<span class="muted">не было</span>'}</td>
            <td>${m.last_activity_at
              ? `${fmtDate(m.last_activity_at)}${m.days_since_activity > 7 ? ` <span class="badge badge-warn">${m.days_since_activity} дн. без активности</span>` : ''}`
              : '<span class="badge badge-warn">нет операций</span>'}</td>
          </tr>`).join('')}</tbody>
      </table>

      <h3>Ожидаемые поступления</h3>
      ${activity.expected_incomes.overdue_count
        ? `<ul class="warn-list">${activity.expected_incomes.overdue.map((e) => `
            <li><b>${h(e.title)}</b> — ожидали ${fmtDate(e.expected_date)}, сумма ${e.amount_kopecks ? fmt(e.amount_kopecks) : 'не указана'}
            <a href="#/incomes">внести</a></li>`).join('')}</ul>
          <p class="form-hint">Не внесено на сумму ${fmt(activity.expected_incomes.overdue_sum_kopecks)}.</p>`
        : `<p class="muted">Просроченных поступлений нет.</p>`}
      ${activity.expected_incomes.upcoming.length
        ? `<p class="form-hint">Ожидается в ближайшее время: ${activity.expected_incomes.upcoming.map((e) =>
            `${h(e.title)} (${fmtDate(e.expected_date)})`).join(', ')}.</p>` : ''}

      <h3>Обязательные платежи</h3>
      <p>${activity.obligations.total
        ? `Исполнено <b>${activity.obligations.paid_pct}%</b> (${activity.obligations.paid} из ${activity.obligations.total} за период
           ${fmtDate(activity.obligations.window.from)} — ${fmtDate(activity.obligations.window.to)})
           ${activity.obligations.overdue ? ` · <span class="badge badge-danger">просрочено: ${activity.obligations.overdue}</span>` : ''}`
        : '<span class="muted">Обязательных платежей в окне нет.</span>'}</p>
      <div class="form-actions"><a class="btn" href="#/obligations">Перейти к платежам</a></div>
    </div>` : '';

  // диаграммы быстрого обзора: динамика 6 месяцев + топ категорий
  const anSeries = [
    { name: 'Доходы', color: '#2E6B54', values: a.months.map((m) => m.income_kopecks) },
    { name: 'Семейные расходы', color: '#A8443C', values: a.months.map((m) => m.family_expense_kopecks) },
  ];
  const anCharts = Charts.row(
    Charts.card({
      title: 'Доходы и расходы по месяцам',
      hint: '6 месяцев',
      body: Charts.columns({ labels: a.months.map((m) => Charts.monthLabel(m.month)), series: anSeries }) + Charts.legend(anSeries),
    }),
    Charts.card({
      title: 'Топ категорий',
      hint: 'за период, с личными расходами',
      body: Charts.hbars({
        items: a.by_category.slice(0, 8).map((c) => ({
          label: c.name,
          value: c.spent_kopecks,
          icon: iconHtml((categoryByName(c.name) || {}).icon, 'ic'),
          // составная полоса: сколько из суммы — семейные, сколько — личные
          segments: [
            { value: c.family_kopecks || 0, color: '#2E6B54', title: 'Семейные' },
            { value: c.personal_kopecks || 0, color: '#B99A59', title: 'Личные' },
          ],
        })),
      }) + Charts.legend([
        { name: 'Семейные расходы', color: '#2E6B54' },
        { name: 'Личные расходы', color: '#B99A59' },
      ]),
    })
  );

  app.innerHTML = `
    <h1>Аналитика и бюджеты</h1>

    <div class="card">
      <form id="an-filters" class="filters">
        <div class="field"><label>Месяц</label><input type="month" name="month" value="${month}"></div>
        <div class="field"><label>Участник</label>${memberSelect('member', member, { includeAll: true })}</div>
        <button class="btn" type="submit">Показать</button>
      </form>
      <p class="form-hint">Период: ${fmtDate(a.range.from)} — ${fmtDate(a.range.to)}${a.confidence === 'low'
        ? ` · ⚠ данных всего ${a.data_days} дн. — статистика накапливается (первый месяц — сбор фактов)` : ` · ${a.data_days} дн. данных`}</p>
      ${a.empty ? emptyBox(a.empty_hint) : ''}
    </div>

    ${!a.empty ? `
    ${anCharts}
    <div class="grid grid-4 mb">
      <div class="card"><div class="stat-label">Распределённые доходы</div><div class="stat-value small">${fmt(t.income_kopecks)}</div></div>
      <div class="card"><div class="stat-label">Семейные расходы</div><div class="stat-value small">${fmt(t.family_expense_kopecks)}</div>
        <div class="stat-sub">прошлый период: ${fmt(t.prev_family_expense_kopecks)}</div></div>
      <div class="card"><div class="stat-label">Личные расходы</div><div class="stat-value small">${fmt(t.personal_expense_kopecks)}</div></div>
      <div class="card"><div class="stat-label">Обязательные платежи</div><div class="stat-value small">${fmt(t.obligations_paid_kopecks)}</div>
        <div class="stat-sub">${t.obligations_share_pct !== null ? `${t.obligations_share_pct}% семейных расходов · ${t.obligations_count ?? t.obligations_paid_count} оплат` : '—'}</div></div>
      <div class="card"><div class="stat-label">Отложено на цели (резервы)</div><div class="stat-value small">${fmt(t.reserved_kopecks)}</div>
        <div class="stat-sub">возвраты ${fmt(t.returned_kopecks)} · использование ${fmt(t.goal_used_kopecks)}</div></div>
      <div class="card"><div class="stat-label">Нетто-накопления</div><div class="stat-value small">${fmt(t.net_savings_kopecks)}</div></div>
      <div class="card"><div class="stat-label">Свободно сейчас (кубышка)</div><div class="stat-value small">${fmt(a.balances.free_kopecks)}</div>
        <div class="stat-sub">план на месяц: ${fmt(a.balances.plan_monthly_kopecks)} · в резервах целей: ${fmt(a.balances.reserved_total_kopecks)}</div></div>
      ${a.forecast ? `<div class="card"><div class="stat-label">Прогноз расходов до конца месяца</div>
        <div class="stat-value small">${fmt(a.forecast.projected_family_expense_kopecks)}</div>
        <div class="stat-sub">${h(a.forecast.method)}</div>
        <div class="stat-sub">План на месяц: ${fmt(a.balances.plan_monthly_kopecks)} — отдельный ориентир, в темп прогноза не входит.</div></div>` : ''}
    </div>

    ${a.warnings.length ? `<div class="card">
      <h2 style="margin-top:0">Предупреждения</h2>
      <ul class="warn-list">${a.warnings.map((w) => `<li>${h(w.text)}</li>`).join('')}</ul>
      <p class="form-hint">Ориентиры не меняются автоматически — корректировку подтверждаете вы.</p>
    </div>` : ''}

    <div class="card">
      <h2 style="margin-top:0">План / факт по категориям</h2>
      <table>
        <thead><tr><th>Категория</th><th class="num">Операций</th><th class="num">Потрачено</th><th class="num">в т.ч. личные</th><th class="num">Ориентир/мес</th><th class="num">Остаток</th><th class="num">Доля</th><th></th></tr></thead>
        <tbody>${catRows}</tbody>
      </table>
      <p class="form-hint">«Потрачено» — все расходы по категории (семейные и личные), «Доля» — от суммы расходов за период.
        Личные расходы видит только их владелец; администратор — все.</p>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Динамика по месяцам</h2>
      <table>
        <thead><tr><th>Месяц</th><th class="num">Доходы</th><th class="num">Семейные расходы</th><th class="num">Разница</th></tr></thead>
        <tbody>${monthRows}</tbody>
      </table>
    </div>` : ''}

    ${actHtml}

    <div class="card">
      <h2 style="margin-top:0">Месячные ориентиры по категориям</h2>
      ${guideRows ? `<table>
        <thead><tr><th>Категория</th><th class="num">Ориентир</th><th>Статус</th><th></th></tr></thead>
        <tbody>${guideRows}</tbody></table>` : '<p class="muted">Ориентиры не заданы. Укажите месячный ориентир по нужным категориям — приложение будет сравнивать план и факт.</p>'}
      ${isAdmin ? `
      <form id="guide-form" class="form-grid mt">
        <div class="field"><label>Категория *</label>${categorySelect('category_id', freeCats, null, { allowNone: false, activeOnly: true })}</div>
        <div class="field"><label>Ориентир, ₽ в месяц *</label><input name="amount" inputmode="decimal" placeholder="0,00" required></div>
        <div class="field"><button class="btn" type="submit" ${freeCats.length ? '' : 'disabled'}>Добавить ориентир</button></div>
      </form>
      ${freeCats.length ? '' : '<p class="form-hint">Все категории уже имеют ориентир или категории не созданы (настройки → справочники).</p>'}` : ''}
    </div>

    <div class="card">
      <h2 style="margin-top:0">Финансовые подсказки</h2>
      ${tips.tips.length ? tips.tips.map((tp) => `
        <div class="list-item" style="display:block">
          <div class="title">${h(tp.title)}</div>
          <div>${h(tp.text)}</div>
          <div class="sub muted">Основание: ${h(tp.basis)}</div>
        </div>`).join('') : '<p class="muted">Подсказок пока нет — нужно больше данных.</p>'}
    </div>`;

  $('#an-filters').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    state.anMonth = f.get('month');
    state.anMember = f.get('member');
    PAGES.analytics(app);
  });

  const gForm = $('#guide-form');
  if (gForm) {
    gForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const amount = parseAmount(f.amount.value);
      if (amount === null) { toast('Некорректная сумма ориентира', 'error'); return; }
      try {
        await api('/api/budgets', { method: 'PUT', body: {
          category_id: Number(f.category_id.value), monthly_amount_kopecks: amount, enabled: true,
        } });
        toast('Ориентир сохранён');
        await rerender(PAGES.analytics);
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    try {
      if (btn.dataset.act === 'toggle-guide') {
        await api(`/api/budgets/${btn.dataset.id}/enabled`, { method: 'POST', body: { enabled: btn.dataset.enabled === '1' } });
        toast('Статус ориентира изменён');
        await rerender(PAGES.analytics);
      } else if (btn.dataset.act === 'del-guide') {
        if (!confirm('Удалить ориентир?')) return;
        await api(`/api/budgets/${btn.dataset.id}`, { method: 'DELETE' });
        toast('Ориентир удалён');
        await rerender(PAGES.analytics);
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Напоминания ===================== */

PAGES.reminders = async function (app) {
  const showDone = state.remShowDone !== false;
  const qs = showDone ? '' : '?include_done=0';
  const reminders = await api(`/api/reminders${qs}`);

  const rows = reminders.map((r) => `
    <div class="list-item" data-id="${r.id}">
      <span>
        <span class="title">${h(r.text)}</span>
        <span class="sub"> · ${fmtDate(r.date)}${r.member_name ? ` · ${withAvatar(memberByName(r.member_name), r.member_name)}` : ''}</span>
        ${r.is_overdue ? '<span class="badge badge-danger">просрочено</span>' : ''}
        ${r.source === 'obligation' ? '<span class="badge badge-info">из платежа</span>' : ''}
        <span class="badge">${r.status_label}</span>
        ${r.original_date ? `<span class="sub">перенесено с ${fmtDate(r.original_date)}</span>` : ''}
      </span>
      <span class="actions">
        ${r.status !== 'done' ? `
          <button class="btn btn-sm btn-primary" data-act="done" data-id="${r.id}">Выполнено</button>
          <button class="btn btn-sm" data-act="postpone" data-id="${r.id}">Перенести</button>` : ''}
        ${r.source === 'manual' ? `
          <button class="btn btn-sm" data-act="edit" data-id="${r.id}">Изменить</button>
          <button class="btn btn-sm btn-danger" data-act="del" data-id="${r.id}">Удалить</button>` : ''}
      </span>
      <div class="edit-slot" style="flex-basis:100%"></div>
    </div>`).join('');

  // диаграммы: статусы напоминаний + ближайшие даты
  const remStatusItems = [...Charts.groupSum(reminders, (r) => r.status_label || '—', () => 1).entries()]
    .map(([label, value]) => ({ label, value, display: String(value) }));
  const remDates = [...Charts.groupSum(reminders, (r) => r.date, () => 1).entries()]
    .sort((a2, b2) => (a2[0] < b2[0] ? -1 : 1)).slice(0, 8);
  const remSeries = [{ name: 'Напоминаний', color: '#B99A59', values: remDates.map((e) => e[1]) }];
  const remCharts = Charts.row(
    Charts.card({
      title: 'Статусы',
      hint: 'все напоминания',
      body: Charts.donut({ items: remStatusItems, centerLabel: String(reminders.length) }),
    }),
    Charts.card({
      title: 'По датам',
      hint: 'ближайшие даты',
      body: Charts.columns({
        labels: remDates.map((e) => `${e[0].slice(8)}.${e[0].slice(5, 7)}`),
        series: remSeries,
        height: 170,
        format: (v) => String(v),
      }) + Charts.legend(remSeries),
    })
  );

  app.innerHTML = `
    <h1>Напоминания</h1>

    ${remCharts}
    <div class="card">
      <h2 style="margin-top:0">Новое напоминание</h2>
      <form id="reminder-form" class="form-grid">
        <div class="field"><label>Дата *</label><input type="date" name="date" value="${todayISO()}" required></div>
        <div class="field"><label>Текст *</label><input name="text" maxlength="500" required placeholder="Например: положить деньги на кредит"></div>
        <div class="field"><label>Ответственный</label>${memberSelect('member_id', state.actor, { includeAll: true, allLabel: '— не указан —' })}</div>
        <div class="field"><button class="btn btn-primary" type="submit">Добавить</button></div>
      </form>
      <p class="form-hint">Напоминания из обязательств (с пометкой «из платежа») закрываются автоматически при оплате — их можно перенести или отметить выполнением.</p>
      <div class="form-error" id="reminder-error"></div>
    </div>

    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <h2 style="margin:0">Список</h2>
        <label><input type="checkbox" id="rem-show-done" ${showDone ? 'checked' : ''}> показывать выполненные</label>
      </div>
      <div class="mt">${rows || emptyBox('Напоминаний нет. Добавьте напоминание или создайте обязательство — напоминание появится автоматически.')}</div>
    </div>`;

  $('#rem-show-done').addEventListener('change', (e) => {
    state.remShowDone = e.target.checked;
    PAGES.reminders(app);
  });

  $('#reminder-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const err = $('#reminder-error');
    err.textContent = '';
    try {
      await api('/api/reminders', { method: 'POST', body: {
        date: f.date.value, text: f.text.value.trim(),
        member_id: f.member_id.value ? Number(f.member_id.value) : null,
        request_id: uuid(),
      } });
      toast('Напоминание добавлено');
      await rerender(PAGES.reminders);
    } catch (ex) { err.textContent = ex.message; }
  });

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const act = btn.dataset.act;
    try {
      if (act === 'done') {
        await api(`/api/reminders/${id}/done`, { method: 'POST' });
        toast('Отмечено выполненным');
        await rerender(PAGES.reminders);
      } else if (act === 'postpone') {
        const slot = btn.closest('.list-item').querySelector('.edit-slot');
        slot.innerHTML = `
          <form class="postpone-form form-grid mt">
            <div class="field"><label>Новая дата *</label><input type="date" name="date" value="${todayISO()}" required></div>
            <div class="field"><button class="btn btn-primary" type="submit">Перенести</button></div>
          </form>`;
        slot.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try {
            await api(`/api/reminders/${id}/postpone`, { method: 'POST', body: { date: ev.target.date.value } });
            toast('Напоминание перенесено');
            await rerender(PAGES.reminders);
          } catch (err) { toast(err.message, 'error'); }
        });
      } else if (act === 'edit') {
        const r = reminders.find((x) => x.id === id);
        const slot = btn.closest('.list-item').querySelector('.edit-slot');
        slot.innerHTML = `
          <form class="edit-form form-grid mt">
            <div class="field"><label>Текст *</label><input name="text" value="${h(r.text)}" required></div>
            <div class="field"><label>Дата *</label><input type="date" name="date" value="${r.date}" required></div>
            <div class="field"><button class="btn btn-primary" type="submit">Сохранить</button></div>
          </form>`;
        slot.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try {
            await api(`/api/reminders/${id}`, { method: 'PATCH', body: {
              text: ev.target.text.value.trim(), date: ev.target.date.value,
            } });
            toast('Напоминание изменено');
            await rerender(PAGES.reminders);
          } catch (err) { toast(err.message, 'error'); }
        });
      } else if (act === 'del') {
        if (!confirm('Удалить напоминание?')) return;
        await api(`/api/reminders/${id}`, { method: 'DELETE' });
        toast('Напоминание удалено');
        await rerender(PAGES.reminders);
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== Настройки ===================== */

PAGES.settings = async function (app) {
  const boot = await loadBoot();
  const isAdmin = currentActor()?.role === 'admin';

  const memberRows = boot.members.map((m) => `
    <tr>
      <td><span class="with-avatar">${avatarHtml(m, 'sm')}${h(m.name)}${m.id === state.actor ? ' <span class="badge badge-info">это вы</span>' : ''}</span></td>
      <td>${m.role === 'admin' ? '<span class="badge badge-info">администратор</span>' : '<span class="badge">участник</span>'}</td>
      <td>${m.archived ? '<span class="badge">архив</span>' : ''}</td>
      <td>${isAdmin ? `
        <button class="btn btn-sm" data-act="role" data-id="${m.id}" data-role="${m.role === 'admin' ? 'member' : 'admin'}">
          ${m.role === 'admin' ? 'Снять админа' : 'Сделать админом'}</button>
        <button class="btn btn-sm" data-act="reset-pin" data-id="${m.id}">Сбросить PIN</button>
        <button class="btn btn-sm" data-act="codes" data-id="${m.id}">Коды восстановления</button>
        <button class="btn btn-sm" data-act="archive-member" data-id="${m.id}" data-archived="${m.archived ? 0 : 1}">
          ${m.archived ? 'Вернуть' : 'В архив'}</button>` : ''}</td>
    </tr>`).join('');

  const srcRows = boot.sources.map((s) => `
    <tr><td><span class="cat-chip">${s.icon ? `<span class="cat-icon">${iconHtml(s.icon)}</span>` : ''}${h(s.name)}</span></td>
      <td>${s.archived ? '<span class="badge">архив</span>' : ''}</td>
      <td>${isAdmin ? `<button class="btn btn-sm btn-danger" data-act="del-src" data-id="${s.id}">Удалить</button>` : ''}</td></tr>`).join('');

  const catRows = boot.categories.map((c) => `
    <tr>
      <td>${categoryChip(c)}</td>
      <td>${c.enabled === false ? '<span class="badge badge-warn">выключена</span>' : '<span class="badge badge-ok">включена</span>'}</td>
      <td>${c.archived ? '<span class="badge">архив</span>' : ''}</td>
      <td>${isAdmin ? `
        <button class="btn btn-sm" data-act="edit-cat" data-id="${c.id}">Изменить</button>
        <button class="btn btn-sm" data-act="toggle-cat" data-id="${c.id}" data-enabled="${c.enabled === false ? 1 : 0}">${c.enabled === false ? 'Включить' : 'Выключить'}</button>
        <button class="btn btn-sm" data-act="archive-cat" data-id="${c.id}" data-archived="${c.archived ? 0 : 1}">${c.archived ? 'Из архива' : 'В архив'}</button>
        <button class="btn btn-sm btn-danger" data-act="del-cat" data-id="${c.id}">Удалить</button>` : ''}</td>
    </tr>`).join('');

  // диаграмма быстрого обзора: активность категорий за месяц
  const anS = await api('/api/analytics').catch(() => null);
  const opsItems = ((anS && anS.by_category) || []).slice(0, 8).map((c) => ({
    label: c.name,
    value: c.operations,
    display: String(c.operations),
    icon: iconHtml((categoryByName(c.name) || {}).icon, 'ic'),
  }));
  const setCharts = Charts.row(
    Charts.card({
      title: 'Операции по категориям',
      hint: 'за месяц',
      body: Charts.hbars({ items: opsItems }),
    })
  );

  // список резервных копий (только администратору)
  const bkData = isAdmin ? await api('/api/backup').catch(() => null) : null;
  const bkRows = ((bkData && bkData.backups) || []).map((b) => `
    <tr>
      <td>${h(new Date(b.created_at).toLocaleString('ru-RU'))}</td>
      <td class="num">${fmtSize(b.size_bytes)}</td>
      <td><button class="btn btn-sm" data-act="bk-dl" data-name="${h(b.name)}">Скачать</button></td>
    </tr>`).join('');

  app.innerHTML = `
    <h1>Настройки семьи и справочников</h1>

    ${setCharts}
    ${!isAdmin ? '<div class="card"><span class="badge badge-warn">Только для администратора:</span> изменение настроек, участников и справочников. Переключитесь на участника с ролью «администратор» в шапке.</div>' : ''}

    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Семья</h2>
        <form id="family-form" class="form-grid">
          <div class="field"><label>Название *</label><input name="name" value="${h(boot.family.name)}" ${isAdmin ? '' : 'disabled'}></div>
          <div class="field"><label>Горизонт планирования, дней</label>
            <input name="horizon" type="number" min="1" max="365" value="${boot.settings.horizon_days}" ${isAdmin ? '' : 'disabled'}></div>
          <div class="field"><label>Порог «свободный остаток», ₽</label>
            <input name="free_threshold" type="number" min="0" step="1" value="${Math.round((boot.settings.free_balance_threshold_kopecks || 0) / 100)}"
              ${isAdmin ? '' : 'disabled'} title="Ниже этой суммы главная покажет предупреждение"></div>
          <div class="field"><label>Порог бюджета, %</label>
            <input name="budget_percent" type="number" min="1" max="200" value="${boot.settings.budget_warn_percent || 80}"
              ${isAdmin ? '' : 'disabled'} title="На каком % исполнения предупреждать о приближении и прогнозе перерасхода"></div>
          <div class="field"><button class="btn btn-primary" type="submit" ${isAdmin ? '' : 'disabled'}>Сохранить</button></div>
        </form>
        <p class="form-hint">Горизонт — за сколько дней считать ближайшие обязательства. Пороги предупреждений
        настраиваются администратором и только предупреждают — приложение никогда не меняет данные автоматически.
        Режим данных: ${boot.demo_mode ? '<b>демонстрационный</b>' : '<b>рабочий</b>'}.</p>
        <div class="form-error" id="family-error"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Резервное копирование</h2>
        <p class="form-hint">База данных — файл <code>data/${boot.demo_mode ? 'demo' : 'treker'}.db</code>.
        Автоматическая копия создаётся раз в сутки, хранится ${bkData ? bkData.keep : 14} последних.
        Ручной запуск: <code>npm run backup</code>.</p>
        ${isAdmin ? `
          <div class="form-actions">
            <button class="btn btn-primary" data-act="bk-now">Создать копию сейчас</button>
            <button class="btn" data-act="bk-get">Скачать резервную копию</button>
          </div>
          ${bkRows ? `<table class="mt"><thead><tr><th>Копия</th><th class="num">Размер</th><th></th></tr></thead>
            <tbody>${bkRows}</tbody></table>` : '<p class="muted">Копий пока нет — нажмите «Создать копию сейчас».</p>'}
          <p class="form-hint">Копия — полная база на момент создания: при переезде на другой хостинг
          достаточно положить скачанный файл вместо <code>.db</code>.</p>`
        : '<p class="muted">Скачивание копий доступно только администратору.</p>'}
        <div class="form-error" id="bk-error"></div>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Участники</h2>
      <table>
        <thead><tr><th>Имя</th><th>Роль</th><th>Статус</th><th></th></tr></thead>
        <tbody>${memberRows}</tbody>
      </table>
      ${isAdmin ? `
      <form id="member-form" class="form-grid mt">
        <div class="field"><label>Имя *</label><input name="name" maxlength="100" required></div>
        <div class="field"><label>Роль</label>
          <select name="role"><option value="member">участник</option><option value="admin">администратор</option></select></div>
        <div class="field"><button class="btn" type="submit">Добавить участника</button></div>
      </form>` : ''}
      <div class="form-error" id="member-error"></div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Источники доходов</h2>
        ${srcRows ? `<table><thead><tr><th>Название</th><th>Статус</th><th></th></tr></thead><tbody>${srcRows}</tbody></table>`
          : '<p class="muted">Пока пусто.</p>'}
        ${isAdmin ? `
        <form id="src-form" class="form-grid mt">
          <div class="field"><label>Новое название *</label><input name="name" maxlength="200" required></div>
          <div class="field"><label>Цвет</label><input name="color" type="color" value="#B99A59" class="cat-swatch"></div>
          <div class="field"><button class="btn" type="submit">Добавить</button></div>
        </form>
        <div class="field mt"><label>Значок источника — галерея иконок</label>
          ${iconGalleryHtml('src_icon', '')}</div>
        <div class="form-actions"><button class="btn btn-sm" id="fill-examples">Заполнить примерами из ТЗ</button></div>` : ''}
        <div class="form-error" id="ref-error"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Категории расходов</h2>
        ${catRows ? `<table><thead><tr><th>Категория</th><th>В работе</th><th>Статус</th><th></th></tr></thead><tbody>${catRows}</tbody></table>`
          : '<p class="muted">Пока пусто. Категории создаёте вы — готового списка нет.</p>'}
        <p class="form-hint">Новые категории сразу появляются в формах операций, фильтрах и аналитике.
        Выключенные и архивные не предлагаются в формах новых операций, но старые расходы по ним сохраняются полностью.</p>
        ${isAdmin ? `
        <form id="cat-form" class="form-grid mt">
          <div class="field"><label>Название *</label><input name="name" maxlength="200" required placeholder="Например: Кафе"></div>
          <div class="field"><label>Цвет</label><input name="color" type="color" value="#B99A59" class="cat-swatch"></div>
          <div class="field"><label>В работе</label>
            <select name="enabled"><option value="1">включена</option><option value="0">выключена</option></select></div>
          <div class="field"><button class="btn btn-primary" type="submit" id="cat-submit">Добавить</button></div>
          <input type="hidden" name="edit_id" value="">
        </form>
        <div class="field mt"><label>Значок — галерея иконок (нажатием)</label>
          ${iconGalleryHtml('cat_icon', '')}</div>` : ''}
        <div class="form-error" id="cat-error"></div>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">О проекте</h2>
      <p class="form-hint">Все суммы хранятся в копейках, остатки считаются из леджера проводок.
      Деньги не переводятся автоматически — приложение только считает и предлагает.
      Интеграции с банками и «Платосферой» в MVP нет: платежи вносятся вручную (см. README).
      Будущий Telegram-бот подключится к тому же API и базе данных.</p>
    </div>`;

  const famForm = $('#family-form');
  wireIconGalleries(app);
  if (isAdmin) {
    $('#family-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#family-error');
      err.textContent = '';
      const f = e.target;
      try {
        await api('/api/family', { method: 'PATCH', body: { name: f.name.value.trim() } });
        await api('/api/settings', { method: 'PATCH', body: {
          horizon_days: Number(f.horizon.value),
          free_balance_threshold_kopecks: Math.round(Number(f.free_threshold.value || 0) * 100),
          budget_warn_percent: Number(f.budget_percent.value || 80),
        } });
        state.boot = null;
        await loadBoot();
        toast('Настройки сохранены');
        await rerender(PAGES.settings);
      } catch (ex) { err.textContent = ex.message; }
    });

    $('#member-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#member-error');
      err.textContent = '';
      try {
        await api('/api/members', { method: 'POST', body: {
          name: e.target.name.value.trim(), role: e.target.role.value,
        } });
        state.boot = null;
        toast('Участник добавлен');
        await rerender(PAGES.settings);
      } catch (ex) { err.textContent = ex.message; }
    });

    $('#src-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#ref-error');
      err.textContent = '';
      try {
        await api('/api/sources', { method: 'POST', body: {
          name: e.target.name.value.trim(),
          icon: $('[data-icon-gallery="src_icon"] input[type="hidden"]').value || null,
          color: e.target.color.value || null,
        } });
        state.boot = null;
        toast('Источник добавлен');
        await rerender(PAGES.settings);
      } catch (ex) { err.textContent = ex.message; }
    });

    $('#cat-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#cat-error');
      err.textContent = '';
      const f = e.target;
      const iconVal = $('[data-icon-gallery="cat_icon"] input[type="hidden"]').value;
      const body = {
        name: f.name.value.trim(),
        icon: iconVal || null,
        color: f.color.value || null,
        enabled: f.enabled.value === '1',
      };
      try {
        if (f.edit_id.value) {
          await api(`/api/categories/${f.edit_id.value}`, { method: 'PATCH', body });
          toast('Категория обновлена');
        } else {
          await api('/api/categories', { method: 'POST', body });
          toast('Категория добавлена');
        }
        state.boot = null;
        await loadBoot();
        await rerender(PAGES.settings);
      } catch (ex) { err.textContent = ex.message; }
    });

    $('#fill-examples').addEventListener('click', async () => {
      try {
        const res = await api('/api/setup/fill-examples', { method: 'POST' });
        state.boot = null;
        toast(`Добавлено: источников ${res.added_sources}, категорий ${res.added_categories}`);
        await rerender(PAGES.settings);
      } catch (err) { fail(err); }
    });
  }

  app.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn || !isAdmin) return;
    const act = btn.dataset.act;
    const id = Number(btn.dataset.id);
    try {
      if (act === 'role') {
        await api(`/api/members/${id}`, { method: 'PATCH', body: { role: btn.dataset.role } });
        state.boot = null;
        toast('Роль изменена');
        await rerender(PAGES.settings);
        await refreshActor();
      } else if (act === 'reset-pin') {
        const pin = prompt('Новый PIN-код для участника (от 4 символов):');
        if (!pin) return;
        const res = await api(`/api/auth/members/${id}/reset-pin`, { method: 'POST', body: { new_pin: pin } });
        toast(`PIN сброшен, сессий закрыто: ${res.revoked_sessions}`);
      } else if (act === 'codes') {
        const res = await api(`/api/auth/members/${id}/recovery-codes`, { method: 'POST', body: {} });
        showCodesModal(res.codes);
      } else if (act === 'archive-member') {
        if (!confirm(btn.dataset.archived === '1' ? 'Архивировать участника?' : 'Вернуть участника?')) return;
        await api(`/api/members/${id}`, { method: 'PATCH', body: { archived: btn.dataset.archived === '1' } });
        state.boot = null;
        toast('Готово');
        await rerender(PAGES.settings);
        await refreshActor();
      } else if (act === 'del-src') {
        if (!confirm('Удалить источник? У записанных доходов он станет пустым.')) return;
        const res = await api(`/api/sources/${id}`, { method: 'DELETE' });
        toast(res.message || 'Удалено');
        state.boot = null;
        await rerender(PAGES.settings);
      } else if (act === 'del-cat') {
        if (!confirm('Удалить категорию? Если по ней есть расходы — она станет архивной, история расходов сохранится.')) return;
        const res = await api(`/api/categories/${id}`, { method: 'DELETE' });
        toast(res.message || 'Удалено');
        state.boot = null;
        await loadBoot();
        await rerender(PAGES.settings);
      } else if (act === 'toggle-cat') {
        await api(`/api/categories/${id}`, { method: 'PATCH', body: { enabled: btn.dataset.enabled === '1' } });
        toast(btn.dataset.enabled === '1' ? 'Категория включена' : 'Категория выключена');
        state.boot = null;
        await loadBoot();
        await rerender(PAGES.settings);
      } else if (act === 'archive-cat') {
        await api(`/api/categories/${id}`, { method: 'PATCH', body: { archived: btn.dataset.archived === '1' } });
        toast(btn.dataset.archived === '1' ? 'Категория в архиве' : 'Категория восстановлена');
        state.boot = null;
        await loadBoot();
        await rerender(PAGES.settings);
      } else if (act === 'bk-now') {
        const res = await api('/api/backup', { method: 'POST' });
        toast(`Копия создана: ${res.backup.name}`);
        await rerender(PAGES.settings);
      } else if (act === 'bk-get') {
        const res = await api('/api/backup', { method: 'POST' });
        await saveBackupFile(res.backup.name);
        toast(`Копия сохранена: ${res.backup.name}`);
        await rerender(PAGES.settings);
      } else if (act === 'bk-dl') {
        await saveBackupFile(btn.dataset.name);
        toast('Файл копии сохранён');
      } else if (act === 'edit-cat') {
        const c = boot.categories.find((x) => x.id === id);
        const f = $('#cat-form');
        if (!c || !f) return;
        f.name.value = c.name;
        f.color.value = c.color || '#B99A59';
        f.enabled.value = c.enabled === false ? '0' : '1';
        f.edit_id.value = String(c.id);
        // значок: галерея (ключ) или легаси-эмодзи — значение в скрытом поле
        const hid = $('[data-icon-gallery="cat_icon"] input[type="hidden"]');
        hid.value = c.icon || '';
        $$('#cat-form ~ .field .icon-cell').forEach((cell) => cell.classList.toggle('active', cell.dataset.iconKey === c.icon));
        $('#cat-submit').textContent = 'Сохранить изменения';
        f.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        f.name.focus();
      }
    } catch (err) { fail(err); }
  });
};

/* ===================== ядро приложения ===================== */

async function loadBoot() {
  if (!state.boot) {
    state.boot = await api('/api/bootstrap');
    if (!state.icons.length) {
      try { state.icons = (await api('/api/icons')).items || []; } catch { state.icons = []; }
    }
  }
  return state.boot;
}

function currentActor() {
  return state.boot?.members.find((m) => m.id === Number(state.actor)) || null;
}

function updateProfileChip() {
  const chip = $('#profile-chip');
  const me = currentActor();
  if (!chip) return;
  if (!me || !state.me) { chip.classList.add('hidden'); return; }
  chip.classList.remove('hidden');
  $('#profile-avatar').outerHTML = avatarHtml(me, 'sm').replace('<span ', '<span id="profile-avatar" ');
  $('#profile-name').textContent = me.display_name || me.name;
}

async function refreshActor() {
  const bootData = await loadBoot();
  state.actor = state.me ? state.me.id : null;
  // свежие поля профиля (аватар, hide_balance, имя)
  const fresh = bootData.members.find((m) => m.id === state.actor);
  if (fresh) state.me = { ...state.me, ...fresh };
  if (state.actor === null) {
    const active = bootData.members.filter((m) => !m.archived);
    state.actor = (active[0] || bootData.members[0] || {}).id ?? null;
  }
  localStorage.setItem('actorId', String(state.actor));
  applyTheme(getThemeMode(state.actor));
  updateProfileChip();
}

/** Выход: отзывает сессию на сервере и чистит данные на устройстве */
async function logout({ silent = false } = {}) {
  try { await api('/api/auth/logout', { method: 'POST', body: {} }); } catch { /* сессия уже мертва */ }
  setAuthToken('');
  state.me = null;
  state.boot = null;
  state.actor = null;
  state.revealed = false;
  closeMenus();
  location.hash = '#/welcome';
  if (!silent) toast('Вы вышли из профиля');
  await route();
}

/** Профильное меню шапки: показывается только при действующей сессии */
function renderProfileMenu() {
  const box = $('#profile-menu');
  if (!box) return;
  if (!state.me) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  const me = currentActor() || state.me;
  const canMask = me.role !== 'admin';
  box.innerHTML = `
    <div class="pm-head">
      ${avatarHtml(me, 'sm')}
      <div>
        <div class="pm-name">${h(me.display_name || me.name)}</div>
        <div class="pm-role">${me.role === 'admin' ? 'администратор семьи' : 'участник семьи'}</div>
      </div>
    </div>
    <a class="pm-item" href="#/profile">Мой профиль</a>
    ${canMask ? `<button type="button" class="pm-item" data-pm="mask">${
      me.hide_balance ? (state.revealed ? 'Скрыть суммы' : 'Показать суммы') : 'Скрывать суммы'}</button>` : ''}
    <button type="button" class="pm-item pm-danger" data-pm="logout">Выйти из профиля</button>`;

  if (box.dataset.wired !== '1') {
    box.dataset.wired = '1';
    box.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-pm]');
      if (!btn) return;
      e.stopPropagation();
      try {
        if (btn.dataset.pm === 'logout') { await logout(); return; }
        if (btn.dataset.pm === 'mask') {
          if (!state.me.hide_balance) {
            await api(`/api/members/${state.me.id}/profile`, { method: 'PATCH', body: { hide_balance: true } });
            state.me.hide_balance = true;
            state.revealed = false;
            const cached = state.boot && state.boot.members.find((m) => m.id === state.me.id);
            if (cached) cached.hide_balance = true;
            toast('Суммы скрыты — показать можно в меню профиля');
          } else {
            state.revealed = !state.revealed;
            toast(state.revealed ? 'Суммы показаны временно' : 'Суммы снова скрыты');
          }
          closeMenus();
          await route();
        }
      } catch (err) { fail(err); }
    });
  }
}

async function boot() {
  $('#profile-chip').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!state.me) { location.hash = '#/welcome'; return; }
    renderProfileMenu();
    const box = $('#profile-menu');
    const willShow = box.classList.contains('hidden');
    closeMenus();
    if (willShow) box.classList.remove('hidden');
  });
  $('#menu-btn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const box = $('#sections-menu');
    const willShow = box.classList.contains('hidden');
    closeMenus();
    if (willShow) box.classList.remove('hidden');
  });
  $('#theme-btn').addEventListener('click', () => cycleTheme());
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.profile-menu, .sections-menu, #profile-chip, #menu-btn')) closeMenus();
  });

  // health — публичный эндпоинт: бейдж демо-данных
  try {
    const hl = await api('/api/health', { auth: false });
    if (hl.demo_mode) {
      const badge = $('#mode-badge');
      badge.textContent = 'демонстрационные данные';
      badge.classList.remove('hidden');
    }
  } catch { /* сервер недоступен — покажет общий обработчик */ }

  // восстановление сессии: вход уже выполнен на этом устройстве?
  const token = authToken();
  if (token) {
    try {
      const me = await api('/api/auth/me');
      state.me = me.member;
    } catch {
      setAuthToken('');
      state.me = null;
    }
  }

  if (state.me) await refreshActor();
  // каждое открытие приложения начинается с приветственного экрана —
  // крупная монограмма и участники; активная сессия не пропускает его,
  // на самом экране есть кнопка «Продолжить» (вход по токену сессии)
  location.hash = '#/welcome';
  await route();
}

boot().catch((err) => {
  document.body.classList.add('auth');
  $('#app').innerHTML = `<div class="card"><b>Не удалось связаться с сервером.</b>
    <p class="muted">${h(err.message)}. Убедитесь, что сервер запущен: <code>npm start</code>.</p></div>`;
});

/* ===================== приветствие и вход (авторизация) ===================== */

/** Экран приветствия: монограмма слева, «Кубышка» справа, список участников.
    Выбор участника ≠ авторизация — дальше PIN-код или пароль. */
PAGES.welcome = async function (app) {
  document.body.classList.add('auth');
  let members = [];
  try {
    members = (await api('/api/auth/members', { auth: false })).filter((m) => !m.archived);
  } catch (err) {
    app.innerHTML = `<div class="card"><b>Сервер недоступен.</b><p class="muted">${h(err.message)}</p></div>`;
    return;
  }
  // аватары участников доступны публично (только картинка, без финансовых данных)
  const cards = members.map((m) => `
    <button class="member-card" type="button" data-id="${m.id}">
      ${avatarHtml(m, 'xl')}
      <span class="name">${h(m.display_name || m.name)}</span>
      <span class="role">${m.role === 'admin' ? 'администратор семьи' : 'участник семьи'}</span>
    </button>`).join('');

  app.innerHTML = `
    <div class="members-screen welcome-screen">
      <div class="welcome-hero">
        <img class="welcome-mono-big" src="/monogramma.png" alt="Монограмма «Кубышка»">
        <div class="welcome-title">
          <h1>Кубышка</h1>
          <p>семейный финансовый трекер</p>
        </div>
      </div>
      <p class="members-sub">Добро пожаловать! Кто сейчас пользуется «Кубышкой»?</p>
      ${state.me ? `
      <button class="continue-card" type="button" id="continue-btn">
        ${avatarHtml(state.me, 'md')}
        <span class="cc-text">
          <b>Продолжить как ${h(state.me.display_name || state.me.name)}</b>
          <span>Сессия активна — на этом устройстве PIN не нужен</span>
        </span>
        <span class="cc-arrow" aria-hidden="true">→</span>
      </button>` : ''}
      <div class="member-cards">${cards}</div>
      <p class="members-sub muted">Выбор профиля — не вход: дальше потребуется ваш PIN-код или пароль.
        Войти можно с любого устройства — аккаунт не привязан к устройству.</p>
    </div>`;

  $('#continue-btn')?.addEventListener('click', () => { location.hash = '#/main'; });
  app.querySelectorAll('.member-card').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.loginMember = { id: Number(btn.dataset.id), name: (members.find((m) => m.id === Number(btn.dataset.id)) || {}).name };
      location.hash = '#/login';
    });
  });
};

/** Вход: PIN/пароль участника + восстановление доступа */
PAGES.login = async function (app) {
  document.body.classList.add('auth');
  const members = await api('/api/auth/members', { auth: false });
  const pick = state.loginMember && members.find((m) => m.id === state.loginMember.id);
  if (!pick) { location.hash = '#/welcome'; return; }

  app.innerHTML = `
    <div class="members-screen login-screen">
      <div class="welcome-brand">
        <img class="welcome-mono" src="/monogramma.png" alt="Монограмма «Кубышка»">
        <div class="welcome-title"><h1>Кубышка</h1></div>
      </div>
      <div class="card login-card">
        <h2 style="margin-top:0">Вход в профиль</h2>
        <div class="login-member">
          <span class="avatar avatar-md avatar-initials">${h(pick.initials || (pick.display_name || pick.name || '?').slice(0, 2).toUpperCase())}</span>
          <div>
            <div style="font-weight:600">${h(pick.display_name || pick.name)}</div>
            <div class="muted">${pick.role === 'admin' ? 'администратор семьи' : 'участник семьи'}</div>
          </div>
        </div>
        <form id="login-form" class="form-grid" autocomplete="off">
          <div class="field">
            <label>PIN-код или пароль *</label>
            <input name="pin" type="password" inputmode="numeric" maxlength="64" required autofocus
              placeholder="••••" autocomplete="current-password">
          </div>
          <div class="field">
            <button class="btn btn-primary" type="submit">Войти</button>
            <button class="btn" type="button" id="back-welcome">Другой участник</button>
          </div>
        </form>
        <div class="form-error" id="login-error"></div>
        <p class="form-hint">Нет кода? <button type="button" class="link-btn" id="show-recover">Восстановить доступ</button>
          · Стартовый PIN для новой базы — <b>1234</b>, его стоит сменить в профиле.</p>
        <div id="recover-box" class="hidden mt">
          <h3>Восстановление доступа</h3>
          <p class="form-hint">Введите одноразовый код восстановления (выдаёт администратор семьи) и задайте новый PIN.
            Роль от этого не меняется: обычный участник не может получить права администратора.</p>
          <form id="recover-form" class="form-grid">
            <div class="field"><label>Код восстановления *</label>
              <input name="code" maxlength="32" placeholder="XXXX-XXXX-XXXX" required></div>
            <div class="field"><label>Новый PIN-код *</label>
              <input name="new_pin" type="password" inputmode="numeric" maxlength="64" required placeholder="от 4 символов"></div>
            <div class="field"><button class="btn btn-primary" type="submit">Восстановить доступ</button></div>
          </form>
          <div class="form-error" id="recover-error"></div>
        </div>
      </div>
      <p class="members-sub muted">Сессия действует на этом устройстве; вход с другого устройства требует PIN заново.</p>
    </div>`;

  $('#back-welcome').addEventListener('click', () => { location.hash = '#/welcome'; });
  $('#show-recover').addEventListener('click', () => $('#recover-box').classList.toggle('hidden'));

  $('#login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#login-error');
    err.textContent = '';
    const pin = e.target.pin.value;
    if (!pin) { err.textContent = 'Введите PIN-код или пароль.'; return; }
    try {
      const out = await api('/api/auth/login', {
        method: 'POST',
        auth: false,
        body: { member_id: pick.id, pin, device: navigator.userAgent.includes('Mobile') ? 'телефон' : 'устройство' },
      });
      setAuthToken(out.token);
      state.me = out.member;
      state.actor = out.member.id;
      state.revealed = false;
      await refreshActor(); // подтягивает bootstrap, аватар и чип профиля в шапке
      toast(`Здравствуйте, ${out.member.display_name || out.member.name}!`);
      location.hash = '#/main';
      await route();
    } catch (ex) { err.textContent = ex.message; }
  });

  $('#recover-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#recover-error');
    err.textContent = '';
    try {
      await api('/api/auth/recover', {
        method: 'POST',
        auth: false,
        body: { member_id: pick.id, code: e.target.code.value.trim(), new_pin: e.target.new_pin.value },
      });
      toast('Доступ восстановлен — войдите с новым PIN-кодом');
      e.target.reset();
      $('#recover-box').classList.add('hidden');
    } catch (ex) { err.textContent = ex.message; }
  });
};

/** Старый адрес #/members ведёт на приветствие (совместимость ссылок) */
PAGES.members = PAGES.welcome;

/* ===================== профиль участника: имя, аватар, тема ===================== */

const ACCENT_COLORS = ['#B99A59', '#173C30', '#8C6A4A', '#2E7D57', '#96762A', '#A8443C'];
const AVATAR_TYPES = { 'image/png': 'PNG', 'image/jpeg': 'JPG', 'image/webp': 'WebP' };
const MAX_AVATAR_BYTES = 3 * 1024 * 1024;

PAGES.profile = async function (app) {
  const bootData = await loadBoot();
  const me = currentActor();
  if (!me) { location.hash = '#/welcome'; return; }
  const multi = await api('/api/mult-avatars');
  const theme = getThemeMode(me.id);

  const themeOptions = THEME_MODES.map((t) => `
    <button type="button" class="theme-option ${t.id === theme ? 'active' : ''}" data-theme-mode="${t.id}">
      <span>${t.icon}</span>${t.label}</button>`).join('');

  const swatches = ACCENT_COLORS.map((c) => `
    <button type="button" class="swatch ${(!me.accent_color && c === ACCENT_COLORS[0]) || me.accent_color === c ? 'active' : ''}"
      style="background:${c}" data-color="${c}" title="Акцент ${c}"></button>`).join('');

  app.innerHTML = `
    <h1>Мой профиль</h1>

    <div class="card">
      <div class="profile-head">
        ${avatarHtml(me, 'xl')}
        <div class="meta">
          <div style="font-size:17px;font-weight:600">${h(me.display_name || me.name)}</div>
          <div class="muted">${h(me.name)} · ${me.role === 'admin' ? 'администратор семьи' : 'участник семьи'}</div>
          <div class="form-hint" id="avatar-kind-label">${
            me.avatar_kind === 'upload' ? 'Аватар: загруженное фото'
            : me.avatar_kind === 'multi' ? 'Аватар: мульт-аватар' : 'Аватар: инициалы'}</div>
        </div>
      </div>

      <div class="avatar-actions">
        <button class="btn btn-primary" type="button" id="btn-upload">Загрузить фото</button>
        <button class="btn" type="button" id="btn-multi">Выбрать мульт-аватар</button>
        ${me.avatar_kind !== 'initials' ? '<button class="btn btn-danger" type="button" id="btn-clear">Удалить аватар</button>' : ''}
        <button class="btn btn-sm" type="button" id="btn-switch">Сменить участника</button>
        <button class="btn btn-sm" type="button" id="btn-logout">Выйти из профиля</button>
      </div>
      <input type="file" id="avatar-file" accept="image/png,image/jpeg,image/webp" class="hidden">
      <p class="form-hint">PNG, JPG или WebP, до 3 МБ. Файл сохраняется на сервере в <code>data/avatars/</code>
        и переживает перезапуск приложения. Без картинки показываются инициалы: <b>${h(me.initials)}</b>.</p>
      <div class="form-error" id="profile-error"></div>

      <div id="multi-section" class="hidden mt">
        <h3>Мульт-аватары</h3>
        <p class="form-hint">Иллюстрированные варианты — не фотографии реальных людей.</p>
        <div class="multi-grid">
          ${multi.items.map((id) => `
            <button type="button" class="multi-item ${me.avatar_kind === 'multi' && me.multi_avatar === id ? 'active' : ''}"
              data-multi="${h(id)}" title="Мульт-аватар">
              <img src="/mult-avatars/${encodeURIComponent(id)}.svg" alt="Мульт-аватар" loading="lazy"></button>`).join('')}
        </div>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card">
        <h2 style="margin-top:0">Имя отображения</h2>
        <form id="name-form" class="form-grid">
          <div class="field"><label>Как показывать вас *</label>
            <input name="display_name" maxlength="100" value="${h(me.display_name || me.name)}" required></div>
          <div class="field"><button class="btn btn-primary" type="submit">Сохранить</button></div>
        </form>
        <p class="form-hint">Имя в списках и инициалы аватара меняются вместе с ним. Исходное имя участника не трогаем.</p>
        <div class="form-error" id="name-error"></div>
      </div>

      <div class="card">
        <h2 style="margin-top:0">Цветовой акцент</h2>
        <div class="swatches" id="accent-swatches">${swatches}</div>
        <p class="form-hint">Цвет подсвечивает ваш аватар и инициалы в списках.</p>
      </div>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Тема оформления</h2>
      <div class="theme-options" id="theme-options">${themeOptions}</div>
      <p class="form-hint">Настройка сохраняется отдельно для каждого участника на этом устройстве.
        Тёмная тема — самостоятельная палитра на хвойном зелёном и приглушённом золоте.</p>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Безопасность</h2>

      <form id="pin-form" class="form-grid">
        <div class="field"><label>Текущий PIN-код *</label>
          <input name="current_pin" type="password" inputmode="numeric" maxlength="64" required autocomplete="current-password"></div>
        <div class="field"><label>Новый PIN-код *</label>
          <input name="new_pin" type="password" inputmode="numeric" maxlength="64" required placeholder="от 4 символов" autocomplete="new-password"></div>
        <div class="field"><button class="btn btn-primary" type="submit">Сменить PIN-код</button></div>
      </form>
      <div class="form-error" id="pin-error"></div>
      <p class="form-hint">PIN хранится на сервере только в виде хеша с солью (scrypt) — ни сервер, ни база
        не содержат обратимого кода. Смена PIN закрывает все ваши сессии на других устройствах только если
        вы попросите об этом администратора (сброс) — обычная смена оставляет текущую сессию.</p>

      <h3>Скрытие сумм</h3>
      ${me.role === 'admin' ? `
        <p class="form-hint">Как администратор, вы видите реальные суммы всех кошельков — это права роли.
        Маска сумм применяется только к обычным участникам.</p>` : `
        <div class="form-grid">
          <div class="field">
            <button class="btn" type="button" id="btn-mask">${me.hide_balance ? 'Показывать суммы' : 'Скрывать суммы'}</button>
          </div>
        </div>
        <p class="form-hint">Настройка хранится на сервере и действует на всех ваших устройствах:
        суммы показываются как «•••», временно открыть можно в меню профиля в шапке.</p>`}

      <h3>Вход по Telegram (дополнительно)</h3>
      <p class="form-hint">Аккаунт не привязан к Telegram: вход всегда можно сделать по PIN-коду с любого
      устройства. Привязка Telegram — дополнительный способ входа: сам по себе Telegram ID доступа не даёт,
      данные Mini App проверяются на сервере подписью <code>initData</code>.
      ${me.telegram_linked ? '<b>Telegram привязан.</b>' : ''}</p>
      <div class="form-grid">
        <div class="field">
          <button class="btn" type="button" id="btn-tg-link" ${me.telegram_linked ? 'disabled' : ''}>Привязать Telegram</button>
          ${me.telegram_linked ? '<button class="btn btn-danger" type="button" id="btn-tg-unlink">Отвязать</button>' : ''}
        </div>
      </div>
      <div class="form-error" id="tg-error"></div>

      <h3>Сессии</h3>
      <p class="form-hint">Сессии независимы: вход с телефона и компьютера не мешает друг другу.
        Выход из профиля закрывает только текущую сессию и чистит данные на этом устройстве.</p>
      <div id="sessions-list" class="muted">Загрузка…</div>
    </div>`;

  /* --- загрузка фото с кадрированием --- */
  const fileInput = $('#avatar-file');
  $('#btn-upload').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    const err = $('#profile-error');
    err.textContent = '';
    if (!AVATAR_TYPES[file.type]) { err.textContent = 'Нужен PNG, JPG или WebP.'; return; }
    if (file.size > MAX_AVATAR_BYTES) { err.textContent = 'Файл больше 3 МБ — выберите картинку поменьше.'; return; }
    openCropModal(file);
  });

  function openCropModal(file) {
    const url = URL.createObjectURL(file);
    const modal = document.createElement('div');
    modal.className = 'modal';
    modal.innerHTML = `
      <div class="modal-card">
        <h3>Кадрирование аватара</h3>
        <p class="form-hint">Потяните картинку, чтобы выбрать область. Сохраняется круглая область 256×256.</p>
        <div class="crop-box" id="crop-box"><img id="crop-img" alt="Предпросмотр"></div>
        <div class="crop-controls">
          <label class="form-hint">Масштаб
            <input type="range" id="crop-zoom" min="1" max="3" step="0.02" value="1"></label>
        </div>
        <div class="crop-actions">
          <button class="btn" type="button" id="crop-cancel">Отмена</button>
          <button class="btn btn-primary" type="button" id="crop-save">Сохранить аватар</button>
        </div>
      </div>`;
    document.body.appendChild(modal);

    const box = modal.querySelector('#crop-box');
    const img = modal.querySelector('#crop-img');
    const zoom = modal.querySelector('#crop-zoom');
    const S = 300; // размер круглой области кадрирования
    let nw = 0; let nh = 0; let scale = 1; let ox = 0; let oy = 0;

    const clamp = () => {
      ox = Math.min(0, Math.max(S - nw * scale, ox));
      oy = Math.min(0, Math.max(S - nh * scale, oy));
    };
    const render = () => {
      clamp();
      img.style.transform = `translate(${ox}px, ${oy}px) scale(${scale})`;
      zoom.value = String(scale < 1 ? 1 : scale);
    };

    img.addEventListener('load', () => {
      nw = img.naturalWidth; nh = img.naturalHeight;
      scale = Math.max(S / nw, S / nh); // покрыть круг без пустых полей
      zoom.min = String(scale);
      zoom.max = String(scale * 3);
      zoom.value = String(scale);
      img.style.width = `${nw}px`;
      img.style.height = `${nh}px`;
      ox = (S - nw * scale) / 2;
      oy = (S - nh * scale) / 2;
      render();
    });
    img.src = url;

    zoom.addEventListener('input', () => {
      const prev = scale;
      scale = Number(zoom.value);
      // масштабируем вокруг центра круга
      ox = (ox - S / 2) * (scale / prev) + S / 2;
      oy = (oy - S / 2) * (scale / prev) + S / 2;
      render();
    });

    let drag = null;
    box.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, y: e.clientY, ox, oy };
      box.setPointerCapture(e.pointerId);
    });
    box.addEventListener('pointermove', (e) => {
      if (!drag) return;
      ox = drag.ox + (e.clientX - drag.x);
      oy = drag.oy + (e.clientY - drag.y);
      render();
    });
    const stop = () => { drag = null; };
    box.addEventListener('pointerup', stop);
    box.addEventListener('pointercancel', stop);

    const close = () => { URL.revokeObjectURL(url); modal.remove(); };
    modal.querySelector('#crop-cancel').addEventListener('click', close);
    modal.addEventListener('click', (e) => { if (e.target === modal) close(); });

    modal.querySelector('#crop-save').addEventListener('click', async () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = 256; canvas.height = 256;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        const sx = -ox / scale;
        const sy = -oy / scale;
        const sw = S / scale;
        const sh = S / scale;
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, 256, 256);
        const blob = await new Promise((res) => canvas.toBlob(res, 'image/png', 0.92));
        if (!blob) throw new Error('Не удалось обработать изображение.');
        await uploadAvatarBlob(blob);
        close();
        toast('Аватар сохранён');
        await reloadProfile();
      } catch (ex) {
        const err = $('#profile-error');
        if (err) err.textContent = ex.message;
        close();
      }
    });
  }

  async function uploadAvatarBlob(blob) {
    const res = await fetch(`/api/members/${me.id}/avatar`, {
      method: 'POST',
      headers: {
        'content-type': blob.type || 'image/png',
        'X-Actor-Id': String(state.actor),
        Authorization: `Bearer ${authToken()}`,
      },
      body: blob,
    });
    if (!res.ok) {
      let msg = 'Не удалось загрузить аватар.';
      try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
      throw new Error(msg);
    }
    return res.json();
  }

  async function reloadProfile() {
    state.boot = null;
    await loadBoot();
    await refreshActor();
    await route(); // свежий рендер раздела без наработки обработчиков
  }

  /* --- мульт-аватары --- */
  $('#btn-multi').addEventListener('click', () => {
    const sec = $('#multi-section');
    sec.classList.toggle('hidden');
    if (!sec.classList.contains('hidden')) sec.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  app.addEventListener('click', async (e) => {
    const item = e.target.closest('.multi-item');
    if (!item) return;
    try {
      await api(`/api/members/${me.id}/avatar/multi`, { method: 'POST', body: { multi_id: item.dataset.multi } });
      toast('Мульт-аватар установлен');
      await reloadProfile();
    } catch (err) { fail(err); }
  });

  const clearBtn = $('#btn-clear');
  if (clearBtn) clearBtn.addEventListener('click', async () => {
    if (!confirm('Удалить аватар и вернуться к инициалам?')) return;
    try {
      await api(`/api/members/${me.id}/avatar`, { method: 'DELETE' });
      toast('Аватар удалён — показываем инициалы');
      await reloadProfile();
    } catch (err) { fail(err); }
  });

  $('#btn-switch').addEventListener('click', () => logout());
  $('#btn-logout').addEventListener('click', () => logout());

  /* --- смена PIN --- */
  $('#pin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#pin-error');
    err.textContent = '';
    try {
      await api('/api/auth/pin', { method: 'POST', body: {
        current_pin: e.target.current_pin.value, new_pin: e.target.new_pin.value,
      } });
      e.target.reset();
      toast('PIN-код изменён');
    } catch (ex) { err.textContent = ex.message; }
  });

  /* --- скрытие сумм (персональная настройка участника, ТЗ п.14) --- */
  const maskBtn = $('#btn-mask');
  if (maskBtn) maskBtn.addEventListener('click', async () => {
    try {
      const val = !state.me.hide_balance;
      await api(`/api/members/${me.id}/profile`, { method: 'PATCH', body: { hide_balance: val } });
      state.me.hide_balance = val;
      state.revealed = false;
      // синхронизируем кэш bootstrap, чтобы метка кнопки и меню шапки обновились сразу
      const cached = state.boot && state.boot.members.find((m) => m.id === me.id);
      if (cached) cached.hide_balance = val;
      toast(val ? 'Суммы скрыты' : 'Суммы показываются');
      await route();
    } catch (err) { fail(err); }
  });

  /* --- Telegram: привязка initData из Telegram Mini App (бот пока не создаётся) --- */
  const tgLink = $('#btn-tg-link');
  if (tgLink) tgLink.addEventListener('click', async () => {
    const err = $('#tg-error');
    err.textContent = '';
    try {
      const tg = window.Telegram && window.Telegram.WebApp;
      const initData = tg && tg.initData ? tg.initData : '';
      if (!initData) {
        err.textContent = 'Привязка выполняется внутри Telegram: откройте «Кубышку» как Mini App (шаги — в README), '
          + 'здесь инициализационные данные недоступны. Обычный вход по PIN-коду работает всегда.';
        return;
      }
      await api('/api/auth/telegram/link', { method: 'POST', body: { init_data: initData } });
      state.me.telegram_linked = true;
      toast('Telegram привязан к учётной записи');
      await route();
    } catch (ex) { err.textContent = ex.message; }
  });
  const tgUnlink = $('#btn-tg-unlink');
  if (tgUnlink) tgUnlink.addEventListener('click', async () => {
    try {
      await api('/api/auth/telegram/unlink', { method: 'POST', body: {} });
      state.me.telegram_linked = false;
      toast('Telegram отвязан');
      await route();
    } catch (err) { fail(err); }
  });

  /* --- список активных сессий --- */
  try {
    const sess = await api('/api/auth/sessions');
    const box = $('#sessions-list');
    if (box) {
      box.innerHTML = sess.items.length
        ? `<ul class="codes-list">${sess.items.map((s) => `
            <li><b>${h(s.device || 'устройство')}</b> — вошли ${fmtDate(String(s.created_at).slice(0, 10))},
            активность ${fmtDate(String(s.last_seen_at).slice(0, 10))}</li>`).join('')}</ul>`
        : 'Активных сессий нет.';
    }
  } catch { const box = $('#sessions-list'); if (box) box.textContent = 'Не удалось загрузить сессии.'; }

  /* --- имя отображения --- */
  $('#name-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#name-error');
    err.textContent = '';
    try {
      await api(`/api/members/${me.id}/profile`, {
        method: 'PATCH',
        body: { display_name: e.target.display_name.value.trim() },
      });
      toast('Имя отображения сохранено');
      await reloadProfile();
    } catch (ex) { err.textContent = ex.message; }
  });

  /* --- цветовой акцент --- */
  $('#accent-swatches').addEventListener('click', async (e) => {
    const sw = e.target.closest('.swatch');
    if (!sw) return;
    try {
      await api(`/api/members/${me.id}/profile`, { method: 'PATCH', body: { accent_color: sw.dataset.color } });
      toast('Акцент сохранён');
      await reloadProfile();
    } catch (err) { fail(err); }
  });

  /* --- тема оформления --- */
  $('#theme-options').addEventListener('click', (e) => {
    const btn = e.target.closest('.theme-option');
    if (!btn) return;
    setThemeMode(btn.dataset.themeMode, me.id);
    $$('#theme-options .theme-option').forEach((b) => b.classList.toggle('active', b === btn));
    toast(`Тема: ${THEME_MODES.find((t) => t.id === btn.dataset.themeMode).label.toLowerCase()}`);
  });
};
