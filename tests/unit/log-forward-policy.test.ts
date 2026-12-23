import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LOG_DEDUP_MAX_KEYS,
  LOG_DEDUP_WINDOW_MS,
  LOG_FORWARD_BUDGETS,
  INFO_FORWARD_MUTE_PREFIXES,
  LogForwardDeduplicator,
  compactPathsForForward,
  formatForwardMessage,
  normalizeLogTemplate,
  sanitizeForTelemetry,
  shouldMuteForwardInfo
} from '../../src/electron/services/log-forward-policy'

const here = path.dirname(fileURLToPath(import.meta.url))
const mainIndexPath = path.resolve(here, '../../src/electron/main/index.ts')

describe('log-forward-policy (AC-1 ~ AC-4)', () => {
  const originalNodeEnv = process.env.NODE_ENV

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv
  })

  describe('AC-1: 关键报错零截断、路径分段脱敏、URL 保护与分级预算', () => {
    it('Windows 反斜杠/正斜杠、UNC 与 Unix 绝对路径在 dev/prod 下均压缩并同步脱敏且无明文泄漏', () => {
      const longWinBackslash =
        'C:\\Users\\张三\\Documents\\2026年度归档\\客户交付资料\\私密项目\\合同.pdf'
      const longWinSlash =
        'C:/Users/张三/Documents/2026年度归档/客户交付资料/私密项目/无后缀文件'
      const unixPath = '/Users/alice/workspace/confidential/secret_project/report.pdf'
      const uncPath = '\\\\nas-server\\finance\\私密项目\\年度预算.xlsx'

      for (const env of ['development', 'production'] as const) {
        process.env.NODE_ENV = env
        const isDev = env === 'development'

        const warnMsg = formatForwardMessage({
          level: 'warn',
          rawMessage: `解析失败: ${longWinBackslash} 与 ${longWinSlash} 原因=CUDA_OUT_OF_MEMORY`,
          metaSuffix: ' (code=E_CUDA_OOM, trace=tr-9981)',
          isDev
        })

        expect(warnMsg).not.toContain('私密项目')
        expect(warnMsg).not.toContain('合同')
        expect(warnMsg).not.toContain('无后缀文件')
        expect(warnMsg).toContain('.../')
        expect(warnMsg).toContain('.pdf')
        expect(warnMsg).toContain('CUDA_OUT_OF_MEMORY')
        expect(warnMsg).toContain('(code=E_CUDA_OOM, trace=tr-9981)')
        if (!isDev) {
          expect(warnMsg.length).toBeLessThanOrEqual(LOG_FORWARD_BUDGETS.warn.maxMessageChars)
        }

        const errMsg = formatForwardMessage({
          level: 'error',
          rawMessage: `读取异常: ${unixPath} 以及 ${uncPath} 末尾死因=EXIT_CODE_3221225477`,
          metaSuffix: ' (code=ENGINE_CRASH, trace=tr-crash-01)',
          isDev
        })
        expect(errMsg).not.toContain('secret_project')
        expect(errMsg).not.toContain('report.pdf')
        expect(errMsg).not.toContain('私密项目')
        expect(errMsg).not.toContain('年度预算')
        expect(errMsg).toContain('.pdf')
        expect(errMsg).toContain('.xlsx')
        expect(errMsg).toContain('EXIT_CODE_3221225477')
        expect(errMsg).toContain('(code=ENGINE_CRASH, trace=tr-crash-01)')
        if (!isDev) {
          expect(errMsg.length).toBeLessThanOrEqual(LOG_FORWARD_BUDGETS.error.maxMessageChars)
        }
      }
    })

    it('严格保护 URL 不被误压缩（http/https/ws/wss/file/ff-preview/ff-media）', () => {
      const urls = [
        'http://127.0.0.1:38400/api/perceive',
        'https://api.example.com/v1/models/list',
        'ws://127.0.0.1:38400/api/events',
        'wss://stream.example.com/v2/feed',
        'file:///C:/Users/alice/app/index.html',
        'ff-preview://localhost/thumb/a/b/c.webp',
        'ff-media://localhost/video/x/y/z.mp4'
      ]
      const raw = `请求列表: ${urls.join(' ')} 本地文件: C:\\Users\\张三\\私密项目\\合同.pdf`
      const compacted = compactPathsForForward(raw)

      for (const u of urls) {
        expect(compacted).toContain(u)
      }
      expect(compacted).not.toContain('私密项目')
      expect(compacted).not.toContain('合同')
    })

    it('生产态严格遵守 INFO≤140 / WARN≤320 / ERROR≤500 及 metaSuffix 比例封顶（INFO≤56, WARN/ERROR≤120）', () => {
      const longBody = '错误详情'.repeat(200)
      const hugeMeta = ` (code=${'X'.repeat(200)}, trace=${'T'.repeat(200)})`

      const infoOut = formatForwardMessage({
        level: 'info',
        rawMessage: longBody,
        metaSuffix: hugeMeta,
        isDev: false
      })
      expect(infoOut.length).toBeLessThanOrEqual(140)
      // INFO metaSuffix 封顶 56，正文保底 ≥ 84（含省略号）
      const infoMetaIdx = infoOut.indexOf(' (code=')
      expect(infoMetaIdx).toBeGreaterThanOrEqual(84)
      expect(infoOut.length - infoMetaIdx).toBeLessThanOrEqual(56)

      const warnOut = formatForwardMessage({
        level: 'warn',
        rawMessage: longBody,
        metaSuffix: hugeMeta,
        isDev: false
      })
      expect(warnOut.length).toBeLessThanOrEqual(320)
      const warnMetaIdx = warnOut.indexOf(' (code=')
      expect(warnOut.length - warnMetaIdx).toBeLessThanOrEqual(120)

      const errOut = formatForwardMessage({
        level: 'error',
        rawMessage: longBody,
        metaSuffix: hugeMeta,
        isDev: false
      })
      expect(errOut.length).toBeLessThanOrEqual(500)
      const errMetaIdx = errOut.indexOf(' (code=')
      expect(errOut.length - errMetaIdx).toBeLessThanOrEqual(120)
    })

    it('路径后紧跟中文标点或冒号错误原因时不吞并错误说明，且超长日志中段省略保留末尾死因', () => {
      const msg1 = compactPathsForForward('读取 /Users/张三/私密目录/测试.jpg，权限不足')
      expect(msg1).not.toContain('私密目录')
      expect(msg1).not.toContain('测试.jpg')
      expect(msg1).toContain('，权限不足')

      const msg2 = compactPathsForForward('打开 C:\\Users\\张三\\私密目录\\文件.png:文件不存在')
      expect(msg2).not.toContain('私密目录')
      expect(msg2).not.toContain('文件.png')
      expect(msg2).toContain(':文件不存在')

      const longWarn = formatForwardMessage({
        level: 'warn',
        rawMessage: `前置上下文 ${'冗余字段 '.repeat(120)} 最终死因=CUDA_DEVICE_LOST`,
        metaSuffix: ' (code=E_GPU)',
        isDev: false
      })
      expect(longWarn.length).toBeLessThanOrEqual(320)
      expect(longWarn).toContain('CUDA_DEVICE_LOST')
      expect(longWarn).toContain('(code=E_GPU)')
    })

    it('sanitizeForTelemetry 在 dev 环境下也无条件清洗路径与凭据并保留大白话转译', () => {
      process.env.NODE_ENV = 'development'
      const raw =
        '加载失败 C:\\Users\\张三\\私密项目\\合同.pdf api_key=sk-supersecret123456 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9'
      const out = sanitizeForTelemetry(raw)
      expect(out).not.toContain('私密项目')
      expect(out).not.toContain('合同')
      expect(out).not.toContain('sk-supersecret123456')
      expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9')
      expect(out).toContain('***')
    })
  })

  describe('AC-2: 高频噪音静音单一真相源与语义保真', () => {
    it('精确拦截 HTTP_CLIENT 大小写不敏感 [debug]/[info]、ANALYSIS_QUEUE 发送状态更新及 5 个静音前缀', () => {
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'info', '[debug] GET /api/ping')).toBe(true)
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'info', '[info] GET /api/ping 200')).toBe(true)
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'info', 'GET /api/ping [DEBUG] ok')).toBe(true)
      expect(shouldMuteForwardInfo('ANALYSIS_QUEUE', 'info', '队列发送状态更新: 3/10')).toBe(true)

      for (const prefix of INFO_FORWARD_MUTE_PREFIXES) {
        expect(shouldMuteForwardInfo('SYSTEM', 'info', `${prefix} 周期采样`)).toBe(true)
      }
    })

    it('未命中条件关键词的 HTTP_CLIENT/ANALYSIS_QUEUE INFO 与全部 WARN/ERROR 100% 放行', () => {
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'info', '重试第 2 次连接引擎')).toBe(false)
      expect(shouldMuteForwardInfo('ANALYSIS_QUEUE', 'info', '阶段跃迁: stage2 -> stage3')).toBe(
        false
      )

      // WARN / ERROR 永不静音
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'warn', '[INFO] 连接超时')).toBe(false)
      expect(shouldMuteForwardInfo('HTTP_CLIENT', 'error', '[DEBUG] 500 异常')).toBe(false)
      expect(shouldMuteForwardInfo('ANALYSIS_QUEUE', 'warn', '发送状态更新失败')).toBe(false)
      for (const prefix of INFO_FORWARD_MUTE_PREFIXES) {
        expect(shouldMuteForwardInfo('SYSTEM', 'warn', `${prefix} 异常告警`)).toBe(false)
        expect(shouldMuteForwardInfo('SYSTEM', 'error', `${prefix} 致命错误`)).toBe(false)
      }
    })
  })

  describe('AC-3: 20s 滑动窗口同模板去重折叠、静默冲刷与 256 键硬上限', () => {
    it('连续 8 条同模板 WARN/ERROR 仅放行首条，窗口到期后输出 1 条重复 7 次摘要', () => {
      const dedup = new LogForwardDeduplicator(LOG_DEDUP_WINDOW_MS, LOG_DEDUP_MAX_KEYS)
      const t0 = 1_700_000_000_000

      const first = dedup.evaluate(
        'ANALYSIS',
        'warn',
        '[物化路径门控阻断] .../私*目/合*.pdf 耗时 120ms',
        t0
      )
      expect(first.action).toBe('emit')
      expect(first.suppressedSummaries).toEqual([])

      for (let i = 1; i < 8; i++) {
        const dec = dedup.evaluate(
          'ANALYSIS',
          'warn',
          `[物化路径门控阻断] .../项*A/文*${i}.pdf 耗时 ${120 + i * 15}ms`,
          t0 + i * 1000
        )
        expect(dec.action).toBe('suppress')
        expect(dec.suppressedSummaries).toEqual([])
      }

      // 窗口未到期前 flushExpired 为空
      expect(dedup.flushExpired(t0 + LOG_DEDUP_WINDOW_MS - 1)).toEqual([])

      // 窗口到期后（模拟 10s 巡检静默期）吐出 1 条重复 7 次聚合摘要
      const expired = dedup.flushExpired(t0 + LOG_DEDUP_WINDOW_MS)
      expect(expired).toHaveLength(1)
      expect(expired[0]).toMatchObject({
        category: 'ANALYSIS',
        level: 'warn',
        count: 7
      })
      expect(dedup.size).toBe(0)
    })

    it('内部键数严格 ≤ LOG_DEDUP_MAX_KEYS (256)', () => {
      const dedup = new LogForwardDeduplicator(LOG_DEDUP_WINDOW_MS, LOG_DEDUP_MAX_KEYS)
      const t0 = 1_700_000_000_000
      for (let i = 0; i < 320; i++) {
        dedup.evaluate('MAIN', 'info', `独立模板_${String.fromCharCode(65 + (i % 26))}_${i}_xyz`, t0 + i)
        expect(dedup.size).toBeLessThanOrEqual(LOG_DEDUP_MAX_KEYS)
      }
      expect(dedup.size).toBe(LOG_DEDUP_MAX_KEYS)
    })

    it('normalizeLogTemplate 正确剥离路径、UUID、十六进制串与耗时数字', () => {
      const k1 = normalizeLogTemplate(
        'OMNI',
        'error',
        '处理 C:\\Users\\A\\B\\file1.pdf 失败 trace=550e8400-e29b-41d4-a716-446655440000 耗时 234ms'
      )
      const k2 = normalizeLogTemplate(
        'OMNI',
        'error',
        '处理 .../目*X/文*Y.pdf 失败 trace=123e4567-e89b-12d3-a456-426614174000 耗时 987ms'
      )
      expect(k1).toBe(k2)
    })
  })

  describe('AC-4: main/index.ts 接线、30s 丢弃汇总与 before-quit 清理护栏', () => {
    it('index.ts 统一委托 log-forward-policy，定时巡检 unref，退出走 flushLogsBeforeExit 且不挂 will-quit', () => {
      const src = readFileSync(mainIndexPath, 'utf-8')
      expect(src).toContain("from '../services/log-forward-policy'")
      expect(src).toContain('shouldMuteForwardInfo(category, level, localRawMessage)')
      expect(src).toContain('logForwardDeduplicator.evaluate(')
      expect(src).toContain('logForwardDeduplicator.flushExpired(')
      expect(src).toContain('LOG_FLUSH_POLL_INTERVAL_MS')
      expect(src).toContain('logForwardPollTimer.unref?.()')
      expect(src).toContain('[LogThrottle]')
      expect(src).toContain('LOG_THROTTLE_SUMMARY_INTERVAL_MS')
      expect(src).toContain('flushForwardLogsBeforeExitHook')
      expect(src).not.toMatch(/app\.on\(['"]will-quit['"]/)
    })
  })
})
