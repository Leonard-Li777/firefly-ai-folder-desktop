import { describe, expect, it } from 'vitest'
import {
  createUniformRowLayout as createProUniformRowLayout,
  type UniformRowLayoutOptions
} from '@pro/perf/file-list-layout-math'
import { createUniformRowLayout as createStubUniformRowLayout } from '../../../../../shared/pro-stub/perf/file-list-layout-math'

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
