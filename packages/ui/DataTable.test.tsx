// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { checkServer } from '@ui-sdk/core/testing'
import { createAgent } from '@ui-sdk/react/agent'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { dataTable, FiolyDataTable, stableRowLabel, type FiolyColumn } from './DataTable'
import { setLocale } from './i18n'

declare global {
  var __UI_SDK_STRICT__: boolean | undefined
}

globalThis.__UI_SDK_STRICT__ = true
HTMLElement.prototype.showPopover = () => {}
HTMLElement.prototype.hidePopover = () => {}
Element.prototype.getAnimations = () => []
Element.prototype.scrollIntoView = () => {}
Element.prototype.checkVisibility = () => true
document.elementFromPoint = () => null
document.elementsFromPoint = () => []
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const agent = createAgent({ allow: (step) => !step.confirm })

afterEach(() => {
  cleanup()
  setLocale('zh-CN')
  vi.restoreAllMocks()
})

type DemoRow = {
  id: string
  name: string
  tier: 'vip' | 'standard'
  score: number
}

const columns: FiolyColumn<DemoRow>[] = [
  {
    id: 'name',
    label: '姓名',
    sortable: true,
    sortValue: (row) => row.name,
    render: (row) => <span>{row.id} · {row.name}</span>,
  },
  {
    id: 'tier',
    label: '等级',
    sortable: true,
    sortValue: (row) => row.tier,
    render: (row) => <span>{row.tier.toUpperCase()}</span>,
  },
  {
    id: 'score',
    label: '积分',
    sortable: true,
    sortValue: (row) => row.score,
    render: (row) => <span>{row.score}</span>,
  },
]

const sampleRows: DemoRow[] = [
  { id: 'M-101', name: 'Lin', tier: 'vip', score: 90 },
  { id: 'M-102', name: 'Lin Xin', tier: 'standard', score: 40 },
  { id: 'M-103', name: '林悦', tier: 'vip', score: 120 },
  { id: 'M-104', name: '周宁', tier: 'standard', score: 75 },
]

describe('FiolyDataTable primitive & React component', () => {
  test('renders safely on server and does not leak custom callback props onto DOM', () => {
    checkServer(
      dataTable,
      {
        items: sampleRows.map((row) => ({ value: row.id, label: stableRowLabel(row.id, row.name) })),
      },
      `<root><scroller><body/></scroller></root>`,
    )

    const onOpenRow = vi.fn()
    const { container } = render(
      <FiolyDataTable
        label="会员目录"
        rows={sampleRows}
        columns={columns}
        getRowId={(r) => r.id}
        getRowLabel={(r) => r.name}
        onOpenRow={onOpenRow}
      />,
    )
    const grid = container.querySelector('[role="grid"]')!
    expect(grid).toBeTruthy()
    expect(grid.hasAttribute('onSelectedIdsChange')).toBe(false)
    expect(grid.hasAttribute('onFilterChange')).toBe(false)
    expect(grid.hasAttribute('onSortChange')).toBe(false)
    expect(grid.hasAttribute('onOpenRow')).toBe(false)
  })

  test('supports keyboard navigation, Space selection, Enter open, Ctrl+A, sorting, and filtering', async () => {
    const user = userEvent.setup()
    const opened: string[] = []
    const selectedChanges: string[][] = []

    render(
      <FiolyDataTable
        label="会员目录"
        rows={sampleRows}
        columns={columns}
        getRowId={(r) => r.id}
        getRowLabel={(r) => r.name}
        getSearchText={(r) => `${r.id} ${r.name} ${r.tier}`}
        facets={[
          { value: 'all', label: '全部', predicate: () => true },
          { value: 'vip', label: '仅 VIP', predicate: (r) => r.tier === 'vip' },
        ]}
        onSelectedIdsChange={(ids) => selectedChanges.push(ids)}
        onOpenRow={(row) => opened.push(row.id)}
      />,
    )

    const firstRow = screen.getByRole('row', { name: 'M-101 Lin' })
    expect(firstRow.getAttribute('tabindex')).toBe('0')
    expect(firstRow.getAttribute('aria-selected')).toBe('false')

    firstRow.focus()
    await user.keyboard('{ArrowDown}')
    const secondRow = screen.getByRole('row', { name: 'M-102 Lin Xin' })
    expect(document.activeElement).toBe(secondRow)

    await user.keyboard(' ')
    expect(secondRow.getAttribute('aria-selected')).toBe('true')
    expect(selectedChanges.at(-1)).toEqual(['M-102'])

    await user.keyboard('{Enter}')
    expect(opened).toEqual(['M-102'])

    await user.keyboard('{Control>}a{/Control}')
    expect(selectedChanges.at(-1)).toHaveLength(4)

    const sortScoreBtn = screen.getByRole('button', { name: '按列排序：积分' })
    await user.click(sortScoreBtn)
    const scoreHeader = sortScoreBtn.closest('[role="columnheader"]')!
    expect(scoreHeader.getAttribute('aria-sort')).toBe('ascending')
    const rowsAsc = screen
      .getAllByRole('row')
      .filter((el) => el.getAttribute('aria-rowindex') !== '1')
    expect(rowsAsc[0].getAttribute('aria-label')).toBe('M-102 Lin Xin')

    await user.click(sortScoreBtn)
    expect(scoreHeader.getAttribute('aria-sort')).toBe('descending')
    const rowsDesc = screen
      .getAllByRole('row')
      .filter((el) => el.getAttribute('aria-rowindex') !== '1')
    expect(rowsDesc[0].getAttribute('aria-label')).toBe('M-103 林悦')

    await user.click(screen.getByRole('button', { name: '筛选：仅 VIP' }))
    expect(screen.queryByRole('row', { name: 'M-102 Lin Xin' })).toBeNull()
    expect(screen.getByRole('row', { name: 'M-103 林悦' })).toBeTruthy()

    const search = screen.getByRole('searchbox', { name: '搜索记录' })
    await user.type(search, '林悦')
    expect(screen.queryByRole('row', { name: 'M-101 Lin' })).toBeNull()
    expect(screen.getByRole('row', { name: 'M-103 林悦' })).toBeTruthy()
  })

  test('virtualizes 150 rows without DOM bloat and exposes paged agent.query items + semantic actions', async () => {
    const manyRows: DemoRow[] = Array.from({ length: 150 }, (_, index) => ({
      id: `M-${String(index + 1).padStart(3, '0')}`,
      name: index === 0 ? 'Lin' : index === 1 ? 'Lin Xin' : `会员${index + 1}`,
      tier: index % 2 === 0 ? 'vip' : 'standard',
      score: 150 - index,
    }))
    const opened: string[] = []
    let latestSelected: string[] = []

    const { container } = render(
      <FiolyDataTable
        label="大型会员表"
        rows={manyRows}
        columns={columns}
        getRowId={(r) => r.id}
        getRowLabel={(r) => r.name}
        getSearchText={(r) => `${r.id} ${r.name}`}
        rowHeight={64}
        viewportHeight={320}
        overscan={2}
        onSelectedIdsChange={(ids) => {
          latestSelected = ids
        }}
        onOpenRow={(row) => opened.push(row.id)}
      />,
    )

    // Only the visible virtualized window (~9 rows) mounts in DOM instead of all 150 rows.
    const mountedRows = container.querySelectorAll('[data-slot="fioly-data-table-row"]')
    expect(mountedRows.length).toBeGreaterThan(0)
    expect(mountedRows.length).toBeLessThan(20)

    // Scrolling updates the virtualized slice to show later rows.
    const scroller = container.querySelector('[data-slot="fioly-data-table-scroller"]') as HTMLElement
    scroller.scrollTop = 64 * 80
    fireEvent.scroll(scroller)
    expect(screen.getByRole('row', { name: 'M-081 会员81' })).toBeTruthy()

    // Unique ID-prefixed controls keep "Lin" and "Lin Xin" distinct for createAgent.
    scroller.scrollTop = 0
    fireEvent.scroll(scroller)
    const snapshot = agent.snapshot().filter((entry) => !entry.offPage && !['more', 'closed'].includes(entry.component))
    for (const entry of snapshot) {
      expect(entry.label, `${entry.component} ${entry.ref} is unnamed`).toBeTruthy()
    }
    const tableEntry = snapshot.find((entry) => entry.component === 'fioly-data-table' && entry.label === '大型会员表')
    expect(tableEntry).toBeTruthy()
    expect(tableEntry!.actions).toEqual(expect.arrayContaining(['selectRows', 'setFilter', 'setSort', 'openRow']))
    expect(tableEntry!.more).toBe(150)

    // agent.query pages through all 150 virtualized items without DOM bloat.
    const page1 = await agent.query({ within: '大型会员表', from: 0 })
    expect(Array.isArray(page1)).toBe(true)
    if (!Array.isArray(page1)) throw new Error(page1.error)
    expect(page1[0].items).toHaveLength(50)
    expect(page1[0].items?.[0]).toEqual({ value: 'M-001', label: 'M-001 Lin' })
    expect(page1[0].items?.[1]).toEqual({ value: 'M-002', label: 'M-002 Lin Xin' })

    const page3 = await agent.query({ within: '大型会员表', from: 100 })
    expect(Array.isArray(page3)).toBe(true)
    if (!Array.isArray(page3)) throw new Error(page3.error)
    expect(page3[0].items).toHaveLength(50)
    expect(page3[0].items?.[49]).toEqual({ value: 'M-150', label: 'M-150 会员150' })

    // Semantic agent actions work directly via act() even on off-screen rows.
    const res = await agent.act({
      steps: [
        { ref: '大型会员表', action: 'selectRows', args: [['M-001', 'M-140']] },
        { ref: '大型会员表', action: 'setSort', args: ['score', 'asc'] },
        { ref: '大型会员表', action: 'openRow', args: ['M-140'] },
      ],
    })
    expect(res.ok, res.error?.message).toBe(true)
    expect(latestSelected).toEqual(['M-001', 'M-140'])
    expect(opened).toEqual(['M-140'])

    const filterRes = await agent.act({
      steps: [{ ref: '大型会员表', action: 'setFilter', args: ['M-002'] }],
    })
    expect(filterRes.ok, filterRes.error?.message).toBe(true)
    expect(screen.getByRole('row', { name: 'M-002 Lin Xin' })).toBeTruthy()
    expect(screen.queryByRole('row', { name: 'M-001 Lin' })).toBeNull()

    // Unique ID prefixes prevent word-subset collisions between "Lin" and "Lin Xin" row controls.
    const clearRes = await agent.act({
      steps: [
        { ref: '大型会员表', action: 'setFilter', args: [''] },
        { ref: '大型会员表', action: 'setSort', args: [null] },
      ],
    })
    expect(clearRes.ok, clearRes.error?.message).toBe(true)
    const openLin = await agent.act({
      steps: [{ ref: '打开行 M-001 Lin', action: 'press' }],
    })
    expect(openLin.ok, openLin.error?.message).toBe(true)
    expect(opened.at(-1)).toBe('M-001')
  })
})
