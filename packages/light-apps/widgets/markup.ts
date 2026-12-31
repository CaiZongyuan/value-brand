import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from 'parse5'
import type { CSSProperties } from 'react'
import { widgetLimits } from './types.ts'

type Control = { type: 'input' | 'action' | 'plugin'; name: string; value: string; inputType?: string }
export type Chart = { kind: 'bar' | 'line' | 'donut'; field: string; label: string }
type Attributes = Partial<Record<string, string>>
export type MarkupNode = string | MarkupElement
export type MarkupElement = {
  tag: string
  key: string
  attrs: Attributes
  style?: CSSProperties
  children: MarkupNode[]
  chart?: Chart
  control?: Control
  options?: { value: string; label: string; disabled: boolean }[]
}

const tags = new Set([
  'html', 'head', 'title', 'body', 'main', 'header', 'footer', 'article', 'section', 'aside', 'div',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'span', 'strong', 'b', 'em', 'i', 'small',
  'mark', 's', 'del', 'u', 'sup', 'sub', 'time', 'code', 'pre', 'blockquote', 'figure', 'figcaption',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td',
  'form', 'fieldset', 'legend', 'label', 'input', 'select', 'option', 'textarea', 'button', 'output', 'progress', 'meter',
])
const attributes = new Set([
  'id', 'for', 'aria-label', 'name', 'type', 'value', 'placeholder', 'disabled', 'readonly', 'required',
  'min', 'max', 'step', 'maxlength', 'rows', 'checked', 'selected', 'colspan', 'rowspan', 'scope',
  'data-bind', 'data-action', 'data-plugin', 'data-input', 'data-ui', 'data-tone', 'data-chart',
])
const layouts = new Set(['hero', 'grid', 'card', 'metric', 'row', 'badge', 'muted', 'actions', 'primary', 'secondary'])
const tones = new Set(['blue', 'green', 'amber', 'rose', 'violet'])
const inputTypes = new Set([
  'text', 'number', 'range', 'checkbox', 'date', 'time', 'datetime-local', 'month', 'week', 'search', 'email', 'tel', 'url', 'color',
])
const plugins = new Set(['agent', 'device', 'calendar', 'web', 'mcp'])

function invalid(reason = '轻应用页面格式不符合要求，请简化布局和控件后重试。'): never {
  throw new Error(reason)
}

function field(name: string | undefined) {
  if (!name || !/^[\p{L}_][\p{L}\p{N}_-]{0,63}$/u.test(name) || name === 'prototype' || Object.hasOwn(Object.prototype, name)) invalid()
  return name
}

const keywords: Record<string, string[]> = {
  display: ['block', 'inline', 'inline-block', 'flex', 'inline-flex', 'grid'],
  'flex-direction': ['row', 'column', 'row-reverse', 'column-reverse'],
  'flex-wrap': ['wrap', 'nowrap'],
  'align-items': ['start', 'end', 'center', 'flex-start', 'flex-end', 'baseline', 'stretch'],
  'justify-content': ['start', 'end', 'center', 'flex-start', 'flex-end', 'space-between', 'space-around', 'space-evenly'],
  'text-align': ['start', 'end', 'left', 'right', 'center'],
  'font-weight': ['normal', 'bold', '100', '200', '300', '400', '500', '600', '700', '800', '900'],
  'white-space': ['normal', 'pre-wrap', 'nowrap'],
}

function color(value: string) {
  return /^(?:#[a-f\d]{3,4}|#[a-f\d]{6}|#[a-f\d]{8}|[a-z]{3,20}|(?:rgba?|hsla?)\([\d.,% /]{5,48}\))$/.test(value)
}

function cssLength(value: string, max: number) {
  if (value === '0') return true
  const match = /^(\d{1,4}(?:\.\d{1,3})?|\.\d{1,3})(px|rem|em|%)$/.exec(value)
  if (!match) return false
  const limit = match[2] === '%' ? 100 : match[2] === 'px' ? max : max / 16
  return Number(match[1]) <= limit
}

function allowedStyle(property: string, value: string) {
  if (Object.hasOwn(keywords, property)) return keywords[property].includes(value)
  if (/^(?:color|background-color|border-color|accent-color)$/.test(property)) return color(value)
  if (/^border(?:-(?:top|bottom|left|right))?$/.test(property)) {
    const border = /^\dpx (?:solid|dashed|dotted) (.+)$/.exec(value)
    return value === 'none' || value === '0' || (border !== null && color(border[1]))
  }
  if (/^(?:min-|max-)?(?:width|height)$/.test(property) || property === 'flex-basis') return value === 'auto' || cssLength(value, 768)
  if (/^(?:(?:margin|padding)(?:-(?:top|bottom|left|right|inline|block))?|(?:row-|column-)?gap|border-radius)$/.test(property)) {
    const parts = value.split(' ')
    const max = property === 'border-radius' ? 9999 : 96
    return parts.length <= 4 && parts.every(part => (property.startsWith('margin') && part === 'auto') || cssLength(part, max))
  }
  if (property === 'font-size') {
    const min = value.endsWith('rem') ? 0.7 : 10
    return (value.endsWith('px') || value.endsWith('rem')) && cssLength(value, 48) && parseFloat(value) >= min
  }
  if (property === 'line-height') return /^[12](?:\.\d{1,2})?$/.test(value)
  if (property === 'flex-grow' || property === 'flex-shrink') return /^\d$/.test(value)
  if (property === 'flex') {
    if (value === 'auto' || value === 'none') return true
    const flex = /^\d(?: \d)?(?: (.+))?$/.exec(value)
    return flex !== null && (!flex[1] || flex[1] === 'auto' || cssLength(flex[1], 768))
  }
  return false
}

function inlineStyle(source: string): CSSProperties {
  const declarations = source.split(';').filter(part => part.trim())
  if (source.length > 1024 || declarations.length > 24) invalid()
  const style: Record<string, string> = {}
  for (const declaration of declarations) {
    const parts = declaration.toLowerCase().split(':')
    if (parts.length !== 2) invalid()
    const name = parts[0].trim()
    const property = name === 'background' ? 'background-color' : name
    const value = parts[1].trim().replace(/\s+/g, ' ')
    // Fonts always come from the host, including when a model adds its own font stack.
    if (property === 'font-family') continue
    if (!allowedStyle(property, value)) {
      const label = /^[a-z-]{1,40}$/.test(property) ? property : 'style'
      invalid('不支持此样式或取值（' + label + '），请删除该样式并使用默认布局。')
    }
    style[property.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value
  }
  return style
}

function readAttributes(element: DefaultTreeAdapterTypes.Element) {
  const attrs: Attributes = {}
  let style: CSSProperties | undefined
  if (element.attrs.length > 24) invalid()
  for (const { name, value } of element.attrs) {
    if (value.length > widgetLimits.request) invalid()
    if (name === 'style') style = inlineStyle(value)
    else if (name === 'class' || name === 'title' || name === 'lang' || name === 'autocomplete') continue
    else if (attributes.has(name)) attrs[name] = value
    else invalid('请移除不支持的控件属性（' + name.slice(0, 48) + '）。')
  }
  if (attrs['data-bind'] !== undefined) field(attrs['data-bind'])
  if (attrs['data-ui'] !== undefined && !layouts.has(attrs['data-ui'])) invalid('请使用支持的 data-ui 布局。')
  if (attrs['data-tone'] !== undefined && !tones.has(attrs['data-tone'])) invalid('请使用支持的 data-tone 颜色。')
  if (attrs.name !== undefined) field(attrs.name)
  const buttonOnly = ['data-action', 'data-plugin', 'data-input']
  if (element.tagName !== 'button' && buttonOnly.some(name => attrs[name] !== undefined)) invalid()
  return { attrs, style }
}

function textOnly(children: MarkupNode[]) {
  if (children.some(node => typeof node !== 'string')) invalid()
  return children.join('')
}

function readChart(element: DefaultTreeAdapterTypes.Element, attrs: Attributes): Chart | undefined {
  const kind = attrs['data-chart']
  if (kind === undefined) return
  if (kind !== 'bar' && kind !== 'line' && kind !== 'donut') invalid('data-chart 仅支持 bar、line 和 donut。')
  const label = attrs['aria-label']?.trim()
  const data = attrs['data-bind']
  const empty = element.childNodes.every(node => 'value' in node && !node.value.trim())
  if (element.tagName !== 'div' || !empty || !data || !label || label.length > widgetLimits.title) {
    invalid('请在空 div 上用 data-bind 绑定图表，并用 aria-label 设置 1–80 字的标题。')
  }
  return { kind, field: data, label }
}

function readControl(element: MarkupElement): Control | undefined {
  const { tag, attrs, children } = element
  if (tag === 'button') {
    const plugin = attrs['data-plugin']
    if (plugin !== undefined) {
      if (!plugins.has(plugin) || attrs['data-action'] !== undefined) invalid()
      return { type: 'plugin', name: plugin, value: attrs['data-input'] === undefined ? '' : field(attrs['data-input']) }
    }
    if (attrs['data-input'] !== undefined) invalid()
    if (!attrs['data-action']) invalid('请为按钮指定 data-action 或 data-plugin。')
    return { type: 'action', name: field(attrs['data-action']), value: attrs.value ?? '' }
  }
  if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return
  const name = field(attrs.name)
  const inputType = tag === 'input' ? attrs.type?.toLowerCase() || 'text' : tag
  if (tag === 'input' && !inputTypes.has(inputType)) invalid()
  let value = attrs.value ?? ''
  if (inputType === 'checkbox') value = String(attrs.checked !== undefined)
  if (inputType === 'range' && !value) {
    const min = Number(attrs.min ?? 0)
    const max = Number(attrs.max ?? 100)
    if (!Number.isFinite(min) || !Number.isFinite(max)) invalid()
    value = String(Math.max(min, min / 2 + max / 2))
  }
  if (inputType === 'textarea') value = textOnly(children) || value
  if (inputType === 'select') {
    let selected: string | undefined
    const options = children.map(child => {
      if (typeof child === 'string' || child.tag !== 'option') invalid()
      const label = textOnly(child.children).trim()
      const value = child.attrs.value ?? label
      if (child.attrs.selected !== undefined) selected = value
      return { label, value, disabled: child.attrs.disabled !== undefined }
    })
    if (new Set(options.map(option => option.value)).size !== options.length) invalid()
    element.options = options
    value = attrs.value ?? selected ?? options.find(option => !option.disabled)?.value ?? ''
  }
  if (value.length > widgetLimits.request) invalid()
  return { type: 'input', name, value, inputType }
}

export function parseMarkup(html: string) {
  if (typeof html !== 'string' || html.length > widgetLimits.html) invalid()
  let elements = 0
  const document = parse(html, {
    treeAdapter: {
      ...defaultTreeAdapter,
      createElement(tag, namespace, attrs) {
        if (!tags.has(tag)) invalid('不支持标签 <' + tag.slice(0, 48) + '>，请改用基础 HTML 控件。')
        if (++elements > 1500) invalid('轻应用页面元素过多，请简化布局。')
        return defaultTreeAdapter.createElement(tag, namespace, attrs)
      },
    },
  })
  const entries: { control: Control; disabled: boolean }[] = []
  const fields = new Map<string, Control>()
  const labels = new Set<string>()
  let nodes = 0
  let charts = 0
  let visible = false

  function visit(parent: DefaultTreeAdapterTypes.ParentNode, depth: number, disabled: boolean, inLabel: boolean): MarkupNode[] {
    const children: MarkupNode[] = []
    const occurrences = new Map<string, number>()
    for (const child of parent.childNodes) {
      if (++nodes > 2400 || depth > 26) invalid()
      if ('value' in child) {
        if (child.value.length > 16384) invalid()
        if (child.value.trim()) visible = true
        else if (['table', 'thead', 'tbody', 'tfoot', 'tr', 'select'].includes(parent.nodeName)) continue
        children.push(child.value)
        continue
      }
      if (!('tagName' in child)) continue
      const tag = child.tagName
      const { attrs, style } = readAttributes(child)
      const chart = readChart(child, attrs)
      if (chart && ++charts > 8) invalid('每页最多显示 8 张图表。')
      if (tag === 'title') continue
      const isControl = ['input', 'select', 'textarea', 'button'].includes(tag)
      if (inLabel && (tag === 'button' || tag === 'label' || chart)) invalid()
      if (disabled && isControl) attrs.disabled = ''
      if (tag === 'option' && parent.nodeName !== 'select') invalid()
      if (attrs['data-bind'] && (isControl || tag === 'option' || tag === 'br' || tag === 'hr')) {
        invalid('输入控件用 name 绑定，data-bind 只用于显示结果。')
      }
      const before = entries.length
      const chartsBefore = charts
      const disableChildren = disabled || (tag === 'fieldset' && attrs.disabled !== undefined)
      const nested = visit(child, depth + 1, disableChildren, inLabel || tag === 'label')
      const hasWidgets = entries.length > before || charts > chartsBefore
      if (hasWidgets && (isControl || tag === 'progress' || tag === 'meter' || attrs['data-bind'])) invalid()
      if (tag === 'html' || tag === 'head' || tag === 'body') {
        children.push(...nested)
        continue
      }
      if (tag === 'label' && attrs.for) labels.add(attrs.for)
      // Keep the field and its wrappers mounted when render(state) inserts a sibling.
      const single = entries.length === before + 1 ? entries[before].control : undefined
      const fieldName = single?.type === 'input' ? single.name : undefined
      const id = attrs.name ?? fieldName ?? attrs.id ?? attrs.for ?? attrs['data-action'] ?? attrs['data-plugin'] ?? ''
      const identity = tag + ':' + id
      const occurrence = occurrences.get(identity) ?? 0
      occurrences.set(identity, occurrence + 1)
      const element: MarkupElement = { tag: tag === 'form' ? 'div' : tag, key: identity + ':' + occurrence, attrs, style, children: nested }
      if (chart) element.chart = chart
      const control = readControl(element)
      if (control) {
        element.control = control
        if (control.type === 'input') fields.set(attrs.id ?? control.name, control)
        entries.push({ control, disabled: attrs.disabled !== undefined || attrs.readonly !== undefined })
        if (entries.length > 256) invalid()
      }
      if (control || tag === 'progress' || tag === 'meter' || attrs['data-bind']) visible = true
      children.push(element)
    }
    return children
  }

  const children = visit(document, 0, false, false)
  if (!visible) invalid()
  const controls = entries.filter(entry => !entry.disabled).map(entry => entry.control)
  return { children, controls, fields, labels }
}

export function controlsFor(html: string): Control[] {
  return parseMarkup(html).controls
}
