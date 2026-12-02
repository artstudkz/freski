// Отчёт за период картинкой (PNG): заказы (монтаж) + печать + итоги. Рисуется на canvas прямо в телефоне.

const W = 1080, PAD = 56, S = 1.5; // ширина в «точках», масштаб для чёткости
const FONT = '-apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, Arial, sans-serif';
const C = { ink: '#111', muted: '#8a8a8e', line: '#e5e5ea', green: '#1f9d48', soft: '#f2f2f7', head: '#3a3a3c' };

function fit(ctx, text, max) {
  text = String(text ?? '');
  if (ctx.measureText(text).width <= max) return text;
  while (text.length > 1 && ctx.measureText(text + '…').width > max) text = text.slice(0, -1);
  return text + '…';
}

/**
 * data = { title, subtitle, orders: [{date, no, client, m2, money, shared}], prints: [{date, no, client, size, m2, money}],
 *          sum: { oN, oM2, oMoney, pN, pM2, pMoney, total }, footer }
 * fmt = { money(x), m2(x) }
 */
export function drawReport(data, fmt) {
  const RH = 54;
  const hasO = data.orders.length > 0, hasP = data.prints.length > 0;
  let H = 480 + (data.sum.oN ? 40 : 0) + (data.sum.pN ? 40 : 0);
  if (hasO) H += 120 + data.orders.length * RH;
  if (hasP) H += 120 + data.prints.length * RH;
  if (!hasO && !hasP) H += 80;
  H += 90;
  const c = document.createElement('canvas');
  c.width = W * S; c.height = H * S;
  const ctx = c.getContext('2d');
  ctx.scale(S, S);
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
  ctx.textBaseline = 'alphabetic';
  const text = (t, x, y, size, color = C.ink, weight = 400, align = 'left') => {
    ctx.font = `${weight} ${size}px ${FONT}`; ctx.fillStyle = color; ctx.textAlign = align; ctx.fillText(t, x, y);
  };

  // шапка
  let y = 92;
  text('ОТЧЁТ', PAD, y, 26, C.muted, 600);
  y += 66; text(data.title, PAD, y, 60, C.ink, 800);
  if (data.subtitle) { y += 46; text(data.subtitle, PAD, y, 30, C.muted, 500); }

  // итог
  y += 40;
  const lines = [];
  if (data.sum.oN) lines.push(['Монтаж', `${data.sum.oN} зак.`, data.sum.oM2, data.sum.oMoney]);
  if (data.sum.pN) lines.push(['Печать', `${data.sum.pN} пол.`, data.sum.pM2, data.sum.pMoney]);
  const boxH = 170 + lines.length * 40;
  ctx.fillStyle = C.soft; roundRect(ctx, PAD, y, W - PAD * 2, boxH, 28); ctx.fill();
  text('Итого заработано', PAD + 36, y + 58, 28, C.muted, 600);
  text(fmt.money(data.sum.total), PAD + 36, y + 136, 72, C.green, 800);
  const line = (label, n, m2, money, yy) => {
    text(label, PAD + 36, yy, 28, C.head, 600);
    text(`${n} · ${fmt.m2(m2)} м²`, PAD + 230, yy, 28, C.head, 400);
    text(fmt.money(money), W - PAD - 36, yy, 28, C.ink, 700, 'right');
  };
  lines.forEach((l, i) => line(...l, y + 190 + i * 40));
  y += boxH + 30;

  const R = W - PAD; // правый край
  const section = (title, cols, rows, draw) => {
    y += 70; text(title, PAD, y, 36, C.ink, 800);
    y += 44;
    cols.forEach(([t, x, align]) => text(t, x, y, 22, C.muted, 600, align));
    y += 14; ctx.fillStyle = C.line; ctx.fillRect(PAD, y, W - PAD * 2, 2);
    rows.forEach((r, i) => {
      const base = y + RH * (i + 1) - 18;
      if (i % 2 === 1) { ctx.fillStyle = '#fafafa'; ctx.fillRect(PAD, y + RH * i + 2, W - PAD * 2, RH); }
      draw(r, base);
    });
    y += RH * rows.length + 10;
  };
  const cell = (t, x, yy, max, align = 'left', weight = 400, color = C.ink) => {
    ctx.font = `${weight} 27px ${FONT}`;
    text(fit(ctx, t, max), x, yy, 27, color, weight, align);
  };

  if (hasO) section('Монтаж', [['Дата', PAD], ['№', PAD + 110], ['Клиент', PAD + 250], ['м²', R - 230, 'right'], ['₸', R, 'right']], data.orders, (r, b) => {
    cell(r.date, PAD, b, 100, 'left', 400, C.head);
    cell(r.no, PAD + 110, b, 130, 'left', 700);
    cell((r.shared ? '🤝 ' : '') + (r.client || '—'), PAD + 250, b, R - 230 - 150 - (PAD + 250));
    cell(fmt.m2(r.m2), R - 230, b, 140, 'right');
    cell(r.money == null ? '—' : fmt.money(r.money), R, b, 210, 'right', 700);
  });
  if (hasP) section('Печать', [['Дата', PAD], ['№', PAD + 110], ['Клиент', PAD + 250], ['Размер', R - 380, 'right'], ['м²', R - 230, 'right'], ['₸', R, 'right']], data.prints, (r, b) => {
    cell(r.date, PAD, b, 100, 'left', 400, C.head);
    cell(r.no || '—', PAD + 110, b, 130, 'left', 700);
    cell(r.client || '—', PAD + 250, b, R - 380 - 170 - (PAD + 250));
    cell(r.size, R - 380, b, 160, 'right', 400, C.head);
    cell(fmt.m2(r.m2), R - 230, b, 140, 'right');
    cell(r.money == null ? '—' : fmt.money(r.money), R, b, 210, 'right', 700);
  });
  if (!hasO && !hasP) { y += 70; text('За этот период ничего нет', PAD, y, 30, C.muted, 500); }

  // подвал
  text(data.footer || '', PAD, H - 44, 22, C.muted, 500);
  if (data.shareNote) text(data.shareNote, R, H - 44, 22, C.muted, 500, 'right');
  return c;
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}

export const canvasToBlob = (c) => new Promise((res) => c.toBlob(res, 'image/png'));
