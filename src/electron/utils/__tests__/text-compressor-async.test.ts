import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ZLIB_ASYNC_MAX_CONCURRENCY,
  compressJson,
  compressJsonAsync,
  compressText,
  compressTextAsync,
  decompressText,
  decompressTextAsync,
  setCompressionDisabled,
  setZlibAsyncOpsForTest
} from '../text-compressor'
import { yieldToEventLoop } from '../yield-to-event-loop'

describe('Ticket 02: text-compressor async & yield-to-event-loop', () => {
  afterEach(() => {
    setZlibAsyncOpsForTest(null)
    setCompressionDisabled(null)
  })

  it('compressTextAsync / compressJsonAsync / decompressTextAsync 与同步版逐字节等价', async () => {
    const cases: Array<{ label: string; value: string | null | undefined }> = [
      { label: 'null', value: null },
      { label: 'undefined', value: undefined },
      { label: 'empty', value: '' },
      { label: 'whitespace', value: '   \t\n  ' },
      { label: 'short <64B', value: 'hello world 123' },
      { label: 'exact 64B', value: 'a'.repeat(64) },
      { label: 'boundary 65B', value: 'a'.repeat(65) },
      {
        label: 'incompressible random 128B',
        value: crypto.randomBytes(96).toString('base64')
      },
      {
        label: 'long Chinese text',
        value: '萤火AI文件夹主线程事件循环优化与冷正文异步分片投影测试文本。'.repeat(200)
      }
    ]

    for (const c of cases) {
      const syncBuf = compressText(c.value)
      const asyncBuf = await compressTextAsync(c.value)
      if (syncBuf === null) {
        expect(asyncBuf, c.label).toBeNull()
      } else {
        expect(asyncBuf, c.label).not.toBeNull()
        expect(Buffer.compare(syncBuf, asyncBuf!), c.label).toBe(0)
        const syncBack = decompressText(syncBuf)
        const asyncBack = await decompressTextAsync(asyncBuf)
        expect(asyncBack, c.label).toBe(syncBack)
      }
    }

    const largeObj = {
      exif: { camera: 'Sony A7M4', iso: 400, lens: '35mm f/1.4 GM' },
      items: Array.from({ length: 40 }, (_, i) => ({
        idx: i,
        tag: `受控标签_${i}`,
        score: 0.95
      }))
    }
    const syncJson = compressJson(largeObj)
    const asyncJson = await compressJsonAsync(largeObj)
    expect(syncJson).not.toBeNull()
    expect(asyncJson).not.toBeNull()
    expect(Buffer.compare(syncJson!, asyncJson!)).toBe(0)
    expect(JSON.parse((await decompressTextAsync(asyncJson))!)).toEqual(largeObj)
  })

  it('<64B / null / undefined / devCompressionOverride=true 同步短路（零 zlib / 零线程池 hop）', async () => {
    const deflateSpy = vi.fn(async () => {
      throw new Error('deflate should not be called')
    })
    const inflateSpy = vi.fn(async () => {
      throw new Error('inflate should not be called')
    })
    setZlibAsyncOpsForTest({ deflate: deflateSpy, inflate: inflateSpy })

    expect(await compressTextAsync(null)).toBeNull()
    expect(await compressTextAsync(undefined)).toBeNull()
    const shortBuf = await compressTextAsync('short-ascii-text')
    expect(shortBuf).not.toBeNull()
    expect(shortBuf![0]).toBe(0x00)
    expect(await decompressTextAsync(shortBuf)).toBe('short-ascii-text')

    // 禁用压缩（模拟 devCompressionOverride = true）
    setCompressionDisabled(true)
    const longText = 'repeat-me-'.repeat(100)
    const uncompressedBuf = await compressTextAsync(longText)
    expect(uncompressedBuf).not.toBeNull()
    expect(uncompressedBuf![0]).toBe(0x00)
    expect(await decompressTextAsync(uncompressedBuf)).toBe(longText)

    expect(deflateSpy).not.toHaveBeenCalled()
    expect(inflateSpy).not.toHaveBeenCalled()
  })

  it('坏 0x01 BLOB：非严格模式与同步版一致回退，严格模式拒绝', async () => {
    const corrupt = Buffer.from([0x01, 0xde, 0xad, 0xbe, 0xef, 0x00, 0x11])
    await expect(decompressTextAsync(corrupt, { strict: true })).rejects.toThrow()
    const syncFallback = decompressText(corrupt)
    const asyncFallback = await decompressTextAsync(corrupt)
    expect(asyncFallback).toBe(syncFallback)
  })

  it('模块级信号量并发上限严格 <= ZLIB_ASYNC_MAX_CONCURRENCY (2)，异常后正常释放槽位', async () => {
    expect(ZLIB_ASYNC_MAX_CONCURRENCY).toBe(2)

    let active = 0
    let maxObserved = 0
    let callIdx = 0

    setZlibAsyncOpsForTest({
      deflate: async () => {
        const myIdx = ++callIdx
        active += 1
        maxObserved = Math.max(maxObserved, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active -= 1
        if (myIdx === 2) {
          throw new Error('injected zlib failure')
        }
        return Buffer.from(`z${myIdx}`)
      },
      inflate: async buf => buf
    })

    const longInput = '压测并发信号量上限文本'.repeat(40)
    const results = await Promise.all(Array.from({ length: 8 }, () => compressTextAsync(longInput)))

    expect(maxObserved).toBe(2)
    expect(active).toBe(0)
    // compressTextAsync 内部对第 2 次 deflate 异常优雅降级为 0x00 RAW，其余 7 次返回 0x01 压缩头
    expect(results.filter(b => b !== null && b[0] === 0x01)).toHaveLength(7)
    expect(results.filter(b => b !== null && b[0] === 0x00)).toHaveLength(1)
  })

  it('text-compressor.ts 顶层零 electron 导入 (ADR-0063)', () => {
    const srcPath = path.resolve(__dirname, '../text-compressor.ts')
    const content = fs.readFileSync(srcPath, 'utf8')
    expect(content).not.toMatch(/^import\s+.*['"]electron['"]/m)
    expect(content).not.toMatch(/^(?:const|let|var)\s+.*require\(['"]electron['"]\)/m)
  })

  it('yieldToEventLoop 底层强制通过 setImmediate 让路', async () => {
    const spy = vi.spyOn(globalThis, 'setImmediate')
    try {
      await yieldToEventLoop()
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })
})
