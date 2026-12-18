import React, { Profiler, useCallback, useMemo, useState } from 'react'
import { render, fireEvent, act } from '@testing-library/react'
import { describe, expect, it, vi, afterEach } from 'vitest'
import { createGroupedRowLayout } from '@pro/perf/file-list-layout-math'
import {
  computeGroupVersion,
  flattenSmartClusterDirectoriesToMap,
  groupFileListItems,
  STICKY_GROUP_HEADER_HEIGHT
} from '../utils/file-grouping'
import { StickyGroupHeaderRow } from '../components/StickyGroupHeaderRow'
import { TanStackVirtualList } from '../components/TanStackVirtualList'
import { TanStackVirtualGrid } from '../components/TanStackVirtualGrid'
import type { FileType } from '../types'

function makeFile(overrides: Partial<FileType> & { name: string; path: string }): FileType {
  return {
    id: overrides.path,
    size: 1024,
    modifiedAt: new Date().toISOString(),
    ...overrides
  } as FileType
}

describe('FileList Phase 3 Sticky Groups', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('groupFileListItems pure grouping', () => {
    it('returns original items and empty groups when mode is none', () => {
      const files = [
        makeFile({ name: 'a.png', path: '/a.png', extension: '.png' }),
        makeFile({ name: 'b.pdf', path: '/b.pdf', extension: '.pdf' })
      ]
      const res = groupFileListItems(files, 'none')
      expect(res.groupedItems).toBe(files)
      expect(res.groups).toEqual([])
    })

    it('groups by date buckets in chronological order (today -> week -> month -> earlier)', () => {
      const now = new Date('2026-06-18T12:00:00.000Z').getTime()
      const files = [
        makeFile({ name: 'old.txt', path: '/old.txt', modifiedAt: '2025-01-01T10:00:00.000Z' }),
        makeFile({ name: 'today.txt', path: '/today.txt', modifiedAt: '2026-06-18T09:00:00.000Z' }),
        makeFile({ name: 'month.txt', path: '/month.txt', modifiedAt: '2026-06-03T10:00:00.000Z' }),
        makeFile({ name: 'week.txt', path: '/week.txt', modifiedAt: '2026-06-16T10:00:00.000Z' })
      ]
      const res = groupFileListItems(files, 'date', now)
      expect(res.groups.map(g => g.id)).toEqual([
        'date:today',
        'date:week',
        'date:month',
        'date:earlier'
      ])
      expect(res.groupedItems.map(f => f.name)).toEqual([
        'today.txt',
        'week.txt',
        'month.txt',
        'old.txt'
      ])
    })

    it('groups by file-type and preserves folders first', () => {
      const items = [
        makeFile({ name: 'doc.pdf', path: '/doc.pdf', extension: '.pdf' }),
        { name: 'FolderA', path: '/FolderA', isDirectory: true } as any,
        makeFile({ name: 'pic.jpg', path: '/pic.jpg', extension: '.jpg' }),
        makeFile({ name: 'clip.mp4', path: '/clip.mp4', extension: '.mp4' })
      ]
      const res = groupFileListItems(items, 'file-type')
      expect(res.groups.map(g => g.id)).toEqual([
        'type:folder',
        'type:image',
        'type:video',
        'type:document'
      ])
      expect(res.groups[0].itemStartIndex).toBe(0)
      expect(res.groups[1].itemStartIndex).toBe(1)
    })

    it('groups by analysis-status and ai-topic', () => {
      const files = [
        makeFile({
          name: 'u.pdf',
          path: '/u.pdf',
          isUnanalyzed: true,
          tags: []
        }),
        makeFile({
          name: 'a.pdf',
          path: '/a.pdf',
          analyzedAt: '2026-06-10T00:00:00.000Z',
          tags: ['设计规范', 'UI']
        }),
        makeFile({
          name: 'b.pdf',
          path: '/b.pdf',
          analyzedAt: '2026-06-11T00:00:00.000Z',
          tags: ['设计规范']
        })
      ]
      const byStatus = groupFileListItems(files, 'analysis-status')
      expect(byStatus.groups.map(g => g.id)).toEqual(['status:analyzed', 'status:unanalyzed'])
      expect(byStatus.groups[0].itemCount).toBe(2)

      const byTopic = groupFileListItems(files, 'ai-topic')
      expect(byTopic.groups.map(g => g.id)).toEqual(['topic:设计规范', 'topic:uncategorized'])
      expect(byTopic.groups[0].itemCount).toBe(2)
      expect(byTopic.groups[1].itemCount).toBe(1)
    })

    it('classifies search results with isAnalyzed / lastAnalyzedAt / AI metadata as analyzed', () => {
      const files = [
        makeFile({ name: 'by-flag.mp4', path: '/by-flag.mp4', isAnalyzed: true }),
        makeFile({
          name: 'by-last-at.png',
          path: '/by-last-at.png',
          lastAnalyzedAt: '2026-06-12T00:00:00.000Z'
        } as any),
        makeFile({
          name: 'by-search-meta.png',
          path: '/by-search-meta.png',
          smartName: 'HTTP 协议决策流程图',
          tags: ['红色', '流程图'],
          description: 'AI描述'
        }),
        makeFile({ name: 'plain-unanalyzed.txt', path: '/plain-unanalyzed.txt' })
      ]
      const res = groupFileListItems(files, 'analysis-status')
      expect(res.groups.map(g => g.id)).toEqual(['status:analyzed', 'status:unanalyzed'])
      expect(res.groups[0].itemCount).toBe(3)
      expect(res.groups[1].itemCount).toBe(1)
    })

    it('extracts AI topic from smartName [prefix] or JSON string tags when tags array is absent', () => {
      const files = [
        makeFile({
          name: 'app.lnk',
          path: '/app.lnk',
          smartName: '[应用数据]程序_20260223.lnk'
        }),
        makeFile({
          name: 'render.webp',
          path: '/render.webp',
          smartName: '[图片]3D渲染_白色几何走廊.webp'
        }),
        makeFile({
          name: 'doc.txt',
          path: '/doc.txt',
          tags: '["架构设计","文档"]' as any
        }),
        makeFile({ name: 'raw.bin', path: '/raw.bin' })
      ]
      const res = groupFileListItems(files, 'ai-topic')
      expect(res.groups.map(g => g.id)).toEqual([
        'topic:架构设计',
        'topic:图片',
        'topic:应用数据',
        'topic:uncategorized'
      ])
    })

    it('filters parent path segments & noise tags and groups ai-topic by co-occurrence DF desc', () => {
      const files = [
        makeFile({
          name: 'a.lnk',
          path: 'F:\\lilun\\Desktop\\aliyun.lnk',
          tags: ['lilun', '文件来源', '阿里云盘', '云存储']
        }),
        makeFile({
          name: 'b.lnk',
          path: 'F:\\lilun\\Desktop\\baidu.lnk',
          tags: ['lilun', '本地创建', '百度网盘', '云存储']
        }),
        makeFile({
          name: 'c.lnk',
          path: 'F:\\lilun\\Desktop\\quark.lnk',
          tags: ['Desktop', '夸克网盘', '云存储']
        }),
        makeFile({
          name: 'd.png',
          path: 'F:\\lilun\\Desktop\\flow1.png',
          tags: ['全年龄', '流程图A', '架构图']
        }),
        makeFile({
          name: 'e.png',
          path: 'F:\\lilun\\Desktop\\flow2.png',
          tags: ['流程图B', '架构图']
        })
      ]
      const res = groupFileListItems(files, 'ai-topic')
      expect(res.groups.map(g => g.id)).toEqual(['topic:云存储', 'topic:架构图'])
      expect(res.groups.map(g => g.itemCount)).toEqual([3, 2])
    })

    it('folds >= 4 singleton ai-topic buckets into topic:other below shared topics and above uncategorized', () => {
      const files = [
        makeFile({ name: 's1.txt', path: '/s1.txt', tags: ['独有A', '共享主题'] }),
        makeFile({ name: 's2.txt', path: '/s2.txt', tags: ['独有B', '共享主题'] }),
        makeFile({ name: 'o1.txt', path: '/o1.txt', tags: ['孤立1'] }),
        makeFile({ name: 'o2.txt', path: '/o2.txt', tags: ['孤立2'] }),
        makeFile({ name: 'o3.txt', path: '/o3.txt', tags: ['孤立3'] }),
        makeFile({ name: 'o4.txt', path: '/o4.txt', tags: ['孤立4'] }),
        makeFile({ name: 'u1.bin', path: '/u1.bin' })
      ]
      const res = groupFileListItems(files, 'ai-topic')
      expect(res.groups.map(g => g.id)).toEqual([
        'topic:共享主题',
        'topic:other',
        'topic:uncategorized'
      ])
      expect(res.groups.map(g => g.itemCount)).toEqual([2, 4, 1])
    })

    it('groups by analyzed-date buckets (folder -> today -> week -> month -> earlier -> unanalyzed)', () => {
      const now = new Date('2026-06-18T12:00:00.000Z').getTime()
      const items = [
        makeFile({ name: 'unanalyzed.txt', path: '/unanalyzed.txt' }),
        makeFile({
          name: 'old.txt',
          path: '/old.txt',
          analyzedAt: '2025-12-01T10:00:00.000Z'
        }),
        { name: 'SubDir', path: '/SubDir', isDirectory: true } as any,
        makeFile({
          name: 'today.txt',
          path: '/today.txt',
          lastAnalyzedAt: '2026-06-18T08:30:00.000Z'
        } as any),
        makeFile({
          name: 'month.txt',
          path: '/month.txt',
          analyzedAt: '2026-06-02T10:00:00.000Z'
        }),
        makeFile({
          name: 'week.txt',
          path: '/week.txt',
          lastAnalyzedAt: '2026-06-15T10:00:00.000Z'
        } as any)
      ]
      const res = groupFileListItems(items, 'analyzed-date', now)
      expect(res.groups.map(g => g.id)).toEqual([
        'analyzed-date:folder',
        'analyzed-date:today',
        'analyzed-date:week',
        'analyzed-date:month',
        'analyzed-date:earlier',
        'analyzed-date:unanalyzed'
      ])
      expect(res.groupedItems.map(i => i.name)).toEqual([
        'SubDir',
        'today.txt',
        'week.txt',
        'month.txt',
        'old.txt',
        'unanalyzed.txt'
      ])
    })

    it('flattens HAC smart cluster trees by promoting semantic leaf clusters and groups by smart-cluster', () => {
      const clusterMap = flattenSmartClusterDirectoriesToMap([
        {
          id: 'dir-images',
          name: '图片',
          files: [],
          subdirectories: [
            {
              id: 'dir-design-sub',
              name: '界面设计',
              files: [
                { id: 1, path: 'D:\\work\\a.fig' },
                { id: 2, path: 'D:\\work\\b.svg' }
              ]
            }
          ]
        },
        {
          id: 'dir-finance',
          name: '财务报表',
          files: [{ id: 3, path: 'D:\\work\\c.xlsx' }]
        },
        {
          id: '__unclassified__',
          name: '未归类',
          files: [{ id: 4, path: 'D:\\work\\d.pdf' }]
        }
      ])

      const items = [
        { name: 'Archive', path: 'D:\\work\\Archive', isDirectory: true } as any,
        makeFile({ id: '3' as any, name: 'c.xlsx', path: 'D:\\work\\c.xlsx', isAnalyzed: true }),
        makeFile({ id: '1' as any, name: 'a.fig', path: 'D:\\work\\a.fig', isAnalyzed: true }),
        makeFile({ id: '2' as any, name: 'b.svg', path: 'D:\\work\\b.svg', isAnalyzed: true }),
        makeFile({ id: '4' as any, name: 'd.pdf', path: 'D:\\work\\d.pdf', isAnalyzed: true }),
        makeFile({ id: '5' as any, name: 'e.tmp', path: 'D:\\work\\e.tmp' })
      ]

      const res = groupFileListItems(items, 'smart-cluster', Date.now(), {
        smartClusterMap: clusterMap
      })
      expect(res.groups.map(g => g.id)).toEqual([
        'cluster:folder',
        'cluster:界面设计',
        'cluster:财务报表',
        'cluster:unclassified',
        'cluster:unanalyzed'
      ])
      expect(res.groups[1].itemCount).toBe(2)
      expect(res.groups[2].itemCount).toBe(1)

      const loadingRes = groupFileListItems([items[1]], 'smart-cluster', Date.now(), {
        smartClusterLoading: true
      })
      expect(loadingRes.groups.map(g => g.id)).toEqual(['cluster:loading'])
    })

    it('changes computeGroupVersion whenever collapsed state changes', () => {
      const files = [makeFile({ name: 'a.jpg', path: '/a.jpg', extension: '.jpg' })]
      const { groups } = groupFileListItems(files, 'file-type')
      const v1 = computeGroupVersion('file-type', groups, new Set())
      const v2 = computeGroupVersion('file-type', groups, new Set(['type:image']))
      expect(v1).not.toBe(v2)
    })
  })

  describe('TanStackVirtualList & TanStackVirtualGrid sticky group rendering', () => {
    it('renders group headers, supports collapse/expand & group select, and guarantees 0 parent re-renders on scroll', () => {
      const origGetRect = Element.prototype.getBoundingClientRect
      const origOffsetHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetHeight'
      )
      const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
      const origClientHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'clientHeight'
      )
      const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 320 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 320 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 0
        }
      })
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element
      ) {
        if (this.getAttribute?.('data-virtual-scroller') === 'true') {
          return {
            width: 800,
            height: 320,
            top: 0,
            left: 0,
            right: 800,
            bottom: 320,
            x: 0,
            y: 0,
            toJSON: () => {}
          } as DOMRect
        }
        return origGetRect.call(this)
      })

      try {
        const rawItems: FileType[] = [
          ...Array.from({ length: 12 }, (_, i) =>
            makeFile({ name: `img-${i}.jpg`, path: `/img-${i}.jpg`, extension: '.jpg' })
          ),
          ...Array.from({ length: 12 }, (_, i) =>
            makeFile({ name: `doc-${i}.pdf`, path: `/doc-${i}.pdf`, extension: '.pdf' })
          )
        ]
        const { groupedItems, groups } = groupFileListItems(rawItems, 'file-type')
        const onSelectGroup = vi.fn()
        let parentRenders = 0
        let shellCommits = 0

        const SimpleRow: React.FC<{
          index: number
          style: React.CSSProperties
          data: FileType[]
        }> = React.memo(({ index, style, data }) => (
          <div style={style} data-testid={`item-row-${index}`}>
            {data[index]?.name}
          </div>
        ))

        const Harness: React.FC = () => {
          parentRenders += 1
          const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
          const toggleCollapse = useCallback((id: string) => {
            setCollapsed(prev => {
              const next = new Set(prev)
              if (next.has(id)) next.delete(id)
              else next.add(id)
              return next
            })
          }, [])

          const groupVersion = useMemo(
            () => computeGroupVersion('file-type', groups, collapsed),
            [collapsed]
          )
          const rowLayout = useMemo(
            () =>
              createGroupedRowLayout({
                viewMode: 'list',
                groups: groups.map(g => ({
                  id: g.id,
                  itemCount: g.itemCount,
                  collapsed: collapsed.has(g.id)
                })),
                containerWidth: 800,
                columnCount: 1,
                columnWidth: 800,
                rowHeight: 40,
                groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
                density: 200,
                groupVersion
              }),
            [collapsed, groupVersion]
          )

          const renderGroupHeader = useCallback(
            (rowIndex: number, style: React.CSSProperties, isStickyPinned?: boolean) => {
              const gIdx = rowLayout.rowToGroupIndex(rowIndex)
              const grp = groups[gIdx]
              if (!grp) return null
              return (
                <StickyGroupHeaderRow
                  groupId={grp.id}
                  label={grp.label}
                  itemCount={grp.itemCount}
                  isCollapsed={collapsed.has(grp.id)}
                  isStickyPinned={isStickyPinned}
                  style={style}
                  onToggleCollapse={toggleCollapse}
                  onToggleSelectGroup={onSelectGroup}
                />
              )
            },
            [rowLayout, collapsed, toggleCollapse]
          )

          const getItemKey = useCallback(
            (rowIndex: number) => {
              if (rowLayout.rowKind(rowIndex) === 'group-header') {
                return `grp:${groups[rowLayout.rowToGroupIndex(rowIndex)]?.id ?? rowIndex}`
              }
              const itemIdx = rowLayout.rowToItem(rowIndex, 0)
              return groupedItems[itemIdx]?.path ?? `row:${rowIndex}`
            },
            [rowLayout]
          )

          return (
            <Profiler
              id="shell"
              onRender={() => {
                shellCommits += 1
              }}
            >
              <TanStackVirtualList
                rowLayout={rowLayout}
                rowCount={rowLayout.rowCount}
                itemCount={groupedItems.length}
                measureKey={rowLayout.layoutVersion}
                rowData={groupedItems}
                rowComponent={SimpleRow}
                stickyGroupHeaderRows={rowLayout.groupHeaderRows}
                stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
                renderGroupHeader={renderGroupHeader}
                getItemKey={getItemKey}
                containerWidth={800}
                initialRect={{ width: 800, height: 320 }}
              />
            </Profiler>
          )
        }

        const { container } = render(<Harness />)
        expect(container.querySelector('[data-group-id="type:image"]')).not.toBeNull()
        expect(container.querySelector('[data-testid="item-row-0"]')).not.toBeNull()

        // 1. Scroll down past first group header: sticky overlay must appear with 0 parent re-renders
        const rendersBeforeScroll = parentRenders
        const commitsBeforeScroll = shellCommits
        const scroller = container.querySelector('[data-virtual-scroller="true"]') as HTMLElement
        expect(scroller).not.toBeNull()

        act(() => {
          scroller.scrollTop = 200
          fireEvent.scroll(scroller)
        })
        expect(parentRenders).toBe(rendersBeforeScroll)
        expect(shellCommits).toBeGreaterThan(commitsBeforeScroll)
        const stickyOverlay = container.querySelector('[data-testid="sticky-group-overlay"]')
        expect(stickyOverlay).not.toBeNull()
        expect(stickyOverlay?.querySelector('[data-sticky-pinned="true"]')).not.toBeNull()

        // 2. Click group select button on sticky overlay
        const selectBtn = stickyOverlay?.querySelector(
          '[data-testid="group-select-all-type:image"]'
        ) as HTMLButtonElement
        expect(selectBtn).not.toBeNull()
        fireEvent.click(selectBtn)
        expect(onSelectGroup).toHaveBeenCalledWith('type:image')

        // 3. Scroll back to top and collapse first group -> item-row-0 disappears, second group header moves up
        act(() => {
          scroller.scrollTop = 0
          fireEvent.scroll(scroller)
        })
        const firstHeaderToggle = container.querySelector(
          '[data-group-id="type:image"] button[aria-expanded]'
        ) as HTMLButtonElement
        fireEvent.click(firstHeaderToggle)
        expect(container.querySelector('[data-testid="item-row-0"]')).toBeNull()
        expect(container.querySelector('[data-group-id="type:document"]')).not.toBeNull()
      } finally {
        if (origOffsetHeight)
          Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
        if (origOffsetWidth)
          Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
        if (origClientHeight)
          Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
        if (origClientWidth)
          Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
    })

    it('renders grouped grid cells with exact global itemIndex across partial rows', () => {
      const origGetRect = Element.prototype.getBoundingClientRect
      const origOffsetHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetHeight'
      )
      const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
      const origClientHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'clientHeight'
      )
      const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 600 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 900 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 600 : 0
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 900 : 0
        }
      })
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
        this: Element
      ) {
        if (this.getAttribute?.('data-virtual-scroller') === 'true') {
          return {
            width: 900,
            height: 600,
            top: 0,
            left: 0,
            right: 900,
            bottom: 600,
            x: 0,
            y: 0,
            toJSON: () => {}
          } as DOMRect
        }
        return origGetRect.call(this)
      })

      try {
        const files: FileType[] = [
          makeFile({ name: 'a.jpg', path: '/a.jpg', extension: '.jpg' }),
          makeFile({ name: 'b.jpg', path: '/b.jpg', extension: '.jpg' }),
          makeFile({ name: 'c.pdf', path: '/c.pdf', extension: '.pdf' })
        ]
        const { groupedItems, groups } = groupFileListItems(files, 'file-type')
        const rowLayout = createGroupedRowLayout({
          viewMode: 'grid',
          groups: groups.map(g => ({ id: g.id, itemCount: g.itemCount })),
          containerWidth: 900,
          columnCount: 3,
          columnWidth: 280,
          rowHeight: 200,
          groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
          density: 200,
          groupVersion: 'type:grid-test'
        })

        const Cell: React.FC<{
          rowIndex: number
          columnIndex: number
          itemIndex?: number
          style: React.CSSProperties
          data: { items: FileType[] }
        }> = ({ itemIndex, style, data }) => (
          <div style={style} data-testid={`grid-item-${itemIndex}`}>
            {itemIndex !== undefined ? data.items[itemIndex]?.name : ''}
          </div>
        )

        const { container } = render(
          <TanStackVirtualGrid
            rowLayout={rowLayout}
            itemCount={groupedItems.length}
            columnCount={3}
            columnWidth={280}
            rowHeight={200}
            measureKey={rowLayout.layoutVersion}
            gridData={{ items: groupedItems }}
            cellComponent={Cell}
            stickyGroupHeaderRows={rowLayout.groupHeaderRows}
            stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
            renderGroupHeader={(rowIndex, style, isStickyPinned) => {
              const grp = groups[rowLayout.rowToGroupIndex(rowIndex)]
              if (!grp) return null
              return (
                <StickyGroupHeaderRow
                  groupId={grp.id}
                  label={grp.label}
                  itemCount={grp.itemCount}
                  isCollapsed={false}
                  isStickyPinned={isStickyPinned}
                  style={style}
                  onToggleCollapse={() => {}}
                />
              )
            }}
            getRowKey={rowIndex => `row:${rowIndex}`}
            containerWidth={900}
            initialRect={{ width: 900, height: 600 }}
          />
        )

        expect(container.querySelector('[data-group-id="type:image"]')).not.toBeNull()
        expect(container.querySelector('[data-group-id="type:document"]')).not.toBeNull()
        expect(container.querySelector('[data-testid="grid-item-0"]')?.textContent).toBe('a.jpg')
        expect(container.querySelector('[data-testid="grid-item-1"]')?.textContent).toBe('b.jpg')
        expect(container.querySelector('[data-testid="grid-item-2"]')?.textContent).toBe('c.pdf')
      } finally {
        if (origOffsetHeight)
          Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
        if (origOffsetWidth)
          Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
        if (origClientHeight)
          Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
        if (origClientWidth)
          Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
    })
    it('re-measures mounted search-list cards after measureKey / group switch without stale estimateSize gaps', () => {
      const origGetRect = Element.prototype.getBoundingClientRect
      const origOffsetHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'offsetHeight'
      )
      const origOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
      const origClientHeight = Object.getOwnPropertyDescriptor(
        HTMLElement.prototype,
        'clientHeight'
      )
      const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')

      Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 600 : 140
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 800
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 600 : 140
        }
      })
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
        configurable: true,
        get() {
          return this.getAttribute?.('data-virtual-scroller') === 'true' ? 800 : 800
        }
      })
      Element.prototype.getBoundingClientRect = function () {
        if (this.getAttribute?.('data-virtual-scroller') === 'true') {
          return {
            x: 0,
            y: 0,
            width: 800,
            height: 600,
            top: 0,
            left: 0,
            right: 800,
            bottom: 600,
            toJSON: () => {}
          } as DOMRect
        }
        const cardId = this.getAttribute?.('data-card-height')
        const h = cardId ? Number(cardId) : 140
        return {
          x: 0,
          y: 0,
          width: 800,
          height: h,
          top: 0,
          left: 0,
          right: 800,
          bottom: h,
          toJSON: () => {}
        } as DOMRect
      }

      try {
        const files = [
          makeFile({ name: 'card1.png', path: '/card1.png', modifiedAt: '2026-06-18T09:00:00Z' }),
          makeFile({ name: 'card2.png', path: '/card2.png', modifiedAt: '2026-06-18T08:00:00Z' })
        ]
        const heightsByPath: Record<string, number> = {
          '/card1.png': 140,
          '/card2.png': 180
        }

        const Harness: React.FC<{ grouped: boolean }> = ({ grouped }) => {
          const layout = useMemo(
            () =>
              createGroupedRowLayout({
                viewMode: 'search-list',
                groups: grouped
                  ? [{ id: 'date:today', itemCount: 2, collapsed: false }]
                  : [{ id: 'all', itemCount: 2, collapsed: false }],
                containerWidth: 800,
                columnCount: 1,
                columnWidth: 800,
                rowHeight: 220,
                groupHeaderHeight: STICKY_GROUP_HEADER_HEIGHT,
                density: 220,
                groupVersion: grouped ? 'date#today:2' : 'none#all:2'
              }),
            [grouped]
          )

          const RowComp: React.FC<any> = ({ index, virtualRowIndex, style, measureRef }) => {
            const f = files[index]
            const h = heightsByPath[f.path] ?? 140
            return (
              <div
                ref={measureRef}
                data-index={virtualRowIndex ?? index}
                data-card-height={String(h)}
                data-testid={`dynamic-card-${index}`}
                style={style}
              >
                {f.name}
              </div>
            )
          }

          return (
            <TanStackVirtualList
              viewMode="search-list"
              rowLayout={layout}
              rowCount={layout.rowCount}
              itemCount={files.length}
              measureKey={layout.layoutVersion}
              rowData={{ files }}
              rowComponent={RowComp}
              stickyGroupHeaderRows={layout.groupHeaderRows}
              stickyGroupHeaderHeight={STICKY_GROUP_HEADER_HEIGHT}
              renderGroupHeader={(rIdx, style) => (
                <StickyGroupHeaderRow
                  label="今天"
                  count={2}
                  collapsed={false}
                  style={style}
                  onToggleCollapse={() => {}}
                />
              )}
              getItemKey={rIdx => {
                if (layout.rowKind(rIdx) === 'group-header') return `grp:${rIdx}`
                const itemIdx = layout.rowToItem(rIdx, 0)
                return `f:${files[itemIdx]?.path}`
              }}
              initialRect={{ width: 800, height: 600 }}
            />
          )
        }

        const { rerender, getByTestId } = render(<Harness grouped={false} />)
        // 首次渲染：card0 在 y=36 (组头高 36)，实测高 140 -> card1 应紧贴在 y=176，而非 estimateSize 的 y=256
        expect(getByTestId('dynamic-card-1').style.transform).toBe('translateY(176px)')

        // 切换分组（measureKey 变更，DOM 节点因稳定 key 复用）：card1 仍必须紧贴 y=176，不能回退到 y=256
        rerender(<Harness grouped={true} />)
        expect(getByTestId('dynamic-card-1').style.transform).toBe('translateY(176px)')
      } finally {
        Element.prototype.getBoundingClientRect = origGetRect
        if (origOffsetHeight)
          Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffsetHeight)
        if (origOffsetWidth)
          Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffsetWidth)
        if (origClientHeight)
          Object.defineProperty(HTMLElement.prototype, 'clientHeight', origClientHeight)
        if (origClientWidth)
          Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth)
      }
    })
  })
})
