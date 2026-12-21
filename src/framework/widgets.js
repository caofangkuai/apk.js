import { Paint, cssColor, fontFamilyStack, measureTextWidth, wrapText } from './graphics.js';
import {
  MeasureSpec,
  VISIBILITY,
  View,
  applyBackgroundPadding,
  colorToCss,
  getChildMeasureSpec,
  resolveSize,
} from './view.js';
import { convertDimension } from './resources.js';
import { drawDrawable } from './drawables.js';

const CENTER = 0x11;

function vectorIntrinsicSize(drawable) {
  const xml = drawable?.xml;
  if (!xml || xml.name !== 'vector') return null;
  const attrs = xml.attrs || [];
  const find = (name) => attrs.find((a) => a.name === name);
  const w = find('width');
  const h = find('height');
  if (!w || !h) return null;
  const density = drawable.density || 1;
  const width = convertDimension(w.value, density);
  const height = convertDimension(h.value, density);
  if (!width || !height) return null;
  return { width, height };
}

/** 复合 drawable（按钮/文本两侧图标）的固有尺寸，宿主 bitmap/peer 或资源 drawable 都能算。 */
function compoundDrawableSize(drawable) {
  if (!drawable) return null;
  const vector = vectorIntrinsicSize(drawable);
  if (vector?.width && vector?.height) return vector;
  const peer = drawable.$peer || drawable.peer || null;
  const resource = drawable.resource || peer?.resource || null;
  const bitmap = drawable.bitmap || resource?.bitmap || peer?.bitmap || null;
  const image = bitmap?.image || peer?.image || null;
  let width = Number(peer?.intrinsicWidth || drawable.intrinsicWidth || bitmap?.width || image?.width) || 0;
  let height = Number(peer?.intrinsicHeight || drawable.intrinsicHeight || bitmap?.height || image?.height) || 0;
  if ((!width || !height) && peer?.bounds) {
    width = width || Math.max(0, (peer.bounds.right | 0) - (peer.bounds.left | 0));
    height = height || Math.max(0, (peer.bounds.bottom | 0) - (peer.bounds.top | 0));
  }
  return width > 0 && height > 0 ? { width, height } : null;
}

const FRAMEWORK_TEXT_COLOR_KEYS = new Map([
  [0x01010036, 'textColorPrimary'],
  [0x01010037, 'textColorSecondary'],
  [0x01010038, 'textColorTertiary'],
  [0x01010039, 'textColorPrimaryInverse'],
  [0x0101003a, 'textColorSecondaryInverse'],
  [0x01010099, 'textColorHighlight'],
  [0x0101009a, 'textColorHint'],
  [0x0101009b, 'textColorLink'],
]);

function resolveFrameworkTextColor(view, color) {
  const value = color >>> 0;
  if (value < 0x01010000 || value >= 0x02000000) return value;
  const key = FRAMEWORK_TEXT_COLOR_KEYS.get(value);
  const vm = view?.$vm || view?.vm;
  const store = vm?.themeAttributes;
  if (!key || !store) return value;
  const refId = store.$attrReferences?.[key];
  const list = refId ? vm.resources?.getColorStateList?.(refId) : null;
  const resolved = typeof list?.color === 'number' ? list.color : store[key];
  return typeof resolved === 'number' ? resolved >>> 0 : value;
}

const VIEW_STATE_IDS = {
  selected: 0x010100a1,
  pressed: 0x010100a7,
  focused: 0x0101009c,
  enabled: 0x0101009e,
  hovered: 0x01010367,
  activated: 0x010102fe,
  checked: 0x010100a0,
};

function viewStateSet(view) {
  const set = [];
  if (!view) return set;
  if (view.selected) set.push(VIEW_STATE_IDS.selected);
  if (view.pressed) set.push(VIEW_STATE_IDS.pressed);
  if (view.focused) set.push(VIEW_STATE_IDS.focused);
  if (view.hovered) set.push(VIEW_STATE_IDS.hovered);
  if (view.activated) set.push(VIEW_STATE_IDS.activated);
  if (view.checked) set.push(VIEW_STATE_IDS.checked);
  set.push(VIEW_STATE_IDS.enabled);
  return set;
}

function unwrapStateArray(value) {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.$data)) return value.$data;
  if (Array.isArray(value?.data)) return value.data;
  return null;
}

export function resolveStateListColor(list, stateSet = []) {
  if (!list) return undefined;
  const source = list.$peer || list;
  const states = unwrapStateArray(source.states ?? source.$fields?.get?.('states'));
  const colors = unwrapStateArray(source.colors ?? source.$fields?.get?.('colors'));
  if (!Array.isArray(states) || !Array.isArray(colors) || !states.length) {
    const fallback = source.color ?? source.defaultColor;
    return typeof fallback === 'number' ? fallback >>> 0 : undefined;
  }
  const requested = stateSet.map((s) => Math.abs(s | 0));
  let bestIndex = -1;
  let bestLen = -1;
  for (let i = 0; i < states.length; i++) {
    const spec = unwrapStateArray(states[i]) || [];
    let matches = true;
    for (const entry of spec) {
      const state = entry | 0;
      if (state === 0) continue;
      const key = Math.abs(state);
      if ((state > 0) !== requested.includes(key)) {
        matches = false;
        break;
      }
    }
    if (matches && spec.length > bestLen) {
      bestLen = spec.length;
      bestIndex = i;
    }
  }
  if (bestIndex < 0) bestIndex = states.length - 1;
  const color = colors[bestIndex];
  return typeof color === 'number' ? color >>> 0 : undefined;
}

/** 未显式 setTextColor 的 TextView 应继承主题的文字颜色，否则深色主题下会是黑底黑字。 */
/** 主题里的颜色可能是 @color/xxx 的 **ColorStateList 资源路径**（甚至带 overlay
 * 视图主题的引用），必须查原始引用再取默认色，不能把字符串路径当无效跳过。 */
function viewThemeAttributesFor(view) {
  let cursor = view;
  let guard = 0;
  while (cursor && guard++ < 64) {
    if (cursor.$themeAttributes) return cursor.$themeAttributes;
    if (cursor.$actionBarThemeAttributes) return cursor.$actionBarThemeAttributes;
    cursor = cursor.parent || null;
  }
  return null;
}

function actionBarThemeAttributesFor(view) {
  let cursor = view;
  let guard = 0;
  while (cursor && guard++ < 64) {
    if (cursor.$actionBarThemeAttributes) return cursor.$actionBarThemeAttributes;
    cursor = cursor.parent || null;
  }
  return null;
}

function isViewLocalTheme(attrs, view) {
  if (!attrs || !view) return false;
  let cursor = view;
  let guard = 0;
  while (cursor && guard++ < 64) {
    if (cursor.$themeAttributes === attrs || cursor.$actionBarThemeAttributes === attrs) return true;
    cursor = cursor.parent || null;
  }
  return false;
}

function resolveThemeColorEntry(view, attrs, key) {
  if (!attrs) return null;
  const value = attrs[key];
  const vm = view?.vm || view?.$vm;
  if (typeof value === 'number') return value >>> 0;
  // 只有视图级主题（overlay / actionBarTheme）才追 ColorStateList 资源路径；
  // 全局主题保持旧口径，避免未显式设色的页面整体从黑字变成 #212121 基线漂移。
  if (!isViewLocalTheme(attrs, view)) return null;
  const ref = attrs.$attrReferences?.[key]
    ?? (value && typeof value === 'object' ? value.reference : undefined);
  if (typeof ref !== 'number') return null;
  const list = vm?.resources?.getColorStateList?.(ref >>> 0);
  if (list && typeof list.color === 'number') return list.color >>> 0;
  const resolved = vm?.resources?.resolveColorValue?.(ref >>> 0);
  if (typeof resolved === 'number') return resolved >>> 0;
  return null;
}

function defaultTextBackgroundColor(view) {
  let cursor = view;
  let guard = 0;
  while (cursor && guard++ < 32) {
    const bg = cursor.background;
    if (bg) {
      if (typeof bg.color === 'number') return bg.color >>> 0;
      if (bg.$peer && typeof bg.$peer.color === 'number') return bg.$peer.color >>> 0;
      if (bg.$peer?.resource && typeof bg.$peer.resource.color === 'number') return bg.$peer.resource.color >>> 0;
      if (bg.xml) return null;
    }
    cursor = cursor.parent || null;
  }
  return null;
}

function relativeLuminance(color) {
  const value = color >>> 0;
  return (0.299 * ((value >>> 16) & 0xff)
    + 0.587 * ((value >>> 8) & 0xff)
    + 0.114 * (value & 0xff)) / 255;
}

function themeDefaultTextColor(viewOrVm) {
  const isView = viewOrVm && (viewOrVm.$themeAttributes || typeof viewOrVm.getDensity === 'function' || viewOrVm.parent !== undefined);
  const inherited = isView ? viewThemeAttributesFor(viewOrVm) : null;
  const attrs = inherited
    || viewOrVm?.$themeAttributes
    || viewOrVm?.vm?.themeAttributes
    || viewOrVm?.$vm?.themeAttributes
    || viewOrVm?.themeAttributes;
  const view = isView ? viewOrVm : null;
  let color = 0xff000000;
  for (const key of ['textColorPrimary', 'colorOnSurface', 'colorOnBackground']) {
    const value = resolveThemeColorEntry(view, attrs, key);
    if (value !== null && (value >>> 24) >= 0x80) { color = value; break; }
  }
  // 默认文字落在深色实心容器（如 primary 色 ActionBar）上时自动用反色，
  // 避免浅色主题的黑字压在绿色标题栏上难以辨认。
  if (isView && !view.$textColorStateList && relativeLuminance(color) < 0.25) {
    const bg = defaultTextBackgroundColor(view);
    if (bg !== null && relativeLuminance(bg) < 0.55) {
      const onPrimary = attrs?.colorOnPrimary;
      color = typeof onPrimary === 'number' && relativeLuminance(onPrimary) > 0.5 ? onPrimary >>> 0 : 0xffffffff;
    }
  }
  return color;
}

export class TextView extends View {
  constructor(context = null) {
    super(context);
    this.text = '';
    this.textPaint = new Paint();
    const themeTextColor = themeDefaultTextColor(this);
    this.textPaint.color = themeTextColor;
    const defaultTextSize = 14 * this.getDensity();
    this.textPaint.textSize = defaultTextSize;
    this.textSize = defaultTextSize;
    this.textColor = themeTextColor;
    // 主题可能在 View 创建之后才解析完成；未显式设置颜色时在绘制阶段再取一次主题色。
    this.$explicitTextColor = false;
    // ColorStateList 由 setTextColor(ColorStateList) 写入；显式置空表示"没有状态列表"。
    this.$textColorStateList = null;
    this.hintText = null;
    this.hintColor = 0x80808080;
    // AOSP TextView 默认 Gravity.TOP | Gravity.START。
    this.gravity = 0x800033;
    this.maxLines = 0;
    this.ellipsize = null;
    this.includeFontPadding = true;
    this.singleLine = false;
    this.textAllCaps = false;
    this.lineSpacingExtra = 0;
    this.lineSpacingMultiplier = 1;
    this.letterSpacing = 0;
    this.textScaleX = 1;
    this.textSkewX = 0;
    this.typeface = 'sans-serif';
    this.textStyle = 0;
    this.paddingLeft = 0;
    this.paddingTop = 0;
    this.paddingRight = 0;
    this.paddingBottom = 0;
    this.compoundDrawables = [null, null, null, null];
    this.compoundDrawablePadding = 0;
    this.textShadow = null;
    this.lines = [];
    this.layoutDirty = true;
  }

  setText(text) {
    const normalized = text === null || text === undefined ? '' : String(text);
    if (normalized === this.text) return;
    this.text = normalized;
    this.layoutDirty = true;
    this.requestLayout();
    this.invalidate();
    return this;
  }

  getText() {
    return this.text;
  }

  getTextString() {
    return this.text;
  }

  fontSpec() {
    // Paint.typeface 只保存字体族；粗体/斜体由 Paint.fontWeight 等属性表达。
    return fontFamilyStack(this.typeface);
  }

  measureText(text, size = this.textSize) {
    const value = String(text ?? '');
    const spacing = (Number(this.letterSpacing) || 0) * size;
    return measureTextWidth(value, size, this.fontSpec()) * (Number(this.textScaleX) || 1) + (spacing && value.length > 1 ? spacing * (value.length - 1) : 0);
  }

  setTextSize(size) {
    this.textSize = Number(size) || 0;
    this.textPaint.textSize = this.textSize;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setTextSizeUnit(unit, size) {
    return this.setTextSize(convertDimension({ dimension: { value: size, unit } }, 1));
  }

  getTextSize() {
    return this.textSize;
  }

  setTextColor(color) {
    // 显式设置单色时清掉 ColorStateList，否则旧的状态列表会盖住新颜色。
    this.$explicitTextColor = true;
    this.$textColorStateList = null;
    this.textColor = color >>> 0;
    this.textPaint.color = this.textColor;
    this.invalidate();
    return this;
  }

  getTextColor() {
    return this.textColor;
  }

  setHint(text) {
    this.hintText = text;
    this.invalidate();
    return this;
  }

  setHintTextColor(color) {
    this.hintColor = color >>> 0;
    this.invalidate();
    return this;
  }

  setGravity(gravity) {
    this.gravity = gravity;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setMaxLines(lines) {
    this.maxLines = lines;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setLines(lines) {
    this.maxLines = lines;
    return this;
  }

  setEllipsize(where) {
    this.ellipsize = where ?? null;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  getEllipsize() {
    return this.ellipsize ?? null;
  }

  setIncludeFontPadding(value) {
    this.includeFontPadding = !!value;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  textLineMetrics() {
    const paint = this.textPaint;
    paint.textSize = this.textSize;
    const metrics = paint.getFontMetricsInt();
    const pitch = Math.max(1, Math.round((metrics.descent - metrics.ascent) * this.lineSpacingMultiplier + this.lineSpacingExtra));
    const topPadding = this.includeFontPadding ? Math.max(0, -metrics.top) : Math.max(0, -metrics.ascent);
    const bottomPadding = this.includeFontPadding ? Math.max(0, metrics.bottom - metrics.descent) : 0;
    return {
      ascent: metrics.ascent,
      descent: metrics.descent,
      top: metrics.top,
      bottom: metrics.bottom,
      leading: metrics.leading,
      pitch,
      topPadding,
      bottomPadding,
      firstBaseline: (this.includeFontPadding ? -metrics.top : -metrics.ascent),
    };
  }

  lineHeightPx() {
    return this.textLineMetrics().pitch;
  }

  getBaseline() {
    const { firstBaseline } = this.textLineMetrics();
    return Math.round(this.paddingTop + firstBaseline);
  }

  getLineHeight() {
    return Math.round(this.lineHeightPx());
  }

  getLineCount() {
    this.ensureTextLayout(this.getWidth() || this.measuredWidth || 0);
    return this.lines.length;
  }

  compoundWidth(which) {
    let width = 0;
    for (const index of which) {
      const size = compoundDrawableSize(this.compoundDrawables[index]);
      if (size?.width > 0) width += size.width + this.compoundDrawablePadding;
    }
    return width;
  }

  ellipsizeLine(text, maxWidth, force = false) {
    if (!text && !force) return text;
    if (this.ellipsize === null || this.ellipsize === undefined) return text;
    if (!force && this.measureText(text) <= maxWidth) return text;
    const ellipsis = '\u2026';
    const chars = Array.from(text);
    let width = 0;
    const ellipsisWidth = this.measureText(ellipsis);
    let out = '';
    for (const char of chars) {
      const charWidth = this.measureText(char);
      if (width + charWidth + ellipsisWidth > maxWidth) break;
      out += char;
      width += charWidth;
    }
    return out + ellipsis;
  }

  setSingleLine(value = true) {
    this.singleLine = !!value;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setTextAllCaps(value) {
    this.textAllCaps = !!value;
    this.layoutDirty = true;
    return this;
  }

  setAllCaps(value) {
    return this.setTextAllCaps(value);
  }

  setTextScaleX(value) {
    this.textScaleX = Number(value) || 1;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setLetterSpacing(value) {
    this.letterSpacing = Number(value) || 0;
    this.textPaint.letterSpacing = this.letterSpacing * this.textSize;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setTypeface(typeface, style) {
    this.typeface = typeface || 'sans-serif';
    this.textPaint.typeface = this.typeface;
    if (style !== undefined) this.setTextStyle(style);
    return this;
  }

  setTextStyle(style) {
    this.textStyle = style;
    this.textPaint.fontWeight = (style & 1) === 1 ? 'bold' : 'normal';
    this.textPaint.fontStyle = (style & 2) === 2 ? 'italic' : 'normal';
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setLineSpacing(extra, multiplier) {
    this.lineSpacingExtra = extra;
    this.lineSpacingMultiplier = multiplier;
    this.layoutDirty = true;
    this.requestLayout();
    return this;
  }

  setCompoundDrawables(left, top, right, bottom) {
    this.compoundDrawables = [left, top, right, bottom];
    this.requestLayout();
    return this;
  }

  setCompoundDrawablePadding(padding) {
    this.compoundDrawablePadding = padding;
    return this;
  }

  setShadowLayer(radius, dx, dy, color) {
    this.textShadow = { radius, dx, dy, color };
    this.invalidate();
    return this;
  }

  getPaint() {
    return this.textPaint;
  }

  getTextPaint() {
    return this.textPaint;
  }

  getCurrentTextColor() {
    return this.textColor;
  }

  append(text) {
    return this.setText(this.text + text);
  }

  length() {
    return this.text.length;
  }

  ensureTextLayout(maxWidth) {
    const content = this.textAllCaps ? this.text.toUpperCase() : this.text;
    const display = content.length ? content : (this.hintText || '');
    const compound = this.compoundPadding();
    const available = Math.max(1, maxWidth - compound.left - compound.right);
    if (!this.layoutDirty && this.lastLayoutWidth === available) return;
    this.lastLayoutWidth = available;
    let lines = this.singleLine ? [display.replace(/\n/g, ' ')] : wrapText(display, this.textSize, available, this.fontSpec());
    if (this.maxLines > 0 && lines.length > this.maxLines) {
      lines = lines.slice(0, this.maxLines);
      const lastIndex = lines.length - 1;
      lines[lastIndex] = this.ellipsizeLine(lines[lastIndex], available, true);
    }
    this.lines = lines;
    this.layoutDirty = false;
  }

  onMeasure(widthSpec, heightSpec) {
    const display = this.textAllCaps ? this.text.toUpperCase() : this.text || this.hintText || '';
    const compoundLeft = this.compoundWidth([0]);
    const compoundRight = this.compoundWidth([2]);
    const compoundPadding = this.compoundPadding();
    const desiredWidth = Math.ceil(
      this.measureText(display)
      + compoundPadding.left + compoundPadding.right + compoundLeft + compoundRight,
    );
    const textMetrics = this.textLineMetrics();
    const widthMode = MeasureSpec.getMode(widthSpec);
    const heightMode = MeasureSpec.getMode(heightSpec);
    let width = desiredWidth;
    if (widthMode === MeasureSpec.EXACTLY) width = MeasureSpec.getSize(widthSpec);
    else if (widthMode === MeasureSpec.AT_MOST) width = Math.min(desiredWidth, MeasureSpec.getSize(widthSpec));
    width = Math.max(width, this.getSuggestedMinimumWidth());
    this.ensureTextLayout(width);
    const lines = Math.max(1, this.lines.length);
    const textHeight = (this.includeFontPadding ? textMetrics.bottom - textMetrics.top : textMetrics.descent - textMetrics.ascent) + (lines - 1) * textMetrics.pitch;
    let height = Math.ceil(Math.max(textMetrics.pitch, textHeight)) + compoundPadding.top + compoundPadding.bottom;
    if (heightMode === MeasureSpec.EXACTLY) height = MeasureSpec.getSize(heightSpec);
    else if (heightMode === MeasureSpec.AT_MOST) height = Math.min(height, MeasureSpec.getSize(heightSpec));
    height = Math.max(height, this.getSuggestedMinimumHeight());
    this.setMeasuredDimension(width, height);
  }

  onDraw(canvas) {
    const width = this.getWidth();
    const height = this.getHeight();
    this.ensureTextLayout(width);
    const display = this.textAllCaps ? this.text.toUpperCase() : this.text;
    const paint = this.textPaint;
    paint.textSize = this.textSize;
    paint.typeface = this.fontSpec();
    paint.textScaleX = Number(this.textScaleX) || 1;
    paint.textSkewX = Number(this.textSkewX) || 0;
    if (this.textShadow) {
      paint.shadow = this.textShadow;
    } else {
      paint.shadow = null;
    }
    if (!this.$textColorStateList && this.vm?.themeAttributes) {
      let themed = null;
      if (this.$explicitTextColor) {
        const actionBarTheme = actionBarThemeAttributesFor(this);
        if (actionBarTheme) {
          for (const key of ['textColorPrimary', 'colorOnSurface']) {
            const value = resolveThemeColorEntry(this, actionBarTheme, key);
            if (value !== null && (value >>> 24) >= 0x80) { themed = value; break; }
          }
        }
      } else {
        themed = themeDefaultTextColor(this);
      }
      if (themed !== null && themed !== this.textColor) {
        this.textColor = themed;
        this.textPaint.color = themed;
      }
    }
    if (!display && this.hintText) {
      paint.color = this.hintColor;
    } else if (this.$textColorStateList) {
      const stateColor = resolveStateListColor(this.$textColorStateList, viewStateSet(this));
      paint.color = typeof stateColor === 'number'
        ? stateColor
        : (this.enabled ? resolveFrameworkTextColor(this, this.textColor) : 0x61000000);
    } else {
      paint.color = this.enabled ? resolveFrameworkTextColor(this, this.textColor) : 0x61000000;
    }
    const metrics = this.textLineMetrics();
    const paintMetrics = paint.getFontMetricsInt();
    const lineHeight = metrics.pitch;
    const firstBaselineOffset = metrics.firstBaseline;
    const compoundPadding = this.compoundPadding();
    const compoundLeftDrawable = this.compoundWidth([0]);
    const compoundRightDrawable = this.compoundWidth([2]);
    const boxHeight = height - compoundPadding.top - compoundPadding.bottom;
    const textHeight = (this.includeFontPadding ? metrics.bottom - metrics.top : metrics.descent - metrics.ascent) + (this.lines.length - 1) * metrics.pitch;
    const layoutHeight = Math.max(lineHeight, textHeight);
    const gravity = this.gravity;
    let voffset = 0;
    if ((gravity & 0x70) !== 0x30 && layoutHeight < boxHeight) {
      if ((gravity & 0x70) === 0x50) voffset = boxHeight - layoutHeight;
      else if ((gravity & 0x70) === 0x10) voffset = Math.floor((boxHeight - layoutHeight) / 2);
    }
    const contentLines = display || this.hintText ? this.lines : [];
    const ctx = canvas.context;
    if (ctx) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(
        compoundPadding.left,
        compoundPadding.top,
        Math.max(0, width - compoundPadding.left - compoundPadding.right),
        Math.max(0, boxHeight),
      );
      ctx.clip();
    }
    const baseLeft = compoundPadding.left + compoundLeftDrawable;
    const baseRight = width - compoundPadding.right - compoundRightDrawable;
    for (let i = 0; i < contentLines.length; i++) {
      const line = contentLines[i];
      const lineWidth = this.measureText(line);
      let x = baseLeft;
      if ((gravity & 0x07) === 0x01) {
        x = baseLeft + (baseRight - baseLeft - lineWidth) / 2;
      } else if ((gravity & 0x07) === 0x05) {
        x = baseRight - lineWidth;
      }
      const baseline = compoundPadding.top + voffset + firstBaselineOffset + i * lineHeight;
      canvas.drawText(line, x, baseline, paint);
    }
    if (ctx) ctx.restore();

    for (let i = 0; i < 4; i++) {
      const drawable = this.compoundDrawables[i];
      const size = compoundDrawableSize(drawable);
      if (!size) continue;
      let left = 0;
      let top = 0;
      if (i === 0) {
        left = this.paddingLeft;
        top = (height - size.height) / 2;
      } else if (i === 3) {
        left = width - this.paddingRight - size.width;
        top = (height - size.height) / 2;
      } else if (i === 1) {
        left = (width - size.width) / 2;
        top = this.paddingTop;
      } else {
        left = (width - size.width) / 2;
        top = height - this.paddingBottom - size.height;
      }
      drawDrawable(canvas.context, drawable, {
        left, top, right: left + size.width, bottom: top + size.height,
      }, { vm: this.vm || this.$vm });
    }
  }
}

export class Button extends TextView {
  constructor(context = null) {
    super(context);
    this.clickable = true;
    this.focusable = true;
    this.textAllCaps = true;
    this.textSize = 14 * this.getDensity();
    this.textPaint.textSize = this.textSize;
    this.textColor = themeColorOf(this, 'textColorPrimary', 0xde000000);
    this.gravity = CENTER;
    this.minHeight = Math.round(48 * this.getDensity());
    this.minWidth = Math.round(88 * this.getDensity());
    this.background = defaultButtonBackground(this);
    applyBackgroundPadding(this, this.background);
    this.pressedScale = 1;
    this.backgroundTint = null;
    this.layoutDirty = true;
  }

  performClick() {
    const result = super.performClick();
    if (result) {
      this.pressedScale = 0.97;
      setTimeout(() => {
        this.pressedScale = 1;
        this.invalidate();
      }, 110);
    }
    return result;
  }

  onDraw(canvas) {
    super.onDraw(canvas);
  }
}

/** CompoundButton 家族：视觉上复用 Button，但保留各自 descriptor 供 instance-of 与点击派发。 */
export class RadioButton extends Button {
  constructor(context = null) {
    super(context);
    this.$descriptor = 'Landroid/widget/RadioButton;';
    this.checked = false;
    // CompoundButton 没有 Button 的实心圆角底：真实控件是单选/勾选图标 + 透明底。
    // 继承 Button 会带上 defaultButtonBackground，在深色表单里画出整条亮灰色块。
    this.background = null;
  }
}

export class CheckBox extends Button {
  constructor(context = null) {
    super(context);
    this.$descriptor = 'Landroid/widget/CheckBox;';
    this.checked = false;
    this.background = null;
  }
}

export class ToggleButton extends Button {
  constructor(context = null) {
    super(context);
    this.$descriptor = 'Landroid/widget/ToggleButton;';
    this.checked = false;
  }
}

export class Switch extends Button {
  constructor(context = null) {
    super(context);
    this.$descriptor = 'Landroid/widget/Switch;';
    this.checked = false;
    this.background = null;
  }
}

export class EditText extends TextView {
  constructor(context = null) {
    super(context);
    this.editable = true;
    this.hintText = '';
    this.inputType = 1;
    this.focused = false;
    this.focusable = true;
    this.focusableInTouchMode = true;
    this.clickable = true;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.showCursor = false;
    this.cursorVisible = true;
    this.cursorBlinkTimer = null;
  }

  onTouchEvent(event) {
    if (!this.enabled) return super.onTouchEvent(event);
    if (event.action === 'down') {
      this.requestFocus();
      this.showKeyboard();
      this.pressed = true;
      return true;
    }
    if (event.action === 'up') {
      this.pressed = false;
      this.invalidate();
      return true;
    }
    return super.onTouchEvent(event);
  }

  requestFocus() {
    const focused = super.requestFocus();
    if (focused) {
      this.selectionStart = this.selectionEnd = this.getText().length;
      this.startCursorBlink();
    }
    return focused;
  }

  clearFocus() {
    const had = this.focused;
    super.clearFocus();
    if (had) {
      this.showCursor = false;
      this.stopCursorBlink();
    }
  }

  startCursorBlink() {
    this.showCursor = true;
    this.cursorVisible = true;
    this.stopCursorBlink();
    if (typeof setInterval === 'function') {
      this.cursorBlinkTimer = setInterval(() => {
        this.cursorVisible = !this.cursorVisible;
        this.invalidate();
      }, 500);
    }
  }

  stopCursorBlink() {
    if (this.cursorBlinkTimer !== null) {
      clearInterval(this.cursorBlinkTimer);
      this.cursorBlinkTimer = null;
    }
  }

  showKeyboard() {
    const screen = this.vm?.screen;
    if (screen?.showKeyboard) {
      screen.showKeyboard(this);
    }
  }

  getSelectionStart() {
    return this.selectionStart ?? this.getText().length;
  }

  getSelectionEnd() {
    return this.selectionEnd ?? this.getText().length;
  }

  setSelection(index) {
    const length = this.getText().length;
    const clamped = Math.max(0, Math.min(length, index | 0));
    this.selectionStart = clamped;
    this.selectionEnd = clamped;
    this.invalidate();
  }

  onDraw(canvas) {
    super.onDraw(canvas);
    if (!this.showCursor || !this.cursorVisible) return;
    const ctx = canvas.context;
    if (!ctx) return;
    const text = this.getText() || '';
    const caret = Math.min(this.selectionEnd ?? text.length, text.length);
    const measured = measureTextWidth(text.slice(0, caret), this.textSize, this.typeface);
    const x = this.paddingLeft + measured;
    const height = this.textSize * 1.2;
    const top = Math.max(this.paddingTop, (this.getHeight() - height) / 2);
    ctx.save();
    ctx.fillStyle = cssColor(this.textColor, 0.85);
    ctx.fillRect(x, top, Math.max(1, this.textSize * 0.06), height);
    ctx.restore();
  }
}

const SCALE_TYPES = ['matrix', 'fitXY', 'fitStart', 'fitCenter', 'fitEnd', 'center', 'centerCrop', 'centerInside'];
const SCALE_ORDINALS = {
  0: 'matrix', 1: 'fitXY', 2: 'fitStart', 3: 'fitCenter', 4: 'fitEnd', 5: 'center', 6: 'centerCrop', 7: 'centerInside',
};

function normalizeScaleType(value) {
  if (value === null || value === undefined) return 'fitCenter';
  if (typeof value === 'number') return SCALE_ORDINALS[value] || 'fitCenter';
  const text = String(value);
  if (/^\d+$/.test(text)) return SCALE_ORDINALS[Number(text)] || 'fitCenter';
  const index = SCALE_TYPES.findIndex((name) => name.toLowerCase() === text.toLowerCase().replace(/[_-]/g, ''));
  if (index >= 0) return SCALE_TYPES[index];
  return 'fitCenter';
}

function createOffscreenContext(sourceCtx, width, height) {
  try {
    if (typeof document !== 'undefined' && document.createElement) {
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width));
      canvas.height = Math.max(1, Math.round(height));
      return canvas.getContext('2d');
    }
    const Ctor = sourceCtx?.canvas?.constructor;
    if (Ctor) {
      const canvas = new Ctor(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
      return canvas.getContext('2d');
    }
  } catch (_) {
    void _;
  }
  return null;
}

function drawDexDrawableCentered(ctx, drawable, target, vm, view) {
  const width = Math.max(1, Math.round(target.right - target.left));
  const height = Math.max(1, Math.round(target.bottom - target.top));
  const pad = Math.max(width, height);
  const surfaceWidth = width + pad * 2;
  const surfaceHeight = height + pad * 2;
  const offscreen = createOffscreenContext(ctx, surfaceWidth, surfaceHeight);
  if (!offscreen) {
    drawDrawable(ctx, drawable, target, { vm, state: view.drawableStateMap(), stateSet: view.drawableState() });
    return;
  }
  drawDrawable(offscreen, drawable, { left: pad, top: pad, right: pad + width, bottom: pad + height }, {
    vm,
    state: view.drawableStateMap(),
    stateSet: view.drawableState(),
  });
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  try {
    const data = offscreen.getImageData(0, 0, surfaceWidth, surfaceHeight).data;
    for (let y = 0; y < surfaceHeight; y++) {
      for (let x = 0; x < surfaceWidth; x++) {
        if (data[(y * surfaceWidth + x) * 4 + 3] === 0) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  } catch (_) {
    minX = maxX = minY = maxY = -1;
  }
  if (maxX < 0) {
    drawDrawable(ctx, drawable, target, { vm, state: view.drawableStateMap(), stateSet: view.drawableState() });
    return;
  }
  const inkWidth = maxX - minX + 1;
  const inkHeight = maxY - minY + 1;
  const dx = target.left + Math.round((width - inkWidth) / 2) - minX;
  const dy = target.top + Math.round((height - inkHeight) / 2) - minY;
  ctx.drawImage(offscreen.canvas, dx, dy);
}

export class ImageView extends View {
  constructor(context = null) {
    super(context);
    this.drawable = null;
    this.scaleType = 'fitCenter';
    this.adjustViewBounds = false;
    this.cropToPadding = false;
    this.maxWidth = 0;
    this.maxHeight = 0;
    this.imageAlpha = 255;
    this.colorFilter = null;
    this.imageState = null;
    this.baseline = -1;
    this.baselineAlignBottom = false;
    this.imageTransform = null;
  }

  setImageDrawable(drawable) {
    this.drawable = drawable;
    this.invalidate();
    return this;
  }

  setImageResource(resId) {
    const resources = this.getResources();
    if (resources) this.drawable = resources.getDrawable(resId);
    this.invalidate();
    return this;
  }

  setImageBitmap(bitmap) {
    this.drawable = { type: 'bitmap', bitmap };
    this.invalidate();
    return this;
  }

  setImageState(state, merge) {
    const current = Array.isArray(this.imageState) ? this.imageState : [];
    this.imageState = merge ? [...current, ...(state?.$data ?? state ?? [])] : [...(state?.$data ?? state ?? [])];
    this.refreshDrawableState();
  }

  setFrame(left, top, right, bottom) {
    if (typeof super.setFrame === 'function') return super.setFrame(left, top, right, bottom);
    this.left = left;
    this.top = top;
    this.right = right;
    this.bottom = bottom;
    return true;
  }

  /** 对应 AOSP ImageView.animateTransform：对 drawable 应用矩阵变换后重绘。 */
  animateTransform(matrix) {
    const peer = matrix?.$peer || matrix;
    if (!peer) return;
    const values = typeof peer.getValues === 'function'
      ? peer.getValues()
      : (peer.values ?? peer.$values ?? null);
    this.imageTransform = Array.isArray(values) ? [...values] : null;
    this.invalidate();
  }

  setBaseline(baseline) {
    this.baseline = Number(baseline) | 0;
  }

  setBaselineAlignBottom(aligned) {
    this.baselineAlignBottom = !!aligned;
    this.requestLayout();
  }

  getBaselineAlignBottom() {
    return this.baselineAlignBottom;
  }

  setColorFilter(color, mode) {
    if (color && typeof color === 'object' && !mode) {
      this.colorFilter = color;
    } else {
      this.colorFilter = { type: 'color', color: Number(color) >>> 0, mode: mode ?? null };
    }
    this.invalidate();
  }

  clearColorFilter() {
    this.colorFilter = null;
    this.invalidate();
  }

  getColorFilter() {
    return this.colorFilter && this.colorFilter.type !== 'color' ? this.colorFilter : null;
  }

  setAlpha(alpha) {
    this.imageAlpha = Math.max(0, Math.min(255, Number(alpha) | 0));
    this.invalidate();
  }

  getImageAlpha() {
    return this.imageAlpha;
  }

  getBaseline() {
    return this.baseline;
  }

  setScaleType(scaleType) {
    const next = normalizeScaleType(scaleType);
    if (next === this.scaleType) return this;
    this.scaleType = next;
    this.requestLayout();
    this.invalidate();
    return this;
  }

  getScaleType() {
    return this.scaleType;
  }

  setAdjustViewBounds(adjust) {
    this.adjustViewBounds = !!adjust;
    return this;
  }

  setMaxWidth(width) {
    this.maxWidth = Number(width) || 0;
    return this;
  }

  setMaxHeight(height) {
    this.maxHeight = Number(height) || 0;
    return this;
  }

  setCropToPadding(crop) {
    this.cropToPadding = !!crop;
    return this;
  }

  getDrawable() {
    return this.drawable;
  }

  drawableIntrinsicSize() {
    const drawable = this.drawable;
    if (!drawable || typeof drawable !== 'object') return null;
    if (drawable.type === 'bitmap' && drawable.bitmap?.width) {
      return { width: drawable.bitmap.width, height: drawable.bitmap.height };
    }
    if (drawable.type === 'xml' && drawable.xml?.name === 'vector') {
      const size = vectorIntrinsicSize(drawable);
      if (size) return size;
    }
    if (drawable.$peer || (!drawable.type && (this.$vm || this.vm))) {
      const peer = drawable.$peer;
      // Java 侧 Drawable 对象（DrawableCompat.wrap / ConstantState.newDrawable 等）
      // 真正的宿主描述（bitmap/vector）挂在 peer.resource 上，先按它量；
      // 否则矢量图标拿不到固有尺寸，ImageView 会直接跳过绘制。
      const resource = peer?.resource;
      if (resource && typeof resource === 'object') {
        if (resource.type === 'bitmap' && resource.bitmap?.width) {
          return { width: resource.bitmap.width, height: resource.bitmap.height };
        }
        if (resource.type === 'xml' && resource.xml?.name === 'vector') {
          const size = vectorIntrinsicSize(resource);
          if (size) return size;
        }
      }
      if (peer?.intrinsicWidth > 0 && peer?.intrinsicHeight > 0) {
        return { width: peer.intrinsicWidth, height: peer.intrinsicHeight };
      }
      const vm = this.$vm || this.vm;
      if (vm?.invokeByName) {
        try {
          const width = Number(vm.invokeByName('getIntrinsicWidth', '()I', drawable, []));
          const height = Number(vm.invokeByName('getIntrinsicHeight', '()I', drawable, []));
          if (width > 0 && height > 0) return { width, height };
        } catch (_) {}
      }
      if (peer?.image?.width) return { width: peer.image.width, height: peer.image.height };
    }
    const root = drawable.$peer?.root || drawable.$peer?.xml || drawable.xml;
    if (root) {
      const size = vectorIntrinsicSize({ xml: root });
      if (size) return size;
    }
    return null;
  }

  onMeasure(widthSpec, heightSpec) {
    const intrinsic = this.drawableIntrinsicSize() || { width: 0, height: 0 };
    let desiredWidth = intrinsic.width + this.paddingLeft + this.paddingRight;
    let desiredHeight = intrinsic.height + this.paddingTop + this.paddingBottom;

    if (this.adjustViewBounds && intrinsic.width > 0 && intrinsic.height > 0) {
      const widthMode = MeasureSpec.getMode(widthSpec);
      const heightMode = MeasureSpec.getMode(heightSpec);
      if (widthMode === MeasureSpec.EXACTLY && heightMode !== MeasureSpec.EXACTLY) {
        const width = MeasureSpec.getSize(widthSpec);
        const contentWidth = Math.max(1, width - this.paddingLeft - this.paddingRight);
        desiredHeight = Math.ceil((contentWidth * intrinsic.height) / intrinsic.width) + this.paddingTop + this.paddingBottom;
      } else if (heightMode === MeasureSpec.EXACTLY && widthMode !== MeasureSpec.EXACTLY) {
        const height = MeasureSpec.getSize(heightSpec);
        const contentHeight = Math.max(1, height - this.paddingTop - this.paddingBottom);
        desiredWidth = Math.ceil((contentHeight * intrinsic.width) / intrinsic.height) + this.paddingLeft + this.paddingRight;
      }
    }
    if (this.maxWidth > 0) desiredWidth = Math.min(desiredWidth, this.maxWidth + this.paddingLeft + this.paddingRight);
    if (this.maxHeight > 0) desiredHeight = Math.min(desiredHeight, this.maxHeight + this.paddingTop + this.paddingBottom);

    let width = desiredWidth;
    let height = desiredHeight;
    const widthMode = MeasureSpec.getMode(widthSpec);
    const heightMode = MeasureSpec.getMode(heightSpec);
    if (widthMode === MeasureSpec.EXACTLY) width = MeasureSpec.getSize(widthSpec);
    else if (widthMode === MeasureSpec.AT_MOST) width = Math.min(desiredWidth, MeasureSpec.getSize(widthSpec));
    if (heightMode === MeasureSpec.EXACTLY) height = MeasureSpec.getSize(heightSpec);
    else if (heightMode === MeasureSpec.AT_MOST) height = Math.min(desiredHeight, MeasureSpec.getSize(heightSpec));
    width = Math.max(width, this.minWidth + this.paddingLeft + this.paddingRight);
    height = Math.max(height, this.minHeight + this.paddingTop + this.paddingBottom);
    this.setMeasuredDimension(width, height);
  }

  computeDrawRect(intrinsicWidth, intrinsicHeight) {
    const padL = this.paddingLeft;
    const padT = this.paddingTop;
    const vwidth = Math.max(0, this.getWidth() - padL - this.paddingRight);
    const vheight = Math.max(0, this.getHeight() - padT - this.paddingBottom);
    const dwidth = intrinsicWidth;
    const dheight = intrinsicHeight;
    if (dwidth <= 0 || dheight <= 0) return { left: padL, top: padT, width: vwidth, height: vheight };
    const scaleType = this.scaleType;
    if (scaleType === 'fitXY') return { left: padL, top: padT, width: vwidth, height: vheight };
    if (dwidth <= vwidth && dheight <= vheight && scaleType !== 'centerCrop') {
      // fits in the content box
      if (scaleType === 'matrix') return { left: padL, top: padT, width: dwidth, height: dheight };
      if (scaleType === 'center') {
        return { left: padL + Math.round((vwidth - dwidth) * 0.5), top: padT + Math.round((vheight - dheight) * 0.5), width: dwidth, height: dheight };
      }
    }
    switch (scaleType) {
      case 'matrix':
        return { left: padL, top: padT, width: dwidth, height: dheight };
      case 'center':
        return { left: padL + Math.round((vwidth - dwidth) * 0.5), top: padT + Math.round((vheight - dheight) * 0.5), width: dwidth, height: dheight };
      case 'centerCrop': {
        const scale = Math.max(vwidth / dwidth, vheight / dheight);
        const width = dwidth * scale;
        const height = dheight * scale;
        return { left: padL + Math.round((vwidth - width) * 0.5), top: padT + Math.round((vheight - height) * 0.5), width, height };
      }
      case 'centerInside': {
        const scale = (dwidth <= vwidth && dheight <= vheight) ? 1 : Math.min(vwidth / dwidth, vheight / dheight);
        const width = dwidth * scale;
        const height = dheight * scale;
        return { left: padL + Math.round((vwidth - width) * 0.5), top: padT + Math.round((vheight - height) * 0.5), width, height };
      }
      case 'fitStart':
      case 'fitCenter':
      case 'fitEnd': {
        const scale = Math.min(vwidth / dwidth, vheight / dheight);
        const width = dwidth * scale;
        const height = dheight * scale;
        let left = padL;
        if (scaleType === 'fitCenter') left = padL + (vwidth - width) / 2;
        else if (scaleType === 'fitEnd') left = padL + (vwidth - width);
        const top = padT + (vheight - height) / 2;
        return { left, top, width, height };
      }
      default:
        return { left: padL, top: padT, width: dwidth, height: dheight };
    }
  }

  onDraw(canvas) {
    const drawable = this.drawable;
    if (!drawable) return;
    const intrinsic = this.drawableIntrinsicSize();
    if (!intrinsic) {
      if (drawable.type === 'color') {
        canvas.context.save();
        canvas.context.fillStyle = cssColor(drawable.color);
        canvas.context.fillRect(this.paddingLeft, this.paddingTop, this.getWidth() - this.paddingLeft - this.paddingRight, this.getHeight() - this.paddingTop - this.paddingBottom);
        canvas.context.restore();
      }
      return;
    }
    const rect = this.computeDrawRect(intrinsic.width, intrinsic.height);
    const ctx = canvas.context;
    ctx.save();
    if (this.imageAlpha < 255) ctx.globalAlpha = (ctx.globalAlpha ?? 1) * (this.imageAlpha / 255);
    if (this.imageTransform) {
      const [a, b, c, d, e, f] = this.imageTransform;
      ctx.transform(a, b, c, d, e, f);
    }
    if (this.cropToPadding) {
      ctx.beginPath();
      ctx.rect(this.paddingLeft, this.paddingTop, this.getWidth() - this.paddingLeft - this.paddingRight, this.getHeight() - this.paddingTop - this.paddingBottom);
      ctx.clip();
    }
    const target = { left: rect.left, top: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height };
    // setImageTintList 的着色（Material 的 itemIconTint 等）按当前视图状态取色：
    // 矢量图标和位图都要渲染成主题色，否则深色底上图标不可见。
    const tint = this.imageTintList
      ? resolveStateListColor(this.imageTintList, viewStateSet(this))
      : undefined;
    if (drawable.type === 'bitmap' && drawable.bitmap?.image) {
      ctx.drawImage(drawable.bitmap.image, rect.left, rect.top, rect.width, rect.height);
    } else if (drawable.type === 'xml' && drawable.xml?.name === 'vector') {
      canvas.drawVector(tint !== undefined ? { ...drawable, tint } : drawable, rect.left, rect.top, rect.width, rect.height);
    } else {
      const vm = this.$vm || this.vm;
      if (drawable.$dexClass) drawDexDrawableCentered(ctx, drawable, target, vm, this);
      else drawDrawable(ctx, drawable, target, { vm, state: this.drawableStateMap(), stateSet: this.drawableState(), tint });
    }
    if (this.colorFilter) applyImageViewColorFilter(ctx, target, this.colorFilter);
    ctx.restore();
  }
}

/** 把 ImageView 的 colorFilter 转换成 Canvas2D 合成操作（SRC_IN/SRC_ATOP/MULTIPLY/SCREEN）。 */
function applyImageViewColorFilter(ctx, rect, filter) {
  const peer = filter?.$peer || filter;
  const color = typeof filter === 'object' ? peer?.color : filter;
  if (typeof color !== 'number') return;
  const mode = (peer?.mode?.$peer || peer?.mode)?.name || 'SRC_ATOP';
  const operation = mode === 'MULTIPLY' ? 'multiply' : (mode === 'SCREEN' ? 'screen' : 'source-atop');
  ctx.save();
  ctx.globalCompositeOperation = operation;
  ctx.fillStyle = colorToCss(color >>> 0);
  ctx.fillRect(rect.left, rect.top, rect.width, rect.height);
  ctx.restore();
}

function themeColorOf(view, key, fallback) {
  const vm = view?.$vm || view?.vm;
  const store = viewThemeAttributesFor(view) || view?.$themeAttributes || vm?.themeAttributes;
  if (!store) return fallback >>> 0;
  const direct = resolveThemeColorEntry(view, store, key);
  if (direct !== null) return direct >>> 0;
  const ref = store.$attrReferences?.[key];
  if (ref !== undefined) {
    const resolved = vm?.resources?.resolve?.(ref >>> 0);
    if (typeof resolved === 'number') return resolved >>> 0;
  }
  return fallback >>> 0;
}

export class ProgressBar extends View {
  constructor(context = null) {
    super(context);
    this.progress = 0;
    this.secondaryProgress = 0;
    this.max = 100;
    this.indeterminate = false;
    this.horizontal = false;
    this.progressTint = null;
    this.progressBackgroundTint = null;
    this.secondaryProgressTint = null;
    this.indeterminateTint = null;
    this.$indeterminateStart = 0;
    // VisualProgress：setProgress 之后用这些字段做帧间插值，避免进度条直接跳变。
    this.$visualProgress = null;
    this.$progressAnim = null;
  }

  getDensity() {
    const density = this.$vm?.resources?.displayMetrics?.density
      || this.vm?.resources?.displayMetrics?.density
      || this.context?.vm?.resources?.displayMetrics?.density
      || 1;
    return density;
  }

  get styleHorizontal() {
    return this.horizontal;
  }

  setStyleHorizontal(horizontal) {
    this.horizontal = !!horizontal;
    this.requestLayout();
    return this;
  }

  setProgress(value) {
    const next = Number(value) || 0;
    if (next === this.progress) return this;
    // 从当前显示值出发做插值；不确定进度条没有跳变问题。
    const start = this.visualProgress();
    const first = this.$visualProgress === null || this.$visualProgress === undefined;
    this.progress = next;
    // 首次设置（还没画过）直接生效：否则控件一出现就是 0 宽。
    if (first || this.indeterminate || start === next) {
      this.$progressAnim = null;
      this.$visualProgress = next;
    } else {
      this.$progressAnim = { from: start, to: next, start: Date.now() };
    }
    this.invalidate();
    return this;
  }

  /** 当前实际绘制的进度值：有动画时按时间在起止值之间插值。 */
  visualProgress() {
    const anim = this.$progressAnim;
    if (!anim) {
      const value = this.$visualProgress;
      return typeof value === 'number' && Number.isFinite(value) ? value : this.progress;
    }
    const duration = 250;
    const elapsed = Date.now() - anim.start;
    if (elapsed >= duration) {
      this.$progressAnim = null;
      this.$visualProgress = anim.to;
      return anim.to;
    }
    const t = Math.max(0, elapsed) / duration;
    // Material 的减速曲线（decelerate cubic），进度变化先快后慢。
    const eased = 1 - (1 - t) ** 3;
    const value = anim.from + (anim.to - anim.from) * eased;
    this.$visualProgress = value;
    return value;
  }

  getProgress() {
    return this.progress;
  }

  setSecondaryProgress(value) {
    this.secondaryProgress = Number(value) || 0;
    this.invalidate();
    return this;
  }

  getSecondaryProgress() {
    return this.secondaryProgress;
  }

  setMax(value) {
    const next = Number(value) || 0;
    if (next === this.max) return this;
    this.max = next;
    this.progress = Math.min(this.progress, next);
    this.invalidate();
    return this;
  }

  getMax() {
    return this.max;
  }

  setMin(value) {
    this.min = Number(value) || 0;
    return this;
  }

  setIndeterminate(value) {
    this.indeterminate = !!value;
    if (value) this.$indeterminateStart = Date.now();
    this.requestLayout();
    this.invalidate();
    return this;
  }

  isIndeterminate() {
    return this.indeterminate;
  }

  setProgressTintList(list) { this.progressTint = list; this.invalidate(); return this; }
  setProgressBackgroundTintList(list) { this.progressBackgroundTint = list; this.invalidate(); return this; }
  setSecondaryProgressTintList(list) { this.secondaryProgressTint = list; this.invalidate(); return this; }
  setIndeterminateTintList(list) { this.indeterminateTint = list; this.invalidate(); return this; }
  setProgressTintListColor(color) { this.progressTint = color >>> 0; this.invalidate(); return this; }

  progressFraction(value = this.progress) {
    const range = (this.max || 0) - (this.min || 0);
    if (range <= 0) return 0;
    return Math.max(0, Math.min(1, (value - (this.min || 0)) / range));
  }

  onMeasure(widthSpec, heightSpec) {
    const density = this.getDensity();
    const horizontal = this.horizontal;
    const defaultWidth = horizontal ? 0 : 48 * density;
    const minWidth = this.minWidth || (horizontal ? 0 : 48 * density);
    const maxWidth = this.maxWidth || (horizontal ? Number.MAX_SAFE_INTEGER : 48 * density);
    const minHeight = this.minHeight || (horizontal ? 16 * density : 48 * density);
    const maxHeight = this.maxHeight || (horizontal ? 16 * density : 48 * density);
    let desiredWidth = Math.max(minWidth, Math.min(maxWidth, defaultWidth)) + this.paddingLeft + this.paddingRight;
    let desiredHeight = Math.max(minHeight, Math.min(maxHeight, horizontal ? 16 * density : 48 * density)) + this.paddingTop + this.paddingBottom;
    this.setMeasuredDimension(
      resolveSize(desiredWidth, widthSpec),
      resolveSize(desiredHeight, heightSpec),
    );
  }

  applyTint(color, tint) {
    if (tint === null || tint === undefined) return color >>> 0;
    if (typeof tint === 'number') return tint >>> 0;
    const peer = tint.$peer || tint;
    if (Array.isArray(peer.colors) && peer.colors.length) return peer.colors[0] >>> 0;
    if (typeof peer.color === 'number') return peer.color >>> 0;
    return color >>> 0;
  }

  onDraw(canvas) {
    const ctx = canvas.context;
    const width = this.getWidth();
    const height = this.getHeight();
    const density = this.getDensity();
    const accent = themeColorOf(this, 'colorControlActivated', themeColorOf(this, 'colorAccent', 0xff1a73e8));
    const trackColor = themeColorOf(this, 'colorProgressBackgroundNormal', 0x1f000000);
    ctx.save();
    if (this.horizontal) {
      this.drawHorizontal(ctx, width, height, density, accent, trackColor);
    } else {
      this.drawCircular(ctx, width, height, density, accent, trackColor);
    }
    ctx.restore();
    if (this.indeterminate || this.$progressAnim) {
      // 不确定态与进度插值都需要下一帧。
      this.invalidate();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => this.invalidate());
    }
  }

  drawHorizontal(ctx, width, height, density, accent, trackColor) {
    const trackHeight = 4 * density;
    const top = (height - trackHeight) / 2;
    const left = this.paddingLeft;
    const right = width - this.paddingRight;
    const span = Math.max(0, right - left);
    const primary = this.applyTint(accent, this.progressTint);
    const secondary = this.applyTint(accent, this.secondaryProgressTint);
    const background = this.applyTint(trackColor, this.progressBackgroundTint);
    ctx.fillStyle = cssColor(background);
    ctx.fillRect(left, top, span, trackHeight);
    const secondaryWidth = span * this.progressFraction(this.secondaryProgress);
    if (secondaryWidth > 0) {
      ctx.fillStyle = cssColor(secondary);
      ctx.fillRect(left, top, secondaryWidth, trackHeight);
    }
    const primaryWidth = span * this.progressFraction(this.visualProgress());
    if (primaryWidth > 0) {
      ctx.fillStyle = cssColor(primary);
      ctx.fillRect(left, top, primaryWidth, trackHeight);
    }
  }

  drawCircular(ctx, width, height, density, accent, trackColor) {
    const strokeWidth = 4 * density;
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.max(0, Math.min(width, height) / 2 - strokeWidth);
    const primary = this.applyTint(accent, this.indeterminate ? (this.indeterminateTint ?? this.progressTint) : this.progressTint);
    const background = this.applyTint(trackColor, this.progressBackgroundTint);
    ctx.lineWidth = strokeWidth;
    ctx.lineCap = 'butt';
    if (!this.indeterminate) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.strokeStyle = cssColor(background);
      ctx.stroke();
      const fraction = this.progressFraction(this.visualProgress());
      if (fraction > 0) {
        ctx.beginPath();
        ctx.arc(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * fraction);
        ctx.strokeStyle = cssColor(primary);
        ctx.stroke();
      }
      return;
    }
    const now = Date.now();
    const rotation = (((now - (this.$indeterminateStart || now)) % 4444) / 4444) * 720;
    const trim = ((now - (this.$indeterminateStart || now)) % 1333) / 1333;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = cssColor(background);
    ctx.stroke();
    const start = (rotation - 90) * Math.PI / 180;
    const sweep = Math.PI * 2 * 0.75;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, start, start + sweep * Math.max(0.05, trim));
    ctx.strokeStyle = cssColor(primary);
    ctx.stroke();
  }
}

export class ScrollView extends View {
  constructor(context = null) {
    super(context);
    this.child = null;
    this.scrollX = 0;
    this.scrollY = 0;
    this.scrollRange = 0;
    this.horizontalScrollBarEnabled = false;
  }

  addView(child) {
    this.child = child;
    child.parent = this;
    this.requestLayout();
    return this;
  }

  getChildCount() {
    return this.child ? 1 : 0;
  }

  getChildAt(index) {
    return index === 0 ? this.child : null;
  }

  onMeasure(widthSpec, heightSpec) {
    const width = MeasureSpec.getSize(widthSpec);
    const height = MeasureSpec.getSize(heightSpec);
    if (this.child) {
      // AOSP ScrollView.measureChild：宽度按 getChildMeasureSpec（MATCH_PARENT → EXACTLY），
      // 高度始终用 UNSPECIFIED，让子项按内容自由伸展。
      const lp = this.child.layoutParams || {};
      const childWidthSpec = getChildMeasureSpec(
        widthSpec,
        this.paddingLeft + this.paddingRight,
        typeof lp.width === 'number' ? lp.width : -2
      );
      this.child.measure(
        childWidthSpec,
        MeasureSpec.makeMeasureSpec(height, MeasureSpec.UNSPECIFIED)
      );
    }
    this.setMeasuredDimension(width, height);
  }

  onLayout(changed, left, top, right, bottom) {
    if (this.child) {
      this.child.layout(
        this.paddingLeft,
        this.paddingTop,
        this.paddingLeft + this.child.getMeasuredWidth(),
        this.paddingTop + this.child.getMeasuredHeight()
      );
      this.scrollRange = Math.max(0, this.child.getMeasuredHeight() - (bottom - top));
    }
  }

  scrollTo(x, y) {
    const nextY = Math.max(0, Math.min(this.scrollRange, y));
    const changed = nextY !== this.scrollY;
    this.scrollX = x;
    this.scrollY = nextY;
    if (changed) this.awakenScrollBars();
    this.invalidate();
  }

  computeVerticalScrollRange() {
    const content = this.child
      ? this.paddingTop + this.child.getMeasuredHeight() + this.paddingBottom
      : 0;
    return Math.max(content, this.getHeight());
  }

  computeVerticalScrollOffset() {
    return this.scrollY | 0;
  }

  computeVerticalScrollExtent() {
    return Math.max(0, this.getHeight() - this.paddingTop - this.paddingBottom);
  }

  findViewById(id) {
    if (this.id === id) return this;
    return this.child ? this.child.findViewById(id) : null;
  }

  dispatchDraw(canvas) {
    if (!this.child) return;
    canvas.save();
    canvas.translate(0, -this.scrollY);
    this.child.draw(canvas);
    canvas.restore();
  }

  dispatchTouchEvent(event) {
    if (this.visibility !== VISIBILITY.VISIBLE) return false;
    if (this.listeners.touch && this.listeners.touch(this, event)) return true;
    if (this.onTouchEvent(event)) return true;
    if (this.child && this.child.visibility === VISIBILITY.VISIBLE) {
      const x = event.x - this.child.left - this.child.translationX;
      const y = event.y - this.child.top - this.child.translationY + this.scrollY;
      if (x >= 0 && y >= 0 && x < this.child.getWidth() && y < this.child.getHeight()) {
        if (this.child.dispatchTouchEvent({ ...event, x, y })) return true;
      }
    }
    return false;
  }
}

function buttonBackgroundShape(normalColor) {
  const elem = (name, attrs, children = []) => ({ type: 'element', name, attrs, children });
  return elem('shape', [], [
    elem('solid', [{ name: 'color', value: normalColor >>> 0 }]),
    elem('corners', [{ name: 'radius', value: '2dp' }]),
    elem('padding', [
      { name: 'left', value: '8dp' },
      { name: 'top', value: '4dp' },
      { name: 'right', value: '8dp' },
      { name: 'bottom', value: '4dp' },
    ]),
  ]);
}

function defaultButtonBackground(view) {
  const normal = themeColorOf(view, 'colorButtonNormal', 0xffd6d7d7);
  const rippleColor = themeColorOf(view, 'colorControlHighlight', 0x33000000);
  const elem = (name, attrs, children = []) => ({ type: 'element', name, attrs, children });
  return {
    type: 'xml',
    xml: elem('ripple', [{ name: 'color', value: rippleColor >>> 0 }], [
      elem('item', [], [
        elem('inset', [
          { name: 'insetLeft', value: '4dp' },
          { name: 'insetTop', value: '6dp' },
          { name: 'insetRight', value: '4dp' },
          { name: 'insetBottom', value: '6dp' },
        ], [buttonBackgroundShape(normal)]),
      ]),
    ]),
  };
}

export class WebView extends View {
  constructor(context = null) {
    super(context);
    this.url = '';
    this.html = '';
    this.title = '';
    this.webViewClient = null;
    this.webChromeClient = null;
    this.history = [];
    this.historyIndex = -1;
    this.paused = false;
    this.contentWidth = 0;
    this.touchIconUrl = '';
    this.visibleTitleHeight = 0;
    this.zoomControlsVisible = false;
    this.fullscreenChild = null;
    this.lastFindQuery = '';
    this.findMatches = 0;
    this.settings = {
      javaScriptEnabled: false,
      domStorageEnabled: false,
      databaseEnabled: false,
      useWideViewPort: false,
      loadWithOverviewMode: false,
      supportZoom: true,
      builtInZoomControls: false,
      displayZoomControls: true,
      setAllowFileAccessFromFileURLs: false,
      setAllowUniversalAccessFromFileURLs: false,
      javaScriptCanOpenWindowsAutomatically: false,
      loadsImagesAutomatically: true,
      mediaPlaybackRequiresUserGesture: true,
      mixedContentMode: 0,
      appCacheEnabled: false,
      cacheMode: -1,
      textZoom: 100,
      userAgentString: 'Mozilla/5.0 (Linux; Android 12; Browser) AppleWebKit/537.36',
    };
  }

  recordHistory(url, title = '') {
    const value = String(url ?? '');
    if (!value) return;
    const current = this.historyIndex >= 0 ? this.history[this.historyIndex] : null;
    if (current && current.url === value) {
      current.time = Date.now();
      return;
    }
    if (this.historyIndex < this.history.length - 1) this.history.splice(this.historyIndex + 1);
    this.history.push({ url: value, title: String(title || this.title || value), time: Date.now() });
    if (this.history.length > 100) this.history.shift();
    this.historyIndex = this.history.length - 1;
  }

  applyHistoryEntry() {
    const entry = this.history[this.historyIndex];
    if (!entry) return;
    this.url = entry.url;
    this.title = entry.title || this.title;
    this.onPageStarted(entry.url);
    this.invalidate();
  }

  canGoBack() {
    return this.historyIndex > 0;
  }

  canGoForward() {
    return this.historyIndex >= 0 && this.historyIndex < this.history.length - 1;
  }

  canGoBackOrForward(steps) {
    const target = this.historyIndex + (Number(steps) | 0);
    return this.history.length > 0 && target >= 0 && target < this.history.length;
  }

  goBack() {
    if (!this.canGoBack()) return false;
    this.historyIndex -= 1;
    this.applyHistoryEntry();
    return true;
  }

  goForward() {
    if (!this.canGoForward()) return false;
    this.historyIndex += 1;
    this.applyHistoryEntry();
    return true;
  }

  goBackOrForward(steps) {
    if (!this.canGoBackOrForward(steps)) return false;
    this.historyIndex += Number(steps) | 0;
    this.applyHistoryEntry();
    return true;
  }

  clearHistory() {
    const current = this.historyIndex >= 0 ? this.history[this.historyIndex] : null;
    this.history = current ? [current] : [];
    this.historyIndex = this.history.length ? 0 : -1;
  }

  snapshotState() {
    return {
      url: this.url,
      title: this.title,
      history: this.history.map((entry) => ({ ...entry })),
      historyIndex: this.historyIndex,
    };
  }

  restoreSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false;
    this.history = Array.isArray(snapshot.history) ? snapshot.history.map((entry) => ({ ...entry })) : [];
    this.historyIndex = Number.isInteger(snapshot.historyIndex) ? snapshot.historyIndex : this.history.length - 1;
    this.url = String(snapshot.url ?? '');
    this.title = String(snapshot.title ?? '');
    return true;
  }

  loadUrl(url) {
    this.url = String(url ?? '');
    this.recordHistory(this.url);
    this.onPageStarted(this.url);
    this.invalidate();
    return this;
  }

  loadData(data, mimeType, encoding) {
    this.html = String(data ?? '');
    this.recordHistory('about:blank');
    this.onPageStarted('about:blank');
    this.invalidate();
    return this;
  }

  loadDataWithBaseURL(baseUrl, data, mimeType, encoding, historyUrl) {
    this.url = String(baseUrl ?? '');
    this.html = String(data ?? '');
    this.recordHistory(historyUrl || this.url);
    this.onPageStarted(this.url);
    this.invalidate();
    return this;
  }

  drawVerticalScrollBar(canvas, left, top, right, bottom) {
    const ctx = canvas?.context;
    if (!ctx) return;
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.28)';
    ctx.fillRect(left, top, Math.max(2, right - left), Math.max(0, bottom - top));
    ctx.restore();
  }

  reload() {
    return this;
  }

  onPageStarted(url) {
    const client = this.webViewClient;
    if (client && typeof client.onPageStarted === 'function') {
      client.onPageStarted(this, url);
    }
  }

  getUrl() {
    return this.url;
  }

  getTitle() {
    return this.title;
  }

  onMeasure(widthSpec, heightSpec) {
    const width = resolveSize(320, widthSpec);
    const height = resolveSize(480, heightSpec);
    this.contentWidth = width;
    this.setMeasuredDimension(width, height);
  }

  onDraw(canvas) {
    const width = this.getWidth();
    const height = this.getHeight();
    const ctx = canvas.context;
    ctx.save();
    ctx.fillStyle = '#ffffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = '#ff5f6368';
    const paint = new Paint();
    paint.textSize = 14;
    paint.color = 0xff5f6368;
    const label = this.title || this.url || 'WebView';
    canvas.drawText(label, 12, Math.min(height, 30), paint);
    ctx.restore();
  }
}

export class AnalogClock extends View {
  onDraw(canvas) {
    const ctx = canvas.context;
    const width = this.getWidth();
    const height = this.getHeight();
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.max(1, Math.min(width, height) / 2 - 4);
    const now = new Date();
    const seconds = now.getSeconds();
    const minutes = now.getMinutes() + seconds / 60;
    const hours = (now.getHours() % 12) + minutes / 60;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#546e7a';
    ctx.lineWidth = 2;
    ctx.stroke();
    const hand = (angle, length, widthValue, color) => {
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = widthValue;
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.sin(angle) * length, -Math.cos(angle) * length);
      ctx.stroke();
    };
    hand((hours / 12) * Math.PI * 2, radius * 0.5, 4, '#263238');
    hand((minutes / 60) * Math.PI * 2, radius * 0.72, 3, '#37474f');
    hand((seconds / 60) * Math.PI * 2, radius * 0.82, 1, '#e53935');
    ctx.beginPath();
    ctx.fillStyle = '#263238';
    ctx.arc(0, 0, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

export class TimePicker extends View {
  onDraw(canvas) {
    const ctx = canvas.context;
    const width = this.getWidth();
    const height = this.getHeight();
    const cx = width / 2;
    const cy = height / 2;
    const radius = Math.max(1, Math.min(width, height) / 2 - 6);
    const hour = Number(this.hour ?? 0) % 12;
    const minute = Number(this.minute ?? 0) % 60;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#546e7a';
    ctx.lineWidth = 2;
    ctx.stroke();
    const hand = (angle, length, widthValue, color) => {
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = widthValue;
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.sin(angle) * length, -Math.cos(angle) * length);
      ctx.stroke();
    };
    hand(((hour + minute / 60) / 12) * Math.PI * 2, radius * 0.5, 4, '#263238');
    hand((minute / 60) * Math.PI * 2, radius * 0.74, 3, '#37474f');
    ctx.beginPath();
    ctx.fillStyle = '#263238';
    ctx.arc(0, 0, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

export class DatePicker extends TextView {
  constructor(context = null) {
    super(context);
    this.year = 1970;
    this.month = 0;
    this.day = 1;
    this.setText('1970-01-01');
  }

  setDate(year, month, day) {
    this.year = Number(year) || 0;
    this.month = Number(month) || 0;
    this.day = Number(day) || 1;
    this.setText(`${this.year}-${String(this.month + 1).padStart(2, '0')}-${String(this.day).padStart(2, '0')}`);
    this.invalidate?.();
  }
}

export class CalendarView extends View {
  constructor(context = null) {
    super(context);
    this.date = Date.now();
    this.firstDayOfWeek = 0;
  }

  setDate(millis) {
    this.date = Number(millis) || Date.now();
    this.invalidate?.();
  }

  onDraw(canvas) {
    const ctx = canvas.context;
    const width = this.getWidth();
    const height = this.getHeight();
    const date = new Date(this.date);
    const year = date.getFullYear();
    const month = date.getMonth();
    const first = new Date(year, month, 1);
    const start = (first.getDay() - (this.firstDayOfWeek | 0) + 7) % 7;
    const days = new Date(year, month + 1, 0).getDate();
    const cellWidth = width / 7;
    const cellHeight = (height - 32) / 6;
    ctx.save();
    ctx.fillStyle = '#263238';
    ctx.font = 'bold 14px sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(`${year}-${String(month + 1).padStart(2, '0')}`, width / 2, 18);
    ctx.font = '12px sans-serif';
    ctx.fillStyle = '#78909c';
    const weekNames = ['日', '一', '二', '三', '四', '五', '六'];
    for (let i = 0; i < 7; i += 1) ctx.fillText(weekNames[(i + (this.firstDayOfWeek | 0)) % 7], cellWidth * (i + 0.5), 34);
    ctx.font = '12px sans-serif';
    for (let day = 1; day <= days; day += 1) {
      const index = start + day - 1;
      const row = Math.floor(index / 7);
      const col = index % 7;
      const x = cellWidth * (col + 0.5);
      const y = 32 + cellHeight * (row + 0.5);
      if (day === date.getDate()) {
        ctx.fillStyle = '#00897b';
        ctx.beginPath();
        ctx.arc(x, y, Math.min(cellWidth, cellHeight) * 0.34, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
      } else {
        ctx.fillStyle = '#37474f';
      }
      ctx.fillText(String(day), x, y + 4);
    }
    ctx.restore();
  }
}

export class NumberPicker extends TextView {
  constructor(context = null) {
    super(context);
    this.value = 0;
    this.minValue = 0;
    this.maxValue = 0;
    this.wrapSelectorWheel = true;
    this.displayedValues = null;
    this.selectionDividerHeight = -1;
    this.pickerTextColor = 0xff000000;
    this.pickerTextSize = 0;
    this.onScrollListener = null;
    this.onLongPressUpdateInterval = 300;
    this.setText('0');
  }

  /** 值到展示文本：优先 displayedValues，其次 formatter 之外的十进制字符串。 */
  label(value) {
    const min = this.minValue | 0;
    const list = this.displayedValues;
    if (Array.isArray(list)) {
      const index = (value | 0) - min;
      if (index >= 0 && index < list.length) return String(list[index] ?? '');
    }
    return String(value);
  }

  /** 按 wrapSelectorWheel 把值收敛到 [minValue, maxValue]。 */
  clamp(value) {
    const min = this.minValue | 0;
    const max = this.maxValue | 0;
    const span = max - min + 1;
    if (span <= 0) return min;
    if (this.wrapSelectorWheel) return min + ((((value | 0) - min) % span) + span) % span;
    return Math.max(min, Math.min(max, value | 0));
  }

  setValue(value) {
    this.value = this.clamp(Number(value) || 0);
    this.setText(this.label(this.value));
    this.invalidate?.();
  }

  rowHeight() {
    const density = this.getDensity();
    const size = this.pickerTextSize || 24 * density;
    return size * 1.6;
  }

  onMeasure(widthSpec, heightSpec) {
    const density = this.getDensity();
    const size = this.pickerTextSize || 24 * density;
    const labels = [
      this.label(this.clamp(this.value - 1)),
      this.label(this.value),
      this.label(this.clamp(this.value + 1)),
    ];
    let width = 0;
    for (const label of labels) width = Math.max(width, measureTextWidth(label, size, this.fontSpec()));
    width = Math.ceil(width + 32 * density);
    const divider = Math.max(0, this.selectionDividerHeight);
    const height = Math.ceil(this.rowHeight() * 3 + divider);
    this.setMeasuredDimension(resolveSize(width, widthSpec), resolveSize(height, heightSpec));
  }

  onDraw(ctx) {
    const density = this.getDensity();
    const size = this.pickerTextSize || 24 * density;
    const row = this.rowHeight();
    const divider = Math.max(0, this.selectionDividerHeight);
    const width = this.getWidth();
    const contentHeight = this.getHeight() - divider;
    const centerY = contentHeight / 2;
    const font = this.fontSpec();
    const rows = [
      { label: this.label(this.clamp(this.value - 1)), y: centerY - row, alpha: 0.4, size: size * 0.8 },
      { label: this.label(this.value), y: centerY, alpha: 1, size },
      { label: this.label(this.clamp(this.value + 1)), y: centerY + row, alpha: 0.4, size: size * 0.8 },
    ];
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const baseAlpha = typeof ctx.globalAlpha === 'number' ? ctx.globalAlpha : 1;
    for (const item of rows) {
      ctx.globalAlpha = item.alpha * baseAlpha;
      ctx.fillStyle = colorToCss(this.pickerTextColor);
      ctx.font = `${Math.round(item.size)}px ${font}`;
      ctx.fillText(item.label, width / 2, item.y);
    }
    ctx.globalAlpha = baseAlpha;
    const dividerColor = this.$vm?.themeAttributes?.colorControlNormal;
    ctx.fillStyle = colorToCss(typeof dividerColor === 'number' ? dividerColor : 0x1f000000);
    const dividerHeight = Math.max(1, Math.round(density));
    ctx.fillRect(0, centerY - row / 2, width, dividerHeight);
    ctx.fillRect(0, centerY + row / 2 - dividerHeight, width, dividerHeight);
    ctx.restore();
  }
}
