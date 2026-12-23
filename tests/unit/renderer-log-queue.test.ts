import { describe, it, expect, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  buildErrorFingerprint,
  DailyErrorQuotaTracker,
  dispatchForwardedLogItem,
  ERROR_FINGERPRINT_DEDUP_WINDOW_MS,
  ERROR_FINGERPRINT_MAX_KEYS,
  formatForwardedConsoleLine
} from '../../src/renderer/lib/renderer-log-queue'

const RENDERER_DIR = resolve(__dirname, '../../src/renderer')

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    store,
    getItem: vi.fn((key: string) => store.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      store.set(key, value)
    })
  }
}

describe('Ticket 03: 渲染进程 app_log 错误指纹去重配额与高频刷新噪音收敛', () => {
  describe('AC-5: buildErrorFingerprint 与 DailyErrorQuotaTracker 指纹去重保配额', () => {
    it('剥离 [HH:mm:ss.SSS #NNNN] [CATEGORY] [LEVEL] 转发头、路径、耗时、UUID/十六进制串与动态数字', () => {
      const fp1 = buildErrorFingerprint(
        'ANALYSIS_QUEUE',
        '[19:43:27.123 #0001] [ANALYSIS_QUEUE] [ERROR] [FileProcessor] 处理失败 C:\\Users\\张三\\项目\\合同.pdf 耗时 152ms id=550e8400-e29b-41d4-a716-446655440000 trace=a1b2c3d4e5f67890 retry=1'
      )
      const fp2 = buildErrorFingerprint(
        'ANALYSIS_QUEUE',
        '[19:43:59.987 #0042] [ANALYSIS_QUEUE] [ERROR] [FileProcessor] 处理失败 D:/Users/李四/机密/报告.png 耗时 980.5 ms id=123e4567-e89b-12d3-a456-426614174000 trace=0xdeadbeef01 retry=3'
      )

      expect(fp1).toBe(fp2)
      expect(fp1.startsWith('ANALYSIS_QUEUE:')).toBe(true)
      expect(fp1).not.toContain('0001')
      expect(fp1).not.toContain('19:43:27')
      expect(fp1).not.toContain('合同.pdf')
      expect(fp1).not.toContain('152ms')
    })

    it('同步归一 Unix 绝对路径与压缩脱敏路径 .../<dir>/<file>，且未传 category 时兜底 UNKNOWN', () => {
      const fpUnix = buildErrorFingerprint(
        undefined,
        '[08:00:01.001 #0009] [MAIN] [ERROR] 读取失败 /Users/alice/secret/doc.pdf'
      )
      const fpCompacted = buildErrorFingerprint(
        undefined,
        '[08:00:05.500 #0010] [MAIN] [ERROR] 读取失败 .../se***t/d***c.pdf'
      )

      const fpCompactedInParens = buildErrorFingerprint(
        undefined,
        '[08:00:08.000 #0011] [MAIN] [ERROR] 读取失败 (.../se***t/d***c.pdf)'
      )

      expect(fpUnix).toBe(fpCompacted)
      expect(fpUnix).toBe('UNKNOWN:读取失败 <path>')
      expect(fpCompactedInParens).toBe('UNKNOWN:读取失败 (<path>)')

      // 8位以上纯数字归一为 <num> 而非 <hex>
      expect(buildErrorFingerprint('MAIN', 'ts=1734918466 trace=a1b2c3d4e5f6')).toBe(
        'MAIN:ts=<num> trace=<hex>'
      )
    })

    it('携带不同 [HH:mm:ss.SSS #NNNN] 前缀的 20 条同模板 ERROR 在 60s 内仅消耗 1 次配额，不同指纹正常上报，日上限止步 50 条', () => {
      const storage = createMemoryStorage()
      const persistQueue: Array<() => void> = []
      const tracker = new DailyErrorQuotaTracker({
        getStorage: () => storage,
        getToday: () => '2026-12-22',
        schedulePersist: fn => persistQueue.push(fn)
      })

      const baseNow = 1_700_000_000_000
      let accepted = 0

      // 20 条不同时间戳/序号的同模板 ERROR 在 60s 窗口内进入
      for (let i = 0; i < 20; i++) {
        const seq = String(i + 1).padStart(4, '0')
        const sec = String(i).padStart(2, '0')
        const msg = `[19:00:${sec}.123 #${seq}] [ENGINE_BRIDGE] [ERROR] POST http://127.0.0.1:38400/api/perceive failed in ${100 + i}ms`
        const fp = buildErrorFingerprint('ENGINE_BRIDGE', msg)
        if (tracker.tryConsume(fp, baseNow + i * 2000)) {
          accepted += 1
        }
      }

      expect(accepted).toBe(1)
      expect(tracker.getState().count).toBe(1)

      // 不同指纹的后续致命错误正常上报
      const otherFp = buildErrorFingerprint(
        'DATABASE',
        '[19:00:45.000 #0021] [DATABASE] [ERROR] SQLITE_CORRUPT disk image malformed'
      )
      expect(tracker.tryConsume(otherFp, baseNow + 45_000)).toBe(true)
      expect(tracker.getState().count).toBe(2)

      // 超过 60s 窗口后，原指纹再次允许上报
      const retryFp = buildErrorFingerprint(
        'ENGINE_BRIDGE',
        '[19:01:05.000 #0022] [ENGINE_BRIDGE] [ERROR] POST http://127.0.0.1:38400/api/perceive failed in 250ms'
      )
      expect(tracker.tryConsume(retryFp, baseNow + ERROR_FINGERPRINT_DEDUP_WINDOW_MS + 1000)).toBe(
        true
      )
      expect(tracker.getState().count).toBe(3)

      // 填满剩余 47 条不同指纹至 50 条硬上限
      for (let i = 0; i < 47; i++) {
        expect(tracker.tryConsume(`UNIQUE_CAT:error-variant-${i}`, baseNow + 70_000 + i)).toBe(true)
      }
      expect(tracker.getState().count).toBe(50)

      // 第 51 条即使全新指纹也必须被日配额熔断
      expect(tracker.tryConsume('UNIQUE_CAT:overflow-51', baseNow + 200_000)).toBe(false)
      expect(tracker.getState().count).toBe(50)

      // 异步落盘执行后持久化计数为 50
      while (persistQueue.length > 0) {
        persistQueue.shift()!()
      }
      expect(storage.setItem).toHaveBeenCalled()
      expect(JSON.parse(storage.store.get('ph_daily_app_log_quota')!)).toEqual({
        count: 50,
        date: '2026-12-22'
      })
    })

    it('内部指纹表键数严格不超过 ERROR_FINGERPRINT_MAX_KEYS (128) 且完全向后兼容无参 tryConsume()', () => {
      const storage = createMemoryStorage()
      const tracker = new DailyErrorQuotaTracker({
        limit: 500,
        getStorage: () => storage,
        getToday: () => '2026-12-22',
        schedulePersist: () => {}
      })

      const baseNow = 1_700_000_000_000
      for (let i = 0; i < 200; i++) {
        expect(tracker.tryConsume(`CAT:distinct-error-${i}`, baseNow + i)).toBe(true)
        expect(tracker.fingerprintCount).toBeLessThanOrEqual(ERROR_FINGERPRINT_MAX_KEYS)
      }
      expect(tracker.fingerprintCount).toBe(ERROR_FINGERPRINT_MAX_KEYS)

      // 最旧指纹 distinct-error-0 已被淘汰，可重新放行；最新指纹 distinct-error-199 仍在 60s 抑制窗内
      expect(tracker.tryConsume('CAT:distinct-error-199', baseNow + 300)).toBe(false)
      expect(tracker.tryConsume('CAT:distinct-error-0', baseNow + 300)).toBe(true)

      // 无参兼容模式
      const legacyTracker = new DailyErrorQuotaTracker({
        limit: 3,
        getStorage: () => createMemoryStorage(),
        getToday: () => '2026-12-22',
        schedulePersist: () => {}
      })
      expect(legacyTracker.tryConsume()).toBe(true)
      expect(legacyTracker.tryConsume()).toBe(true)
      expect(legacyTracker.tryConsume()).toBe(true)
      expect(legacyTracker.tryConsume()).toBe(false)
    })
  })

  describe('AC-6: 单参数纯文本不变量与 RealDirectory 高频刷新噪音收敛', () => {
    it('dispatchForwardedLogItem 传给 console.* 的参数 100% 为单参数纯字符串，且 ERROR 经指纹去重后才触发 app_log 上报', () => {
      const consoleObj = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        log: vi.fn()
      }
      const quotaTracker = new DailyErrorQuotaTracker({
        getStorage: () => createMemoryStorage(),
        getToday: () => '2026-12-22',
        schedulePersist: () => {}
      })
      const captured: unknown[] = []
      const now = 1_700_000_000_000

      dispatchForwardedLogItem(
        {
          category: 'MAIN',
          level: 'info',
          message: '普通状态日志',
          origin: 'backend'
        },
        { consoleObj, quotaTracker, onCaptureError: evt => captured.push(evt), now }
      )

      dispatchForwardedLogItem(
        {
          category: 'ENGINE_BRIDGE',
          level: 'error',
          message: '[19:00:01.000 #0001] [ENGINE_BRIDGE] [ERROR] 引擎启动失败 timeout 3000ms',
          origin: 'backend',
          origin_ts: now,
          trace_id: 'trace-1'
        },
        { consoleObj, quotaTracker, onCaptureError: evt => captured.push(evt), now }
      )

      dispatchForwardedLogItem(
        {
          category: 'ENGINE_BRIDGE',
          level: 'error',
          message: '[19:00:05.000 #0002] [ENGINE_BRIDGE] [ERROR] 引擎启动失败 timeout 4500ms',
          origin: 'backend',
          origin_ts: now + 4000,
          trace_id: 'trace-2'
        },
        { consoleObj, quotaTracker, onCaptureError: evt => captured.push(evt), now: now + 4000 }
      )

      // 防御非字符串 payload.message 依然只传单参数 string
      dispatchForwardedLogItem(
        {
          category: 'RENDERER',
          level: 'warn',
          message: { unexpected: true } as unknown as string,
          origin: 'frontend'
        },
        { consoleObj, quotaTracker, onCaptureError: evt => captured.push(evt), now: now + 5000 }
      )

      // 防御 null/undefined payload 与无 toString 原型对象不抛异常
      expect(() =>
        dispatchForwardedLogItem(null, {
          consoleObj,
          quotaTracker,
          onCaptureError: evt => captured.push(evt),
          now: now + 6000
        })
      ).not.toThrow()
      expect(() =>
        dispatchForwardedLogItem(
          {
            category: 'RENDERER',
            level: 'warn',
            message: Object.create(null) as unknown as string,
            origin: 'frontend'
          },
          { consoleObj, quotaTracker, onCaptureError: evt => captured.push(evt), now: now + 7000 }
        )
      ).not.toThrow()

      for (const spy of [consoleObj.info, consoleObj.warn, consoleObj.error]) {
        expect(spy).toHaveBeenCalled()
        for (const callArgs of spy.mock.calls) {
          expect(callArgs).toHaveLength(1)
          expect(typeof callArgs[0]).toBe('string')
        }
      }

      // 两条同模板 ERROR 仅触发 1 次 app_log 上报
      expect(captured).toHaveLength(1)
      expect(
        formatForwardedConsoleLine({ category: 'MAIN', message: 'hello', origin: 'backend' })
      ).toBe('⚙️[MAIN] hello')
    })

    it('静态守卫：renderer.tsx 已接入 dispatchForwardedLogItem 且 RealDirectory.tsx 生产态高频刷新日志已降级为 logger.debug', () => {
      const rendererSrc = readFileSync(resolve(RENDERER_DIR, 'renderer.tsx'), 'utf-8')
      expect(rendererSrc).toContain('dispatchForwardedLogItem')
      expect(rendererSrc).not.toMatch(/dailyErrorQuota\.tryConsume\(\s*\)/)

      const realDirSrc = readFileSync(
        resolve(RENDERER_DIR, 'components/file-explorer/RealDirectory.tsx'),
        'utf-8'
      )
      expect(realDirSrc).toMatch(
        /typeof __IS_PROD__ !== 'undefined' && __IS_PROD__[\s\S]*?logger\.debug\(LogCategory\.RENDERER,\s*'已更新store'/
      )
      expect(realDirSrc).toMatch(
        /typeof __IS_PROD__ !== 'undefined' && __IS_PROD__[\s\S]*?logger\.debug\(LogCategory\.RENDERER,\s*'目录内容已刷新:'/
      )
    })

    it('跨泳道接缝：路径紧跟中文标点/冒号时不吞掉末尾死因，且 (重复 N 次) 摘要与首条 ERROR 共享指纹', () => {
      const fp1 = buildErrorFingerprint(
        'ANALYSIS',
        '[21:58:15.100 #101] [ANALYSIS] [ERROR] 分析失败 .../私*目/合*同.pdf，权限不足'
      )
      const fp2 = buildErrorFingerprint(
        'ANALYSIS',
        '[21:58:16.200 #102] [ANALYSIS] [ERROR] 分析失败 .../私*目/合*同.pdf，文件不存在'
      )
      const fp3 = buildErrorFingerprint(
        'ANALYSIS',
        '[21:58:35.300 #103] [ANALYSIS] [ERROR] 分析失败 .../私*目/合*同.pdf，权限不足 (重复 7 次)'
      )
      const fpColon = buildErrorFingerprint(
        'ANALYSIS',
        '[21:58:17.300 #104] [ANALYSIS] [ERROR] 读取 C:\\Users\\张三\\私密项目\\合同.pdf:磁盘满'
      )

      expect(fp1).not.toBe(fp2)
      expect(fp1).toContain('，权限不足')
      expect(fp2).toContain('，文件不存在')
      expect(fp1).toBe(fp3)
      expect(fpColon).toContain(':磁盘满')
    })
  })
})
