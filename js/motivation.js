// Тема «Заработок»: подсчёт денег, цель на месяц, план на день, серия, рекорды, прогноз,
// а также анимации (отсчёт чисел, кольца, конфетти). Работает только на данных из списка заказов.

export const isMoneyTheme = () => document.documentElement.dataset.theme === 'money';

// ---------- личные настройки (хранятся на этом телефоне)
export function getGoal() { const n = Number(localStorage.getItem('fm2_goal')); return Number.isFinite(n) && n > 0 ? n : null; }
export function setGoal(n) { if (n > 0) localStorage.setItem('fm2_goal', String(Math.round(n))); else localStorage.removeItem('fm2_goal'); }
/** Доля в общих заказах: 0.5 — пополам, 1 — целиком. */
export function getShare() { return localStorage.getItem('fm2_share') === '1' ? 1 : 0.5; }
export function setShare(v) { localStorage.setItem('fm2_share', v === 1 ? '1' : '0.5'); }

/** Какая часть заказа — моя: свой — 1, общий — доля, личный заказ друга — 0. */
export function myFactor(o, myId, share = getShare()) {
  if (o.is_shared) return share;
  return o.owner_id === myId ? 1 : 0;
}

/** Деньги за один макет (без учёта доли). null — у заказа нет цены. */
export function layoutMoney(o, l) {
  const p = l.is_handmade ? o.price_handmade : o.price_fresco;
  return p != null ? Number(l.area) * Number(p) : null;
}

function iso(d) { const z = new Date(d.getTime() - d.getTimezoneOffset() * 60000); return z.toISOString().slice(0, 10); }

/** Все показатели для главного экрана. День работы — дата заказа (как в «Статистике»). */
export function computeDashboard(orders, myId, prints = [], now = new Date()) {
  const share = getShare();
  const goal = getGoal();
  const todayS = iso(now);
  const monthKey = todayS.slice(0, 7);
  const byDay = new Map();   // дата → ₸ (моя часть)
  const byMonth = new Map(); // ГГГГ-ММ → ₸
  const daysWithWork = new Set();
  let layoutsN = 0, layoutsMoney = 0, areaSum = 0, priced = false;
  for (const o of orders || []) {
    const f = myFactor(o, myId, share);
    if (!f) continue;
    const d = o.work_date;
    for (const l of o.layouts || []) {
      daysWithWork.add(d);
      const m = layoutMoney(o, l);
      if (m == null) continue;
      priced = true;
      const mine = m * f;
      byDay.set(d, (byDay.get(d) || 0) + mine);
      byMonth.set(d.slice(0, 7), (byMonth.get(d.slice(0, 7)) || 0) + mine);
      layoutsN++; layoutsMoney += mine; areaSum += Number(l.area) * f;
    }
  }
  // печать — только своя (её видит только тот, кто печатал)
  let monthPrint = 0;
  for (const p of prints || []) {
    if (p.owner_id && p.owner_id !== myId) continue;
    daysWithWork.add(p.work_date);
    if (p.price == null) continue;
    priced = true;
    const m = Number(p.area) * Number(p.price);
    byDay.set(p.work_date, (byDay.get(p.work_date) || 0) + m);
    byMonth.set(p.work_date.slice(0, 7), (byMonth.get(p.work_date.slice(0, 7)) || 0) + m);
    if (p.work_date.slice(0, 7) === monthKey) monthPrint += m;
  }
  const month = byMonth.get(monthKey) || 0;
  const today = byDay.get(todayS) || 0;
  const dim = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const dom = now.getDate();
  // рабочие дни месяца: всего, прошло (включая сегодня), осталось (включая сегодня)
  const off = getDaysOff();
  let workTotal = 0, workPassed = 0, workLeft = 0;
  for (let i = 1; i <= dim; i++) {
    if (!isWorkday(new Date(now.getFullYear(), now.getMonth(), i), off)) continue;
    workTotal++; if (i <= dom) workPassed++; if (i >= dom) workLeft++;
  }
  const dayOff = !isWorkday(now, off);
  // план на сегодня: сколько нужно в рабочий день до конца месяца, считая от вчерашнего итога
  const beforeToday = month - today;
  const todayTarget = goal && !dayOff ? Math.max(0, (goal - beforeToday) / Math.max(1, workLeft)) : (goal ? 0 : null);
  const daysLeft = workLeft;
  const left = goal ? Math.max(0, goal - month) : null;
  const avgLayout = layoutsN ? layoutsMoney / layoutsN : null;
  const pricePerM2 = areaSum ? layoutsMoney / areaSum : null;
  // прогноз в текущем темпе — по рабочим дням (сегодняшний ещё идёт, поэтому считаем его, только если что-то уже сделано)
  const passed = Math.max(1, workPassed - (dayOff || today > 0 ? 0 : 1));
  const forecast = month > 0 ? month / passed * workTotal : 0;
  const todayLeft = todayTarget ? Math.max(0, todayTarget - today) : 0;
  const todayLayouts = todayLeft && avgLayout ? Math.ceil(todayLeft / avgLayout) : 0;
  const todayM2 = todayLeft && pricePerM2 ? todayLeft / pricePerM2 : 0;
  // серия: дни подряд с макетами, до сегодня (или до вчера, если сегодня ещё пусто)
  let streak = 0;
  const cur = new Date(now);
  if (!daysWithWork.has(todayS)) cur.setDate(cur.getDate() - 1);
  while (daysWithWork.has(iso(cur))) { streak++; cur.setDate(cur.getDate() - 1); }
  // рекорды
  let bestDay = { date: null, money: 0 }, bestMonth = { key: null, money: 0 };
  for (const [k, v] of byDay) if (v > bestDay.money) bestDay = { date: k, money: v };
  for (const [k, v] of byMonth) if (v > bestMonth.money) bestMonth = { key: k, money: v };
  return {
    goal, share, priced, month, today, todayTarget, left, daysLeft, dim, dom,
    avgLayout, pricePerM2, forecast, streak, todayHasWork: daysWithWork.has(todayS),
    dayOff, workLeft, todayLeft, todayLayouts, todayM2, monthPrint,
    bestDay, bestMonth, monthKey, todayS,
  };
}

// ---------- кольца прогресса (как «Активность» на часах)
export function ringsSVG(outer, inner) {
  const ring = (r, w, p, cls) => {
    const c = 2 * Math.PI * r;
    const v = Math.max(0, Math.min(p, 1));
    return `<circle class="ring-bg ${cls}" cx="60" cy="60" r="${r}" stroke-width="${w}" fill="none"/>
      <circle class="ring-fg ${cls}" cx="60" cy="60" r="${r}" stroke-width="${w}" fill="none" stroke-linecap="round"
        stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${c.toFixed(1)}" data-off="${(c * (1 - v)).toFixed(1)}" transform="rotate(-90 60 60)"/>`;
  };
  return `<svg class="rings" viewBox="0 0 120 120" aria-hidden="true">${ring(50, 14, outer, 'r-month')}${ring(32, 14, inner, 'r-day')}</svg>`;
}
/** Запустить заполнение колец (после вставки в DOM). */
export function animateRings(root) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.querySelectorAll('.ring-fg').forEach((c) => { c.style.strokeDashoffset = c.dataset.off; });
  }));
}

// ---------- отсчёт чисел
const shown = new Map(); // ключ → последнее показанное значение, чтобы анимировать только разницу
export function countUp(el, to, fmt, key, ms = 900) {
  if (!el) return;
  const from = shown.has(key) ? shown.get(key) : 0;
  shown.set(key, to);
  if (from === to || matchMedia('(prefers-reduced-motion: reduce)').matches) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms);
    const e = 1 - Math.pow(1 - k, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- лёгкая вибрация (работает только на Android; iPhone в браузере её не даёт)
export function haptic(ms = 12) { try { navigator.vibrate?.(ms); } catch { /* нет */ } }

// ---------- конфетти
export function confetti() {
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const c = document.createElement('canvas');
  c.className = 'confetti';
  const dpr = Math.min(2, devicePixelRatio || 1);
  c.width = innerWidth * dpr; c.height = innerHeight * dpr;
  document.body.append(c);
  const ctx = c.getContext('2d'); ctx.scale(dpr, dpr);
  const colors = ['#34c759', '#30d158', '#ffd60a', '#0a84ff', '#ff9f0a', '#bf5af2'];
  const parts = Array.from({ length: 140 }, () => ({
    x: innerWidth / 2 + (Math.random() - .5) * 80, y: innerHeight * .35,
    vx: (Math.random() - .5) * 14, vy: -Math.random() * 14 - 4,
    w: 6 + Math.random() * 6, h: 8 + Math.random() * 8, r: Math.random() * 6, vr: (Math.random() - .5) * .4,
    col: colors[(Math.random() * colors.length) | 0],
  }));
  const t0 = performance.now();
  const tick = (t) => {
    const k = (t - t0) / 2200;
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    for (const p of parts) {
      p.vy += .45; p.vx *= .99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      ctx.save(); ctx.globalAlpha = Math.max(0, 1 - k); ctx.translate(p.x, p.y); ctx.rotate(p.r);
      ctx.fillStyle = p.col; ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)) + 2); ctx.restore();
    }
    if (k < 1) requestAnimationFrame(tick); else c.remove();
  };
  requestAnimationFrame(tick);
}

// ---------- «+12 600 ₸» после сохранения: плашка сверху, как уведомление на iPhone
let gainEl = null;
export function showGain(money, lines = [], fmtMoney) {
  if (gainEl) gainEl.remove();
  const el = gainEl = document.createElement('div');
  el.className = 'gain';
  el.innerHTML = `<div class="gain-ic">₸</div><div class="gain-txt"><div class="gain-sum">+${fmtMoney(0)}</div>${lines.length ? `<div class="gain-line">${lines.join(' · ')}</div>` : ''}</div>`;
  document.body.append(el);
  const sum = el.querySelector('.gain-sum');
  // число набегает, пока плашка выезжает
  const t0 = performance.now(), ms = 700;
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    sum.textContent = '+' + fmtMoney(money * e);
    if (k < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  const close = () => { if (!el.isConnected || el.classList.contains('out')) return; el.classList.add('out'); setTimeout(() => el.remove(), 350); };
  el.onclick = close;
  setTimeout(close, lines.length ? 3200 : 2400);
}

// ---------- рабочие дни (выходные — на этом телефоне; по умолчанию понедельник и вторник)
export function getDaysOff() {
  const v = localStorage.getItem('fm2_off');
  if (v == null) return [1, 2];
  return v ? v.split(',').map(Number) : [];
}
export function setDaysOff(arr) { localStorage.setItem('fm2_off', arr.join(',')); }
export const isWorkday = (d, off = getDaysOff()) => !off.includes(d.getDay());

// ---------- итог недели (пн–вс): деньги по дням, монтаж, печать, сравнение с прошлой неделей
function weekMoney(orders, myId, prints, from, to, share) {
  const days = new Map();
  let oM2 = 0, layouts = 0, pM2 = 0, pN = 0, money = 0;
  for (const o of orders || []) {
    const f = myFactor(o, myId, share);
    if (!f || o.work_date < from || o.work_date > to) continue;
    for (const l of o.layouts || []) {
      layouts++; oM2 += Number(l.area) || 0;
      const m = layoutMoney(o, l);
      if (m == null) continue;
      money += m * f; days.set(o.work_date, (days.get(o.work_date) || 0) + m * f);
    }
  }
  for (const p of prints || []) {
    if ((p.owner_id && p.owner_id !== myId) || p.work_date < from || p.work_date > to) continue;
    pN++; pM2 += Number(p.area) || 0;
    if (p.price == null) continue;
    const m = Number(p.area) * Number(p.price);
    money += m; days.set(p.work_date, (days.get(p.work_date) || 0) + m);
  }
  return { days, oM2, layouts, pM2, pN, money };
}
/** start — понедельник недели (Date). */
export function computeWeek(orders, myId, prints, start) {
  const share = getShare();
  const d0 = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  const end = new Date(d0); end.setDate(d0.getDate() + 6);
  const prevS = new Date(d0); prevS.setDate(d0.getDate() - 7);
  const prevE = new Date(d0); prevE.setDate(d0.getDate() - 1);
  const cur = weekMoney(orders, myId, prints, iso(d0), iso(end), share);
  const prev = weekMoney(orders, myId, prints, iso(prevS), iso(prevE), share);
  const off = getDaysOff();
  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(d0); d.setDate(d0.getDate() + i);
    days.push({ date: iso(d), money: cur.days.get(iso(d)) || 0, off: !isWorkday(d, off) });
  }
  const best = days.reduce((b, x) => (x.money > b.money ? x : b), { money: 0 });
  return { from: iso(d0), to: iso(end), ...cur, days, best, prevMoney: prev.money };
}
/** Какую неделю показывать в «Итоге недели»: в воскресенье с 17:00 — текущую, в пн и вт — прошлую. Иначе null. */
export function summaryWeekStart(now = new Date()) {
  const dow = (now.getDay() + 6) % 7; // пн = 0
  const mon = new Date(now.getFullYear(), now.getMonth(), now.getDate() - dow);
  if (dow === 6 && now.getHours() >= 17) return mon;
  if (dow <= 1) { mon.setDate(mon.getDate() - 7); return mon; }
  return null;
}
