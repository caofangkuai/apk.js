export class Paint {
  constructor() {
    this.color = 0xff000000;
    this.textSize = 14;
    this.antiAlias = true;
    this.strokeWidth = 1;
    this.style = 'fill';
    this.textAlign = 'left';
    this.typeface = 'sans-serif';
    this.fontStyle = 'normal';
    this.letterSpacing = 0;
    this.textScaleX = 1;
    this.textSkewX = 0;
    this.alpha = undefined;
    this.strokeJoin = null;
    this.strokeCap = null;
    this.colorFilter = null;
  }

  setColor(color) {
    this.color = normalizeColor(color);
  }

  getColor() {
    return this.color;
  }

  setTextSize(size) {
    this.textSize = Number(size) || 0;
  }

  getTextSize() {
    return this.textSize;
  }

  setAntiAlias(value) {
    this.antiAlias = !!value;
  }

  setAlpha(value) {
    this.alpha = Math.max(0, Math.min(255, Number(value) || 0)) / 255;
    return this.alpha;
  }

  getAlpha() {
    return Math.round((this.alpha ?? 1) * 255);
  }

  getStrokeWidth() {
    return this.strokeWidth;
  }

  setStrokeJoin(join) {
    this.strokeJoin = typeof join === 'number' ? ['miter', 'round', 'bevel'][join] || 'miter' : join;
  }

  setStrokeCap(cap) {
    this.strokeCap = typeof cap === 'number' ? ['butt', 'round', 'square'][cap] || 'butt' : cap;
  }

  setStrokeWidth(width) {
    this.strokeWidth = Number(width) || 0;
  }

  setColorFilter(filter) {
    this.colorFilter = filter || null;
  }

  getColorFilter() {
    return this.colorFilter;
  }

  setStyle(style) {
    this.style = typeof style === 'number' ? (style === 0 ? 'fill' : style === 1 ? 'stroke' : 'fillAndStroke') : style;
  }

  setTextAlign(align) {
    this.textAlign = typeof align === 'number' ? ['left', 'center', 'right'][align] || 'left' : align;
  }

  setTypeface(typeface) {
    this.typeface = typeface;
  }

  measureText(text) {
    const value = String(text ?? '');
    return measureTextWidth(value, this.textSize, this.typeface) * (Number(this.textScaleX) || 1);
  }

  getFontMetrics() {
    return {
      ascent: -this.textSize * 0.93,
      descent: this.textSize * 0.24,
      leading: 0,
      top: -this.textSize * 1.05,
      bottom: this.textSize * 0.27,
    };
  }

  getFontMetricsInt() {
    const m = this.getFontMetrics();
    return {
      ascent: Math.floor(m.ascent),
      descent: Math.ceil(m.descent),
      leading: Math.ceil(m.leading),
      top: Math.floor(m.top),
      bottom: Math.ceil(m.bottom),
    };
  }

  setShadowLayer(radius, dx, dy, color) {
    this.shadow = { radius, dx, dy, color };
  }

  clearShadowLayer() {
    this.shadow = null;
  }
}

export class Rect {
  constructor(left = 0, top = 0, right = 0, bottom = 0) {
    this.left = left;
    this.top = top;
    this.right = right;
    this.bottom = bottom;
  }

  width() {
    return this.right - this.left;
  }

  height() {
    return this.bottom - this.top;
  }

  isEmpty() {
    return this.left >= this.right || this.top >= this.bottom;
  }

  set(left, top, right, bottom) {
    this.left = left;
    this.top = top;
    this.right = right;
    this.bottom = bottom;
  }

  inset(dx, dy) {
    this.left += dx;
    this.top += dy;
    this.right -= dx;
    this.bottom -= dy;
  }

  offset(dx, dy) {
    this.left += dx;
    this.top += dy;
    this.right += dx;
    this.bottom += dy;
  }

  contains(x, y) {
    return x >= this.left && x < this.right && y >= this.top && y < this.bottom;
  }

  equals(other) {
    return !!other && this.left === other.left && this.top === other.top && this.right === other.right && this.bottom === other.bottom;
  }

  toString() {
    return `Rect(${this.left}, ${this.top}, ${this.right}, ${this.bottom})`;
  }
}

export class RectF extends Rect {}

export class Point {
  constructor(x = 0, y = 0) {
    this.x = x;
    this.y = y;
  }
}

export class Canvas {
  constructor(context, width, height, originX = 0, originY = 0) {
    this.context = context;
    this.width = width;
    this.height = height;
    this.originX = originX;
    this.originY = originY;
    this.stack = [];
  }

  save() {
    this.stack.push(this.context.getTransform ? null : null);
    this.context.save();
  }

  restore() {
    this.stack.pop();
    this.context.restore();
  }

  translate(dx, dy) {
    this.context.translate(dx, dy);
  }

  scale(sx, sy = sx) {
    this.context.scale(sx, sy);
  }

  rotate(degrees) {
    this.context.rotate((degrees * Math.PI) / 180);
  }

  clipRect(left, top, right, bottom) {
    this.context.beginPath();
    this.context.rect(this.originX + left, this.originY + top, right - left, bottom - top);
    this.context.clip();
  }

  drawColor(color) {
    this.context.save();
    this.context.fillStyle = cssColor(color);
    this.context.fillRect(0, 0, this.width, this.height);
    this.context.restore();
  }

  drawRect(left, top, right, bottom, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    const w = right - left;
    const h = bottom - top;
    if (paint?.style === 'stroke') {
      ctx.strokeRect(this.originX + left, this.originY + top, w, h);
    } else {
      ctx.fillRect(this.originX + left, this.originY + top, w, h);
      if (paint?.style === 'fillAndStroke') ctx.strokeRect(this.originX + left, this.originY + top, w, h);
    }
    ctx.restore();
  }

  drawRoundRect(left, top, right, bottom, radiusX, radiusY, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    roundedRectPath(ctx, this.originX + left, this.originY + top, right - left, bottom - top, radiusX, radiusY);
    if (paint?.style === 'stroke') ctx.stroke();
    else ctx.fill();
    ctx.restore();
  }

  drawCircle(cx, cy, radius, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    ctx.beginPath();
    ctx.arc(this.originX + cx, this.originY + cy, radius, 0, Math.PI * 2);
    if (paint?.style === 'stroke') ctx.stroke();
    else ctx.fill();
    ctx.restore();
  }

  drawOval(left, top, right, bottom, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    ctx.beginPath();
    const cx = this.originX + (left + right) / 2;
    const cy = this.originY + (top + bottom) / 2;
    const rx = Math.abs(right - left) / 2;
    const ry = Math.abs(bottom - top) / 2;
    if (typeof ctx.ellipse === 'function') ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    else ctx.arc(cx, cy, Math.max(rx, ry), 0, Math.PI * 2);
    if (paint?.style === 'stroke') ctx.stroke();
    else ctx.fill();
    ctx.restore();
  }

  drawArc(left, top, right, bottom, startAngle, sweepAngle, useCenter, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    const cx = this.originX + (left + right) / 2;
    const cy = this.originY + (top + bottom) / 2;
    const rx = Math.abs(right - left) / 2;
    const ry = Math.abs(bottom - top) / 2;
    const start = ((Number(startAngle) || 0) * Math.PI) / 180;
    const end = start + ((Number(sweepAngle) || 0) * Math.PI) / 180;
    ctx.beginPath();
    if (useCenter) ctx.moveTo(cx, cy);
    if (typeof ctx.ellipse === 'function') ctx.ellipse(cx, cy, rx, ry, 0, start, end, sweepAngle < 0);
    else ctx.arc(cx, cy, Math.max(rx, ry), start, end, sweepAngle < 0);
    if (useCenter) ctx.closePath();
    if (paint?.style === 'stroke') ctx.stroke();
    else ctx.fill();
    ctx.restore();
  }

  drawPoint(x, y, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    const strokeWidth = paint?.strokeWidth || 1;
    ctx.fillRect(this.originX + x - strokeWidth / 2, this.originY + y - strokeWidth / 2, strokeWidth, strokeWidth);
    ctx.restore();
  }

  saveLayer(bounds, paint) {
    this.context.save();
    if (paint?.alpha !== undefined) this.context.globalAlpha *= paint.alpha;
    return this.stack.length;
  }

  drawLine(x1, y1, x2, y2, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    ctx.beginPath();
    ctx.moveTo(this.originX + x1, this.originY + y1);
    ctx.lineTo(this.originX + x2, this.originY + y2);
    ctx.stroke();
    ctx.restore();
  }

  drawPath(commands, paint) {
    if (!commands || !commands.length) return;
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    ctx.beginPath();
    let cx = 0;
    let cy = 0;
    let startX = 0;
    let startY = 0;
    for (const cmd of commands) {
      switch (cmd.type) {
        case 'moveTo':
          cx = cmd.x;
          cy = cmd.y;
          startX = cx;
          startY = cy;
          ctx.moveTo(this.originX + cx, this.originY + cy);
          break;
        case 'lineTo':
          cx = cmd.x;
          cy = cmd.y;
          ctx.lineTo(this.originX + cx, this.originY + cy);
          break;
        case 'rMoveTo':
          cx += cmd.dx || 0;
          cy += cmd.dy || 0;
          startX = cx;
          startY = cy;
          ctx.moveTo(this.originX + cx, this.originY + cy);
          break;
        case 'rLineTo':
          cx += cmd.x;
          cy += cmd.y;
          ctx.lineTo(this.originX + cx, this.originY + cy);
          break;
        case 'quadTo':
          ctx.quadraticCurveTo(this.originX + cmd.x1, this.originY + cmd.y1, this.originX + cmd.x2, this.originY + cmd.y2);
          cx = cmd.x2;
          cy = cmd.y2;
          break;
        case 'rQuadTo':
          {
            const x1 = cx + (cmd.dx1 || 0);
            const y1 = cy + (cmd.dy1 || 0);
            cx += cmd.dx2 || 0;
            cy += cmd.dy2 || 0;
            ctx.quadraticCurveTo(this.originX + x1, this.originY + y1, this.originX + cx, this.originY + cy);
          }
          break;
        case 'cubicTo':
          ctx.bezierCurveTo(this.originX + cmd.x1, this.originY + cmd.y1, this.originX + cmd.x2, this.originY + cmd.y2, this.originX + cmd.x3, this.originY + cmd.y3);
          cx = cmd.x3;
          cy = cmd.y3;
          break;
        case 'rCubicTo':
          {
            const x1 = cx + (cmd.dx1 || 0);
            const y1 = cy + (cmd.dy1 || 0);
            const x2 = cx + (cmd.dx2 || 0);
            const y2 = cy + (cmd.dy2 || 0);
            cx += cmd.dx3 || 0;
            cy += cmd.dy3 || 0;
            ctx.bezierCurveTo(this.originX + x1, this.originY + y1, this.originX + x2, this.originY + y2, this.originX + cx, this.originY + cy);
          }
          break;
        case 'arcTo':
          {
            const left = cmd.left || 0;
            const top = cmd.top || 0;
            const right = cmd.right || 0;
            const bottom = cmd.bottom || 0;
            const acx = (left + right) / 2;
            const acy = (top + bottom) / 2;
            const rx = Math.abs(right - left) / 2;
            const ry = Math.abs(bottom - top) / 2;
            const start = ((cmd.startAngle || 0) * Math.PI) / 180;
            const end = start + ((cmd.sweepAngle || 0) * Math.PI) / 180;
            const startX2 = acx + rx * Math.cos(start);
            const startY2 = acy + ry * Math.sin(start);
            ctx.lineTo(this.originX + startX2, this.originY + startY2);
            if (typeof ctx.ellipse === 'function') ctx.ellipse(this.originX + acx, this.originY + acy, rx, ry, 0, start, end, end < start);
            else ctx.arc(this.originX + acx, this.originY + acy, Math.max(rx, ry), start, end, end < start);
            cx = acx + rx * Math.cos(end);
            cy = acy + ry * Math.sin(end);
          }
          break;
        case 'close':
          ctx.closePath();
          cx = startX;
          cy = startY;
          break;
        default:
          break;
      }
    }
    if (paint?.style === 'stroke') ctx.stroke();
    else {
      ctx.fill();
      if (paint?.style === 'fillAndStroke') ctx.stroke();
    }
    ctx.restore();
  }

  drawText(text, x, y, paint) {
    const ctx = this.context;
    ctx.save();
    applyPaint(ctx, paint);
    ctx.textBaseline = 'alphabetic';
    const scaleX = Number(paint?.textScaleX) || 1;
    const skewX = Number(paint?.textSkewX) || 0;
    if (scaleX === 1 && skewX === 0) {
      ctx.fillText(String(text ?? ''), this.originX + x, this.originY + y);
    } else {
      ctx.translate(this.originX + x, this.originY + y);
      ctx.transform(scaleX, 0, skewX, 1, 0, 0);
      ctx.fillText(String(text ?? ''), 0, 0);
    }
    ctx.restore();
  }

  drawBitmap(bitmap, left, top, paint) {
    if (!bitmap || !bitmap.image) return;
    const ctx = this.context;
    ctx.save();
    if (paint?.alpha !== undefined) ctx.globalAlpha = paint.alpha;
    ctx.drawImage(bitmap.image, this.originX + left, this.originY + top, bitmap.width, bitmap.height);
    ctx.restore();
  }

  concat(matrix) {
    const [a, b, c, d, e, f] = matrix || [1, 0, 0, 1, 0, 0];
    this.context.transform(a, b, c, d, e, f);
  }

  clipPath(commands) {
    if (!commands || !commands.length) return false;
    const ctx = this.context;
    ctx.beginPath();
    let cx = 0;
    let cy = 0;
    for (const cmd of commands) {
      switch (cmd.type) {
        case 'moveTo': cx = cmd.x; cy = cmd.y; ctx.moveTo(this.originX + cx, this.originY + cy); break;
        case 'rMoveTo': cx += cmd.dx || 0; cy += cmd.dy || 0; ctx.moveTo(this.originX + cx, this.originY + cy); break;
        case 'lineTo': cx = cmd.x; cy = cmd.y; ctx.lineTo(this.originX + cx, this.originY + cy); break;
        case 'rLineTo': cx += cmd.x; cy += cmd.y; ctx.lineTo(this.originX + cx, this.originY + cy); break;
        case 'quadTo': ctx.quadraticCurveTo(this.originX + cmd.x1, this.originY + cmd.y1, this.originX + cmd.x2, this.originY + cmd.y2); cx = cmd.x2; cy = cmd.y2; break;
        case 'rQuadTo': {
          const x1 = cx + (cmd.dx1 || 0); const y1 = cy + (cmd.dy1 || 0); cx += cmd.dx2 || 0; cy += cmd.dy2 || 0;
          ctx.quadraticCurveTo(this.originX + x1, this.originY + y1, this.originX + cx, this.originY + cy); break;
        }
        case 'cubicTo': ctx.bezierCurveTo(this.originX + cmd.x1, this.originY + cmd.y1, this.originX + cmd.x2, this.originY + cmd.y2, this.originX + cmd.x3, this.originY + cmd.y3); cx = cmd.x3; cy = cmd.y3; break;
        case 'rCubicTo': {
          const x1 = cx + (cmd.dx1 || 0); const y1 = cy + (cmd.dy1 || 0);
          const x2 = cx + (cmd.dx2 || 0); const y2 = cy + (cmd.dy2 || 0);
          cx += cmd.dx3 || 0; cy += cmd.dy3 || 0;
          ctx.bezierCurveTo(this.originX + x1, this.originY + y1, this.originX + x2, this.originY + y2, this.originX + cx, this.originY + cy); break;
        }
        case 'close': ctx.closePath(); break;
        default: break;
      }
    }
    ctx.clip();
    return true;
  }

  drawVector(drawable, left, top, width, height) {
    drawVectorRaw(this.context, this.originX, this.originY, drawable, left, top, width, height);
  }

  drawBitmapRect(bitmap, src, dst, paint) {
    if (!bitmap || !bitmap.image) return;
    const ctx = this.context;
    ctx.save();
    if (paint?.alpha !== undefined) ctx.globalAlpha = paint.alpha;
    const sx = src ? src.left : 0;
    const sy = src ? src.top : 0;
    const sw = src ? src.width() : bitmap.width;
    const sh = src ? src.height() : bitmap.height;
    ctx.drawImage(
      bitmap.image,
      sx,
      sy,
      sw,
      sh,
      this.originX + dst.left,
      this.originY + dst.top,
      dst.width(),
      dst.height()
    );
    ctx.restore();
  }
}

export class Bitmap {
  constructor(image, width, height, source) {
    this.image = image || null;
    this.width = width;
    this.height = height;
    this.source = source || null;
  }

  getWidth() {
    return this.width;
  }

  getHeight() {
    return this.height;
  }

  recycle() {
    this.image = null;
  }

  static create(width, height) {
    return new Bitmap(null, width, height);
  }
}

export function normalizeColor(color) {
  if (typeof color === 'string') {
    if (color.startsWith('#')) {
      if (color.length === 7) return (0xff000000 | parseInt(color.slice(1), 16)) >>> 0;
      if (color.length === 9) return parseInt(color.slice(1), 16) >>> 0;
    }
    return 0xff000000;
  }
  return color >>> 0;
}

export function colorAlpha(color) {
  return (normalizeColor(color) >>> 24) & 0xff;
}

export function cssColor(color, alphaMultiplier = 1) {
  const value = normalizeColor(color);
  const a = (((value >>> 24) & 0xff) / 255) * alphaMultiplier;
  const r = (value >>> 16) & 0xff;
  const g = (value >>> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function blendColor(base, overlay, alpha = 1) {
  const b = normalizeColor(base);
  const o = normalizeColor(overlay);
  const oa = (((o >>> 24) & 0xff) / 255) * alpha;
  const ba = ((b >>> 24) & 0xff) / 255;
  const outA = oa + ba * (1 - oa);
  if (outA === 0) return 0;
  const mix = (channel) => {
    const bc = (b >>> channel) & 0xff;
    const oc = (o >>> channel) & 0xff;
    return Math.round((oc * oa + bc * ba * (1 - oa)) / outA);
  };
  return (((Math.round(outA * 255) & 0xff) << 24) | (mix(16) << 16) | (mix(8) << 8) | mix(0)) >>> 0;
}

let textMeasureContext;
let textMeasureProbed = false;
const textMeasureCache = new Map();
const TEXT_MEASURE_CACHE_LIMIT = 4096;
const TEXT_MEASURE_CACHE_EVICT = 1024;

function measureContext() {
  if (textMeasureProbed) return textMeasureContext;
  textMeasureProbed = true;
  try {
    if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
      const canvas = document.createElement('canvas');
      textMeasureContext = canvas.getContext ? canvas.getContext('2d') : null;
    } else if (globalThis.__APKJS_MEASURE_CANVAS) {
      const candidate = globalThis.__APKJS_MEASURE_CANVAS;
      textMeasureContext = candidate.getContext ? candidate.getContext('2d') : candidate;
    }
  } catch (_error) {
    textMeasureContext = null;
  }
  return textMeasureContext;
}

/**
 * AOSP 的 Typeface 字体族映射到浏览器/Canvas 的 CSS 栈。
 * Android 默认 sans-serif 实际是 Roboto，中文由 Noto Sans CJK 回退。
 */
export function fontFamilyStack(family) {
  const name = String(family || 'sans-serif').trim();
  if (name.includes(',')) return name;
  const generic = name.toLowerCase();
  if (!name || generic === 'sans-serif' || generic === 'roboto' || generic === 'normal') {
    return 'Roboto, "Noto Sans CJK SC", sans-serif';
  }
  if (generic === 'serif') return '"Noto Serif", "Noto Serif CJK SC", serif';
  if (generic === 'monospace') return '"Droid Sans Mono", "Noto Sans Mono", monospace';
  if (generic === 'sans-serif-condensed') return '"Roboto Condensed", "Noto Sans CJK SC", sans-serif';
  if (generic === 'cursive' || generic === 'casual') return 'cursive';
  return `${name}, "Noto Sans CJK SC", sans-serif`;
}

export function measureTextWidth(text, textSize, typeface = 'sans-serif') {
  if (!text) return 0;
  const cacheable = text.length <= 512;
  const cacheKey = cacheable ? `${Number(textSize) || 14}\u0000${typeface}\u0000${text}` : '';
  if (cacheable) {
    const cached = textMeasureCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  const ctx = measureContext();
  if (ctx) {
    try {
      const fontSpec = (Number(textSize) || 14) + 'px ' + fontFamilyStack(typeface);
      // 共享的测量画布可能同时被绘制路径改过 font，这里每次都显式设置，
      // 避免用上一次绘制遗留的字号量出错误宽度（会把宽度缓存成错值）。
      ctx.font = fontSpec;
      const measured = ctx.measureText(String(text)).width;
      if (Number.isFinite(measured) && measured > 0) {
        // Canvas 的 measureText 走 Pango 文本整形，单次几十微秒；布局每帧都会
        // 反复量同一批文案，所以测量结果必须回填缓存（只缓存估算值等于没缓存）。
        rememberTextWidth(cacheable, cacheKey, measured);
        return measured;
      }
    } catch (_error) {
      void _error;
    }
  }
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    if (code >= 0x2e80) width += textSize;
    else if (char === ' ') width += textSize * 0.28;
    else if (/[ilI.,'!|]/.test(char)) width += textSize * 0.28;
    else if (/[mwMW@%]/.test(char)) width += textSize * 0.86;
    else if (/[A-Z]/.test(char)) width += textSize * 0.67;
    else if (/[0-9]/.test(char)) width += textSize * 0.56;
    else width += textSize * 0.55;
  }
  rememberTextWidth(cacheable, cacheKey, width);
  return width;
}

/** 回填测量缓存：满了按插入顺序淘汰最旧的一批，而不是整体清空。 */
function rememberTextWidth(cacheable, cacheKey, width) {
  if (!cacheable) return;
  if (textMeasureCache.size >= TEXT_MEASURE_CACHE_LIMIT) {
    let drop = TEXT_MEASURE_CACHE_EVICT;
    for (const key of textMeasureCache.keys()) {
      textMeasureCache.delete(key);
      if (--drop <= 0) break;
    }
  }
  textMeasureCache.set(cacheKey, width);
}

export function wrapText(text, textSize, maxWidth, typeface = 'sans-serif') {
  const lines = [];
  for (const paragraph of String(text ?? '').split('\n')) {
    if (!paragraph) {
      lines.push('');
      continue;
    }
    if (measureTextWidth(paragraph, textSize, typeface) <= maxWidth) {
      lines.push(paragraph);
      continue;
    }
    const tokens = paragraph.match(/[\u4e00-\u9fff]|[^\s\u4e00-\u9fff]+\s*|\s+/g) || [paragraph];
    let current = '';
    let width = 0;
    for (const token of tokens) {
      const tokenWidth = measureTextWidth(token, textSize, typeface);
      if (current && width + tokenWidth > maxWidth) {
        lines.push(current.replace(/\s+$/, ''));
        current = '';
        width = 0;
      }
      if (tokenWidth > maxWidth && token.length > 1) {
        for (const char of token) {
          const charWidth = measureTextWidth(char, textSize, typeface);
          if (current && width + charWidth > maxWidth) {
            lines.push(current);
            current = '';
            width = 0;
          }
          current += char;
          width += charWidth;
        }
      } else {
        current += token;
        width += tokenWidth;
      }
    }
    lines.push(current.replace(/\s+$/, ''));
  }
  return lines;
}

export function resolvePaintColor(paint) {
  const p = paint || null;
  if (!p) return 0xff000000;
  return applyColorFilter(p.color, p.colorFilter);
}

export function paintGradient(ctx, paint) {
  const shader = paint?.shader;
  if (!shader) return null;
  const peer = shader.$peer || shader;
  if (!peer) return null;
  try {
    if (peer.kind === 'linear') {
      const gradient = ctx.createLinearGradient(peer.x0, peer.y0, peer.x1, peer.y1);
      addGradientStops(gradient, peer);
      return gradient;
    }
    if (peer.kind === 'radial') {
      const gradient = ctx.createRadialGradient(peer.cx, peer.cy, peer.radius0 ?? 0, peer.cx, peer.cy, peer.radius1 ?? peer.radius ?? 0);
      addGradientStops(gradient, peer);
      return gradient;
    }
    if (peer.kind === 'sweep' && typeof ctx.createConicGradient === 'function') {
      const gradient = ctx.createConicGradient((peer.startAngle || 0) * Math.PI / 180, peer.cx, peer.cy);
      addGradientStops(gradient, peer);
      return gradient;
    }
  } catch (_) {
    return null;
  }
  return null;
}

function addGradientStops(gradient, peer) {
  const colors = peer.colors || [];
  if (!colors.length) return;
  const positions = peer.positions && peer.positions.length === colors.length ? peer.positions : null;
  for (let i = 0; i < colors.length; i++) {
    const offset = positions ? positions[i] : (colors.length === 1 ? 0 : i / (colors.length - 1));
    gradient.addColorStop(Math.max(0, Math.min(1, Number(offset) || 0)), cssColor(colors[i]));
  }
}

export function applyColorFilter(color, filter) {
  const base = color >>> 0;
  if (!filter) return base;
  const peer = filter.$peer || filter;
  const filterColor = peer?.color;
  if (typeof filterColor !== 'number') return base;
  const tint = filterColor >>> 0;
  const mode = peer.mode === undefined ? 5 : (peer.mode?.$peer?.ordinal ?? peer.mode | 0);
  switch (mode) {
    case 5: // SRC_IN
    case 9: // SRC_ATOP
    case 3: // SRC_OVER
    case 1: // SRC
      return ((tint & 0xffffff) | (((base >>> 24) & 0xff) << 24)) >>> 0;
    case 14: { // MULTIPLY
      const r = Math.round((((base >>> 16) & 0xff) * ((tint >>> 16) & 0xff)) / 255);
      const g = Math.round((((base >>> 8) & 0xff) * ((tint >>> 8) & 0xff)) / 255);
      const b = Math.round(((base & 0xff) * (tint & 0xff)) / 255);
      return ((((base >>> 24) & 0xff) << 24) | (r << 16) | (g << 8) | b) >>> 0;
    }
    case 15: { // SCREEN
      const r = 255 - Math.round(((255 - ((base >>> 16) & 0xff)) * (255 - ((tint >>> 16) & 0xff))) / 255);
      const g = 255 - Math.round(((255 - ((base >>> 8) & 0xff)) * (255 - ((tint >>> 8) & 0xff))) / 255);
      const b = 255 - Math.round(((255 - (base & 0xff)) * (255 - (tint & 0xff))) / 255);
      return ((((base >>> 24) & 0xff) << 24) | (r << 16) | (g << 8) | b) >>> 0;
    }
    case 0: // CLEAR
      return 0;
    default:
      return tint;
  }
}

function applyPaint(ctx, paint) {
  const p = paint || new Paint();
  const paintColor = applyColorFilter(p.color, p.colorFilter);
  const gradient = paintGradient(ctx, p);
  ctx.fillStyle = gradient || cssColor(paintColor);
  ctx.strokeStyle = gradient || cssColor(paintColor);
  ctx.lineWidth = p.strokeWidth || 1;
  if (p.strokeJoin) ctx.lineJoin = p.strokeJoin;
  if (p.strokeCap) ctx.lineCap = p.strokeCap;
  ctx.font = `${p.fontStyle || 'normal'} ${p.fontWeight || 'normal'} ${p.textSize}px ${fontFamilyStack(p.typeface)}`;
  ctx.textAlign = p.textAlign || 'left';
  ctx.globalAlpha = p.alpha ?? 1;
  if (p.letterSpacing) ctx.letterSpacing = `${p.letterSpacing}px`;
  if (p.shadow) {
    ctx.shadowColor = cssColor(p.shadow.color);
    ctx.shadowBlur = p.shadow.radius;
    ctx.shadowOffsetX = p.shadow.dx;
    ctx.shadowOffsetY = p.shadow.dy;
  } else {
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
  }
}

function roundedRectPath(ctx, x, y, w, h, rx, ry = rx) {
  const radiusX = Math.min(Math.abs(rx), Math.abs(w) / 2);
  const radiusY = Math.min(Math.abs(ry), Math.abs(h) / 2);
  ctx.beginPath();
  ctx.moveTo(x + radiusX, y);
  ctx.lineTo(x + w - radiusX, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radiusY);
  ctx.lineTo(x + w, y + h - radiusY);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radiusX, y + h);
  ctx.lineTo(x + radiusX, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radiusY);
  ctx.lineTo(x, y + radiusY);
  ctx.quadraticCurveTo(x, y, x + radiusX, y);
  ctx.closePath();
}

export function drawVectorRaw(ctx, originX, originY, drawable, left, top, width, height, options = {}) {
  const root = drawable?.xml;
  if (!root || root.name !== 'vector') return false;
  const attrs = attrsToMap(root.attrs);
  const viewportWidth = Number(attrs.viewportWidth) || 0;
  const viewportHeight = Number(attrs.viewportHeight) || 0;
  if (!viewportWidth || !viewportHeight || !width || !height) return false;
  ctx.save();
  ctx.translate(originX + left, originY + top);
  ctx.scale(width / viewportWidth, height / viewportHeight);
  const tint = drawable?.tint;
  for (const child of root.children || []) drawVectorNode(ctx, child, tint, options.trim || null);
  ctx.restore();
  return true;
}

function attrsToMap(attrs) {
  const map = {};
  for (const attr of attrs || []) {
    if (!attr) continue;
    const name = attr.name || attr.namespaceName;
    let value = attr.value;
    if (value && typeof value === 'object') {
      if (value.dimension) value = value.dimension.value;
      else if (value.reference !== undefined) value = value.reference;
    }
    map[name] = value;
  }
  return map;
}

function drawVectorNode(ctx, node, tint, trim) {
  if (!node) return;
  if (node.name === 'group') {
    const attrs = attrsToMap(node.attrs);
    const rotation = Number(attrs.rotation) || 0;
    const pivotX = Number(attrs.pivotX) || 0;
    const pivotY = Number(attrs.pivotY) || 0;
    const scaleX = attrs.scaleX === undefined ? 1 : Number(attrs.scaleX) || 0;
    const scaleY = attrs.scaleY === undefined ? 1 : Number(attrs.scaleY) || 0;
    const translateX = Number(attrs.translateX) || 0;
    const translateY = Number(attrs.translateY) || 0;
    ctx.save();
    if (translateX || translateY) ctx.translate(translateX, translateY);
    if (rotation) {
      ctx.translate(pivotX, pivotY);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.translate(-pivotX, -pivotY);
    }
    if (scaleX !== 1 || scaleY !== 1) {
      ctx.translate(pivotX, pivotY);
      ctx.scale(scaleX, scaleY);
      ctx.translate(-pivotX, -pivotY);
    }
    for (const child of node.children || []) drawVectorNode(ctx, child, tint, trim);
    ctx.restore();
    return;
  }
  if (node.name === 'path') {
    drawVectorPath(ctx, node, tint, trim);
  }
}

function flattenVectorPath(data) {
  const tokens = tokenizePathData(data);
  const subpaths = [];
  let points = [];
  let i = 0;
  let command = null;
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let cx = 0;
  let cy = 0;
  let lastCommand = '';
  const number = () => Number(tokens[i++]);
  const push = (px, py) => { points.push([px, py]); x = px; y = py; };
  const finish = () => { if (points.length) subpaths.push(points); points = []; };
  while (i < tokens.length) {
    const token = tokens[i];
    if (typeof token === 'string') { command = token; i++; }
    else if (!command) { i++; continue; }
    const upper = command.toUpperCase();
    const relative = command !== upper;
    if (upper === 'Z') {
      if (points.length) { push(startX, startY); finish(); }
      command = null;
      continue;
    }
    if (upper === 'M') {
      const nx = number() + (relative ? x : 0);
      const ny = number() + (relative ? y : 0);
      if (points.length) finish();
      startX = nx; startY = ny; push(nx, ny);
      command = relative ? 'l' : 'L';
      continue;
    }
    if (upper === 'L' || upper === 'H' || upper === 'V') {
      let nx = x;
      let ny = y;
      if (upper === 'L') { nx = number() + (relative ? x : 0); ny = number() + (relative ? y : 0); }
      else if (upper === 'H') nx = number() + (relative ? x : 0);
      else ny = number() + (relative ? y : 0);
      push(nx, ny);
      lastCommand = upper;
      continue;
    }
    if (upper === 'C' || upper === 'S') {
      let x1 = x;
      let y1 = y;
      if (upper === 'C') { x1 = number() + (relative ? x : 0); y1 = number() + (relative ? y : 0); }
      const x2 = number() + (relative ? x : 0);
      const y2 = number() + (relative ? y : 0);
      const nx = number() + (relative ? x : 0);
      const ny = number() + (relative ? y : 0);
      for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        const mt = 1 - t;
        const px = mt * mt * mt * x + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * nx;
        const py = mt * mt * mt * y + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * ny;
        points.push([px, py]);
      }
      cx = x2; cy = y2; x = nx; y = ny; lastCommand = upper;
      continue;
    }
    if (upper === 'Q' || upper === 'T') {
      let qx = cx;
      let qy = cy;
      if (upper === 'Q') { qx = number() + (relative ? x : 0); qy = number() + (relative ? y : 0); }
      const nx = number() + (relative ? x : 0);
      const ny = number() + (relative ? y : 0);
      for (let step = 1; step <= 12; step++) {
        const t = step / 12;
        const mt = 1 - t;
        points.push([mt * mt * x + 2 * mt * t * qx + t * t * nx, mt * mt * y + 2 * mt * t * qy + t * t * ny]);
      }
      cx = qx; cy = qy; x = nx; y = ny; lastCommand = upper;
      continue;
    }
    // 近似 arc 等复杂命令：只取终点
    const nx = number();
    const ny = number();
    if (Number.isFinite(nx) && Number.isFinite(ny)) push(relative ? x + nx : nx, relative ? y + ny : ny);
  }
  if (points.length) finish();
  return subpaths;
}

function drawTrimmedVectorPath(ctx, data, trim) {
  const subpaths = flattenVectorPath(data);
  const points = subpaths.flat();
  if (points.length < 2) return;
  const lengths = [0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
    lengths.push(total);
  }
  if (!total) return;
  let start = Number(trim.start);
  let end = Number(trim.end);
  start = Number.isFinite(start) ? start : 0;
  end = Number.isFinite(end) ? end : 1;
  let offset = Number(trim.offset);
  offset = Number.isFinite(offset) ? offset : 0;
  const from = (start + offset) * total;
  const to = (end + offset) * total;
  const lo = Math.max(0, Math.min(total, Math.min(from, to)));
  const hi = Math.max(0, Math.min(total, Math.max(from, to)));
  if (hi <= lo) return;
  const sample = (distance) => {
    let index = 1;
    while (index < lengths.length && lengths[index] < distance) index++;
    if (index >= points.length) return points[points.length - 1];
    const span = lengths[index] - lengths[index - 1] || 1;
    const t = (distance - lengths[index - 1]) / span;
    return [points[index - 1][0] + (points[index][0] - points[index - 1][0]) * t, points[index - 1][1] + (points[index][1] - points[index - 1][1]) * t];
  };
  ctx.beginPath();
  const first = sample(lo);
  ctx.moveTo(first[0], first[1]);
  for (let distance = lo + 1; distance < hi; distance += 1) {
    const point = sample(distance);
    ctx.lineTo(point[0], point[1]);
  }
  const last = sample(hi);
  ctx.lineTo(last[0], last[1]);
}

function drawVectorPath(ctx, node, tint, trim) {
  const attrs = attrsToMap(node.attrs);
  const pathData = attrs.pathData;
  if (!pathData) return;
  const fillColor = attrs.fillColor;
  const strokeColor = attrs.strokeColor;
  const fillAlpha = attrs.fillAlpha === undefined ? 1 : Number(attrs.fillAlpha);
  const strokeAlpha = attrs.strokeAlpha === undefined ? 1 : Number(attrs.strokeAlpha);
  const strokeWidth = attrs.strokeWidth === undefined ? 0 : Number(attrs.strokeWidth);
  const strokeLineCap = attrs.strokeLineCap;
  const strokeLineJoin = attrs.strokeLineJoin;
  const fillType = attrs.fillType;
  ctx.save();
  const trimKey = attrs.name !== undefined ? String(attrs.name) : '';
  const trimValue = trim && trimKey ? trim[trimKey] : null;
  if (trimValue) {
    drawTrimmedVectorPath(ctx, pathData, trimValue);
  } else {
    ctx.beginPath();
    applyPathData(ctx, pathData);
  }
  if (fillColor !== undefined && fillColor !== null && fillAlpha > 0) {
    ctx.globalAlpha = fillAlpha;
    ctx.fillStyle = cssColor(tint === undefined || tint === null ? normalizeColor(fillColor) : normalizeColor(tint));
    if (fillType === 'evenOdd' || fillType === 1) ctx.fill('evenodd');
    else ctx.fill();
  }
  if (strokeColor !== undefined && strokeColor !== null && strokeWidth > 0 && strokeAlpha > 0) {
    ctx.globalAlpha = strokeAlpha;
    ctx.strokeStyle = cssColor(tint === undefined || tint === null ? normalizeColor(strokeColor) : normalizeColor(tint));
    ctx.lineWidth = strokeWidth;
    ctx.lineCap = ['butt', 'round', 'square'][strokeLineCap] || 'butt';
    ctx.lineJoin = ['miter', 'round', 'bevel'][strokeLineJoin] || 'miter';
    ctx.stroke();
  }
  ctx.restore();
}

function applyPathData(ctx, data) {
  const tokens = tokenizePathData(data);
  let i = 0;
  let command = null;
  let currentX = 0;
  let currentY = 0;
  let startX = 0;
  let startY = 0;
  let lastControlX = 0;
  let lastControlY = 0;
  let lastCommand = null;
  const read = () => tokens[i++];
  const isCommand = (t) => typeof t === 'string';
  const nextNumber = () => {
    while (i < tokens.length && isCommand(tokens[i]) && tokens[i] !== command) return null;
    return read();
  };
  while (i < tokens.length) {
    const token = tokens[i];
    if (isCommand(token)) {
      command = token;
      i++;
      if (command === 'Z' || command === 'z') {
        ctx.closePath();
        currentX = startX;
        currentY = startY;
        lastCommand = 'Z';
        continue;
      }
    } else if (!command) {
      i++;
      continue;
    }
    const relative = command === command.toLowerCase();
    switch (command.toUpperCase()) {
      case 'M': {
        let x = Number(read());
        let y = Number(read());
        if (relative) { x += currentX; y += currentY; }
        ctx.moveTo(x, y);
        currentX = x; currentY = y; startX = x; startY = y;
        command = relative ? 'l' : 'L';
        break;
      }
      case 'L': {
        let x = Number(read());
        let y = Number(read());
        if (relative) { x += currentX; y += currentY; }
        ctx.lineTo(x, y);
        currentX = x; currentY = y;
        break;
      }
      case 'H': {
        let x = Number(read());
        if (relative) x += currentX;
        ctx.lineTo(x, currentY);
        currentX = x;
        break;
      }
      case 'V': {
        let y = Number(read());
        if (relative) y += currentY;
        ctx.lineTo(currentX, y);
        currentY = y;
        break;
      }
      case 'C': {
        let x1 = Number(read()); let y1 = Number(read());
        let x2 = Number(read()); let y2 = Number(read());
        let x = Number(read()); let y = Number(read());
        if (relative) { x1 += currentX; y1 += currentY; x2 += currentX; y2 += currentY; x += currentX; y += currentY; }
        ctx.bezierCurveTo(x1, y1, x2, y2, x, y);
        lastControlX = x2; lastControlY = y2;
        currentX = x; currentY = y;
        break;
      }
      case 'S': {
        let x2 = Number(read()); let y2 = Number(read());
        let x = Number(read()); let y = Number(read());
        if (relative) { x2 += currentX; y2 += currentY; x += currentX; y += currentY; }
        const cx1 = (lastCommand === 'C' || lastCommand === 'S') ? 2 * currentX - lastControlX : currentX;
        const cy1 = (lastCommand === 'C' || lastCommand === 'S') ? 2 * currentY - lastControlY : currentY;
        ctx.bezierCurveTo(cx1, cy1, x2, y2, x, y);
        lastControlX = x2; lastControlY = y2;
        currentX = x; currentY = y;
        break;
      }
      case 'Q': {
        let x1 = Number(read()); let y1 = Number(read());
        let x = Number(read()); let y = Number(read());
        if (relative) { x1 += currentX; y1 += currentY; x += currentX; y += currentY; }
        ctx.quadraticCurveTo(x1, y1, x, y);
        lastControlX = x1; lastControlY = y1;
        currentX = x; currentY = y;
        break;
      }
      case 'T': {
        let x = Number(read()); let y = Number(read());
        if (relative) { x += currentX; y += currentY; }
        const cx = (lastCommand === 'Q' || lastCommand === 'T') ? 2 * currentX - lastControlX : currentX;
        const cy = (lastCommand === 'Q' || lastCommand === 'T') ? 2 * currentY - lastControlY : currentY;
        ctx.quadraticCurveTo(cx, cy, x, y);
        lastControlX = cx; lastControlY = cy;
        currentX = x; currentY = y;
        break;
      }
      case 'A': {
        const rx = Number(read());
        const ry = Number(read());
        const xAxisRotation = Number(read());
        const largeArcFlag = Number(read());
        const sweepFlag = Number(read());
        let x = Number(read());
        let y = Number(read());
        if (relative) { x += currentX; y += currentY; }
        drawArcTo(ctx, currentX, currentY, rx, ry, xAxisRotation, largeArcFlag, sweepFlag, x, y);
        currentX = x; currentY = y;
        break;
      }
      default:
        i++;
        break;
    }
    lastCommand = command.toUpperCase();
  }
}

function tokenizePathData(data) {
  const tokens = [];
  const re = /([MmLlHhVvCcSsQqTtAaZz])|(-?\d*\.?\d+(?:[eE][-+]?\d+)?)/g;
  let match;
  while ((match = re.exec(data)) !== null) {
    tokens.push(match[1] ? match[1] : parseFloat(match[2]));
  }
  return tokens;
}

function drawArcTo(ctx, x1, y1, rx, ry, angle, largeArc, sweep, x2, y2) {
  if (rx === 0 || ry === 0) {
    ctx.lineTo(x2, y2);
    return;
  }
  const phi = (angle * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cosPhi * dx + sinPhi * dy;
  const y1p = -sinPhi * dx + cosPhi * dy;
  let rxSq = rx * rx;
  let rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
    rxSq = rx * rx;
    rySq = ry * ry;
  }
  const sign = largeArc !== sweep ? 1 : -1;
  const num = rxSq * rySq - rxSq * y1pSq - rySq * x1pSq;
  const den = rxSq * y1pSq + rySq * x1pSq;
  const coef = sign * Math.sqrt(Math.max(0, num / den));
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);
  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;
  const angleBetween = (ux, uy, vx, vy) => {
    const dot = ux * vx + uy * vy;
    const len = Math.sqrt(ux * ux + uy * uy) * Math.sqrt(vx * vx + vy * vy);
    let ang = Math.acos(Math.max(-1, Math.min(1, dot / len)));
    if (ux * vy - uy * vx < 0) ang = -ang;
    return ang;
  };
  const theta1 = angleBetween(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let deltaTheta = angleBetween((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && deltaTheta > 0) deltaTheta -= Math.PI * 2;
  else if (sweep && deltaTheta < 0) deltaTheta += Math.PI * 2;
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(phi);
  ctx.scale(1, ry / rx);
  ctx.arc(0, 0, rx, theta1, theta1 + deltaTheta, !sweep);
  ctx.restore();
}
