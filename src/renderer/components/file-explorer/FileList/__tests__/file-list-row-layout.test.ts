import { describe, expect, it } from 'vitest'
import {
  createGroupedRowLayout as createProGroupedRowLayout,
  createUniformRowLayout as createProUniformRowLayout,
  type GroupedRowLayoutOptions,
  type UniformRowLayoutOptions
} from '@pro/perf/file-list-layout-math'
import {
  createGroupedRowLayout as createStubGroupedRowLayout,
  createUniformRowLayout as createStubUniformRowLayout
} from '../../../../../shared/pro-stub/perf/file-list-layout-math'

describe('RowLayout shared contract (Pro & pro-stub)', () => {
  const implementations = [
    { name: 'Pro (@pro/perf/file-list-layout-math)', create: createProUniformRowLayout },
    { name: 'Stub (pro-stub/perf/file-list-layout-math)', create: createStubUniformRowLayout }
  ]

  for (const impl of implementations) {
    describe(impl.name, () => {
      it('handles empty data cleanly and returns -1 for out-of-bounds indices', () => {
        const layout = impl.create({
          viewMode: 'list',
          itemCount: 0,
          containerWidth: 1000,
          columnCount: 1,
          columnWidth: 1000,
          rowHeight: 40,
          density: 200
        })

        expect(layout.rowCount).toBe(0)
        expect(layout.itemToRow(0)).toBe(-1)
        expect(layout.itemToRow(-1)).toBe(-1)
        expect(layout.itemToColumn(0)).toBe(-1)
        expect(layout.rowToItem(0, 0)).toBe(-1)
        expect(layout.rowAt(0)).toBe(-1)
        expect(layout.rowAt(-100)).toBe(-1)
        expect(layout.rowAt(500)).toBe(-1)
      })

      it('satisfies monotonicity and invertibility for list mode', () => {
        const itemCount = 25
        const rowHeight = 44
        const layout = impl.create({
          viewMode: 'list',
          itemCount,
          containerWidth: 1200,
          columnCount: 1,
          columnWidth: 1200,
          rowHeight,
          density: 200
        })

        expect(layout.rowCount).toBe(itemCount)
        let prevOffset = -1
        for (let i = 0; i < itemCount; i++) {
          expect(layout.rowKind(i)).toBe('items')
          expect(layout.heightAt(i)).toBe(rowHeight)
          const offset = layout.offsetAt(i)
          expect(offset).toBeGreaterThan(prevOffset)
          prevOffset = offset

          expect(layout.rowAt(offset)).toBe(i)
          expect(layout.rowAt(offset + rowHeight - 1)).toBe(i)
          expect(layout.itemToRow(i)).toBe(i)
          expect(layout.itemToColumn(i)).toBe(0)
          expect(layout.rowToItem(i, 0)).toBe(i)
          expect(layout.rowToItem(i, 1)).toBe(-1)
        }

        // Out-of-bounds checks
        expect(layout.itemToRow(-1)).toBe(-1)
        expect(layout.itemToRow(itemCount)).toBe(-1)
        expect(layout.itemToColumn(-1)).toBe(-1)
        expect(layout.itemToColumn(itemCount)).toBe(-1)
        expect(layout.rowToItem(-1, 0)).toBe(-1)
        expect(layout.rowToItem(itemCount, 0)).toBe(-1)
        expect(layout.rowToItem(0, -1)).toBe(-1)
      })

      it('handles partial last row and column boundaries in grid mode', () => {
        // 11 items with 4 columns -> 3 rows: [0..3], [4..7], [8..10] (col 3 on row 2 is empty -> -1)
        const itemCount = 11
        const columnCount = 4
        const rowHeight = 220
        const layout = impl.create({
          viewMode: 'grid',
          itemCount,
          containerWidth: 1000,
          columnCount,
          columnWidth: 230,
          rowHeight,
          density: 200
        })

        expect(layout.rowCount).toBe(3)
        for (let i = 0; i < itemCount; i++) {
          const r = layout.itemToRow(i)
          const c = layout.itemToColumn(i)
          expect(r).toBe(Math.floor(i / columnCount))
          expect(c).toBe(i % columnCount)
          expect(layout.rowToItem(r, c)).toBe(i)
        }

        // Partial last row trailing column must return -1
        expect(layout.rowToItem(2, 2)).toBe(10)
        expect(layout.rowToItem(2, 3)).toBe(-1)
        expect(layout.rowToItem(2, 4)).toBe(-1)
        expect(layout.rowToItem(3, 0)).toBe(-1)

        // Offset / rowAt clamping
        expect(layout.offsetAt(0)).toBe(0)
        expect(layout.offsetAt(1)).toBe(220)
        expect(layout.offsetAt(2)).toBe(440)
        expect(layout.rowAt(-50)).toBe(0)
        expect(layout.rowAt(225)).toBe(1)
        expect(layout.rowAt(99999)).toBe(2)
      })

      it('enforces layoutVersion pure-function contract across every geometry input', () => {
        const base: UniformRowLayoutOptions = {
          viewMode: 'grid',
          itemCount: 50,
          containerWidth: 1200,
          columnCount: 5,
          columnWidth: 220,
          rowHeight: 240,
          density: 200,
          groupVersion: 'none'
        }

        const baseLayout = impl.create(base)
        const sameLayout = impl.create({ ...base })
        expect(sameLayout.layoutVersion).toBe(baseLayout.layoutVersion)

        const singleMutations: Array<[string, Partial<UniformRowLayoutOptions>]> = [
          ['viewMode', { viewMode: 'list' }],
          ['containerWidth', { containerWidth: 1201 }],
          ['columnCount', { columnCount: 4 }],
          ['columnWidth', { columnWidth: 221 }],
          ['rowHeight', { rowHeight: 241 }],
          ['density', { density: 180 }],
          ['groupVersion', { groupVersion: 'date:v1' }]
        ]

        for (const [label, patch] of singleMutations) {
          const mutated = impl.create({ ...base, ...patch })
          expect(mutated.layoutVersion, `layoutVersion must change when ${label} changes`).not.toBe(
            baseLayout.layoutVersion
          )
        }
      })
    })
  }

  it('produces identical public contract outputs between Pro and pro-stub on identical fixtures', () => {
    const fixture: UniformRowLayoutOptions = {
      viewMode: 'grid',
      itemCount: 17,
      containerWidth: 1024,
      columnCount: 4,
      columnWidth: 240,
      rowHeight: 210,
      density: 200
    }
    const pro = createProUniformRowLayout(fixture)
    const stub = createStubUniformRowLayout(fixture)

    expect(stub.rowCount).toBe(pro.rowCount)
    expect(stub.layoutVersion).toBe(pro.layoutVersion)
    for (let i = 0; i < fixture.itemCount; i++) {
      expect(stub.itemToRow(i)).toBe(pro.itemToRow(i))
      expect(stub.itemToColumn(i)).toBe(pro.itemToColumn(i))
    }
    for (let r = 0; r < pro.rowCount; r++) {
      expect(stub.rowKind(r)).toBe(pro.rowKind(r))
      expect(stub.heightAt(r)).toBe(pro.heightAt(r))
      expect(stub.offsetAt(r)).toBe(pro.offsetAt(r))
      for (let c = 0; c < fixture.columnCount; c++) {
        expect(stub.rowToItem(r, c)).toBe(pro.rowToItem(r, c))
      }
    }
  })
})

describe('GroupedRowLayout shared contract (Pro & pro-stub)', () => {
  const implementations = [
    { name: 'Pro (@pro/perf/file-list-layout-math)', create: createProGroupedRowLayout },
    { name: 'Stub (pro-stub/perf/file-list-layout-math)', create: createStubGroupedRowLayout }
  ]

  for (const impl of implementations) {
    describe(impl.name, () => {
      it('handles empty groups safely', () => {
        const layout = impl.create({
          viewMode: 'list',
          groups: [],
          containerWidth: 1000,
          columnCount: 1,
          columnWidth: 1000,
          rowHeight: 40,
          groupHeaderHeight: 36,
          density: 200
        })

        expect(layout.rowCount).toBe(0)
        expect(layout.groupHeaderRows).toEqual([])
        expect(layout.rowAt(0)).toBe(-1)
        expect(layout.itemToRow(0)).toBe(-1)
        expect(layout.rowToItem(0, 0)).toBe(-1)
        expect(layout.rowToGroupIndex(0)).toBe(-1)
      })

      it('computes exact prefix-sum offsets, binary-search rowAt, and invertibility in list mode', () => {
        // Group 0: 3 items, Group 1: 2 items -> 7 rows total:
        // r0: hdr0 (36, y=0), r1..r3: items 0..2 (40 each, y=36,76,116),
        // r4: hdr1 (36, y=156), r5..r6: items 3..4 (40 each, y=192,232)
        const layout = impl.create({
          viewMode: 'list',
          groups: [
            { id: 'g0', itemCount: 3 },
            { id: 'g1', itemCount: 2 }
          ],
          containerWidth: 900,
          columnCount: 1,
          columnWidth: 900,
          rowHeight: 40,
          groupHeaderHeight: 36,
          density: 200,
          groupVersion: 'date:g0:3|g1:2'
        })

        expect(layout.rowCount).toBe(7)
        expect(layout.groupHeaderRows).toEqual([0, 4])
        expect(layout.rowKind(0)).toBe('group-header')
        expect(layout.rowKind(4)).toBe('group-header')
        expect(layout.rowToGroupIndex(0)).toBe(0)
        expect(layout.rowToGroupIndex(4)).toBe(1)
        expect(layout.rowToGroupIndex(1)).toBe(0)
        expect(layout.rowToGroupIndex(5)).toBe(1)
        expect(layout.rowToItem(0, 0)).toBe(-1)
        expect(layout.rowToItem(4, 0)).toBe(-1)

        const expectedOffsets = [0, 36, 76, 116, 156, 192, 232]
        const expectedHeights = [36, 40, 40, 40, 36, 40, 40]
        for (let r = 0; r < layout.rowCount; r++) {
          expect(layout.offsetAt(r)).toBe(expectedOffsets[r])
          expect(layout.heightAt(r)).toBe(expectedHeights[r])
          expect(layout.rowAt(expectedOffsets[r])).toBe(r)
          expect(layout.rowAt(expectedOffsets[r] + expectedHeights[r] - 1)).toBe(r)
        }

        // Invertibility across all 5 items
        const expectedRows = [1, 2, 3, 5, 6]
        for (let i = 0; i < 5; i++) {
          expect(layout.itemToRow(i)).toBe(expectedRows[i])
          expect(layout.itemToColumn(i)).toBe(0)
          expect(layout.rowToItem(expectedRows[i], 0)).toBe(i)
        }
      })

      it('starts each group on a fresh grid row and hides collapsed group items', () => {
        // 3 columns:
        // Group 0: 4 items -> hdr(r0), r1:[0,1,2], r2:[3]
        // Group 1: 5 items (collapsed) -> hdr(r3), items 4..8 return -1
        // Group 2: 2 items -> hdr(r4), r5:[9,10]
        const layout = impl.create({
          viewMode: 'grid',
          groups: [
            { id: 'g0', itemCount: 4, collapsed: false },
            { id: 'g1', itemCount: 5, collapsed: true },
            { id: 'g2', itemCount: 2, collapsed: false }
          ],
          containerWidth: 1000,
          columnCount: 3,
          columnWidth: 300,
          rowHeight: 200,
          groupHeaderHeight: 36,
          density: 200,
          groupVersion: 'type:collapsed-g1'
        })

        expect(layout.rowCount).toBe(6)
        expect(layout.groupHeaderRows).toEqual([0, 3, 4])

        // Group 0 partial row
        expect(layout.rowToItem(1, 0)).toBe(0)
        expect(layout.rowToItem(1, 2)).toBe(2)
        expect(layout.rowToItem(2, 0)).toBe(3)
        expect(layout.rowToItem(2, 1)).toBe(-1)

        // Collapsed Group 1 items hidden
        for (let i = 4; i <= 8; i++) {
          expect(layout.itemToRow(i)).toBe(-1)
          expect(layout.itemToColumn(i)).toBe(-1)
        }

        // Group 2 items keep exact global indices [9, 10]
        expect(layout.itemToRow(9)).toBe(5)
        expect(layout.itemToColumn(9)).toBe(0)
        expect(layout.itemToRow(10)).toBe(5)
        expect(layout.itemToColumn(10)).toBe(1)
        expect(layout.rowToItem(5, 0)).toBe(9)
        expect(layout.rowToItem(5, 1)).toBe(10)
        expect(layout.rowToItem(5, 2)).toBe(-1)
      })
    })
  }

  it('produces identical GroupedRowLayout outputs between Pro and pro-stub', () => {
    const fixture: GroupedRowLayoutOptions = {
      viewMode: 'grid',
      groups: [
        { id: 'today', itemCount: 5, collapsed: false },
        { id: 'week', itemCount: 3, collapsed: true },
        { id: 'earlier', itemCount: 4, collapsed: false }
      ],
      containerWidth: 1024,
      columnCount: 3,
      columnWidth: 280,
      rowHeight: 210,
      groupHeaderHeight: 36,
      density: 200,
      groupVersion: 'date:parity'
    }
    const pro = createProGroupedRowLayout(fixture)
    const stub = createStubGroupedRowLayout(fixture)

    expect(stub.rowCount).toBe(pro.rowCount)
    expect(stub.layoutVersion).toBe(pro.layoutVersion)
    expect(stub.groupHeaderRows).toEqual(pro.groupHeaderRows)

    const totalItems = 12
    for (let i = 0; i < totalItems; i++) {
      expect(stub.itemToRow(i)).toBe(pro.itemToRow(i))
      expect(stub.itemToColumn(i)).toBe(pro.itemToColumn(i))
    }
    for (let r = 0; r < pro.rowCount; r++) {
      expect(stub.rowKind(r)).toBe(pro.rowKind(r))
      expect(stub.heightAt(r)).toBe(pro.heightAt(r))
      expect(stub.offsetAt(r)).toBe(pro.offsetAt(r))
      expect(stub.rowToGroupIndex(r)).toBe(pro.rowToGroupIndex(r))
      for (let c = 0; c < fixture.columnCount; c++) {
        expect(stub.rowToItem(r, c)).toBe(pro.rowToItem(r, c))
      }
    }
  })
})
