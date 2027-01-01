'use client'

import { useMemo, useState, type ReactNode } from 'react'
import {
  createChange,
  createRovingFocus,
  createSelection,
  createVirtualizer,
  css,
  definePrimitive,
  type ChangeDetails,
  type VirtualItem,
} from '@ui-sdk/core'
import { createParts } from '@ui-sdk/react/primitive'
import { Button } from '@ui-sdk/react/button'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Input } from '@ui-sdk/react/input'
import { t } from './i18n'
import { ArrowDown, ArrowUp, Check, ChevronRight, Minus, Search, X } from './icons'

export type DataTableSort = { column: string; direction: 'asc' | 'desc' } | null
export type DataTableItem = { value: string; label: string }
export type DataTableChangeReason =
  | 'item-press'
  | 'list-navigation'
  | 'select-all'
  | 'filter'
  | 'sort'
  | 'open-row'
  | 'clear'
  | 'imperative'

export type DataTablePrimitiveOptions = {
  items?: DataTableItem[]
  multiple?: boolean
  rowHeight?: number
  overscan?: number
  viewportHeight?: number
  totalCols?: number
  selectedIds?: string[]
  defaultSelectedIds?: string[]
  onSelectedIdsChange?: (value: string[], details: ChangeDetails<DataTableChangeReason>) => void
  filter?: string
  defaultFilter?: string
  onFilterChange?: (value: string, details: ChangeDetails<DataTableChangeReason>) => void
  facet?: string
  defaultFacet?: string
  onFacetChange?: (value: string, details: ChangeDetails<DataTableChangeReason>) => void
  sort?: DataTableSort
  defaultSort?: DataTableSort
  onSortChange?: (value: DataTableSort, details: ChangeDetails<DataTableChangeReason>) => void
  activeRowId?: string | null
  defaultActiveRowId?: string | null
  onActiveRowIdChange?: (value: string | null, details: ChangeDetails<DataTableChangeReason>) => void
  onOpenRow?: (rowId: string, details: ChangeDetails<DataTableChangeReason>) => void
}

type DataTableState = {
  itemCount: number
  selectedIds: string[]
  filter: string
  facet: string
  sort: DataTableSort
  activeRowId: string | null
  focusedRowId: string | null
  scrollTop: number
  measuredViewport: number
  virtualItems: VirtualItem[]
  totalSize: number
}

function normalizeText(value: string) {
  return value.trim().toLowerCase()
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((item, index) => item === b[index])
}

function computeFallbackWindow(
  items: readonly DataTableItem[],
  rowHeight: number,
  overscan: number,
  viewportHeight: number,
  scrollTop: number,
  keepIndices: readonly number[],
): { virtualItems: VirtualItem[]; totalSize: number } {
  const count = items.length
  const totalSize = count * rowHeight
  if (count === 0) return { virtualItems: [], totalSize: 0 }
  const maxScroll = Math.max(0, totalSize - viewportHeight)
  const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll))
  const firstVisible = Math.max(0, Math.floor(clampedScroll / rowHeight) - overscan)
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / rowHeight)) + overscan * 2
  const lastVisible = Math.min(count - 1, firstVisible + visibleCount - 1)
  const indexSet = new Set<number>()
  for (let i = firstVisible; i <= lastVisible; i++) indexSet.add(i)
  for (const keep of keepIndices) {
    if (keep >= 0 && keep < count) indexSet.add(keep)
  }
  const indices = Array.from(indexSet).sort((a, b) => a - b)
  return {
    virtualItems: indices.map((index) => ({
      index,
      key: items[index].value,
      start: index * rowHeight,
      size: rowHeight,
    })),
    totalSize,
  }
}

function normalizeSortInput(
  columnOrSort: string | DataTableSort,
  direction?: 'asc' | 'desc',
  current?: DataTableSort,
): DataTableSort {
  if (columnOrSort === null || columnOrSort === '') return null
  if (typeof columnOrSort === 'object') {
    if (!columnOrSort.column) return null
    return {
      column: String(columnOrSort.column),
      direction: columnOrSort.direction === 'desc' ? 'desc' : 'asc',
    }
  }
  const raw = String(columnOrSort).trim()
  if (!raw || raw === 'none') return null
  const colon = raw.indexOf(':')
  if (colon > 0) {
    const column = raw.slice(0, colon).trim()
    const dir = raw.slice(colon + 1).trim().toLowerCase()
    return { column, direction: dir === 'desc' ? 'desc' : 'asc' }
  }
  if (direction === 'asc' || direction === 'desc') {
    return { column: raw, direction }
  }
  if (current && current.column === raw) {
    return { column: raw, direction: current.direction === 'asc' ? 'desc' : 'asc' }
  }
  return { column: raw, direction: 'asc' }
}

function resolveItem(items: readonly DataTableItem[], target: string): DataTableItem {
  const exact = items.find((item) => item.value === target)
  if (exact) return exact
  const needle = normalizeText(target)
  const labelMatches = items.filter((item) => normalizeText(item.label) === needle)
  if (labelMatches.length === 1) return labelMatches[0]
  if (labelMatches.length > 1) {
    throw new Error(`Ambiguous row "${target}": matches ${labelMatches.map((item) => item.label).join(', ')}.`)
  }
  const prefixMatches = items.filter((item) => normalizeText(item.label).startsWith(needle))
  if (prefixMatches.length === 1) return prefixMatches[0]
  throw new Error(`Row "${target}" not found in table (${items.length} visible rows).`)
}

export const dataTable = definePrimitive({
  name: 'fioly-data-table',
  options: {
    items: 'value',
    multiple: 'boolean',
    rowHeight: 'number',
    overscan: 'number',
    viewportHeight: 'number',
    totalCols: 'number',
    selectedIds: 'value',
    defaultSelectedIds: 'value',
    onSelectedIdsChange: 'callback',
    filter: 'string',
    defaultFilter: 'string',
    onFilterChange: 'callback',
    facet: 'string',
    defaultFacet: 'string',
    onFacetChange: 'callback',
    sort: 'value',
    defaultSort: 'value',
    onSortChange: 'callback',
    activeRowId: 'string',
    defaultActiveRowId: 'string',
    onActiveRowIdChange: 'callback',
    onOpenRow: 'callback',
  },
  controlled: ['selectedIds', 'filter', 'facet', 'sort', 'activeRowId'],
  state: (options: DataTablePrimitiveOptions): DataTableState => {
    const items = options.items ?? []
    const rowHeight = options.rowHeight ?? 64
    const overscan = options.overscan ?? 3
    const viewportHeight = options.viewportHeight ?? 480
    const initialWindow = computeFallbackWindow(items, rowHeight, overscan, viewportHeight, 0, [])
    return {
      itemCount: items.length,
      selectedIds: options.selectedIds ?? options.defaultSelectedIds ?? [],
      filter: options.filter ?? options.defaultFilter ?? '',
      facet: options.facet ?? options.defaultFacet ?? 'all',
      sort: options.sort !== undefined ? options.sort : (options.defaultSort ?? null),
      activeRowId: options.activeRowId !== undefined ? options.activeRowId : (options.defaultActiveRowId ?? null),
      focusedRowId: null,
      scrollTop: 0,
      measuredViewport: 0,
      virtualItems: initialWindow.virtualItems,
      totalSize: initialWindow.totalSize,
    }
  },
  sync: (options) => {
    const next: Partial<DataTableState> = {}
    if (options.items !== undefined) next.itemCount = options.items.length
    if (options.selectedIds !== undefined) next.selectedIds = options.selectedIds
    if (options.filter !== undefined) next.filter = options.filter
    if (options.facet !== undefined) next.facet = options.facet
    if (options.sort !== undefined) next.sort = options.sort
    if (options.activeRowId !== undefined) next.activeRowId = options.activeRowId
    return next
  },
  api: (context) => {
    const change = createChange(context)
    const getItems = () => context.options().items ?? []
    const getRowHeight = () => context.options().rowHeight ?? 64
    const getOverscan = () => context.options().overscan ?? 3
    const getFallbackViewport = () => context.options().viewportHeight ?? 480

    let scrollerEl: HTMLElement | null = null

    const keepIndices = () => {
      const state = context.store.get()
      const items = getItems()
      const kept: number[] = []
      if (state.focusedRowId) {
        const idx = items.findIndex((item) => item.value === state.focusedRowId)
        if (idx >= 0) kept.push(idx)
      }
      if (state.activeRowId && state.activeRowId !== state.focusedRowId) {
        const idx = items.findIndex((item) => item.value === state.activeRowId)
        if (idx >= 0) kept.push(idx)
      }
      return kept
    }

    const virtual = createVirtualizer({
      count: () => getItems().length,
      estimate: () => getRowHeight(),
      key: (index) => getItems()[index]?.value ?? String(index),
      overscan: getOverscan(),
      keep: keepIndices,
    })

    const syncVirtual = () => {
      const items = getItems()
      const measured = scrollerEl?.clientHeight ?? 0
      const viewport = measured > 0 ? measured : getFallbackViewport()
      const maxScroll = Math.max(0, items.length * getRowHeight() - viewport)
      const rawScrollTop = scrollerEl?.scrollTop ?? context.store.get().scrollTop
      const scrollTop = Math.max(0, Math.min(rawScrollTop, maxScroll))
      if (scrollerEl && scrollerEl.scrollTop !== scrollTop) {
        scrollerEl.scrollTop = scrollTop
      }
      if (measured > 0) {
        context.store.set({
          measuredViewport: measured,
          scrollTop,
          virtualItems: virtual.items(),
          totalSize: virtual.size(),
        })
      } else {
        // jsdom and SSR report clientHeight === 0; keep a bounded virtual window instead of mounting every row.
        const fallback = computeFallbackWindow(
          items,
          getRowHeight(),
          getOverscan(),
          getFallbackViewport(),
          scrollTop,
          keepIndices(),
        )
        context.store.set({
          measuredViewport: 0,
          scrollTop,
          virtualItems: fallback.virtualItems,
          totalSize: fallback.totalSize,
        })
      }
    }

    context.onDestroy(virtual.subscribe(syncVirtual))

    let prevItems = getItems()
    let prevRowHeight = getRowHeight()
    context.onOptions((options) => {
      const nextItems = options.items ?? []
      const nextHeight = options.rowHeight ?? 64
      if (nextItems !== prevItems || nextHeight !== prevRowHeight) {
        prevItems = nextItems
        prevRowHeight = nextHeight
        if (nextHeight !== getRowHeight()) virtual.reset()
        virtual.refresh()
        syncVirtual()
      }
    })

    const scrollToIndex = (index: number) => {
      const items = getItems()
      if (items.length === 0) return
      const clamped = Math.max(0, Math.min(items.length - 1, index))
      const rowHeight = getRowHeight()
      const measured = scrollerEl?.clientHeight ?? 0
      if (measured > 0) {
        virtual.scrollToIndex(clamped, { align: 'auto' })
        syncVirtual()
      } else {
        const viewport = getFallbackViewport()
        const currentTop = context.store.get().scrollTop
        const rowTop = clamped * rowHeight
        const rowBottom = rowTop + rowHeight
        let nextTop = currentTop
        if (rowTop < currentTop) nextTop = rowTop
        else if (rowBottom > currentTop + viewport) nextTop = Math.max(0, rowBottom - viewport)
        if (scrollerEl) scrollerEl.scrollTop = nextTop
        context.store.set({ scrollTop: nextTop })
        syncVirtual()
      }
    }

    const revealRow = (key: string) => {
      const idx = getItems().findIndex((item) => item.value === key)
      if (idx >= 0) scrollToIndex(idx)
    }

    const selection = createSelection(context, {
      key: 'selectedIds',
      set: (value, details) => change('selectedIds', value, details),
      order: () => getItems().map((item) => item.value),
      multiple: () => context.options().multiple !== false,
    })

    const pageJump = () => Math.max(1, Math.floor((context.store.get().measuredViewport || getFallbackViewport()) / getRowHeight()))

    const roving = createRovingFocus(context, {
      slot: 'row',
      key: 'focusedRowId',
      orientation: () => 'vertical',
      loop: () => false,
      remember: true,
      preferred: (item) => item.key === context.store.get().activeRowId,
      reveal: revealRow,
      move: (event, { from }) => {
        const items = getItems()
        if (items.length === 0) return undefined
        const currentIdx = items.findIndex((item) => item.value === from.key)
        if (currentIdx < 0) return undefined
        switch (event.key) {
          case 'ArrowDown':
            return items[Math.min(items.length - 1, currentIdx + 1)].value
          case 'ArrowUp':
            return items[Math.max(0, currentIdx - 1)].value
          case 'Home':
            return items[0].value
          case 'End':
            return items[items.length - 1].value
          case 'PageDown':
            return items[Math.min(items.length - 1, currentIdx + pageJump())].value
          case 'PageUp':
            return items[Math.max(0, currentIdx - pageJump())].value
          default:
            return undefined
        }
      },
    })

    const openRowInternal = (rowIdOrLabel: string, event?: Event) => {
      const item = resolveItem(getItems(), rowIdOrLabel)
      const prev = context.store.get().activeRowId
      if (prev !== item.value) {
        change('activeRowId', item.value, { reason: 'open-row', event })
      }
      revealRow(item.value)
      let canceled = false
      context.options().onOpenRow?.(item.value, {
        reason: 'open-row',
        event,
        source: event ? (event instanceof KeyboardEvent ? 'keyboard' : 'mouse') : 'agent',
        cancel() {
          canceled = true
        },
        get canceled() {
          return canceled
        },
      })
      return item.value
    }

    return {
      roving,
      virtual,
      selection,
      listItems: () => getItems().map((item) => ({ value: item.value, label: item.label })),
      scrollToIndex,
      revealRow,
      connectScroller(el: HTMLElement) {
        scrollerEl = el
        const disconnect = virtual.connect(el)
        const onScroll = () => syncVirtual()
        el.addEventListener('scroll', onScroll, { passive: true })
        syncVirtual()
        return () => {
          el.removeEventListener('scroll', onScroll)
          disconnect()
          if (scrollerEl === el) scrollerEl = null
        }
      },
      selectRows(ids: string[] | string, event?: Event) {
        const list = Array.isArray(ids) ? ids : [ids]
        const items = getItems()
        const resolved = Array.from(new Set(list.map((entry) => resolveItem(items, String(entry)).value)))
        const next = context.options().multiple === false ? resolved.slice(0, 1) : resolved
        if (sameIds(context.store.get().selectedIds, next)) {
          return 'Selection unchanged.'
        }
        return change('selectedIds', next, { reason: 'imperative', event })
      },
      setFilter(query: string, facet?: string, event?: Event) {
        const nextQuery = String(query ?? '')
        const applied = change('filter', nextQuery, { reason: 'filter', event })
        if (facet !== undefined) {
          change('facet', String(facet), { reason: 'filter', event })
        }
        return applied || context.store.get().filter === nextQuery
      },
      setFacet(facet: string, event?: Event) {
        return change('facet', String(facet), { reason: 'filter', event })
      },
      clearFilter(event?: Event) {
        change('filter', '', { reason: 'clear', event })
        return true
      },
      setSort(columnOrSort: string | DataTableSort, direction?: 'asc' | 'desc', event?: Event) {
        const current = context.store.get().sort
        const next = normalizeSortInput(columnOrSort, direction, current)
        if (
          (current === null && next === null) ||
          (current !== null && next !== null && current.column === next.column && current.direction === next.direction)
        ) {
          return 'Sort unchanged.'
        }
        return change('sort', next, { reason: 'sort', event })
      },
      toggleSortColumn(column: string, event?: Event) {
        const current = context.store.get().sort
        const next: DataTableSort =
          current?.column === column
            ? current.direction === 'asc'
              ? { column, direction: 'desc' }
              : null
            : { column, direction: 'asc' }
        return change('sort', next, { reason: 'sort', event })
      },
      openRow(rowIdOrLabel: string, event?: Event) {
        return openRowInternal(String(rowIdOrLabel), event)
      },
      toggleRow(id: string, event?: Event) {
        selection.toggle(id, { reason: 'item-press', event })
      },
      toggleAll(event?: Event) {
        selection.toggleAll({ reason: 'select-all', event })
      },
      rowKeyDown(event: KeyboardEvent, key: string, el: HTMLElement | undefined) {
        if (!el) return
        if (event.target !== el) {
          // Leave Space/Enter to nested interactive controls inside cells.
          if (event.key === ' ' || event.key === 'Enter') return
        }
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
          if (context.options().multiple !== false) {
            event.preventDefault()
            selection.toggleAll({ reason: 'select-all', event })
          }
          return
        }
        if (event.key === ' ') {
          event.preventDefault()
          selection.toggle(key, { reason: 'item-press', event })
          return
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          openRowInternal(key, event)
          return
        }
        const moved = roving.keydown(event, el)
        if (moved && moved.shift && context.options().multiple !== false) {
          selection.extend(moved.key, { reason: 'list-navigation', event, from: moved.from })
        }
      },
    }
  },
  slots: (slot) => ({
    root: slot<object, { virtualItems: VirtualItem[]; totalSize: number; sort: DataTableSort; selectedIds: string[] }>({
      role: 'grid',
      keys: { none: 'Row elements handle keyboard navigation via roving focus.' },
      state: (state) => ({
        virtualItems: state.virtualItems,
        totalSize: state.totalSize,
        sort: state.sort,
        selectedIds: state.selectedIds,
      }),
      attrs: (state) => ({
        'aria-rowcount': String(state.itemCount + 1),
        'aria-multiselectable': 'true',
        'data-has-selection': state.selectedIds.length > 0 ? '' : undefined,
      }),
    }),
    scroller: slot({
      bind: (el, { api }) => api.connectScroller(el),
    }),
    'header-row': slot({
      role: 'row',
      attrs: () => ({ 'aria-rowindex': '1' }),
    }),
    'header-cell': slot<{ column: string; sortable?: boolean; colIndex: number }>({
      role: 'columnheader',
      props: { column: 'string', sortable: 'boolean', colIndex: 'number' },
      attrs: (state, { props }) => ({
        'aria-colindex': String(props.colIndex),
        'aria-sort': props.sortable
          ? state.sort?.column === props.column
            ? state.sort.direction === 'asc'
              ? 'ascending'
              : 'descending'
            : 'none'
          : undefined,
      }),
    }),
    body: slot({
      role: 'rowgroup',
      attrs: (state) => ({
        style: css({ position: 'relative', height: `${state.totalSize}px`, minHeight: '1px' }),
      }),
    }),
    row: slot<{ value: string; index: number; start: number; size: number }, { selected: boolean; active: boolean }>({
      role: 'row',
      props: { value: 'string', index: 'number', start: 'number', size: 'number' },
      state: (state, { key }) => ({
        selected: state.selectedIds.includes(key),
        active: state.activeRowId === key,
      }),
      attrs: (state, part) => {
        const selected = state.selectedIds.includes(part.key)
        const active = state.activeRowId === part.key
        return {
          tabindex: part.api.roving.tabIndex(state, part),
          'aria-selected': String(selected),
          'aria-rowindex': String(part.props.index + 2),
          'data-selected': selected ? '' : undefined,
          'data-active': active ? '' : undefined,
          style: css({
            position: 'absolute',
            top: '0',
            left: '0',
            right: '0',
            height: `${part.props.size}px`,
            transform: `translateY(${part.props.start}px)`,
          }),
        }
      },
      on: {
        keydown: (event, { api, key, el }) => api.rowKeyDown(event, key, el),
      },
      bind: (el, part) => part.api.roving.bind(el, part),
    }),
    cell: slot<{ colIndex: number }>({
      role: 'gridcell',
      focus: { none: 'Focus stays on the enclosing row.' },
      props: { colIndex: 'number' },
      attrs: (_state, { props }) => ({
        'aria-colindex': String(props.colIndex),
      }),
    }),
  }),
  agent: {
    actions: ['selectRows', 'setFilter', 'setSort', 'openRow'],
    items: (api) => api.listItems(),
  },
})

export const DataTableParts = createParts(dataTable, {
  root: 'div',
  scroller: 'div',
  'header-row': 'div',
  'header-cell': 'div',
  body: 'div',
  row: 'div',
  cell: 'div',
})

export type FiolyColumn<T> = {
  id: string
  label: string
  sortable?: boolean
  width?: string
  sortValue?: (row: T) => string | number
  render: (row: T) => ReactNode
}

export type FiolyFacet = {
  value: string
  label: string
  predicate: (row: never) => boolean
}

export type FiolyDataTableProps<T> = {
  label: string
  rows: readonly T[]
  columns: readonly FiolyColumn<T>[]
  getRowId: (row: T) => string
  getRowLabel: (row: T) => string
  getSearchText?: (row: T) => string
  facets?: readonly { value: string; label: string; predicate: (row: T) => boolean }[]
  multiple?: boolean
  rowHeight?: number
  viewportHeight?: number
  overscan?: number
  searchPlaceholder?: string
  emptyMessage?: string
  selectedIds?: string[]
  onSelectedIdsChange?: (ids: string[]) => void
  activeRowId?: string | null
  onOpenRow?: (row: T) => void
  batchActions?: (selectedRows: T[], clearSelection: () => void) => ReactNode
  headerActions?: ReactNode
  className?: string
}

export function stableRowLabel(id: string, displayName: string) {
  const cleanId = id.trim()
  const cleanName = displayName.trim()
  if (!cleanName) return cleanId
  if (cleanName.startsWith(cleanId)) return cleanName
  return `${cleanId} ${cleanName}`
}

export function FiolyDataTable<T>({
  label,
  rows,
  columns,
  getRowId,
  getRowLabel,
  getSearchText,
  facets,
  multiple = true,
  rowHeight = 64,
  viewportHeight = 480,
  overscan = 3,
  searchPlaceholder,
  emptyMessage,
  selectedIds: controlledSelectedIds,
  onSelectedIdsChange,
  activeRowId: controlledActiveRowId,
  onOpenRow,
  batchActions,
  headerActions,
  className,
}: FiolyDataTableProps<T>) {
  const [internalSelectedIds, setInternalSelectedIds] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [facet, setFacet] = useState(facets?.[0]?.value ?? 'all')
  const [sort, setSort] = useState<DataTableSort>(null)
  const [internalActiveId, setInternalActiveId] = useState<string | null>(null)

  const selectedIds = controlledSelectedIds ?? internalSelectedIds
  const activeRowId = controlledActiveRowId !== undefined ? controlledActiveRowId : internalActiveId

  const setSelected = (next: string[]) => {
    if (controlledSelectedIds === undefined) setInternalSelectedIds(next)
    onSelectedIdsChange?.(next)
  }

  const rowById = useMemo(() => {
    const map = new Map<string, T>()
    for (const row of rows) map.set(getRowId(row), row)
    return map
  }, [rows, getRowId])

  const processedRows = useMemo(() => {
    const needle = normalizeText(filter)
    const activeFacet = facets?.find((item) => item.value === facet)
    const filtered = rows.filter((row) => {
      if (activeFacet && !activeFacet.predicate(row)) return false
      if (!needle) return true
      const text = getSearchText
        ? getSearchText(row)
        : `${getRowId(row)} ${getRowLabel(row)}`
      return normalizeText(text).includes(needle)
    })
    if (!sort) return filtered
    const column = columns.find((col) => col.id === sort.column)
    if (!column?.sortValue) return filtered
    const dir = sort.direction === 'desc' ? -1 : 1
    return [...filtered].sort((a, b) => {
      const av = column.sortValue!(a)
      const bv = column.sortValue!(b)
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
      return String(av).localeCompare(String(bv), undefined, { numeric: true }) * dir
    })
  }, [rows, filter, facet, facets, sort, columns, getRowId, getRowLabel, getSearchText])

  const items = useMemo<DataTableItem[]>(
    () =>
      processedRows.map((row) => {
        const id = getRowId(row)
        return { value: id, label: stableRowLabel(id, getRowLabel(row)) }
      }),
    [processedRows, getRowId, getRowLabel],
  )

  const selectedRows = useMemo(
    () => selectedIds.map((id) => rowById.get(id)).filter((row): row is T => row !== undefined),
    [selectedIds, rowById],
  )

  const allSelected = processedRows.length > 0 && processedRows.every((row) => selectedIds.includes(getRowId(row)))
  const someSelected = !allSelected && processedRows.some((row) => selectedIds.includes(getRowId(row)))

  const gridTemplate = useMemo(() => {
    const cols: string[] = []
    if (multiple) cols.push('48px')
    for (const col of columns) cols.push(col.width ?? 'minmax(0, 1fr)')
    if (onOpenRow) cols.push('88px')
    return cols.join(' ')
  }, [multiple, columns, onOpenRow])

  const toggleAllVisible = () => {
    const visibleIds = processedRows.map((row) => getRowId(row))
    if (allSelected) {
      const visibleSet = new Set(visibleIds)
      setSelected(selectedIds.filter((id) => !visibleSet.has(id)))
    } else {
      setSelected(Array.from(new Set([...selectedIds, ...visibleIds])))
    }
  }

  const toggleOne = (id: string) => {
    if (!multiple) {
      setSelected(selectedIds.includes(id) ? [] : [id])
      return
    }
    setSelected(selectedIds.includes(id) ? selectedIds.filter((item) => item !== id) : [...selectedIds, id])
  }

  const handleOpenRow = (id: string) => {
    if (controlledActiveRowId === undefined) setInternalActiveId(id)
    const row = rowById.get(id)
    if (row) onOpenRow?.(row)
  }

  return (
    <div className={`fioly-dt-shell${className ? ` ${className}` : ''}`}>
      <div className="fioly-dt-toolbar">
        <div className="fioly-dt-search">
          <Search size={16} aria-hidden="true" />
          <Input
            type="search"
            aria-label={t('搜索记录', 'Search records')}
            placeholder={searchPlaceholder ?? t('搜索姓名、编号或联系方式…', 'Search name, ID, or contact…')}
            value={filter}
            onValueChange={setFilter}
          />
          {filter && (
            <Button
              type="button"
              className="fioly-dt-clear"
              aria-label={t('清除搜索条件', 'Clear search query')}
              onClick={() => setFilter('')}
            >
              <X size={14} />
            </Button>
          )}
        </div>
        {facets && facets.length > 0 && (
          <div className="fioly-dt-facets" role="group" aria-label={t('列表筛选', 'Table filters')}>
            {facets.map((item) => {
              const active = facet === item.value
              return (
                <Button
                  key={item.value}
                  type="button"
                  className="fioly-dt-chip"
                  data-selected={active ? '' : undefined}
                  aria-pressed={active}
                  aria-label={`${t('筛选：', 'Filter: ')}${item.label}`}
                  onClick={() => setFacet(item.value)}
                >
                  {item.label}
                </Button>
              )
            })}
          </div>
        )}
        {headerActions && <div className="fioly-dt-actions">{headerActions}</div>}
      </div>

      {multiple && selectedRows.length > 0 && (
        <div className="fioly-dt-batch" role="region" aria-label={t('批量操作栏', 'Batch actions')}>
          <span className="fioly-dt-batch-count">
            {t(`已选 ${selectedRows.length} 项`, `${selectedRows.length} selected`)}
          </span>
          <div className="fioly-dt-batch-controls">
            {batchActions?.(selectedRows, () => setSelected([]))}
            <Button
              type="button"
              className="fioly-dt-text-btn"
              aria-label={t('清空已选行', 'Clear selected rows')}
              onClick={() => setSelected([])}
            >
              {t('取消选择', 'Clear')}
            </Button>
          </div>
        </div>
      )}

      <DataTableParts.Root
        aria-label={label}
        className="fioly-dt-grid"
        items={items}
        multiple={multiple}
        rowHeight={rowHeight}
        overscan={overscan}
        viewportHeight={viewportHeight}
        totalCols={columns.length + (multiple ? 1 : 0) + (onOpenRow ? 1 : 0)}
        selectedIds={selectedIds}
        onSelectedIdsChange={(next) => setSelected(next)}
        filter={filter}
        onFilterChange={(next) => setFilter(next)}
        facet={facet}
        onFacetChange={(next) => setFacet(next)}
        sort={sort}
        onSortChange={(next) => setSort(next)}
        activeRowId={activeRowId}
        onActiveRowIdChange={(next) => {
          if (controlledActiveRowId === undefined) setInternalActiveId(next)
        }}
        onOpenRow={(rowId) => handleOpenRow(rowId)}
      >
        {(gridState) => (
          <>
            <DataTableParts.HeaderRow
              className="fioly-dt-header"
              style={{ gridTemplateColumns: gridTemplate }}
            >
              {multiple && (
                <DataTableParts.HeaderCell column="__select" colIndex={1} className="fioly-dt-hcell fioly-dt-check-col">
                  <Checkbox
                    aria-label={t('全选当前列表', 'Select all rows')}
                    checked={allSelected ? true : someSelected ? 'indeterminate' : false}
                    onCheckedChange={() => toggleAllVisible()}
                  >
                    <CheckboxIndicator>
                      {someSelected ? <Minus size={14} /> : <Check size={14} />}
                    </CheckboxIndicator>
                  </Checkbox>
                </DataTableParts.HeaderCell>
              )}
              {columns.map((col, idx) => {
                const colIndex = idx + (multiple ? 2 : 1)
                const isSorted = sort?.column === col.id
                return (
                  <DataTableParts.HeaderCell
                    key={col.id}
                    column={col.id}
                    sortable={col.sortable}
                    colIndex={colIndex}
                    className="fioly-dt-hcell"
                  >
                    {col.sortable ? (
                      <Button
                        type="button"
                        className="fioly-dt-sort-btn"
                        aria-label={`${t('按列排序：', 'Sort column: ')}${col.label}`}
                        onClick={() =>
                          setSort((prev) =>
                            prev?.column === col.id
                              ? prev.direction === 'asc'
                                ? { column: col.id, direction: 'desc' }
                                : null
                              : { column: col.id, direction: 'asc' },
                          )
                        }
                      >
                        <span>{col.label}</span>
                        {isSorted &&
                          (sort?.direction === 'asc' ? (
                            <ArrowUp size={14} aria-hidden="true" />
                          ) : (
                            <ArrowDown size={14} aria-hidden="true" />
                          ))}
                      </Button>
                    ) : (
                      <span>{col.label}</span>
                    )}
                  </DataTableParts.HeaderCell>
                )
              })}
              {onOpenRow && (
                <DataTableParts.HeaderCell
                  column="__action"
                  colIndex={columns.length + (multiple ? 2 : 1)}
                  className="fioly-dt-hcell fioly-dt-action-col"
                >
                  <span>{t('详情', 'Details')}</span>
                </DataTableParts.HeaderCell>
              )}
            </DataTableParts.HeaderRow>

            <DataTableParts.Scroller
              className="fioly-dt-scroller"
              style={{ maxHeight: `${viewportHeight}px` }}
            >
              {processedRows.length === 0 ? (
                <div className="fioly-dt-empty" role="status">
                  {emptyMessage ?? t('暂无匹配记录', 'No matching records')}
                </div>
              ) : (
                <DataTableParts.Body className="fioly-dt-body">
                  {gridState.virtualItems.map((vItem) => {
                    const row = processedRows[vItem.index]
                    if (!row) return null
                    const rowId = getRowId(row)
                    const rowLabel = stableRowLabel(rowId, getRowLabel(row))
                    const checked = selectedIds.includes(rowId)
                    return (
                      <DataTableParts.Row
                        key={rowId}
                        value={rowId}
                        index={vItem.index}
                        start={vItem.start}
                        size={vItem.size}
                        className="fioly-dt-row"
                        style={{ gridTemplateColumns: gridTemplate }}
                        aria-label={rowLabel}
                        onClick={(event) => {
                          if ((event.target as HTMLElement).closest('button, input, [role="checkbox"]')) return
                          handleOpenRow(rowId)
                        }}
                      >
                        {multiple && (
                          <DataTableParts.Cell colIndex={1} className="fioly-dt-cell fioly-dt-check-col">
                            <Checkbox
                              aria-label={`${t('勾选行', 'Select row')} ${rowLabel}`}
                              checked={checked}
                              onCheckedChange={() => toggleOne(rowId)}
                            >
                              <CheckboxIndicator>
                                <Check size={14} />
                              </CheckboxIndicator>
                            </Checkbox>
                          </DataTableParts.Cell>
                        )}
                        {columns.map((col, idx) => (
                          <DataTableParts.Cell
                            key={col.id}
                            colIndex={idx + (multiple ? 2 : 1)}
                            className="fioly-dt-cell"
                          >
                            {col.render(row)}
                          </DataTableParts.Cell>
                        ))}
                        {onOpenRow && (
                          <DataTableParts.Cell
                            colIndex={columns.length + (multiple ? 2 : 1)}
                            className="fioly-dt-cell fioly-dt-action-col"
                          >
                            <Button
                              type="button"
                              className="fioly-dt-open-btn"
                              aria-label={`${t('打开行', 'Open row')} ${rowLabel}`}
                              onClick={() => handleOpenRow(rowId)}
                            >
                              <span>{t('查看', 'Open')}</span>
                              <ChevronRight size={14} aria-hidden="true" />
                            </Button>
                          </DataTableParts.Cell>
                        )}
                      </DataTableParts.Row>
                    )
                  })}
                </DataTableParts.Body>
              )}
            </DataTableParts.Scroller>
          </>
        )}
      </DataTableParts.Root>
    </div>
  )
}
