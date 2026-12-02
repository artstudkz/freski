// Разбор результатов OCR макета. Чистые функции — без DOM, их можно тестировать в Node.

// Латинские буквы, похожие на кириллицу (OCR часто их путает)
const LAT2CYR = { a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', n: 'п', o: 'о', p: 'р', t: 'т', u: 'и', x: 'х', y: 'у', r: 'г' };

/** Текст → нижний регистр, латинские двойники → кириллица (для поиска ключевых слов). */
export function normKey(s) {
  return (s || '').toLowerCase().replace(/[a-z]/g, (ch) => LAT2CYR[ch] || ch).replace(/ё/g, 'е');
}

// Символы, которые OCR выдаёт вместо цифр
const DIGIT_FIX = { 'о': '0', 'o': '0', 'О': '0', 'O': '0', 'D': '0', 'Q': '0', 'з': '3', 'З': '3', 'l': '1', 'I': '1', '|': '1', 'i': '1', '!': '1', 'S': '5', 's': '5', 'б': '6', 'Б': '6', 'B': '8', 'В': '8', 'g': '9', 'Z': '2', 'z': '2', 'T': '7' };

/** Пытается превратить «слово» OCR в число (3–4 цифры). Возвращает число или null. */
export function toNumber(word) {
  if (!word) return null;
  let w = word.replace(/^[^\dоoОOзЗlI|]+/, '').replace(/[.,:;'"`)\]}-]+$/, '');
  if (!w) return null;
  // число не должно быть почти полностью из «букв-двойников»
  const realDigits = (w.match(/\d/g) || []).length;
  if (realDigits < Math.ceil(w.length / 2)) return null;
  w = w.split('').map((ch) => DIGIT_FIX[ch] ?? ch).join('');
  if (!/^\d{3,4}$/.test(w)) return null;
  const n = parseInt(w, 10);
  return n;
}

/** «мм», «MM», «мм.», «um», «MW» и т.п. */
export function isMM(word) {
  if (!word) return false;
  const w = normKey(word).replace(/[^а-яa-z]/g, '');
  return /^(мм|м|ни|ми|им|мн|нм|пм|мп|ммм|шм|мш|w|мw|wм|mw)$/.test(w) || /^мм/.test(w);
}

/** Слово вида «800мм» / «2040мм.» */
function splitGlued(word) {
  const m = word.match(/^([\dоoОOзЗlI|]{3,4})\s*([мmMМнНHи]{1,3}\.?)$/);
  if (!m) return null;
  return toNumber(m[1]);
}

/**
 * Ищет размерные подписи «NNNN мм» в строках OCR.
 * lines: [{ text, bbox:{x0,y0,x1,y1}, words:[{text,bbox}] }]
 * Возвращает [{ value, bbox, withMM, lineIndex }]
 */
export function findDims(lines, { allowBare = false, min = 100, max = 9999 } = {}) {
  const out = [];
  lines.forEach((line, li) => {
    const words = line.words || [];
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const t = (w.text || '').trim();
      let val = splitGlued(t);
      let withMM = val != null;
      let bbox = w.bbox;
      if (val == null) {
        val = toNumber(t);
        if (val == null) continue;
        const next = words[i + 1];
        if (next && isMM(next.text)) {
          withMM = true;
          bbox = { x0: w.bbox.x0, y0: Math.min(w.bbox.y0, next.bbox.y0), x1: next.bbox.x1, y1: Math.max(w.bbox.y1, next.bbox.y1) };
          i++;
        }
      }
      if (val < min || val > max) continue;
      if (!withMM && !allowBare) continue;
      out.push({ value: val, bbox, withMM, lineIndex: li, conf: w.confidence ?? 0 });
    }
  });
  return out;
}

const cy = (b) => (b.y0 + b.y1) / 2;
const hh = (b) => b.y1 - b.y0;

/**
 * Ширины полотен: подписи «NNNN мм» верхнего ряда (горизонтальный проход).
 * Возвращает { widths:number[], rowBox } или null.
 */
export function pickWidths(lines) {
  const dims = findDims(lines, { min: 100, max: 9000 });
  if (!dims.length) return null;
  // группируем по вертикали (один ряд подписей)
  const sorted = [...dims].sort((a, b) => cy(a.bbox) - cy(b.bbox));
  const rows = [];
  for (const d of sorted) {
    const row = rows.find((r) => Math.abs(cy(r[0].bbox) - cy(d.bbox)) < Math.max(hh(r[0].bbox), hh(d.bbox)) * 0.9);
    if (row) row.push(d); else rows.push([d]);
  }
  // самый верхний ряд, где больше всего подписей (обычно один ряд)
  rows.sort((a, b) => b.length - a.length || cy(a[0].bbox) - cy(b[0].bbox));
  let row = rows[0];
  const rowBox = {
    x0: Math.min(...row.map((d) => d.bbox.x0)), x1: Math.max(...row.map((d) => d.bbox.x1)),
    y0: Math.min(...row.map((d) => d.bbox.y0)), y1: Math.max(...row.map((d) => d.bbox.y1)),
  };
  // голые числа в том же ряду (если OCR потерял «мм» у одной из подписей)
  const bare = findDims(lines, { allowBare: true, min: 100, max: 9000 }).filter((d) => !d.withMM
    && Math.abs(cy(d.bbox) - cy(rowBox)) < hh(rowBox) * 0.6
    && !row.some((r) => overlapX(r.bbox, d.bbox)));
  row = [...row, ...bare].sort((a, b) => a.bbox.x0 - b.bbox.x0);
  // убрать дубли, если OCR прочитал одну подпись дважды
  const uniq = [];
  for (const d of row) if (!uniq.some((u) => overlapX(u.bbox, d.bbox))) uniq.push(d);
  rowBox.x0 = Math.min(...uniq.map((d) => d.bbox.x0));
  rowBox.x1 = Math.max(...uniq.map((d) => d.bbox.x1));
  return { widths: uniq.map((d) => d.value), rowBox, items: uniq };
}

function overlapX(a, b) {
  return Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) > 0;
}

/** Высота из повёрнутого прохода. exclude — числа, которые точно не высота (№ заказа). */
export function pickHeight(lines, exclude = []) {
  let dims = findDims(lines, { min: 300, max: 6000 });
  if (!dims.length) dims = findDims(lines, { allowBare: true, min: 500, max: 6000 }).filter((d) => !exclude.includes(d.value));
  if (!dims.length) return null;
  // самая крупная надпись — это подпись размера
  dims.sort((a, b) => (b.withMM - a.withMM) || hh(b.bbox) - hh(a.bbox));
  return dims[0].value;
}

const KEY_RE = /^(имя|партнер|партнёр|№|н[оa]?мер|зака[зэ3]|город|фактура|дизайнер|менеджер|тел)/;

function lineKey(text) {
  const k = normKey(text).replace(/^[^а-яa-z№0-9]+/, '');
  return k;
}

function valueAfterColon(text) {
  const i = text.search(/[:;]/);
  let v = i >= 0 ? text.slice(i + 1) : text.replace(/^\S+\s*/, '');
  return cleanValue(v);
}

function cleanValue(v) {
  return (v || '').replace(/[|_«»"“”{}\[\]<>~^*=]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^[-–—.,:;\s]+|[-–—.,:;\s]+$/g, '');
}

function fixLookalikes(s) {
  // Если слово в основном кириллическое — заменить латинские двойники кириллицей
  return s.split(/(\s+)/).map((w) => {
    const cyr = (w.match(/[а-яёА-ЯЁ]/g) || []).length;
    const lat = (w.match(/[a-zA-Z]/g) || []).length;
    if (cyr && lat && cyr >= lat) {
      const MAP = { a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у', k: 'к', A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х' };
      return w.replace(/[a-zA-Z]/g, (ch) => MAP[ch] || ch);
    }
    return w;
  }).join('');
}

/** Текстовые поля справа: № заказа, имя, город, фактура, помещение. */
export function parseInfo(lines) {
  const res = { orderNo: null, clientName: null, city: null, texture: null, room: null };
  const L = lines
    .map((l) => ({ ...l, text: fixLookalikes((l.text || '').replace(/\s+/g, ' ').trim()) }))
    .filter((l) => l.text && l.bbox)
    .sort((a, b) => a.bbox.y0 - b.bbox.y0);
  let tex = null, mgr = null;
  for (const l of L) {
    const k = lineKey(l.text);
    if (res.orderNo == null) {
      const m = normKey(l.text).match(/зака[зэ3]а?\s*[:;.,]?\s*([\dоoзl|i]{3,7})/);
      if (m) {
        const digits = m[1].split('').map((ch) => DIGIT_FIX[ch] ?? ch).join('');
        if (/^\d{3,7}$/.test(digits)) res.orderNo = digits;
      }
    }
    if (!res.clientName && /^имя\s*[:;.]/.test(k)) res.clientName = valueAfterColon(l.text) || null;
    if (!res.city && /^город\s*[:;.]?/.test(k)) res.city = fixWord(valueAfterColon(l.text)) || null;
    if (!tex && /^фактура/.test(k)) { tex = l; res.texture = valueAfterColon(l.text); }
    if (/^менеджер/.test(k)) mgr = l;
  }

  // «осмысленные» строки (не мусор с картинки), отсортированные сверху вниз
  const textLines = L.filter((l) => {
    const letters = (l.text.match(/[а-яёa-z]/gi) || []).length;
    return letters >= 2 && letters / l.text.replace(/\s/g, '').length > 0.6;
  });
  const below = (base, maxGapK) => {
    const out = []; let prev = base;
    for (const l of textLines) {
      if (l === base || l.bbox.y0 <= base.bbox.y0 + hh(base.bbox) * 0.5) continue;
      if (!sameColumn(base, l)) continue;
      if (l.bbox.y0 - prev.bbox.y1 > hh(base.bbox) * maxGapK) break;
      out.push(l); prev = l;
    }
    return out;
  };

  // продолжение фактуры на следующих строках (например «Поталь / ручной работы»)
  if (tex) {
    const parts = res.texture ? [res.texture] : [];
    for (const l of below(tex, 1.6).slice(0, 3)) {
      if (KEY_RE.test(lineKey(l.text)) || /[:;]/.test(l.text)) break;
      const v = cleanValue(l.text);
      if (!/^[а-яёa-z\s-]+$/i.test(v) || !/[а-яё]{4,}/i.test(v)) break;
      const ratio = hh(l.bbox) / hh(tex.bbox);
      if (ratio < 0.5 || ratio > 1.6) break;
      parts.push(v);
    }
    res.texture = parts.map(fixWord).join(' ').replace(/\s+/g, ' ').trim() || null;
  }

  // помещение — короткая строка после «Менеджер: …»
  if (mgr) {
    for (const l of below(mgr, 4).slice(0, 2)) {
      const v = cleanValue(l.text);
      if (/^[А-ЯЁ][а-яё]+(?:[\s-][а-яёА-ЯЁ]+){0,3}$/.test(v) && v.length <= 30) { res.room = fixWord(v); break; }
    }
  }
  return res;
}

// Словарь частых слов: исправляем ошибки OCR в 1 букву (Жаккарл → Жаккард)
const DICT = ['Жаккард', 'Лофт', 'Барельеф', 'Поталь', 'Поталью', 'Ручная', 'ручная', 'ручной', 'работы', 'отделка', 'полотна',
  'Шелк', 'Песок', 'Штукатурка', 'Венеция', 'Холст', 'Гладкая', 'Астана', 'Алматы', 'Шымкент', 'Актау', 'Атырау', 'Караганда',
  'Актобе', 'Павлодар', 'Костанай', 'Кокшетау', 'Тараз', 'Туркестан', 'Уральск', 'Семей', 'Зал', 'Коридор', 'Спальня', 'Детская',
  'Кухня', 'Гостиная', 'Прихожая', 'Кабинет', 'Столовая', 'Ванная'];
function lev(a, b) {
  const m = a.length, n = b.length; const d = Array.from({ length: m + 1 }, (_, i) => [i]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}
export function fixWord(text) {
  if (!text) return text;
  return text.split(' ').map((w) => {
    if (w.length < 4) return w;
    const lw = w.toLowerCase();
    let best = null;
    for (const dw of DICT) {
      const dist = lev(lw, dw.toLowerCase());
      if (dist === 0) return w;
      if (dist === 1 && Math.abs(dw.length - w.length) <= 1 && !best) best = w[0] === w[0].toUpperCase() ? dw[0].toUpperCase() + dw.slice(1) : dw.toLowerCase();
    }
    return best || w;
  }).join(' ');
}

/** Объединяет результаты нескольких проходов: берём первое найденное значение. */
export function mergeInfo(...list) {
  const out = { orderNo: null, clientName: null, city: null, texture: null, room: null };
  for (const k of Object.keys(out)) for (const r of list) if (r && r[k]) { out[k] = r[k]; break; }
  // фактура: предпочитаем более полную (многострочную) версию
  for (const r of list) if (r && r.texture && out.texture && r.texture.length > out.texture.length && r.texture.startsWith(out.texture)) out.texture = r.texture;
  return out;
}

function sameColumn(a, b) {
  const tol = Math.max(hh(a.bbox), hh(b.bbox)) * 3;
  return Math.abs(a.bbox.x0 - b.bbox.x0) < tol;
}

/** Ручная работа, если в фактуре есть «ручн». */
export function detectHandmade(texture) {
  return /ручн/.test(normKey(texture || ''));
}

/** Площадь макета в м², округлённая до 2 знаков. */
export function calcArea(widths, height) {
  const sum = (widths || []).reduce((s, w) => s + (Number(w) || 0), 0);
  const h = Number(height) || 0;
  if (!sum || !h) return 0;
  return Math.round((sum * h) / 10000) / 100;
}

/** Сумма площадей с округлением до 2 знаков (без накопления ошибок float). */
export function sumAreas(list) {
  return Math.round(list.reduce((s, a) => s + Math.round((Number(a) || 0) * 100), 0)) / 100;
}
