// Распознавание макета в браузере: предобработка фото + Tesseract.js (rus+eng), два прохода.
import { pickWidths, pickHeight, parseInfo, mergeInfo, detectHandmade, calcArea, findDims, parseSheetRows, normalizeSheetRows } from './parse.js';

let workerPromise = null;
let progressCb = null;

function abs(p) { return new URL(p, document.baseURI).href; }

export function getWorker() {
  if (!workerPromise) {
    workerPromise = window.Tesseract.createWorker('rus+eng', 1, {
      workerPath: abs('vendor/tesseract/worker.min.js'),
      corePath: abs('vendor/tesseract/core'),
      langPath: abs('vendor/tesseract/lang'),
      gzip: true,
      logger: (m) => progressCb && progressCb(m),
    }).catch((e) => { workerPromise = null; throw e; });
  }
  return workerPromise;
}

/** Загружает файл/Blob в ImageBitmap или <img> (с учётом EXIF-поворота). */
export async function loadImage(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); } catch (_) { /* ниже запасной путь */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}

/**
 * Улучшение фото: масштаб, ч/б, сглаживание муара (размытие), растяжка контраста.
 * Возвращает canvas с серым изображением.
 */
export function preprocess(img, { target = 2400 } = {}) {
  const w0 = img.width || img.naturalWidth, h0 = img.height || img.naturalHeight;
  const scale = Math.min(3, Math.max(0.5, target / Math.max(w0, h0)));
  const W = Math.round(w0 * scale), H = Math.round(h0 * scale);
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H); // прозрачный PNG → белый фон
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, W, H);
  const id = ctx.getImageData(0, 0, W, H);
  const d = id.data;
  const n = W * H;
  let g = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
  // сглаживание муара: размытие радиусом ~ 1/1000 размера (для фото с монитора)
  const r = Math.max(1, Math.round(Math.max(W, H) / 1400));
  g = boxBlur(g, W, H, r);
  // растяжка контраста по перцентилям 1% / 99%
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) hist[g[i] | 0]++;
  const lo = percentile(hist, n, 0.01), hi = percentile(hist, n, 0.99);
  const k = 255 / Math.max(1, hi - lo);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    let v = (g[i] - lo) * k;
    v = v < 0 ? 0 : v > 255 ? 255 : v;
    d[p] = d[p + 1] = d[p + 2] = v; d[p + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return c;
}

/** Адаптивная бинаризация (запасной вариант для бликов/неравномерного света). */
export function adaptiveBinarize(src) {
  const W = src.width, H = src.height;
  const ctx = src.getContext('2d', { willReadFrequently: true });
  const id = ctx.getImageData(0, 0, W, H); const d = id.data;
  const integ = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) {
    let row = 0;
    for (let x = 0; x < W; x++) {
      row += d[(y * W + x) * 4];
      integ[(y + 1) * (W + 1) + x + 1] = integ[y * (W + 1) + x + 1] + row;
    }
  }
  const s = Math.max(15, Math.round(Math.max(W, H) / 40));
  const out = makeCanvas(W, H); const octx = out.getContext('2d');
  const od = octx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - s), y1 = Math.min(H, y + s + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - s), x1 = Math.min(W, x + s + 1);
      const sum = integ[y1 * (W + 1) + x1] - integ[y0 * (W + 1) + x1] - integ[y1 * (W + 1) + x0] + integ[y0 * (W + 1) + x0];
      const mean = sum / ((x1 - x0) * (y1 - y0));
      const p = (y * W + x) * 4;
      const v = d[p] < mean * 0.85 ? 0 : 255;
      od.data[p] = od.data[p + 1] = od.data[p + 2] = v; od.data[p + 3] = 255;
    }
  }
  octx.putImageData(od, 0, 0);
  return out;
}

function percentile(hist, n, q) {
  const target = n * q; let acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i; }
  return 255;
}

function boxBlur(src, W, H, r) {
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  const win = 2 * r + 1;
  for (let y = 0; y < H; y++) {
    let acc = 0; const o = y * W;
    for (let x = -r; x <= r; x++) acc += src[o + Math.min(W - 1, Math.max(0, x))];
    for (let x = 0; x < W; x++) {
      tmp[o + x] = acc / win;
      acc += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
    }
  }
  for (let x = 0; x < W; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(H - 1, Math.max(0, y)) * W + x];
    for (let y = 0; y < H; y++) {
      out[y * W + x] = acc / win;
      acc += tmp[Math.min(H - 1, y + r + 1) * W + x] - tmp[Math.max(0, y - r) * W + x];
    }
  }
  return out;
}

/** Вырезать область и повернуть на 90° по часовой (вертикальный текст «снизу вверх» становится горизонтальным). */
export function cropRotateCW(src, box) {
  const x0 = Math.max(0, Math.round(box?.x0 ?? 0)), y0 = Math.max(0, Math.round(box?.y0 ?? 0));
  const x1 = Math.min(src.width, Math.round(box?.x1 ?? src.width)), y1 = Math.min(src.height, Math.round(box?.y1 ?? src.height));
  const w = x1 - x0, h = y1 - y0;
  const c = makeCanvas(h, w);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.translate(h, 0); ctx.rotate(Math.PI / 2);
  ctx.drawImage(src, x0, y0, w, h, 0, 0, w, h);
  return c;
}
export function rotateCCW(src) {
  const c = makeCanvas(src.height, src.width);
  const ctx = c.getContext('2d');
  ctx.translate(0, src.width); ctx.rotate(-Math.PI / 2);
  ctx.drawImage(src, 0, 0);
  return c;
}

function flattenLines(data) {
  const lines = [];
  for (const b of data.blocks || []) for (const p of b.paragraphs || []) for (const l of p.lines || []) {
    lines.push({
      text: l.text, bbox: l.bbox, confidence: l.confidence,
      words: (l.words || []).map((w) => ({ text: w.text, bbox: w.bbox, confidence: w.confidence })),
    });
  }
  return lines;
}

async function ocr(canvas, psm) {
  const worker = await getWorker();
  await worker.setParameters({ tessedit_pageseg_mode: String(psm), preserve_interword_spaces: '1', user_defined_dpi: '300' });
  const { data } = await worker.recognize(canvas, {}, { blocks: true, text: true });
  return flattenLines(data);
}

/**
 * Главная функция: распознать макет.
 * onStep(text, fraction) — прогресс для интерфейса.
 */
export async function recognizeLayout(file, onStep = () => {}, { debug = false } = {}) {
  const t0 = performance.now();
  onStep('Загрузка распознавателя…', 0.02);
  progressCb = (m) => {
    if (m.status === 'loading language traineddata') onStep('Загрузка языковых данных…', 0.05 + 0.1 * (m.progress || 0));
  };
  await getWorker();
  onStep('Улучшение фото…', 0.15);
  const img = await loadImage(file);
  const pre = preprocess(img);
  if (img.close) img.close();

  // Проход 1: горизонтальный текст (ширины + поля справа)
  onStep('Распознаю текст…', 0.2);
  progressCb = (m) => { if (m.status === 'recognizing text') onStep('Распознаю текст…', 0.2 + 0.4 * m.progress); };
  let lines1 = await ocr(pre, 11);
  let w = pickWidths(lines1);
  let info = parseInfo(lines1);
  let usedBinary = false;

  // если ширины не нашлись — пробуем бинаризацию (блики, неравномерный свет)
  let bin = null;
  if (!w) {
    onStep('Повторная попытка (усиленный контраст)…', 0.45);
    bin = adaptiveBinarize(pre);
    const lb = await ocr(bin, 11);
    const wb = pickWidths(lb);
    if (wb) { w = wb; usedBinary = true; }
    info = mergeInfo(info, parseInfo(lb));
    lines1 = lines1.concat(lb);
  }

  // Отдельный проход по колонке с текстом справа (чище, чем разреженный поиск по всему фото)
  if (w) {
    onStep('Читаю данные заказа…', 0.5);
    const box = { x0: w.rowBox.x1 + 4, x1: pre.width, y0: Math.max(0, w.rowBox.y0 - (w.rowBox.y1 - w.rowBox.y0)), y1: pre.height };
    if (pre.width - box.x0 > 100) {
      const crop = cropCanvas(pre, box);
      const li = await ocr(crop, 4);
      info = mergeInfo(parseInfo(li), info);
      if (!info.orderNo || !info.texture || !info.city) {
        const lib = await ocr(adaptiveBinarize(crop), 4);
        info = mergeInfo(info, parseInfo(lib));
        if (debug) lines1 = lines1.concat(lib);
      }
      if (debug) lines1 = lines1.concat([{ text: '---- crop ----' }], li);
    }
  }

  // Проход 2: поворот на 90° — вертикальная подпись высоты слева
  onStep('Распознаю высоту (поворот 90°)…', 0.62);
  progressCb = (m) => { if (m.status === 'recognizing text') onStep('Распознаю высоту (поворот 90°)…', 0.62 + 0.3 * m.progress); };
  const src = usedBinary ? bin : pre;
  const exclude = info.orderNo ? [parseInt(info.orderNo, 10)] : [];
  let height = null; let lines2 = [];
  if (w) {
    // область слева от первой подписи ширины и ниже ряда подписей
    const lh = w.rowBox.y1 - w.rowBox.y0;
    const first = w.items[0].bbox;
    const box = { x0: 0, x1: first.x0 + lh * 0.6, y0: w.rowBox.y0, y1: src.height };
    if (box.x1 - box.x0 > lh) {
      lines2 = await ocr(cropRotateCW(src, box), 11);
      height = pickHeight(lines2, exclude);
    }
  }
  if (height == null) {
    const l2 = await ocr(cropRotateCW(src, null), 11);
    lines2 = lines2.concat(l2);
    height = pickHeight(l2, exclude);
  }
  if (height == null) {
    // на всякий случай — текст повёрнут в другую сторону
    const l3 = await ocr(rotateCCW(src), 11);
    lines2 = lines2.concat(l3);
    height = pickHeight(l3, exclude);
  }
  onStep('Готово', 1);
  progressCb = null;

  const widths = w ? w.widths : [];
  const handmade = detectHandmade(info.texture);
  const result = {
    orderNo: info.orderNo, clientName: info.clientName, city: info.city,
    texture: info.texture, room: info.room,
    widths, height, handmade,
    area: calcArea(widths, height),
    ms: Math.round(performance.now() - t0),
  };
  if (debug) result.debug = { lines1: lines1.map((l) => l.text), lines2: lines2.map((l) => l.text), dims2: findDims(lines2, { allowBare: true }).map((d) => d.value) };
  return result;
}

function cropCanvas(src, box) {
  const x0 = Math.max(0, Math.round(box.x0)), y0 = Math.max(0, Math.round(box.y0));
  const w = Math.min(src.width, Math.round(box.x1)) - x0, h = Math.min(src.height, Math.round(box.y1)) - y0;
  const c = makeCanvas(w, h);
  c.getContext('2d').drawImage(src, x0, y0, w, h, 0, 0, w, h);
  return c;
}

/**
 * Подготовка скрина таблицы: увеличение, текст — чёрным, фон ячеек и линии сетки — убрать.
 * Порог по локальной яркости (цветные заливки Excel не мешают), длинные линии стираются.
 */
export function cleanSheet(img, scale = null) {
  const w0 = img.width || img.naturalWidth, h0 = img.height || img.naturalHeight;
  const S = scale || Math.min(3, Math.max(1, 3300 / w0));
  const W = Math.round(w0 * S), H = Math.round(h0 * S);
  const c = makeCanvas(W, H);
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#fff'; x.fillRect(0, 0, W, H);
  x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
  x.drawImage(img, 0, 0, W, H);
  const id = x.getImageData(0, 0, W, H), d = id.data, n = W * H;
  const g = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) g[i] = Math.min(d[p], d[p + 1], d[p + 2]) * 0.5 + (0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]) * 0.5;
  const I = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) { let s = 0; for (let xx = 0; xx < W; xx++) { s += g[y * W + xx]; I[(y + 1) * (W + 1) + xx + 1] = I[y * (W + 1) + xx + 1] + s; } }
  const r = Math.round(12 * S), m = new Uint8Array(n);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
    for (let xx = 0; xx < W; xx++) {
      const x0 = Math.max(0, xx - r), x1 = Math.min(W, xx + r + 1);
      const mean = (I[y1 * (W + 1) + x1] - I[y0 * (W + 1) + x1] - I[y1 * (W + 1) + x0] + I[y0 * (W + 1) + x0]) / ((x1 - x0) * (y1 - y0));
      m[y * W + xx] = g[y * W + xx] < mean - 22 ? 1 : 0;
    }
  }
  // линии сетки: длинные горизонтальные и вертикальные отрезки
  const L = Math.round(25 * S);
  for (let y = 0; y < H; y++) { let run = 0; for (let xx = 0; xx <= W; xx++) { if (xx < W && m[y * W + xx]) run++; else { if (run > L) for (let k = xx - run; k < xx; k++) m[y * W + k] = 2; run = 0; } } }
  for (let xx = 0; xx < W; xx++) { let run = 0; for (let y = 0; y <= H; y++) { if (y < H && m[y * W + xx]) run++; else { if (run > L) for (let k = y - run; k < y; k++) m[k * W + xx] = 2; run = 0; } } }
  for (let i = 0, p = 0; i < n; i++, p += 4) { const v = m[i] === 1 ? 0 : 255; d[p] = d[p + 1] = d[p + 2] = v; d[p + 3] = 255; }
  x.putImageData(id, 0, 0);
  return c;
}

/**
 * Распознать скрин таблицы печати (Excel).
 * Несколько проходов в разных масштабах; для каждой строки берём надёжное прочтение
 * (ширина × высота совпала с площадью из таблицы).
 */
export async function recognizeSheet(file, onStep = () => {}) {
  onStep('Загружаю распознаватель…', 0.05);
  const worker = await getWorker();
  const img = await loadImage(file);
  const w0 = img.width || img.naturalWidth;
  const base = Math.min(3, Math.max(1, 3300 / w0));
  const scales = [base, base * 0.85, base * 1.15, base * 0.7];
  await worker.setParameters({ tessedit_pageseg_mode: '6', preserve_interword_spaces: '1', user_defined_dpi: '300' });
  let merged = [];
  for (let k = 0; k < scales.length; k++) {
    onStep(k ? 'Перепроверяю строки…' : 'Распознаю таблицу…', 0.15 + 0.8 * k / scales.length);
    const S = scales[k];
    const { data } = await worker.recognize(cleanSheet(img, S), {}, { blocks: true, text: true });
    const rows = parseSheetRows(flattenLines(data).flatMap((l) => l.words)).map((r) => ({ ...r, cy: r.cy / S }));
    // высота строки исходного скрина — по расстоянию между строками первого прохода
    const gaps = merged.length > 1 ? merged.slice(1).map((r, i) => r.cy - merged[i].cy).sort((x, y) => x - y) : rows.slice(1).map((r, i) => r.cy - rows[i].cy).sort((x, y) => x - y);
    const rowH = gaps.length ? gaps[gaps.length >> 1] : 22;
    for (const r of rows) {
      const m = merged.find((x) => Math.abs(x.cy - r.cy) < Math.max(8, rowH * 0.45));
      if (!m) merged.push(r);
      else if ((!m.sure && r.sure) || (!m.ok && r.ok)) Object.assign(m, r);
      else if (m.sure && r.sure) { if (!m.orderNo && r.orderNo) m.orderNo = r.orderNo; if (!m.note && r.note) m.note = r.note; }
    }
    merged.sort((a, b) => a.cy - b.cy);
    if (k >= 1 && merged.length && merged.every((r) => r.sure && r.orderNo)) break;
  }
  if (img.close) img.close();
  onStep('Готово', 1);
  return normalizeSheetRows(merged);
}
