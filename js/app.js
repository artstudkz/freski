// Фрески м² — интерфейс приложения
import { db, isConfigured } from './db.js';
import { recognizeLayout, recognizeSheet, getWorker, loadImage } from './ocr.js';
import { calcArea, sumAreas, detectHandmade, printArea } from './parse.js';
import * as M from './motivation.js';
import { drawReport, canvasToBlob } from './report.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const view = $('#view');

const state = {
  user: null, profiles: [], settings: {}, orders: null,
  queue: [],            // фото на проверку: { file, url, thumb, promise, result }
  queueIndex: 0,
  presetOrderNo: null,  // если добавляем макет из экрана заказа
  statsPeriod: { kind: 'month', offset: 0, from: null, to: null },
  ordersFilter: 'all', ordersSearch: '',
};

// ============================================================ утилиты
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
const fmtM2 = (x) => (Number(x) || 0).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtMoney = (x) => Math.round(Number(x) || 0).toLocaleString('ru-RU') + ' ₸';
function isoDate(d) { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 10); }
const today = () => isoDate(new Date());
function fmtDate(s) { if (!s) return ''; const [y, m, d] = s.split('-'); return `${d}.${m}.${y}`; }
const num = (v) => { const n = parseInt(String(v).replace(/\D/g, ''), 10); return Number.isFinite(n) ? n : null; };
const priceNum = (v) => { const s = String(v ?? '').replace(/\s/g, '').replace(',', '.'); if (!s) return null; const n = Number(s); return Number.isFinite(n) && n >= 0 ? n : null; };

function cacheGet(k) { try { return JSON.parse(localStorage.getItem('fm2_c_' + k)); } catch { return null; } }
function cacheSet(k, v) { try { localStorage.setItem('fm2_c_' + k, JSON.stringify(v)); } catch { /* переполнение — не критично */ } }
function withTimeout(p, ms = 15000) { return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('Нет ответа от сервера')), ms))]); }

function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg;
  $('#toasts').append(t); setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3200);
}
function setOffline(flag) { $('#offline').hidden = !flag; }

let renderToken = 0;
/** Показать кэш сразу, затем обновить с сервера. */
async function loadCached(key, fetcher, render) {
  const token = renderToken;
  const cached = cacheGet(key);
  if (cached) render(cached, true);
  try {
    const fresh = await withTimeout(fetcher());
    cacheSet(key, fresh);
    setOffline(false);
    if (token === renderToken) render(fresh, false);
  } catch (e) {
    console.warn(e);
    setOffline(true);
    if (!cached && token === renderToken) view.innerHTML = `<div class="empty">Не удалось загрузить данные.<br><small>${esc(e.message)}</small><br><button class="btn" onclick="location.reload()">Повторить</button></div>`;
  }
}

const profileName = (id) => state.profiles.find((p) => p.id === id)?.display_name || '—';
const myId = () => state.user?.id;

function orderTotals(o) {
  const ls = o.layouts || [];
  const fresco = sumAreas(ls.filter((l) => !l.is_handmade).map((l) => l.area));
  const hand = sumAreas(ls.filter((l) => l.is_handmade).map((l) => l.area));
  const total = sumAreas([fresco, hand]);
  const pf = o.price_fresco != null ? Number(o.price_fresco) : null;
  const ph = o.price_handmade != null ? Number(o.price_handmade) : null;
  const moneyF = pf != null ? fresco * pf : null;
  const moneyH = ph != null ? hand * ph : null;
  const hasMoney = (moneyF != null && fresco > 0) || (moneyH != null && hand > 0);
  return { fresco, hand, total, moneyF, moneyH, money: (moneyF || 0) + (moneyH || 0), hasMoney, count: ls.length };
}

// ============================================================ фото → миниатюра / сжатое фото
async function makeImages(file) {
  const img = await loadImage(file);
  const draw = (max, q) => new Promise((res) => {
    const s = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    if (max <= 400) res(c.toDataURL('image/jpeg', q)); else c.toBlob((b) => res(b), 'image/jpeg', q);
  });
  const thumb = await draw(320, 0.6);
  const photo = await draw(1600, 0.82);
  if (img.close) img.close();
  return { thumb, photo };
}

// ============================================================ роутер
const routes = [
  [/^#?\/?$/, viewOrders],
  [/^#\/orders$/, viewOrders],
  [/^#\/review$/, viewReview],
  [/^#\/order\/([\w-]+)$/, viewOrder],
  [/^#\/order\/([\w-]+)\/layout\/([\w-]+)$/, viewEditLayout],
  [/^#\/stats$/, viewStats],
  [/^#\/settings$/, viewSettings],
  [/^#\/prints$/, viewPrints],
  [/^#\/print-review$/, viewPrintReview],
  [/^#\/print\/([\w-]+)$/, viewEditPrint],
  [/^#\/report$/, viewReport],
];

// направление перехода для анимаций: вперёд / назад / вкладка
const navStack = [];
function navDirection(h) {
  const isTab = /^#?\/?$|^#\/(stats|settings)$/.test(h);
  if (navStack.length > 1 && navStack[navStack.length - 2] === h) { navStack.pop(); return 'back'; }
  if (navStack[navStack.length - 1] === h) return 'none';
  if (isTab) { navStack.length = 0; navStack.push(h); return 'tab'; }
  navStack.push(h);
  return h === '#/review' || h === '#/print-review' ? 'up' : 'forward';
}

// уйти со служебного экрана (проверка, редактирование) так, чтобы «Назад» на него не возвращал
function goTo(h) {
  if (navStack.length > 1 && navStack[navStack.length - 2] === h) { history.back(); return; }
  navStack.pop();
  location.replace(h);
}

function route() {
  const h = location.hash || '#/';
  const dir = navDirection(h);
  let done = false;
  const run = () => { if (!done) { done = true; renderRoute(); } };
  const swiped = document.documentElement.dataset.swiped; delete document.documentElement.dataset.swiped;
  document.documentElement.dataset.nav = dir;
  if (swiped) { run(); resetSwipe(); return; }
  if (M.isMoneyTheme() && document.startViewTransition && dir !== 'none' && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const vt = document.startViewTransition(run);
    vt.ready.catch(() => {}); vt.finished.catch(() => {}); vt.updateCallbackDone?.catch(() => {});
    setTimeout(run, 400); // если браузер не дал кадр (приложение в фоне) — показать экран без анимации
  } else {
    run();
    if (M.isMoneyTheme() && dir !== 'none') { view.classList.remove('enter'); void view.offsetWidth; view.classList.add('enter'); }
  }
}

async function renderRoute() {
  renderToken++;
  window.scrollTo(0, 0);
  if (!state.user) return viewLogin();
  const h = location.hash || '#/';
  const tab = h.startsWith('#/stats') ? 'stats' : h.startsWith('#/settings') ? 'settings' : 'orders';
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  $('#nav').hidden = false;
  $('#top .back').style.visibility = /^#?\/?$|^#\/(stats|settings)$/.test(h) ? 'hidden' : 'visible';
  for (const [re, fn] of routes) {
    const m = h.match(re);
    if (m) return fn(...m.slice(1));
  }
  location.hash = '#/';
}

// ============================================================ вход
function viewLogin() {
  $('#nav').hidden = true;
  $('#top .back').style.visibility = 'hidden';
  $('#title').textContent = 'Фрески м²';
  view.innerHTML = `
    <form class="card login" id="loginForm">
      <div class="logo">▦</div>
      <h2>Вход</h2>
      ${db.demo ? `<p class="note warn">Демо-режим: Supabase ещё не подключён, данные хранятся только на этом телефоне.
        Введите любой email (со словом «друг» — войдёте как друг).</p>` : ''}
      <label>Email<input type="email" name="email" autocomplete="username" required inputmode="email"></label>
      <label>Пароль<input type="password" name="password" autocomplete="current-password" ${db.demo ? '' : 'required'}></label>
      <button class="btn primary big" type="submit">Войти</button>
      <p class="muted small">Аккаунты создаются в панели Supabase (см. инструкцию).</p>
    </form>`;
  $('#loginForm').onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const btn = e.target.querySelector('button'); btn.disabled = true; btn.textContent = 'Вхожу…';
    try { await db.signIn(f.get('email').trim(), f.get('password')); await afterLogin(); }
    catch (err) { toast(err.message || 'Ошибка входа', 'error'); btn.disabled = false; btn.textContent = 'Войти'; }
  };
}

function clearCache() { Object.keys(localStorage).filter((k) => k.startsWith('fm2_c_')).forEach((k) => localStorage.removeItem(k)); }

async function afterLogin() {
  state.user = await db.currentUser();
  // кэш другого пользователя не показываем
  if (localStorage.getItem('fm2_cache_user') !== state.user.id) { clearCache(); localStorage.setItem('fm2_cache_user', state.user.id); }
  await refreshMeta();
  route();
  cleanupOldPhotos();
}

// Автоочистка: полные фото старше 2 месяцев удаляются (миниатюры, размеры и м² остаются). Раз в день.
async function cleanupOldPhotos() {
  if (db.demo || !navigator.onLine || localStorage.getItem('fm2_cleanup') === today()) return;
  try {
    const cutoff = new Date(); cutoff.setMonth(cutoff.getMonth() - 2);
    const n = await db.cleanupPhotos(cutoff.toISOString());
    localStorage.setItem('fm2_cleanup', today());
    if (n) console.info(`Автоочистка: удалено фото — ${n}`);
  } catch (e) { console.warn('Автоочистка не удалась', e); }
}

async function refreshMeta() {
  state.profiles = cacheGet('profiles') || [];
  state.settings = cacheGet('settings') || {};
  try {
    const [p, s] = await withTimeout(Promise.all([db.profiles(), db.getSettings()]), 10000);
    state.profiles = p; state.settings = s || {};
    cacheSet('profiles', p); cacheSet('settings', state.settings);
  } catch (e) { console.warn(e); setOffline(true); }
}

// ============================================================ съёмка
/** Добавить макет без фото — все поля вручную. */
function startManual(presetOrderNo = null) {
  state.presetOrderNo = presetOrderNo;
  state.queue = [{ manual: true, result: { widths: [], height: null }, promise: Promise.resolve() }];
  state.queueIndex = 0;
  if (location.hash === '#/review') route(); else location.hash = '#/review';
}

function pickPhotos(kind, presetOrderNo = null) {
  state.presetOrderNo = presetOrderNo;
  const input = kind === 'camera' ? $('#camInput') : $('#galInput');
  input.value = '';
  input.click();
}

function onFiles(files) {
  files = [...files].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif)$/i.test(f.name));
  if (!files.length) return;
  state.queue = files.map((file) => ({ file, url: URL.createObjectURL(file) }));
  state.queueIndex = 0;
  // распознаём по очереди в фоне — пока проверяете первый, второй уже распознаётся
  let chain = Promise.resolve();
  for (const item of state.queue) {
    item.progress = { text: 'В очереди…', p: 0 };
    item.promise = chain = chain.then(async () => {
      try {
        const [imgs, result] = await Promise.all([
          makeImages(item.file),
          recognizeLayout(item.file, (text, p) => { item.progress = { text, p }; updateProgress(item); }),
        ]);
        Object.assign(item, imgs); item.result = result;
      } catch (e) {
        console.error(e);
        item.error = e.message || String(e);
        item.result = { widths: [], height: null };
        try { Object.assign(item, await makeImages(item.file)); } catch { /* ignore */ }
      }
    });
  }
  if (location.hash === '#/review') route(); else location.hash = '#/review';
}

function updateProgress(item) {
  const cur = state.queue[state.queueIndex];
  if (cur !== item) return;
  const bar = $('#ocrBar'); const txt = $('#ocrText');
  if (bar) bar.style.width = Math.round(item.progress.p * 100) + '%';
  if (txt) txt.textContent = item.progress.text;
}

// ============================================================ экран: заказы
function viewOrders() {
  $('#title').textContent = 'Заказы';
  view.innerHTML = `
    ${M.isMoneyTheme() ? '<div id="dash"></div>' : ''}
    <div class="actions">
      <button class="btn primary huge" id="btnCam">📷 Сфотографировать макет</button>
      <div class="act-row three">
        <button class="btn huge2" id="btnGal"><i>🖼</i>Галерея</button>
        <button class="btn huge2" id="btnManual"><i>✍️</i>Вручную</button>
        <button class="btn huge2" id="btnSheet"><i>🖨</i>Печать</button>
      </div>
    </div>
    ${M.isMoneyTheme() ? '<div id="dashTiles"></div>' : ''}
    <div id="weekBox"></div>
    <div class="chips" id="filters">
      ${[['all', 'Все'], ['mine', 'Мои'], ['shared', '🤝 Общие']].map(([k, t]) => `<button class="chip ${state.ordersFilter === k ? 'on' : ''}" data-f="${k}">${t}</button>`).join('')}
      <button class="chip" id="btnPrints">🖨 Печать</button>
      <input class="search" id="search" type="search" inputmode="numeric" placeholder="№ заказа" value="${esc(state.ordersSearch)}">
    </div>
    <div id="list"><div class="empty">Загрузка…</div></div>`;
  $('#btnCam').onclick = () => { state.presetOrderId = null; pickPhotos('camera'); };
  $('#btnGal').onclick = () => { state.presetOrderId = null; pickPhotos('gallery'); };
  $('#btnSheet').onclick = () => pickSheet();
  $('#btnManual').onclick = () => { state.presetOrderId = null; startManual(); };
  $('#btnPrints').onclick = () => { location.hash = '#/prints'; };
  $$('#filters .chip[data-f]').forEach((b) => b.onclick = () => {
    state.ordersFilter = b.dataset.f;
    $$('#filters .chip[data-f]').forEach((x) => x.classList.toggle('on', x === b));
    drawList();
  });
  $('#search').oninput = (e) => { state.ordersSearch = e.target.value.trim(); drawList(); };

  let orders = [];
  const drawList = () => {
    let list = orders;
    if (state.ordersFilter === 'mine') list = list.filter((o) => !o.is_shared && o.owner_id === myId());
    if (state.ordersFilter === 'shared') list = list.filter((o) => o.is_shared);
    if (state.ordersSearch) list = list.filter((o) => o.order_no.includes(state.ordersSearch));
    const el = $('#list'); if (!el) return;
    if (!list.length) { el.innerHTML = `<div class="empty">${orders.length ? 'Ничего не найдено' : 'Пока нет заказов.<br>Сфотографируйте первый макет 📷'}</div>`; return; }
    el.innerHTML = list.map(orderCard).join('');
    $$('.order-card', el).forEach((c) => c.onclick = () => { location.hash = '#/order/' + c.dataset.id; });
  };
  loadCached('orders', () => db.listOrders(), (data) => { orders = data; state.orders = data; drawList(); drawDash(); drawWeek(); });
  loadPrints().then(() => { drawDash(); drawWeek(); });
}

// ============================================================ тема «Заработок»: панель на главном
function monthName(d = new Date(), form = 'prep') {
  const n = ['январе', 'феврале', 'марте', 'апреле', 'мае', 'июне', 'июле', 'августе', 'сентябре', 'октябре', 'ноябре', 'декабре'];
  return form === 'prep' ? n[d.getMonth()] : d.toLocaleDateString('ru-RU', { month: 'long' });
}
function drawDash() {
  const box = $('#dash'); if (!box || !state.orders) return;
  const d = M.computeDashboard(state.orders, myId(), state.prints || []);
  // без изменений не перерисовываем (иначе всё моргает); анимация появления — только в первый раз
  const sig = JSON.stringify(d);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const first = !state.dashSig, changed = !!state.dashSig && state.dashSig !== sig;
  state.dashSig = sig;
  box.classList.toggle('anim', first);            // появление — один раз за запуск
  box.classList.toggle('still', !first && !changed); // при возврате без изменений кольца не перезаполняются
  if ($('#dashTiles')) $('#dashTiles').classList.toggle('anim', first);
  if (!d.priced) {
    if ($('#dashTiles')) $('#dashTiles').innerHTML = '';
    box.innerHTML = `<a class="card dash-empty" href="#/settings">💰 Задайте цены за м² в Настройках — и здесь будет видно, сколько вы зарабатываете.</a>`;
    return;
  }
  const pct = d.goal ? Math.round(d.month / d.goal * 100) : 0;
  const dayP = d.todayTarget ? d.today / d.todayTarget : (d.goal ? 1 : 0);
  const n = d.left && d.avgLayout ? Math.ceil(d.left / d.avgLayout) : null;
  const m2 = d.left && d.pricePerM2 ? d.left / d.pricePerM2 : null;
  box.innerHTML = `
    <section class="dash card">
      <div class="dash-label">Заработано в ${monthName()}</div>
      <div class="dash-sum" id="dSum">${fmtMoney(d.month)}</div>
      ${d.monthPrint > 0 ? `<a class="dash-split" href="#/prints">Монтаж ${fmtMoney(d.month - d.monthPrint)} · Печать ${fmtMoney(d.monthPrint)} ›</a>` : ''}
      ${d.goal ? `<button type="button" class="dash-goal" id="goalBtn">из ${fmtMoney(d.goal)} · <b>${pct}%</b></button>`
        : '<button type="button" class="btn small dash-setgoal" id="goalBtn">🎯 Поставить цель на месяц</button>'}
      <form class="goal-form" id="goalForm" hidden>
        <input name="g" inputmode="numeric" placeholder="Цель на месяц, ₸" value="${d.goal ? Math.round(d.goal).toLocaleString('ru-RU') : ''}">
        <button class="btn primary small" type="submit">Готово</button>
      </form>
      ${d.goal ? `
      <div class="dash-rings">
        ${M.ringsSVG(d.month / d.goal, dayP)}
        <div class="legend">
          <div class="lg m"><span>Месяц</span><b>${pct}%</b><small>${d.left > 0 ? 'осталось ' + fmtMoney(d.left) : 'цель выполнена 🎉'}</small></div>
          <div class="lg d"><span>Сегодня</span><b id="dToday">${fmtMoney(d.today)}</b><small>${d.dayOff ? 'выходной' : d.todayTarget > 0 && d.today < d.todayTarget ? 'план ' + fmtMoney(d.todayTarget) : 'план выполнен ✓'}</small></div>
        </div>
      </div>` : ''}
    </section>`;
  const tilesBox = $('#dashTiles');
  if (tilesBox) tilesBox.innerHTML = `
    <div class="tiles">
      ${d.goal && d.left > 0 && n ? `<div class="tile"><span>До цели</span><b>≈ ${n} ${plural(n, 'макет', 'макета', 'макетов')}</b><small>${m2 ? '≈ ' + fmtM2(m2) + ' м²' : ''}</small></div>` : ''}
      <div class="tile"><span>Прогноз на ${monthName(new Date(), 'nom')}</span><b>${d.forecast ? fmtMoney(d.forecast) : '—'}</b><small>в таком темпе</small></div>
      <div class="tile today-tile"><span>На сегодня</span>${d.dayOff ? '<b>Выходной 😌</b><small>отдыхайте</small>'
        : !d.goal ? '<b>—</b><small>поставьте цель</small>'
        : d.todayLeft > 0 ? `<b>≈ ${d.todayLayouts || 1} ${plural(d.todayLayouts || 1, 'макет', 'макета', 'макетов')}</b><small>${d.todayM2 ? '≈ ' + fmtM2(d.todayM2) + ' м² · ' : ''}${fmtMoney(d.todayLeft)}</small>`
        : '<b>План ✓</b><small>всё, что дальше — сверху</small>'}</div>
      <div class="tile"><span>Рекорд дня</span><b>${d.bestDay.money ? fmtMoney(d.bestDay.money) : '—'}</b><small>${d.bestDay.date ? fmtDate(d.bestDay.date) : ''}</small></div>
    </div>`;
  M.countUp($('#dSum'), d.month, fmtMoney, 'month');
  M.countUp($('#dToday'), d.today, fmtMoney, 'today');
  M.animateRings(box);
  $('#goalBtn').onclick = () => { const f = $('#goalForm'); f.hidden = !f.hidden; if (!f.hidden) f.g.focus(); };
  $('#goalForm').onsubmit = (e) => {
    e.preventDefault();
    const v = Number(String(e.target.g.value).replace(/\D/g, ''));
    M.setGoal(v || 0); M.haptic(); drawDash();
  };
}

function orderCard(o) {
  const t = orderTotals(o);
  const hasHand = t.hand > 0;
  const mf = M.myFactor(o, myId());
  const moneyMode = M.isMoneyTheme() && t.hasMoney && mf > 0;
  return `<div class="card order-card ${o.is_shared ? 'shared' : ''}" data-id="${o.id}">
    <div class="row">
      <div class="ono">№ ${esc(o.order_no)}</div>
      ${moneyMode ? `<div class="area money">${fmtMoney(t.money * mf)}<small>${fmtM2(t.total)} м²${mf < 1 ? ' · ваша доля' : ''}</small></div>` : `<div class="area">${fmtM2(t.total)} м²</div>`}
    </div>
    <div class="row sub">
      <div>${esc([o.client_name, o.city].filter(Boolean).join(' · ') || '—')}</div>
      <div>${fmtDate(o.work_date)}</div>
    </div>
    <div class="badges">
      ${o.is_shared ? '<span class="badge shared">🤝 Общий</span>' : (o.owner_id !== myId() ? `<span class="badge">${esc(profileName(o.owner_id))}</span>` : '')}
      ${hasHand ? `<span class="badge hand">✋ Ручная ${fmtM2(t.hand)} м²</span>` : ''}
      ${t.fresco > 0 && hasHand ? `<span class="badge">Фреска ${fmtM2(t.fresco)} м²</span>` : ''}
      <span class="badge light">${t.count} ${plural(t.count, 'макет', 'макета', 'макетов')}</span>
      ${t.hasMoney ? `<span class="badge money">${fmtMoney(t.money)}</span>` : ''}
    </div>
  </div>`;
}
function plural(n, a, b, c) { const m10 = n % 10, m100 = n % 100; return m10 === 1 && m100 !== 11 ? a : m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20) ? b : c; }

// ============================================================ форма макета (общая для проверки и правки)
function layoutFormHTML(v, { showOrder = false, sharedValue = false, orderHint = '', manual = false } = {}) {
  const miss = (cond) => (cond && !manual ? 'missing' : '');
  const widths = v.widths?.length ? v.widths : [''];
  return `
    ${showOrder ? `
    <label class="${miss(!v.orderNo)}">№ заказа
      <input name="orderNo" inputmode="numeric" value="${esc(v.orderNo || '')}" placeholder="например 2557">
      ${!v.orderNo && !manual ? '<span class="hint">Не распознано — введите вручную</span>' : ''}
      <span class="hint ok" id="orderHint">${orderHint}</span>
    </label>` : ''}
    <label class="${miss(!v.texture)}">Фактура<input name="texture" value="${esc(v.texture || '')}" placeholder="Жаккард, Лофт…"></label>
    <div class="panels">
      <div class="panels-title">Полотна — ширина, мм</div>
      <div id="widths">
        ${widths.map((w, i) => widthRow(w, i, manual)).join('')}
      </div>
      <button type="button" class="btn small" id="addPanel">＋ Добавить полотно</button>
    </div>
    <label class="${miss(!v.height)}">Высота, мм (общая для всех полотен)
      <input name="height" inputmode="numeric" value="${esc(v.height || '')}" placeholder="например 2040">
      ${!v.height && !manual ? '<span class="hint">Не распознано — введите вручную</span>' : ''}
    </label>
    <div class="area-box"><span id="formula"></span><b id="areaOut">0,00 м²</b></div>
    <div class="earn-live" id="earnOut" hidden></div>
    <label class="switch ${v.handmade ? 'on-hand' : ''}" id="handSw">
      <input type="checkbox" name="handmade" ${v.handmade ? 'checked' : ''}>
      <span class="slider"></span><span>✋ Ручная работа</span>
    </label>
    ${showOrder ? `
    <label class="switch ${sharedValue ? 'on-shared' : ''}" id="sharedSw">
      <input type="checkbox" name="shared" ${sharedValue ? 'checked' : ''}>
      <span class="slider"></span><span>🤝 Общий заказ</span>
    </label>` : ''}`;
}
function widthRow(w, i, manual = false) {
  return `<div class="wrow ${w || manual ? '' : 'missing'}"><span class="wnum">${i + 1}</span>
    <input name="w" inputmode="numeric" value="${esc(w || '')}" placeholder="ширина, мм">
    <button type="button" class="btn icon del-w" title="Удалить полотно">✕</button></div>`;
}

function bindLayoutForm(form, money = null) {
  const recalc = () => {
    const ws = $$('input[name=w]', form).map((i) => num(i.value)).filter((x) => x);
    const h = num(form.height.value);
    const a = calcArea(ws, h);
    $('#areaOut', form).textContent = fmtM2(a) + ' м²';
    const eo = $('#earnOut', form);
    if (eo && money && M.isMoneyTheme()) {
      const pr = money.price(form.handmade.checked), f = money.factor();
      eo.hidden = pr == null || !a;
      if (pr != null && a) {
        const v = a * pr * f;
        eo.innerHTML = `<span>Вы заработаете${f < 1 ? ' (ваша доля)' : ''}</span><b>+${fmtMoney(v)}</b>`;
        eo.classList.remove('pulse'); void eo.offsetWidth; eo.classList.add('pulse');
      }
    }
    const allSame = ws.length > 1 && ws.every((x) => x === ws[0]);
    const wTxt = ws.length === 1 ? ws[0] : allSame ? `${ws.length} × ${ws[0]}` : '(' + ws.join(' + ') + ')';
    $('#formula', form).textContent = ws.length && h ? `${wTxt} × ${h} мм =` : 'Площадь:';
    $$('.wrow', form).forEach((r) => r.classList.toggle('missing', form.dataset.manual !== '1' && !num($('input', r).value)));
    form.height.closest('label').classList.toggle('missing', form.dataset.manual !== '1' && !h);
    if (form.orderNo) form.orderNo.closest('label').classList.toggle('missing', form.dataset.manual !== '1' && !form.orderNo.value.trim());
    form.texture.closest('label').classList.toggle('missing', form.dataset.manual !== '1' && !form.texture.value.trim());
    $$('.wnum', form).forEach((s, i) => { s.textContent = i + 1; });
  };
  let handTouched = false;
  form.addEventListener('input', (e) => {
    if (e.target.name === 'texture' && !handTouched) {
      form.handmade.checked = detectHandmade(e.target.value);
      $('#handSw', form).classList.toggle('on-hand', form.handmade.checked);
    }
    recalc();
  });
  form.handmade.onchange = () => { handTouched = true; $('#handSw', form).classList.toggle('on-hand', form.handmade.checked); recalc(); };
  if (form.shared) form.shared.onchange = () => { $('#sharedSw', form).classList.toggle('on-shared', form.shared.checked); recalc(); };
  $('#addPanel', form).onclick = () => {
    const box = $('#widths', form);
    const last = $$('input[name=w]', box).pop();
    box.insertAdjacentHTML('beforeend', widthRow(last?.value || '', box.children.length));
    $$('input[name=w]', box).pop().focus();
    recalc();
  };
  form.addEventListener('click', (e) => {
    const del = e.target.closest('.del-w');
    if (!del) return;
    const rows = $$('.wrow', form);
    if (rows.length > 1) del.closest('.wrow').remove(); else $('input', rows[0]).value = '';
    recalc();
  });
  recalc();
}

function readLayoutForm(form) {
  const widths = $$('input[name=w]', form).map((i) => num(i.value)).filter((x) => x);
  const height = num(form.height.value);
  const errors = [];
  if (form.orderNo && !form.orderNo.value.trim()) errors.push('№ заказа');
  if (!widths.length) errors.push('ширина');
  if (!height) errors.push('высота');
  if (widths.some((w) => w < 50 || w > 20000) || (height && (height < 50 || height > 20000))) errors.push('размеры должны быть в мм (50–20000)');
  return {
    errors,
    orderNo: form.orderNo ? form.orderNo.value.trim().replace(/\s/g, '') : null,
    texture: form.texture.value.trim() || null,
    widths, height,
    handmade: form.handmade.checked,
    shared: form.shared ? form.shared.checked : null,
  };
}

// ============================================================ экран: проверка распознанного
async function viewReview() {
  const item = state.queue[state.queueIndex];
  $('#title').textContent = item?.manual ? 'Новый макет' : 'Проверка макета';
  if (!item) { goTo(state.presetOrderId ? '#/order/' + state.presetOrderId : '#/'); return; }
  const token = renderToken;
  const counter = state.queue.length > 1 ? `<div class="counter">Фото ${state.queueIndex + 1} из ${state.queue.length}</div>` : '';
  if (!item.result) {
    view.innerHTML = `${counter}
      <div class="card review-wait">
        <img class="preview" src="${item.url}" alt="">
        <div class="progress"><div id="ocrBar" style="width:${Math.round((item.progress?.p || 0) * 100)}%"></div></div>
        <div id="ocrText" class="muted">${esc(item.progress?.text || 'Распознаю…')}</div>
        <p class="muted small">Первый запуск загружает языковые данные (~6 МБ), дальше работает быстрее и без интернета.</p>
      </div>
      <button class="btn" id="cancelQ">Отмена</button>`;
    $('#cancelQ').onclick = () => { state.queue = []; history.back(); };
    await item.promise;
    if (token !== renderToken) return;
  }
  const r = item.result;
  const v = {
    orderNo: state.presetOrderNo || r.orderNo, texture: r.texture,
    widths: r.widths, height: r.height, handmade: r.handmade,
  };
  const existing = findExistingOrder(v.orderNo);
  view.innerHTML = `${counter}
    <form class="card" id="lf" ${item.manual ? 'data-manual="1"' : ''}>
      ${item.manual ? '' : `<img class="preview tap" src="${item.thumb || item.url}" alt="" id="prevImg">`}
      ${item.error ? `<p class="note warn">Не удалось распознать: ${esc(item.error)}. Введите данные вручную.</p>` : ''}
      ${r.clientName || r.city ? `<p class="muted small">Клиент: ${esc(r.clientName || '—')} · ${esc(r.city || '')}</p>` : ''}
      ${layoutFormHTML(v, { showOrder: true, sharedValue: existing ? existing.is_shared : false, orderHint: orderHintText(existing), manual: item.manual })}
      ${item.manual ? `<div class="grid2 manual-extra" id="manualExtra" ${existing ? 'hidden' : ''}>
        <label>Клиент<input name="mClient" autocomplete="off" placeholder="Имя"></label>
        <label>Город<input name="mCity" autocomplete="off" placeholder="Город"></label>
      </div>` : ''}
      <div class="btns">
        <button type="submit" class="btn primary big">💾 Сохранить</button>
        ${state.queue.length > 1 ? '<button type="button" class="btn" id="skip">Пропустить это фото</button>' : ''}
        <button type="button" class="btn ghost" id="cancel">Отмена</button>
      </div>
    </form>`;
  const form = $('#lf');
  const priceSrc = () => findExistingOrder(form.orderNo.value.trim()) || state.settings || {};
  bindLayoutForm(form, {
    price: (hand) => { const s = priceSrc(); const p = hand ? s.price_handmade : s.price_fresco; return p != null ? Number(p) : null; },
    factor: () => (form.shared.checked ? M.getShare() : 1),
  });
  if ($('#prevImg')) $('#prevImg').onclick = () => showImage(item.url);
  if (item.manual && !v.orderNo) setTimeout(() => form.orderNo.focus(), 350);
  form.orderNo.addEventListener('input', () => {
    const ex = findExistingOrder(form.orderNo.value.trim());
    $('#orderHint').textContent = orderHintText(ex);
    if ($('#manualExtra')) $('#manualExtra').hidden = !!ex;
    form.shared.checked = ex ? ex.is_shared : false;
    $('#sharedSw').classList.toggle('on-shared', form.shared.checked);
    form.dispatchEvent(new Event('input'));
  });
  $('#cancel').onclick = () => { state.queue = []; goTo(state.presetOrderId ? '#/order/' + state.presetOrderId : '#/'); };
  if ($('#skip')) $('#skip').onclick = () => nextInQueue();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const d = readLayoutForm(form);
    if (d.errors.length) { toast('Заполните: ' + d.errors.join(', '), 'error'); return; }
    const btn = form.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Сохраняю…';
    try {
      const before = M.isMoneyTheme() && state.orders ? M.computeDashboard(state.orders, myId(), state.prints || []) : null;
      const ordersBefore = state.orders;
      const order = await saveLayout(d, item, item.manual ? { ...r, clientName: form.mClient.value.trim() || null, city: form.mCity.value.trim() || null } : r);
      state.lastOrderId = order.id;
      if (before) celebrate(before, ordersBefore, order, d);
      else toast(`Сохранено в заказ № ${order.order_no}: ${fmtM2(calcArea(d.widths, d.height))} м²`, 'ok');
      nextInQueue(order.id);
    } catch (err) {
      console.error(err);
      toast('Не сохранилось: ' + (navigator.onLine ? err.message : 'нет интернета') + '. Попробуйте ещё раз.', 'error');
      btn.disabled = false; btn.textContent = '💾 Сохранить';
    }
  };
}

// после сохранения макета: «+₸», остаток до цели, рекорды, конфетти
function celebrate(before, ordersBefore, order, d) {
  const area = calcArea(d.widths, d.height);
  const o = (state.orders || []).find((x) => x.id === order.id) || order;
  const pr = d.handmade ? o.price_handmade : o.price_fresco;
  const gain = pr != null ? area * Number(pr) * M.myFactor(o, myId()) : 0;
  if (!gain) { toast(`Сохранено: ${fmtM2(area)} м²`, 'ok'); return; }
  const after = state.orders !== ordersBefore ? M.computeDashboard(state.orders, myId(), state.prints || []) : null;
  const lines = [];
  let party = false;
  if (after) {
    if (after.goal && before.month < after.goal && after.month >= after.goal) { lines.push('🎯 Цель месяца выполнена!'); party = true; }
    else if (after.goal && after.left > 0) lines.push(`До цели ${fmtMoney(after.left)}`);
    if (before.todayTarget > 0 && before.today < before.todayTarget && after.today >= before.todayTarget) { lines.push('✅ План на сегодня выполнен'); party = true; }
    if (before.bestDay.money > 0 && after.today > before.bestDay.money && before.today <= before.bestDay.money) { lines.push('🏆 Новый рекорд дня!'); party = true; }
    if (before.bestMonth.money > 0 && after.month > before.bestMonth.money && before.month <= before.bestMonth.money && before.bestMonth.key !== after.monthKey) { lines.push('🏆 Лучший месяц!'); party = true; }
  }
  // показываем после перехода на экран заказа — чтобы анимации не мешали друг другу
  setTimeout(() => {
    M.haptic(party ? [20, 60, 20] : 15);
    M.showGain(gain, lines, fmtMoney);
    if (party) setTimeout(M.confetti, 350);
  }, 480);
}

function findExistingOrder(no) {
  if (!no || !state.orders) return null;
  const list = state.orders.filter((o) => o.order_no === no);
  return list.find((o) => o.owner_id === myId()) || list.find((o) => o.is_shared) || null;
}
function orderHintText(ex) {
  if (!ex) return '';
  const n = ex.layouts?.length || 0;
  return `✓ Будет добавлен в существующий заказ (${n} ${plural(n, 'макет', 'макета', 'макетов')}, ${fmtM2(orderTotals(ex).total)} м²)`;
}

function nextInQueue(orderId) {
  URL.revokeObjectURL(state.queue[state.queueIndex]?.url);
  state.queueIndex++;
  if (state.queueIndex < state.queue.length) { route(); return; }
  state.queue = [];
  goTo(orderId ? '#/order/' + orderId : '#/');
}

async function saveLayout(d, item, r) {
  // найти заказ с таким номером (свой или общий), иначе создать
  let candidates = await withTimeout(db.findOrders(d.orderNo));
  let order = candidates.find((o) => o.owner_id === myId()) || candidates.find((o) => o.is_shared);
  if (!order) {
    const s = state.settings || {};
    const fields = {
      order_no: d.orderNo, is_shared: !!d.shared, client_name: r.clientName || null, city: r.city || null,
      work_date: today(), price_fresco: s.price_fresco ?? null, price_handmade: s.price_handmade ?? null,
    };
    try { order = await withTimeout(db.createOrder(fields)); } catch (e) {
      if (!/duplicate|unique/i.test(e.message)) throw e;
      candidates = await db.findOrders(d.orderNo);
      order = candidates.find((o) => o.owner_id === myId());
      if (!order) throw e;
    }
  } else if (d.shared != null && d.shared !== order.is_shared) {
    await db.updateOrder(order.id, { is_shared: d.shared });
  }
  await withTimeout(db.addLayout(order.id, {
    texture: d.texture, widths: d.widths, height: d.height, is_handmade: d.handmade,
    area: calcArea(d.widths, d.height), thumb: item.thumb || null,
  }, item.photo || null), 60000);
  // обновить кэш списка
  try { const list = await db.listOrders(); state.orders = list; cacheSet('orders', list); } catch { /* офлайн */ }
  return order;
}

// ============================================================ экран: заказ
function viewOrder(id) {
  $('#title').textContent = 'Заказ';
  view.innerHTML = '<div class="empty">Загрузка…</div>';
  loadCached('order_' + id, () => db.getOrder(id), (o) => {
    if (!o) { view.innerHTML = '<div class="empty">Заказ не найден (удалён или стал личным заказом друга).<br><a href="#/">К списку</a></div>'; return; }
    drawOrder(o);
  });
}

function drawOrder(o) {
  $('#title').textContent = '№ ' + o.order_no;
  const t = orderTotals(o);
  const s = state.settings || {};
  const pricesDiffer = (s.price_fresco ?? null) != (o.price_fresco ?? null) || (s.price_handmade ?? null) != (o.price_handmade ?? null);
  const priceTxt = (p) => (p != null ? fmtMoney(p) + '/м²' : 'не задана');
  view.innerHTML = `
    <div class="card ${o.is_shared ? 'shared' : ''}">
      <div class="row"><div class="ono big">№ ${esc(o.order_no)}</div>${o.is_shared ? '<span class="badge shared">🤝 Общий</span>' : ''}</div>
      <div class="grid2">
        <label>Клиент<input id="oClient" value="${esc(o.client_name || '')}"></label>
        <label>Город<input id="oCity" value="${esc(o.city || '')}"></label>
      </div>
      <div class="grid2">
        <label>Дата (для статистики)<input type="date" id="oDate" value="${esc(o.work_date)}"></label>
        <label>№ заказа<input id="oNo" inputmode="numeric" value="${esc(o.order_no)}"></label>
      </div>
      <p class="muted small">Создал: ${esc(profileName(o.owner_id))}</p>
      <label class="switch ${o.is_shared ? 'on-shared' : ''}" id="oSharedSw">
        <input type="checkbox" id="oShared" ${o.is_shared ? 'checked' : ''}><span class="slider"></span><span>🤝 Общий заказ (делали вместе)</span>
      </label>
    </div>

    <div class="card totals">
      <div class="trow"><span>🎨 Фрески</span><b>${fmtM2(t.fresco)} м²</b>${t.moneyF != null && t.fresco ? `<i>${fmtMoney(t.moneyF)}</i>` : '<i></i>'}</div>
      <div class="trow hand"><span>✋ Ручные работы</span><b>${fmtM2(t.hand)} м²</b>${t.moneyH != null && t.hand ? `<i>${fmtMoney(t.moneyH)}</i>` : '<i></i>'}</div>
      <div class="trow total"><span>Итого</span><b>${fmtM2(t.total)} м²</b>${t.hasMoney ? `<i>${fmtMoney(t.money)}</i>` : '<i></i>'}</div>
      <div class="muted small">Цены заказа: фреска ${priceTxt(o.price_fresco)}, ручная ${priceTxt(o.price_handmade)}</div>
      ${pricesDiffer ? `<button class="btn small" id="recalc">↻ Пересчитать по текущим ценам (фреска ${priceTxt(s.price_fresco)}, ручная ${priceTxt(s.price_handmade)})</button>` : ''}
    </div>

    <h3 class="section">Макеты (${o.layouts.length})</h3>
    ${o.layouts.map((l, i) => layoutCard(o, l, i)).join('') || '<div class="empty small">Макетов нет</div>'}

    <div class="actions">
      <button class="btn primary big" id="addCam">📷 Добавить макет</button>
      <div class="act-row">
        <button class="btn" id="addGal">🖼 Из галереи</button>
        <button class="btn" id="addManual">✍️ Вручную</button>
      </div>
      <button class="btn danger" id="delOrder">🗑 Удалить заказ</button>
    </div>`;

  const save = async (patch, msg) => {
    try { await withTimeout(db.updateOrder(o.id, patch)); Object.assign(o, patch); cacheSet('order_' + o.id, o); if (msg) toast(msg, 'ok'); return true; }
    catch (e) { toast('Не сохранилось: ' + e.message, 'error'); return false; }
  };
  $('#oClient').onchange = (e) => save({ client_name: e.target.value.trim() || null }, 'Сохранено');
  $('#oCity').onchange = (e) => save({ city: e.target.value.trim() || null }, 'Сохранено');
  $('#oDate').onchange = (e) => e.target.value && save({ work_date: e.target.value }, 'Дата изменена');
  $('#oNo').onchange = async (e) => { const v = e.target.value.trim(); if (v && await save({ order_no: v }, 'Номер изменён')) drawOrder(o); };
  $('#oShared').onchange = async (e) => {
    const on = e.target.checked;
    if (!on && o.owner_id !== myId() && !confirm('Заказ станет личным заказом ' + profileName(o.owner_id) + ' и пропадёт из вашего списка. Продолжить?')) { e.target.checked = true; return; }
    if (await save({ is_shared: on }, on ? 'Заказ теперь общий 🤝' : 'Заказ теперь личный')) {
      if (!on && o.owner_id !== myId()) { goTo('#/'); return; }
      drawOrder(o);
    } else e.target.checked = !on;
  };
  if ($('#recalc')) $('#recalc').onclick = async () => {
    if (await save({ price_fresco: s.price_fresco ?? null, price_handmade: s.price_handmade ?? null }, 'Пересчитано по текущим ценам')) drawOrder(o);
  };
  $('#addCam').onclick = () => { state.presetOrderId = o.id; pickPhotos('camera', o.order_no); };
  $('#addGal').onclick = () => { state.presetOrderId = o.id; pickPhotos('gallery', o.order_no); };
  $('#addManual').onclick = () => { state.presetOrderId = o.id; startManual(o.order_no); };
  $('#delOrder').onclick = async () => {
    if (!confirm(`Удалить заказ № ${o.order_no} и все его макеты (${o.layouts.length})? Это нельзя отменить.`)) return;
    try { await withTimeout(db.deleteOrder(o.id)); localStorage.removeItem('fm2_c_order_' + o.id); toast('Заказ удалён', 'ok'); goTo('#/'); }
    catch (e) { toast('Не удалось удалить: ' + e.message, 'error'); }
  };
  $$('.layout-card').forEach((c) => {
    const l = o.layouts.find((x) => x.id === c.dataset.id);
    $('.edit', c).onclick = () => { location.hash = `#/order/${o.id}/layout/${l.id}`; };
    $('.del', c).onclick = async () => {
      if (!confirm(`Удалить макет (${fmtM2(l.area)} м²)?`)) return;
      try { await withTimeout(db.deleteLayout(l.id, l.photo_path)); o.layouts = o.layouts.filter((x) => x.id !== l.id); cacheSet('order_' + o.id, o); drawOrder(o); toast('Макет удалён', 'ok'); }
      catch (e) { toast('Не удалось удалить: ' + e.message, 'error'); }
    };
    const img = $('img', c);
    if (img) img.onclick = async () => {
      const url = l.photo_path ? await db.photoUrl(l.photo_path).catch(() => null) : null;
      showImage(url || l.thumb);
    };
  });
}

function layoutCard(o, l, i) {
  const ws = l.widths || [];
  const sizes = (ws.length > 1 ? ws.join(' + ') : ws[0] || '?') + ' × ' + (l.height || '?') + ' мм';
  const price = l.is_handmade ? o.price_handmade : o.price_fresco;
  return `<div class="card layout-card ${l.is_handmade ? 'hand' : ''}" data-id="${l.id}">
    ${l.thumb ? `<img src="${l.thumb}" alt="" class="thumb">` : '<div class="thumb none">▦</div>'}
    <div class="linfo">
      <div class="row"><b>Макет ${i + 1}</b><b class="area">${fmtM2(l.area)} м²</b></div>
      <div class="muted">${ws.length > 1 ? ws.length + ' полотна: ' : ''}${esc(sizes)}</div>
      <div class="badges">
        ${l.is_handmade ? '<span class="badge hand">✋ Ручная работа</span>' : '<span class="badge">🎨 Фреска</span>'}
        ${l.texture ? `<span class="badge light">${esc(l.texture)}</span>` : ''}
        ${price != null ? `<span class="badge money">${fmtMoney(l.area * price)}</span>` : ''}
      </div>
      <div class="lbtns"><button class="btn small edit">✏️ Изменить</button><button class="btn small danger del">🗑</button></div>
    </div>
  </div>`;
}

// ============================================================ экран: правка макета
function viewEditLayout(orderId, layoutId) {
  $('#title').textContent = 'Изменить макет';
  loadCached('order_' + orderId, () => db.getOrder(orderId), (o) => {
    const l = o?.layouts.find((x) => x.id === layoutId);
    if (!l) { view.innerHTML = '<div class="empty">Макет не найден</div>'; return; }
    if ($('#lf')) return; // не перерисовывать форму, если уже редактируем
    view.innerHTML = `<form class="card" id="lf">
      ${l.thumb ? `<img class="preview tap" src="${l.thumb}" id="prevImg">` : ''}
      <p class="muted">Заказ № ${esc(o.order_no)}</p>
      ${layoutFormHTML({ texture: l.texture, widths: l.widths, height: l.height, handmade: l.is_handmade })}
      <div class="btns"><button class="btn primary big" type="submit">💾 Сохранить</button>
      <button class="btn ghost" type="button" id="cancel">Отмена</button></div></form>`;
    const form = $('#lf');
    bindLayoutForm(form, {
      price: (hand) => { const p = hand ? o.price_handmade : o.price_fresco; return p != null ? Number(p) : null; },
      factor: () => M.myFactor(o, myId()) || 1,
    });
    if ($('#prevImg')) $('#prevImg').onclick = async () => showImage((l.photo_path && await db.photoUrl(l.photo_path).catch(() => null)) || l.thumb);
    $('#cancel').onclick = () => history.back();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const d = readLayoutForm(form);
      if (d.errors.length) { toast('Заполните: ' + d.errors.join(', '), 'error'); return; }
      try {
        await withTimeout(db.updateLayout(l.id, { texture: d.texture, widths: d.widths, height: d.height, is_handmade: d.handmade, area: calcArea(d.widths, d.height) }));
        toast('Сохранено', 'ok');
        goTo('#/order/' + o.id);
      } catch (err) { toast('Не сохранилось: ' + err.message, 'error'); }
    };
  });
}

// ============================================================ экран: статистика
function periodRange(p) {
  const now = new Date();
  if (p.kind === 'custom') return { from: p.from || today(), to: p.to || today(), label: 'Свой период' };
  if (p.kind === 'day') {
    const d = new Date(now); d.setDate(d.getDate() + p.offset);
    const s = isoDate(d);
    return { from: s, to: s, label: p.offset === 0 ? 'Сегодня' : p.offset === -1 ? 'Вчера' : fmtDate(s) };
  }
  if (p.kind === 'week') {
    const d = new Date(now); const dow = (d.getDay() + 6) % 7; d.setDate(d.getDate() - dow + p.offset * 7);
    const e = new Date(d); e.setDate(d.getDate() + 6);
    return { from: isoDate(d), to: isoDate(e), label: `${fmtDate(isoDate(d)).slice(0, 5)} – ${fmtDate(isoDate(e)).slice(0, 5)}` };
  }
  const d = new Date(now.getFullYear(), now.getMonth() + p.offset, 1);
  const e = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  const label = d.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' });
  return { from: isoDate(d), to: isoDate(e), label: label[0].toUpperCase() + label.slice(1) };
}

function viewStats() {
  $('#title').textContent = 'Статистика';
  const p = state.statsPeriod;
  const r = periodRange(p);
  view.innerHTML = `
    <div class="chips">
      ${[['day', 'День'], ['week', 'Неделя'], ['month', 'Месяц'], ['custom', 'Свой период']].map(([k, t]) => `<button class="chip ${p.kind === k ? 'on' : ''}" data-k="${k}">${t}</button>`).join('')}
    </div>
    ${p.kind === 'custom' ? `<div class="grid2 card"><label>С<input type="date" id="pFrom" value="${r.from}"></label><label>По<input type="date" id="pTo" value="${r.to}"></label></div>`
    : `<div class="period"><button class="btn icon" id="prev">◀</button><b>${esc(r.label)}</b><button class="btn icon" id="next" ${p.offset >= 0 ? 'disabled' : ''}>▶</button></div>`}
    <div id="statsBox"><div class="empty">Загрузка…</div></div>
    <button class="btn big report-btn" id="btnReport">📄 Отчёт за ${p.kind === 'day' ? 'день' : p.kind === 'week' ? 'неделю' : p.kind === 'month' ? 'месяц' : 'период'} — картинкой</button>`;
  $('#btnReport').onclick = () => { state.reportRange = r; location.hash = '#/report'; };
  $$('.chip').forEach((b) => b.onclick = () => {
    p.kind = b.dataset.k; p.offset = 0;
    if (p.kind === 'custom' && !p.from) { const m = periodRange({ kind: 'month', offset: 0 }); p.from = m.from; p.to = today(); }
    viewStats();
  });
  if ($('#prev')) { $('#prev').onclick = () => { p.offset--; viewStats(); }; $('#next').onclick = () => { if (p.offset < 0) { p.offset++; viewStats(); } }; }
  if ($('#pFrom')) { $('#pFrom').onchange = (e) => { p.from = e.target.value; viewStats(); }; $('#pTo').onchange = (e) => { p.to = e.target.value; viewStats(); }; }
  loadCached(`stats_${r.from}_${r.to}`, () => db.stats(r.from, r.to), (rows) => drawStats(rows, r));
  loadPrints().then(() => { if (state.lastStats) drawStats(state.lastStats, r); });
}

function drawStats(rows, range) {
  const box = $('#statsBox'); if (!box) return;
  state.lastStats = rows;
  const agg = (filter) => {
    const rs = rows.filter(filter);
    const part = (hand) => {
      const x = rs.filter((r) => !!r.is_handmade === hand);
      const money = x.reduce((s, r) => s + (r.money != null ? Number(r.money) : 0), 0);
      return { area: sumAreas(x.map((r) => r.area)), money, hasMoney: x.some((r) => r.money != null), orders: x.reduce((s, r) => s + Number(r.orders_count || 0), 0) };
    };
    const f = part(false), h = part(true);
    return { f, h, total: sumAreas([f.area, h.area]), money: f.money + h.money, hasMoney: f.hasMoney || h.hasMoney };
  };
  const others = state.profiles.filter((pr) => pr.id !== myId());
  const blocks = [
    { title: `👤 Я${profileName(myId()) !== 'Я' ? ' — ' + esc(profileName(myId())) : ''}`, cls: 'me', a: agg((r) => !r.is_shared && r.owner_id === myId()) },
    ...others.map((pr) => ({ title: `👤 ${esc(pr.display_name || 'Друг')}`, cls: 'friend', a: agg((r) => !r.is_shared && r.owner_id === pr.id) })),
    { title: '🤝 Вместе (общие заказы)', cls: 'shared', a: agg((r) => r.is_shared) },
    { title: 'Σ Всего', cls: 'all', a: agg(() => true) },
  ];
  box.innerHTML = blocks.map((b) => `
    <div class="card stat ${b.cls}">
      <h3>${b.title}</h3>
      <div class="trow"><span>🎨 Фрески</span><b>${fmtM2(b.a.f.area)} м²</b><i>${b.a.f.hasMoney ? fmtMoney(b.a.f.money) : ''}</i></div>
      <div class="trow hand"><span>✋ Ручные</span><b>${fmtM2(b.a.h.area)} м²</b><i>${b.a.h.hasMoney ? fmtMoney(b.a.h.money) : ''}</i></div>
      <div class="trow total"><span>Итого</span><b>${fmtM2(b.a.total)} м²</b><i>${b.a.hasMoney ? fmtMoney(b.a.money) : ''}</i></div>
    </div>`).join('') + printStatsHTML(range) + (rows.some((r) => r.money != null && Number(r.priced_area) < Number(r.area)) ? '<p class="muted small">Часть заказов без цены — в деньгах учтены только заказы с ценой.</p>' : '');
}
function printStatsHTML(range) {
  if (!range || !state.prints) return '';
  const ps = state.prints.filter((p) => p.work_date >= range.from && p.work_date <= range.to);
  if (!ps.length) return '';
  const area = sumAreas(ps.map((p) => p.area));
  const money = ps.reduce((s, p) => s + (printMoney(p) || 0), 0);
  return `<a class="card stat prints-stat" href="#/prints">
    <h3>🖨 Моя печать</h3>
    <div class="trow total"><span>${ps.length} ${plural(ps.length, 'полотно', 'полотна', 'полотен')}</span><b>${fmtM2(area)} м²</b><i>${money ? fmtMoney(money) : ''}</i></div>
  </a>`;
}

// ============================================================ отчёт картинкой
const shortDate = (s) => fmtDate(s).slice(0, 5);
function buildReportData(r) {
  const me = myId();
  const share = M.getShare();
  const orders = (state.orders || [])
    .filter((o) => o.work_date >= r.from && o.work_date <= r.to && M.myFactor(o, me) > 0 && (o.layouts || []).length)
    .sort((a, b) => (a.work_date + a.order_no).localeCompare(b.work_date + b.order_no));
  const oRows = orders.map((o) => {
    const t = orderTotals(o);
    return { date: shortDate(o.work_date), no: o.order_no, client: o.client_name, m2: t.total, money: t.hasMoney ? t.money * M.myFactor(o, me) : null, shared: o.is_shared };
  });
  const prints = (state.prints || [])
    .filter((p) => (!p.owner_id || p.owner_id === me) && p.work_date >= r.from && p.work_date <= r.to)
    .sort((a, b) => (a.work_date + (a.order_no || '')).localeCompare(b.work_date + (b.order_no || '')));
  const pRows = prints.map((p) => ({ date: shortDate(p.work_date), no: p.order_no, client: p.client_name, size: `${dimStr(Number(p.width))}×${dimStr(Number(p.height))}`, m2: Number(p.area), money: printMoney(p) }));
  const sum = {
    oN: oRows.length, oM2: sumAreas(oRows.map((x) => x.m2)), oMoney: oRows.reduce((a, x) => a + (x.money || 0), 0),
    pN: pRows.length, pM2: sumAreas(pRows.map((x) => x.m2)), pMoney: pRows.reduce((a, x) => a + (x.money || 0), 0),
  };
  sum.total = sum.oMoney + sum.pMoney;
  const name = profileName(me);
  const title = r.from === r.to ? fmtDate(r.from) : r.label === 'Свой период' || /–/.test(r.label) ? `${shortDate(r.from)} – ${fmtDate(r.to)}` : r.label;
  return {
    title, subtitle: name !== '—' && name !== 'Я' ? name : '',
    orders: oRows, prints: pRows, sum,
    footer: 'Фрески м² · ' + fmtDate(today()),
    shareNote: oRows.some((x) => x.shared) && share < 1 ? '🤝 общий заказ — в ₸ ваша половина' : '',
  };
}
async function viewReport() {
  $('#title').textContent = 'Отчёт';
  const r = state.reportRange;
  if (!r) { goTo('#/stats'); return; }
  const token = renderToken;
  view.innerHTML = '<div class="empty">Готовлю отчёт…</div>';
  if (!state.orders) {
    state.orders = cacheGet('orders');
    try { state.orders = await withTimeout(db.listOrders()); cacheSet('orders', state.orders); } catch (e) { console.warn(e); }
  }
  await loadPrints();
  if (token !== renderToken) return;
  const data = buildReportData(r);
  const blob = await canvasToBlob(drawReport(data, { money: fmtMoney, m2: fmtM2 }));
  if (token !== renderToken) return;
  const fname = `Отчёт ${data.title.replace(/[^\wа-яё .–-]/gi, '')}.png`;
  const file = new File([blob], fname, { type: 'image/png' });
  const url = URL.createObjectURL(blob);
  const canShare = !!navigator.canShare?.({ files: [file] });
  view.innerHTML = `
    <div class="report-actions">
      ${canShare ? '<button class="btn primary big" id="rShare">📤 Поделиться</button>' : ''}
      <a class="btn big ${canShare ? '' : 'primary'}" id="rSave" href="${url}" download="${esc(fname)}">⬇️ Сохранить</a>
    </div>
    <p class="muted small">${data.sum.oN} ${plural(data.sum.oN, 'заказ', 'заказа', 'заказов')} · ${data.sum.pN} ${plural(data.sum.pN, 'полотно', 'полотна', 'полотен')} печати · итого ${fmtMoney(data.sum.total)}</p>
    <img class="report-img" src="${url}" alt="Отчёт">`;
  if (canShare) $('#rShare').onclick = () => navigator.share({ files: [file], title: data.title }).catch(() => {});
}

// ============================================================ итог недели (в воскресенье вечером, в пн и вт)
const DOW = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const DOW_FULL = ['понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота', 'воскресенье'];
function drawWeek() {
  const box = $('#weekBox'); if (!box || !state.orders) return;
  const start = M.summaryWeekStart();
  if (!start) { box.innerHTML = ''; return; }
  const w = M.computeWeek(state.orders, myId(), state.prints || [], start);
  if (localStorage.getItem('fm2_week_seen') === w.from || (!w.money && !w.layouts && !w.pN)) { box.innerHTML = ''; return; }
  const sig = JSON.stringify([w.money, w.layouts, w.pN, w.prevMoney]);
  if (box.dataset.sig === sig) return;
  box.dataset.sig = sig;
  const max = Math.max(...w.days.map((d) => d.money), 1);
  const delta = w.prevMoney > 0 ? Math.round((w.money - w.prevMoney) / w.prevMoney * 100) : null;
  const bi = w.days.indexOf(w.best);
  const parts = [];
  if (w.layouts) parts.push(`Монтаж ${fmtM2(w.oM2)} м² · ${w.layouts} ${plural(w.layouts, 'макет', 'макета', 'макетов')}`);
  if (w.pN) parts.push(`Печать ${fmtM2(w.pM2)} м²`);
  box.innerHTML = `
    <section class="card week-sum">
      <div class="ws-head"><span>Итог недели · ${shortDate(w.from)} – ${shortDate(w.to)}</span><button type="button" class="ws-x" id="wsX" aria-label="Скрыть">✕</button></div>
      <div class="ws-sum">${fmtMoney(w.money)}</div>
      ${delta == null ? '<div class="ws-delta">первая неделя для сравнения</div>'
        : `<div class="ws-delta ${delta >= 0 ? 'up' : 'down'}">${delta >= 0 ? '▲' : '▼'} ${Math.abs(delta)}% к прошлой неделе <small>(${fmtMoney(w.prevMoney)})</small></div>`}
      <div class="ws-bars">${w.days.map((d, i) => `<div class="ws-day ${d.off ? 'off' : ''} ${i === bi && d.money ? 'best' : ''}"><i style="--h:${Math.max(d.money ? 6 : 2, Math.round(d.money / max * 100))}%"></i><span>${DOW[i]}</span></div>`).join('')}</div>
      ${parts.length ? `<div class="ws-meta">${parts.join(' · ')}</div>` : ''}
      ${w.best.money ? `<div class="ws-meta">Лучший день — ${DOW_FULL[bi]}, ${fmtMoney(w.best.money)}</div>` : ''}
      <button type="button" class="btn small" id="wsReport">📄 Отчёт за неделю</button>
    </section>`;
  $('#wsX').onclick = () => {
    localStorage.setItem('fm2_week_seen', w.from);
    const s = $('.week-sum', box); s.classList.add('out');
    setTimeout(() => { box.innerHTML = ''; }, 260);
  };
  $('#wsReport').onclick = () => { state.reportRange = { from: w.from, to: w.to, label: `${shortDate(w.from)} – ${shortDate(w.to)}` }; location.hash = '#/report'; };
}

// ============================================================ печать (скрин таблицы Excel)
const printMoney = (p) => (p.price != null ? Number(p.area) * Number(p.price) : null);
const dimStr = (x) => (x == null || x === '' ? '' : String(x).replace('.', ','));
const dimNum = (v) => { const n = Number(String(v ?? '').replace(/\s/g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 && n <= 30 ? Math.round(n * 1000) / 1000 : null; };
const printKey = (p) => [p.order_no ?? p.orderNo ?? '', Number(p.width).toFixed(3), Number(p.height).toFixed(3), p.work_date ?? p.date].join('|');

/** Загрузить печать (тихо: если сервер недоступен — остаётся кэш). */
async function loadPrints() {
  if (!state.prints) state.prints = cacheGet('prints');
  try { const ps = await withTimeout(db.listPrints(), 10000); state.prints = ps; cacheSet('prints', ps); } catch (e) { console.warn('Печать:', e.message); }
  return state.prints;
}

function pickSheet() { const i = $('#sheetInput'); i.value = ''; i.click(); }
function onSheet(file) {
  const sh = state.sheet = { file, url: URL.createObjectURL(file), progress: { text: 'Готовлю…', p: 0 } };
  sh.promise = recognizeSheet(file, (text, p) => {
    sh.progress = { text, p };
    if (state.sheet !== sh) return;
    const b = $('#ocrBar'), t = $('#ocrText');
    if (b) b.style.width = Math.round(p * 100) + '%';
    if (t) t.textContent = text;
  }).then((rows) => { sh.rows = rows; }).catch((e) => { console.error(e); sh.error = e.message || String(e); sh.rows = []; });
  if (location.hash === '#/print-review') route(); else location.hash = '#/print-review';
}

function printRowHTML(r, i) {
  return `<div class="card prow ${r.on ? '' : 'off'}" data-i="${i}">
    <div class="prow-top">
      <label class="pcheck"><input type="checkbox" name="on" ${r.on ? 'checked' : ''}><span class="box"></span></label>
      <input name="orderNo" class="pno" inputmode="numeric" value="${esc(r.orderNo || '')}" placeholder="№">
      <input name="client" class="pclient" value="${esc(r.client || '')}" placeholder="Клиент">
    </div>
    <div class="prow-dims">
      <input name="width" inputmode="decimal" value="${dimStr(r.width)}" placeholder="шир.">
      <span>×</span>
      <input name="height" inputmode="decimal" value="${dimStr(r.height)}" placeholder="выс.">
      <span>м</span>
      <b class="parea"></b>
    </div>
    <div class="prow-bottom">
      <input name="texture" class="ptex" value="${esc(r.texture || '')}" placeholder="Фактура">
      <input name="date" type="date" value="${esc(r.date || today())}">
    </div>
    <div class="prow-tags">${r.dup ? '<span class="badge">уже добавлено</span>' : ''}${!r.sure && r.ok ? '<span class="badge hand">проверьте размеры</span>' : ''}${r.note ? `<span class="badge light">${esc(r.note)}</span>` : ''}</div>
  </div>`;
}

async function viewPrintReview() {
  $('#title').textContent = 'Печать';
  const sh = state.sheet;
  if (!sh) { goTo('#/prints'); return; }
  const token = renderToken;
  if (!sh.rows) {
    view.innerHTML = `
      <div class="card review-wait">
        <img class="preview" src="${sh.url}" alt="">
        <div class="progress"><div id="ocrBar" style="width:${Math.round((sh.progress?.p || 0) * 100)}%"></div></div>
        <div id="ocrText" class="muted">${esc(sh.progress?.text || 'Распознаю…')}</div>
      </div>
      <button class="btn" id="cancelS">Отмена</button>`;
    $('#cancelS').onclick = () => { state.sheet = null; history.back(); };
    await sh.promise;
    if (token !== renderToken) return;
  }
  const existing = (await loadPrints()) || [];
  if (token !== renderToken) return;
  // уже добавленные строки (одинаковые строки в таблице бывают — считаем по количеству)
  const have = new Map();
  for (const p of existing) have.set(printKey(p), (have.get(printKey(p)) || 0) + 1);
  if (!sh.view) sh.view = sh.rows.map((r) => { const k = printKey(r); const n = have.get(k) || 0; if (n) have.set(k, n - 1); return { ...r, dup: n > 0, on: !n && r.ok }; });
  const rows = sh.view;
  const price = state.settings?.price_print != null ? Number(state.settings.price_print) : null;
  view.innerHTML = `
    <div class="card">
      <img class="preview tap" src="${sh.url}" alt="" id="sheetImg">
      ${sh.error ? `<p class="note warn">Не удалось распознать: ${esc(sh.error)}. Добавьте строки вручную.</p>` : ''}
      <p class="muted small">${rows.length ? `Найдено строк: <b>${rows.length}</b>. Сверьте размеры с таблицей; снимите галочку, если строку добавлять не нужно.` : 'Строки не найдены. Сделайте скрин крупнее или добавьте строки вручную.'}</p>
      ${price == null ? '<p class="note warn">Цена печати за м² не задана (Настройки → Цены) — будут считаться только м².</p>' : ''}
    </div>
    <div id="prows">${rows.map(printRowHTML).join('')}</div>
    <button type="button" class="btn small" id="addRow">＋ Добавить строку</button>
    <div class="card totals" id="ptot"></div>
    <div class="btns">
      <button class="btn primary big" id="savePrints">💾 Сохранить</button>
      <button class="btn ghost" id="cancelS">Отмена</button>
    </div>`;
  const read = (card) => {
    const r = rows[Number(card.dataset.i)];
    const f = (n) => $(`[name=${n}]`, card);
    Object.assign(r, {
      on: f('on').checked, orderNo: f('orderNo').value.trim() || null, client: f('client').value.trim() || null,
      texture: f('texture').value.trim() || null, width: dimNum(f('width').value), height: dimNum(f('height').value), date: f('date').value || today(),
    });
    r.area = r.width && r.height ? printArea(r.width, r.height) : 0;
    card.classList.toggle('off', !r.on);
    $('.parea', card).textContent = fmtM2(r.area) + ' м²';
    f('width').classList.toggle('bad', !r.width); f('height').classList.toggle('bad', !r.height);
    return r;
  };
  const totals = () => {
    $$('.prow').forEach(read);
    const sel = rows.filter((r) => r.on && r.area);
    const area = sumAreas(sel.map((r) => r.area));
    $('#ptot').innerHTML = `<div class="trow total"><span>${sel.length} ${plural(sel.length, 'полотно', 'полотна', 'полотен')}</span><b>${fmtM2(area)} м²</b><i>${price != null ? fmtMoney(area * price) : ''}</i></div>`;
    $('#savePrints').textContent = sel.length ? `💾 Сохранить ${sel.length} ${plural(sel.length, 'строку', 'строки', 'строк')}` : 'Нечего сохранять';
    $('#savePrints').disabled = !sel.length;
  };
  $('#prows').addEventListener('input', totals);
  $('#prows').addEventListener('change', totals);
  $('#sheetImg').onclick = () => showImage(sh.url);
  $('#addRow').onclick = () => {
    const last = rows[rows.length - 1] || {};
    rows.push({ orderNo: last.orderNo || '', client: last.client || '', texture: last.texture || '', width: null, height: null, date: last.date || today(), on: true, ok: true, sure: true });
    $('#prows').insertAdjacentHTML('beforeend', printRowHTML(rows[rows.length - 1], rows.length - 1));
    $$('.prow').pop().querySelector('[name=width]').focus();
    totals();
  };
  $('#cancelS').onclick = () => { state.sheet = null; history.back(); };
  $('#savePrints').onclick = async (e) => {
    totals();
    const sel = rows.filter((r) => r.on && r.area);
    const bad = sel.filter((r) => !r.width || !r.height);
    if (bad.length) { toast('Проверьте размеры в отмеченных строках', 'error'); return; }
    const btn = e.target; btn.disabled = true; btn.textContent = 'Сохраняю…';
    try {
      const before = M.isMoneyTheme() && state.orders ? M.computeDashboard(state.orders, myId(), state.prints || []) : null;
      await withTimeout(db.addPrints(sel.map((r) => ({
        order_no: r.orderNo, client_name: r.client, texture: r.texture, width: r.width, height: r.height,
        work_date: r.date, note: r.note || null, price: price,
      }))), 20000);
      await loadPrints();
      URL.revokeObjectURL(sh.url); state.sheet = null;
      const area = sumAreas(sel.map((r) => r.area));
      const gain = price != null ? area * price : 0;
      goTo('#/prints');
      if (before && gain) {
        const after = M.computeDashboard(state.orders, myId(), state.prints || []);
        const lines = [`🖨 ${fmtM2(area)} м² печати`];
        let party = false;
        if (after.goal && before.month < after.goal && after.month >= after.goal) { lines.push('🎯 Цель месяца выполнена!'); party = true; }
        else if (after.goal && after.left > 0) lines.push(`до цели ${fmtMoney(after.left)}`);
        if (before.todayTarget > 0 && before.today < before.todayTarget && after.today >= before.todayTarget) { lines.push('✅ План на сегодня'); party = true; }
        setTimeout(() => { M.haptic(party ? [20, 60, 20] : 15); M.showGain(gain, lines, fmtMoney); if (party) setTimeout(M.confetti, 350); }, 480);
      } else toast(`Печать добавлена: ${fmtM2(area)} м²${gain ? ' · ' + fmtMoney(gain) : ''}`, 'ok');
    } catch (err) {
      console.error(err);
      toast('Не сохранилось: ' + (navigator.onLine ? err.message : 'нет интернета'), 'error');
      btn.disabled = false; totals();
    }
  };
  totals();
}

function viewPrints() {
  $('#title').textContent = 'Печать';
  view.innerHTML = `
    <div class="actions"><button class="btn primary huge" id="addSheet">🖨 Добавить скрин таблицы</button></div>
    <div id="plist"><div class="empty">Загрузка…</div></div>`;
  $('#addSheet').onclick = () => pickSheet();
  const draw = () => {
    const box = $('#plist'); if (!box) return;
    const ps = state.prints || [];
    if (!ps.length) { box.innerHTML = '<div class="empty">Печати пока нет.<br>Сделайте скрин таблицы в Excel и добавьте его сюда.</div>'; return; }
    const s = state.settings || {};
    const noPrice = ps.filter((p) => p.price == null);
    const month = today().slice(0, 7);
    const mp = ps.filter((p) => p.work_date.slice(0, 7) === month);
    const byDate = new Map();
    for (const p of ps) (byDate.get(p.work_date) || byDate.set(p.work_date, []).get(p.work_date)).push(p);
    box.innerHTML = `
      <div class="card totals">
        <div class="trow total"><span>За этот месяц</span><b>${fmtM2(sumAreas(mp.map((p) => p.area)))} м²</b><i>${mp.some((p) => p.price != null) ? fmtMoney(mp.reduce((a, p) => a + (printMoney(p) || 0), 0)) : ''}</i></div>
        ${noPrice.length && s.price_print != null ? `<button class="btn small" id="applyPrice">Применить цену ${fmtMoney(s.price_print)}/м² к строкам без цены (${noPrice.length})</button>` : ''}
      </div>
      ${[...byDate].map(([d, list]) => `
        <h3 class="section">${fmtDate(d)} <span class="muted small">· ${fmtM2(sumAreas(list.map((p) => p.area)))} м²${list.some((p) => p.price != null) ? ' · ' + fmtMoney(list.reduce((a, p) => a + (printMoney(p) || 0), 0)) : ''}</span></h3>
        ${list.map((p) => `<div class="card print-card" data-id="${p.id}">
          <div class="row"><div class="ono">№ ${esc(p.order_no || '—')}</div><div class="area">${fmtM2(p.area)} м²</div></div>
          <div class="row sub"><div>${esc([p.client_name, p.texture].filter(Boolean).join(' · ') || '—')}</div><div>${dimStr(p.width)} × ${dimStr(p.height)} м</div></div>
          ${p.note || p.price != null ? `<div class="badges">${p.note ? `<span class="badge light">${esc(p.note)}</span>` : ''}${p.price != null ? `<span class="badge money">${fmtMoney(printMoney(p))}</span>` : ''}</div>` : ''}
        </div>`).join('')}`).join('')}`;
    $$('.print-card', box).forEach((c) => c.onclick = () => { location.hash = '#/print/' + c.dataset.id; });
    if ($('#applyPrice')) $('#applyPrice').onclick = async (e) => {
      e.target.disabled = true;
      try { for (const p of noPrice) await withTimeout(db.updatePrint(p.id, { price: s.price_print })); await loadPrints(); draw(); toast('Цена применена', 'ok'); }
      catch (err) { toast('Не сохранилось: ' + err.message, 'error'); e.target.disabled = false; }
    };
  };
  if (state.prints) draw();
  loadPrints().then(draw);
}

function viewEditPrint(id) {
  $('#title').textContent = 'Строка печати';
  const p = (state.prints || []).find((x) => x.id === id);
  if (!p) { loadPrints().then(() => { if ((state.prints || []).some((x) => x.id === id)) route(); else view.innerHTML = '<div class="empty">Строка не найдена</div>'; }); view.innerHTML = '<div class="empty">Загрузка…</div>'; return; }
  view.innerHTML = `<form class="card" id="pf">
    <div class="grid2"><label>№ заказа<input name="no" inputmode="numeric" value="${esc(p.order_no || '')}"></label><label>Дата<input name="date" type="date" value="${esc(p.work_date)}"></label></div>
    <label>Клиент<input name="client" value="${esc(p.client_name || '')}"></label>
    <label>Фактура<input name="texture" value="${esc(p.texture || '')}"></label>
    <div class="grid2"><label>Ширина, м<input name="w" inputmode="decimal" value="${dimStr(p.width)}"></label><label>Высота, м<input name="h" inputmode="decimal" value="${dimStr(p.height)}"></label></div>
    <label>Примечание<input name="note" value="${esc(p.note || '')}"></label>
    <div class="area-box"><span>Площадь:</span><b id="pa">${fmtM2(p.area)} м²</b></div>
    <div class="btns"><button class="btn primary big" type="submit">💾 Сохранить</button>
    <button class="btn danger" type="button" id="delP">🗑 Удалить строку</button></div></form>`;
  const f = $('#pf');
  f.oninput = () => { const w = dimNum(f.w.value), h = dimNum(f.h.value); $('#pa').textContent = fmtM2(w && h ? printArea(w, h) : 0) + ' м²'; };
  f.onsubmit = async (e) => {
    e.preventDefault();
    const w = dimNum(f.w.value), h = dimNum(f.h.value);
    if (!w || !h) { toast('Размеры — в метрах, например 2,9', 'error'); return; }
    try {
      await withTimeout(db.updatePrint(p.id, { order_no: f.no.value.trim() || null, client_name: f.client.value.trim() || null, texture: f.texture.value.trim() || null, width: w, height: h, work_date: f.date.value || p.work_date, note: f.note.value.trim() || null }));
      await loadPrints(); toast('Сохранено', 'ok'); history.back();
    } catch (err) { toast('Не сохранилось: ' + err.message, 'error'); }
  };
  $('#delP').onclick = async () => {
    if (!confirm(`Удалить строку № ${p.order_no || '—'} (${fmtM2(p.area)} м²)?`)) return;
    try { await withTimeout(db.deletePrint(p.id)); await loadPrints(); toast('Удалено', 'ok'); history.back(); }
    catch (err) { toast('Не удалось удалить: ' + err.message, 'error'); }
  };
}

// ============================================================ экран: настройки
function viewSettings() {
  $('#title').textContent = 'Настройки';
  const s = state.settings || {};
  const me = state.profiles.find((p) => p.id === myId());
  view.innerHTML = `
    <form class="card" id="prices">
      <h3>Цены за 1 м² (тенге)</h3>
      <p class="muted small">Общие для обоих. Можно оставить пустыми — тогда считаются только м².</p>
      <label>🎨 Фреска<input name="pf" inputmode="decimal" value="${s.price_fresco ?? ''}" placeholder="не задана"></label>
      <label>✋ Ручная работа<input name="ph" inputmode="decimal" value="${s.price_handmade ?? ''}" placeholder="не задана"></label>
      <label>🖨 Печать<input name="pp" inputmode="decimal" value="${s.price_print ?? ''}" placeholder="не задана"></label>
      <label class="switch on" id="repriceSw">
        <input type="checkbox" name="reprice" checked>
        <span class="slider"></span><span>Пересчитать и все прошлые заказы и печать</span>
      </label>
      <p class="muted small" id="repriceHint">Изменённая цена встанет во все ваши и общие заказы (и в вашу печать) — суммы и статистика пересчитаются. Если выключить — новая цена только для новых заказов.</p>
      <button class="btn primary big" type="submit">Сохранить цены</button>
    </form>
    <form class="card" id="nameForm">
      <h3>Моё имя в статистике</h3>
      <label>Имя<input name="n" value="${esc(me?.display_name || '')}"></label>
      <button class="btn" type="submit">Сохранить имя</button>
    </form>
    <div class="card">
      <h3>Оформление</h3>
      <div class="themes">
        ${[['base', 'Базовое'], ['studio', 'Студия'], ['night', 'Ночь'], ['pop', 'Поп'], ['neon', 'Неон'], ['comic', 'Комикс'], ['soft', 'Мягкая'], ['money', 'Заработок']].map(([k, t]) => `
          <button type="button" class="theme-opt ${(document.documentElement.dataset.theme || 'base') === k ? 'on' : ''}" data-theme="${k}">
            <div class="sw ${k}"><i></i><i></i><i></i></div>${t}</button>`).join('')}
      </div>
      <p class="muted small">Выбор сохраняется на этом телефоне. «Базовое» — исходный вид.</p>
    </div>
    ${M.isMoneyTheme() ? `<form class="card" id="motForm">
      <h3>Мотивация</h3>
      <label>Цель на месяц, ₸<input name="g" inputmode="numeric" value="${M.getGoal() ? M.getGoal().toLocaleString('ru-RU') : ''}" placeholder="например 1 500 000"></label>
      <label>Общие заказы в моём заработке</label>
      <div class="seg" id="shareSeg">
        <button type="button" data-v="0.5" class="${M.getShare() === 0.5 ? 'on' : ''}">Пополам</button>
        <button type="button" data-v="1" class="${M.getShare() === 1 ? 'on' : ''}">Целиком</button>
      </div>
      <label>Выходные</label>
      <div class="days" id="daysOff">
        ${[[1, 'Пн'], [2, 'Вт'], [3, 'Ср'], [4, 'Чт'], [5, 'Пт'], [6, 'Сб'], [0, 'Вс']].map(([n, t]) => `<button type="button" data-d="${n}" class="${M.getDaysOff().includes(n) ? 'on' : ''}">${t}</button>`).join('')}
      </div>
      <p class="muted small">План на день считается только по рабочим дням. Цель, доля и выходные хранятся на этом телефоне — у каждого свои.</p>
      <button class="btn primary big" type="submit">Сохранить</button>
    </form>` : ''}
    <div class="card">
      <h3>Хранение фото</h3>
      <p class="muted small">Полные фото макетов хранятся 2 месяца, потом удаляются автоматически, чтобы не закончилось бесплатное место. Миниатюры, размеры, м² и статистика остаются навсегда.</p>
    </div>
    <div class="card">
      <h3>Распознавание без интернета</h3>
      <p class="muted small">Загрузит распознаватель и языковые данные в память телефона (~10 МБ), чтобы фото распознавались офлайн.</p>
      <button class="btn" id="warm">⬇️ Подготовить</button>
    </div>
    <div class="card">
      <p class="muted">Вы вошли как <b>${esc(state.user.email)}</b>${db.demo ? ' (демо-режим)' : ''}</p>
      <button class="btn danger" id="logout">Выйти</button>
    </div>
    <div class="card">
      <h3>Обновление</h3>
      <p class="muted small">Версия ${window.APP_VERSION}. Обычно обновляется само. Если новая версия не появилась — нажмите кнопку.</p>
      <button class="btn" id="forceUpd">🔄 Обновить приложение</button>
    </div>`;
  $$('.theme-opt').forEach((b) => b.onclick = () => {
    const was = M.isMoneyTheme();
    localStorage.setItem('fm2_theme', b.dataset.theme);
    window.applyTheme(b.dataset.theme);
    if (was !== M.isMoneyTheme()) { const y = scrollY; viewSettings(); scrollTo(0, y); return; }
    $$('.theme-opt').forEach((x) => x.classList.toggle('on', x === b));
  });
  if ($('#motForm')) {
    $$('#shareSeg button').forEach((b) => b.onclick = () => { $$('#shareSeg button').forEach((x) => x.classList.toggle('on', x === b)); M.haptic(8); });
    $$('#daysOff button').forEach((b) => b.onclick = () => { b.classList.toggle('on'); M.haptic(8); });
    $('#motForm').onsubmit = (e) => {
      e.preventDefault();
      M.setGoal(Number(String(e.target.g.value).replace(/\D/g, '')) || 0);
      M.setShare(Number($('#shareSeg .on').dataset.v));
      M.setDaysOff($$('#daysOff .on').map((b) => Number(b.dataset.d)));
      toast('Сохранено', 'ok');
    };
  }
  $('#prices').onsubmit = async (e) => {
    e.preventDefault();
    const pf = priceNum(e.target.pf.value), ph = priceNum(e.target.ph.value), pp = priceNum(e.target.pp.value);
    if ((e.target.pf.value.trim() && pf == null) || (e.target.ph.value.trim() && ph == null) || (e.target.pp.value.trim() && pp == null)) { toast('Цена должна быть числом', 'error'); return; }
    const old = state.settings || {};
    const same = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
    const btn = e.target.querySelector('[type=submit]'); btn.disabled = true; btn.textContent = 'Сохраняю…';
    try {
      await withTimeout(db.saveSettings({ price_fresco: pf, price_handmade: ph, price_print: pp }));
      state.settings = { ...state.settings, price_fresco: pf, price_handmade: ph, price_print: pp }; cacheSet('settings', state.settings);
      let msg = 'Цены сохранены';
      if (e.target.reprice.checked) {
        // новая цена — во все прошлые заказы (только изменённые цены, чтобы не трогать остальное)
        const patch = {};
        if (!same(pf, old.price_fresco)) patch.price_fresco = pf;
        if (!same(ph, old.price_handmade)) patch.price_handmade = ph;
        if (Object.keys(patch).length) await withTimeout(db.repriceOrders(patch), 30000);
        if (!same(pp, old.price_print)) await withTimeout(db.repricePrints(pp), 30000);
        if (Object.keys(patch).length || !same(pp, old.price_print)) {
          // старые суммы в кэше больше не верны
          Object.keys(localStorage).filter((k) => /^fm2_c_(order_|stats_)/.test(k)).forEach((k) => localStorage.removeItem(k));
          try { const list = await withTimeout(db.listOrders()); state.orders = list; cacheSet('orders', list); } catch { /* обновится при открытии */ }
          state.prints = null; await loadPrints();
          msg = 'Цены сохранены и пересчитаны во всех заказах';
        }
      }
      toast(msg, 'ok');
    } catch (err) { toast('Не сохранилось: ' + err.message, 'error'); }
    btn.disabled = false; btn.textContent = 'Сохранить цены';
  };
  $('#nameForm').onsubmit = async (e) => {
    e.preventDefault();
    const n = e.target.n.value.trim(); if (!n) return;
    try { await withTimeout(db.setMyName(n)); await refreshMeta(); toast('Имя сохранено', 'ok'); } catch (err) { toast(err.message, 'error'); }
  };
  $('#warm').onclick = async (e) => {
    const b = e.target; b.disabled = true; b.textContent = 'Загружаю…';
    try { await getWorker(); b.textContent = '✓ Готово — распознавание работает офлайн'; } catch (err) { b.disabled = false; b.textContent = '⬇️ Подготовить'; toast(err.message, 'error'); }
  };
  $('#forceUpd').onclick = (e) => { e.target.disabled = true; e.target.textContent = 'Обновляю…'; window.forceUpdate(); };
  $('#logout').onclick = async () => {
    if (!confirm('Выйти из аккаунта?')) return;
    await db.signOut(); state.user = null;
    clearCache();
    location.hash = '#/'; route();
  };
}

// ============================================================ просмотр фото
function showImage(src) {
  if (!src) { toast('Фото недоступно (нет интернета?)', 'error'); return; }
  const m = $('#modal'); $('#modalImg').src = src; m.hidden = false;
}

// ============================================================ тема «Заработок»: жесты и шапка
function resetSwipe() { view.style.transition = 'none'; view.style.transform = ''; view.style.opacity = ''; }
function initGestures() {
  const top = $('#top');
  const onScroll = () => top.classList.toggle('scrolled', scrollY > 8);
  addEventListener('scroll', onScroll, { passive: true });
  // свайп от левого края — назад (в установленном приложении на iPhone своего жеста нет)
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  let sx = 0, sy = 0, dx = 0, active = false, startHash = '';
  addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    active = M.isMoneyTheme() && standalone && t.clientX < 24 && $('#top .back').style.visibility !== 'hidden';
    sx = t.clientX; sy = t.clientY; dx = 0; startHash = location.hash;
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (!active) return;
    const t = e.touches[0];
    dx = Math.max(0, t.clientX - sx);
    if (Math.abs(t.clientY - sy) > dx && dx < 20) { active = false; resetSwipe(); return; }
    view.style.transition = 'none';
    view.style.transform = `translateX(${dx}px)`;
    view.style.opacity = String(1 - Math.min(dx / innerWidth, 1) * 0.4);
  }, { passive: true });
  addEventListener('touchend', () => {
    if (!active) return;
    active = false;
    view.style.transition = 'transform .25s cubic-bezier(.2,.8,.2,1), opacity .25s';
    if (dx > innerWidth * 0.3) {
      view.style.transform = `translateX(${innerWidth}px)`; view.style.opacity = '0';
      document.documentElement.dataset.swiped = '1'; // экран уже уехал — без второй анимации
      setTimeout(() => {
        // если телефон уже сам вернул назад своим жестом — второй раз не возвращаемся
        if (location.hash !== startHash) { delete document.documentElement.dataset.swiped; resetSwipe(); return; }
        history.back(); // экран вернётся на место, когда новый уже нарисован (в route) — без мелькания
      }, 200);
    } else { view.style.transform = ''; view.style.opacity = ''; }
  });
  addEventListener('touchcancel', () => { if (active) { active = false; resetSwipe(); } });
}

// ============================================================ старт
async function start() {
  $('#camInput').onchange = (e) => onFiles(e.target.files);
  $('#galInput').onchange = (e) => onFiles(e.target.files);
  $('#sheetInput').onchange = (e) => { if (e.target.files[0]) onSheet(e.target.files[0]); };
  $('#modal').onclick = () => { $('#modal').hidden = true; $('#modalImg').src = ''; };
  window.addEventListener('hashchange', route);
  initGestures();
  window.addEventListener('online', () => setOffline(false));
  window.addEventListener('offline', () => setOffline(true));
  setOffline(!navigator.onLine);
  db.onAuthChange((u) => { if (!u && state.user) { state.user = null; route(); } });
  state.user = await db.currentUser();
  if (state.user && localStorage.getItem('fm2_cache_user') !== state.user.id) { clearCache(); localStorage.setItem('fm2_cache_user', state.user.id); }
  state.profiles = cacheGet('profiles') || [];
  state.settings = cacheGet('settings') || {};
  route(); // сразу показываем то, что есть в кэше
  if (state.user) refreshMeta().then(cleanupOldPhotos);
  if (!isConfigured) console.info('Демо-режим: заполните js/config.js, чтобы подключить Supabase');
}
start();
