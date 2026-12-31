import { createElement, useId, useMemo, type ReactNode } from 'react'
import { parseFragment, type DefaultTreeAdapterTypes } from 'parse5'
import type { ChangeSource } from '@ui-sdk/core'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter'
import { Progress, ProgressIndicator, ProgressTrack } from '@ui-sdk/react/progress'
import { Select, SelectContent, SelectItem, SelectItemIndicator, SelectTrigger, SelectValue } from '@ui-sdk/react/select'
import { Button, Input, Textarea } from '../../ui/controls.tsx'
import { t } from '../../ui/i18n.ts'
import { Check, ChevronDown } from '../../ui/icons.tsx'
import { parseMarkup, type MarkupElement, type MarkupNode } from './markup.ts'
import { widgetLimits, type PluginCall, type WidgetEvent, type WidgetState } from './types.ts'
import { WidgetChart } from './WidgetChart.tsx'
import './surface.css'

type SurfaceProps = {
  html: string
  state: WidgetState
  readOnly: boolean
  onEvent: (event: WidgetEvent) => void
  onPlugin: (call: PluginCall) => void
}

function stateText(state: WidgetState, key?: string) {
  if (!key || !Object.hasOwn(state, key)) return
  const value = state[key]
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).slice(0, 16384)
  return ''
}

// Older generators sometimes put a rendered list into a text binding. Keep its
// content and line breaks, never promote state into controls or executable HTML.
function displayValue(text: string) {
  if (!/<\/(?:p|div|span|li|ol|ul|section|article|strong|em|b|small|table|tr|td|h[1-6])\s*>/i.test(text)) return text
  const lines: string[] = []
  function visit(parent: DefaultTreeAdapterTypes.ParentNode, depth: number) {
    if (depth > 32) return
    for (const child of parent.childNodes) {
      if ('value' in child) lines.push(child.value)
      if (!('tagName' in child) || ['script', 'style', 'template', 'iframe', 'svg'].includes(child.tagName)) continue
      visit(child, depth + 1)
      if (['br', 'p', 'div', 'li', 'tr', 'section', 'article'].includes(child.tagName)) lines.push('\n')
      if (child.tagName === 'td') lines.push(' ')
    }
  }
  visit(parseFragment(text), 0)
  return <span className="fioly-bound-text">{lines.join('').trim()}</span>
}

function numeric(value: string | undefined, fallback: number) {
  const number = Number(value)
  return value?.trim() && Math.abs(number) <= Number.MAX_SAFE_INTEGER ? number : fallback
}

function labelText(nodes: MarkupNode[], state: WidgetState): string {
  return nodes.map(node => {
    if (typeof node === 'string') return node
    if (node.control) return ''
    return stateText(state, node.attrs['data-bind']) ?? labelText(node.children, state)
  }).join('').trim()
}

function appearance({ attrs, style }: MarkupElement) {
  return { style, 'data-ui': attrs['data-ui'], 'data-tone': attrs['data-tone'] }
}

function Gauge({ node, value, label }: { node: MarkupElement; value?: string; label?: string }) {
  const { attrs, tag } = node
  const min = numeric(attrs.min, 0)
  const max = numeric(attrs.max, 1)
  const fallback = tag === 'progress' ? t('进度', 'Progress') : t('测量值', 'Measurement')
  const props = {
    min, max: max > min ? max : min + 1, value: numeric(value ?? attrs.value, min),
    ...appearance(node), 'aria-label': label || attrs['data-bind'] || fallback,
  }
  if (tag === 'progress') {
    return <Progress {...props} render={<span />}>
      <ProgressTrack render={<span />}><ProgressIndicator render={<span />} /></ProgressTrack>
    </Progress>
  }
  return <Meter {...props} render={<span />}>
    <MeterTrack render={<span />}><MeterIndicator render={<span />} /></MeterTrack>
  </Meter>
}

export function Surface({ html, state, readOnly, onEvent, onPlugin }: SurfaceProps) {
  const scope = useId()
  const tree = useMemo(() => {
    try {
      return parseMarkup(html)
    } catch {
      return null
    }
  }, [html])
  if (!tree) return <p role="alert">{t('无法显示此内容。', 'Cannot display this content.')}</p>
  const { fields, labels } = tree

  function renderNode(node: MarkupNode, wrappingLabel?: string): ReactNode {
    if (typeof node === 'string') return displayValue(node)
    const { tag, key, attrs, control, chart } = node
    const look = appearance(node)
    if (chart) {
      const data = Object.hasOwn(state, chart.field) ? state[chart.field] : undefined
      return <WidgetChart key={key} {...look} chart={chart} data={data} />
    }
    const label = attrs['aria-label']?.trim() || undefined
    const disabled = readOnly || attrs.disabled !== undefined || attrs.readonly !== undefined
    const bound = stateText(state, attrs['data-bind'])
    if (tag === 'progress' || tag === 'meter') {
      return <Gauge key={key} node={node} value={bound} label={label || wrappingLabel} />
    }

    if (control?.type === 'input') {
      const { name, inputType } = control
      const value = stateText(state, name) ?? control.value
      const target = attrs.id ?? name
      // A non-existent form owner keeps fields out of any surrounding host form.
      const props = {
        ...look, disabled, id: scope + '-' + name, form: scope, required: attrs.required !== undefined,
        'aria-label': label || wrappingLabel || (labels.has(target) ? undefined : attrs.placeholder || name),
      }
      function change(value: string | boolean) {
        if (!disabled) onEvent({ type: 'input', name, value })
      }
      if (inputType === 'checkbox') {
        return <Checkbox key={key} {...props} checked={value === 'true' || value === '1'} onCheckedChange={checked => change(checked === true)}>
          <CheckboxIndicator><Check aria-hidden="true" size={16} /></CheckboxIndicator>
        </Checkbox>
      }
      if (inputType === 'select') {
        return <Select key={key} form={scope} autoComplete="off" disabled={disabled} required={props.required} items={node.options} value={value}
          onValueChange={next => { if (next !== null) change(next) }}>
          <SelectTrigger id={props.id} {...look} aria-label={props['aria-label']}>
            <SelectValue /><ChevronDown aria-hidden="true" size={16} />
          </SelectTrigger>
          <SelectContent className="fioly-options">
            {node.options?.map(option => <SelectItem key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}<SelectItemIndicator><Check aria-hidden="true" size={16} /></SelectItemIndicator>
            </SelectItem>)}
          </SelectContent>
        </Select>
      }
      const maxLength = Math.max(0, Math.min(widgetLimits.request, numeric(attrs.maxlength, widgetLimits.request)))
      const textProps = {
        ...props, value, placeholder: attrs.placeholder, maxLength, spellCheck: false, autoComplete: 'off',
        onValueChange: (next: string) => change(next.slice(0, maxLength)),
      }
      if (inputType === 'textarea') {
        return <Textarea key={key} {...textProps} rows={Math.max(1, Math.min(12, numeric(attrs.rows, 3)))} />
      }
      return <Input key={key} {...textProps} type={inputType} min={attrs.min} max={attrs.max} step={attrs.step} />
    }

    const childLabel = tag === 'label' ? labelText(node.children, state) : wrappingLabel
    const children = bound !== undefined ? displayValue(bound) : node.children.map(child => renderNode(child, childLabel))
    if (control) {
      const { type, name, value } = control
      function press(source: ChangeSource) {
        if (disabled) return
        if (type === 'action') {
          onEvent({ type: 'action', name, value })
          return
        }
        if (source === 'agent' || source === 'programmatic') return
        const fallback = Array.from(fields.values()).find(field => field.name === value)
        const input = stateText(state, value) ?? fallback?.value ?? ''
        onPlugin({ name, input: input.slice(0, widgetLimits.request) })
      }
      const variant = attrs['data-ui'] === 'secondary' ? 'outline' : 'primary'
      return <Button key={key} type="button" form={scope} variant={variant} {...look} disabled={disabled} aria-label={label}
        data-agent-confirm={type === 'plugin' ? t('请求使用插件 ', 'Request plugin ') + name : undefined}
        onClick={(_, details) => press(details.source)}>
        {labelText(node.children, state) ? children : label || name}
      </Button>
    }
    if (tag === 'label') {
      const field = attrs.for && fields.get(attrs.for)
      return <label key={key} {...look} htmlFor={field ? scope + '-' + field.name : undefined}>{children}</label>
    }
    if (tag === 'td' || tag === 'th') {
      const span = (value?: string) => Math.max(1, Math.min(32, numeric(value, 1)))
      return createElement(tag, { key, ...look, colSpan: span(attrs.colspan), rowSpan: span(attrs.rowspan), scope: attrs.scope }, children)
    }
    if (tag === 'br' || tag === 'hr') return createElement(tag, { key, ...look })
    return createElement(tag, { key, ...look, 'aria-label': label }, children)
  }

  return <div className="fioly-surface">{tree.children.map(node => renderNode(node))}</div>
}
