import Database from 'better-sqlite3'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  utilityProcess: { fork: vi.fn() }
}))

vi.mock('../../../config/config-orchestrator', () => ({
  ConfigOrchestrator: {
    getInstance: () => ({
      getValue: () => undefined
    })
  }
}))

import { logger } from '@firefly/shared'
import {
  TagReconciliationArbiter,
  configureControlledPreResolver,
  preResolveControlledCandidates,
  getWritePreResolveBreakerState,
  resetControlledPreResolverForTest
} from '@firefly/core-engine'
import {
  GENESIS_V1_SCHEMA,
  resetZhAliasEpochForTest,
  seedTagAliasesSingleTable
} from '../../database/database'
import {
  applyDisplayLocaleSnapshot,
  bumpDisplayLocaleEpoch,
  getDisplayLocaleEpoch,
  readDisplayLocale,
  resetDisplayLocaleEpochForTest,
  setDisplayLocaleReader
} from '../../database/database-service/display-locale-seam'
import { databaseService } from '../../database/database-service'
import { omniClient, type OmniTagAliasRow } from '../../../services/omni-client'
import type { ConfigDbTaxonomyHost } from '../config-db-host'
import {
  ensureCodesHydrated,
  ensureActiveControlledCodesHydrated,
  hydrateActiveControlledCodes,
  requestActiveControlledCodesHydration,
  onOmniAliasHydrationReady,
  collectMissingActiveControlledCodes
} from '../config-db-taxonomy-seeder'
import { HydrationMicrobatchAggregator } from '../hydration-microbatch'
import { AnalysisDbWriterProcess } from '../../analysis-queue-service/worker-orchestrator/db-writer-process'
import type {
  WriterInMessage,
  WriterOutMessage
} from '../../analysis-queue-service/worker-orchestrator/writer-process-protocol'

const ALL_10_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'pt-BR',
  'ru-RU'
] as const

function createInMemoryDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(GENESIS_V1_SCHEMA)
  db.prepare(`INSERT INTO workspaces (workspace_id, path, name) VALUES (1, 'D:\\w', 'w')`).run()
  db.prepare(
    `INSERT INTO workspace_directories (id, workspace_id, path, name) VALUES (1, 1, 'D:\\w', 'w')`
  ).run()
  db.prepare(
    `INSERT INTO files (file_fingerprint, size, extension, file_group, pinyin_state)
     VALUES ('fp_1', 1024, '.jpg', 'image', 1)`
  ).run()
  db.prepare(
    `INSERT INTO workspace_files (workspace_id, directory_id, file_fingerprint, path, name, is_analyzed)
     VALUES (1, 1, 'fp_1', 'D:\\w\\a.jpg', 'a.jpg', 1)`
  ).run()
  return db
}

interface MockTaxonomyHostState {
  currentLanguage: string
  taxonomySeedEpoch: number
  inFlightSeedPromises: Map<string, Promise<any>>
  unresolvableCodeCache: Map<string, Set<string>>
  aliasHydrationGateOpen: boolean
  pendingAliasHydrationLocales: Set<string>
  pendingAliasHydrationRetryCounts: Map<string, number>
  inFlightAliasHydration: Map<string, Promise<boolean>>
  activeHydrationDirty: boolean
  readRepairUnavailableUntil: number
  lastPinyinAliasEpoch: number
  lastPinyinZhLocale: string | null
  lastSemanticPackVersion: string | null
  host: ConfigDbTaxonomyHost
}

function createMockTaxonomyHost(initialLanguage = 'zh-CN'): MockTaxonomyHostState {
  const state: Omit<MockTaxonomyHostState, 'host'> = {
    currentLanguage: initialLanguage,
    taxonomySeedEpoch: 1,
    inFlightSeedPromises: new Map(),
    unresolvableCodeCache: new Map(),
    aliasHydrationGateOpen: true,
    pendingAliasHydrationLocales: new Set(),
    pendingAliasHydrationRetryCounts: new Map(),
    inFlightAliasHydration: new Map(),
    activeHydrationDirty: false,
    readRepairUnavailableUntil: 0,
    lastPinyinAliasEpoch: 0,
    lastPinyinZhLocale: null,
    lastSemanticPackVersion: null
  }
  const host: ConfigDbTaxonomyHost = {
    getCurrentLanguage: () => state.currentLanguage,
    getTaxonomySeedEpoch: () => state.taxonomySeedEpoch,
    getInFlightSeedPromises: () => state.inFlightSeedPromises,
    getUnresolvableCodeCache: () => state.unresolvableCodeCache,
    setTaxonomyRetryTimer: () => {},
    clearTaxonomyRetryTimer: () => {},
    isAliasHydrationGateOpen: () => state.aliasHydrationGateOpen,
    setAliasHydrationGateOpen: open => {
      state.aliasHydrationGateOpen = open
    },
    getPendingAliasHydrationLocales: () => state.pendingAliasHydrationLocales,
    getPendingAliasHydrationRetryCounts: () => state.pendingAliasHydrationRetryCounts,
    getInFlightAliasHydration: () => state.inFlightAliasHydration,
    getActiveHydrationDirtyFlag: () => state.activeHydrationDirty,
    setActiveHydrationDirtyFlag: dirty => {
      state.activeHydrationDirty = dirty
    },
    getReadRepairUnavailableUntil: () => state.readRepairUnavailableUntil,
    setReadRepairUnavailableUntil: untilMs => {
      state.readRepairUnavailableUntil = untilMs
    },
    getLastPinyinAliasEpoch: () => state.lastPinyinAliasEpoch,
    setLastPinyinAliasEpoch: epoch => {
      state.lastPinyinAliasEpoch = epoch
    },
    getLastPinyinZhLocale: () => state.lastPinyinZhLocale,
    setLastPinyinZhLocale: locale => {
      state.lastPinyinZhLocale = locale
    },
    getLastSemanticPackVersion: () => state.lastSemanticPackVersion,
    setLastSemanticPackVersion: version => {
      state.lastSemanticPackVersion = version
    }
  }
  return { ...state, host }
}

describe('Ticket 03: Code-First 写侧闭环、双熔断隔离、50ms 微批与四时机补译', () => {
  let db: Database.Database

  beforeEach(() => {
    db = createInMemoryDb()
    resetControlledPreResolverForTest()
    resetDisplayLocaleEpochForTest()
    resetZhAliasEpochForTest()
    setDisplayLocaleReader(() => 'zh-CN')
    vi.spyOn(databaseService, 'db', 'get').mockReturnValue(db)
    vi.spyOn(databaseService, 'rebuildDebugTagViewsForLanguage').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.useRealTimers()
    resetControlledPreResolverForTest()
    resetDisplayLocaleEpochForTest()
    resetZhAliasEpochForTest()
    vi.restoreAllMocks()
    db.close()
  })

  it('全 10 语 TagReconciliationArbiter 零业务写 tag_aliases，并通过 onControlledCodesPersisted 上报受控码', () => {
    const persisted: string[][] = []
    configureControlledPreResolver({
      findLocalCode: () => undefined,
      inspectTags: async () => [],
      seedAliasRows: () => 0,
      onControlledCodesPersisted: codes => persisted.push(codes)
    })

    for (const locale of ALL_10_LOCALES) {
      TagReconciliationArbiter.reconcileAndSave({
        db,
        fileFingerprint: 'fp_1',
        language: locale,
        groundTruthTags: [
          {
            tagName: `raw_${locale}`,
            tagCode: 'omw.02084071.n',
            code: 'omw.02084071.n',
            confidence: 0.95,
            group: 'visual'
          }
        ],
        clearTagGroups: []
      })
    }

    const totalAliasRows = (
      db.prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases`).get() as { cnt: number }
    ).cnt
    expect(totalAliasRows).toBe(0)
    expect(persisted).toHaveLength(ALL_10_LOCALES.length)
    expect(persisted.every(batch => batch.includes('omw.02084071.n'))).toBe(true)
  })

  it('50ms 前沿窗口聚合 3 条 TAIL_HOOK (500+500+200) → 1 次微批冲刷内部 3 分片，单片失败隔离且 zh-* 同事务标脏', async () => {
    vi.useFakeTimers()
    const state = createMockTaxonomyHost('zh-CN')
    const allCodes = Array.from(
      { length: 1200 },
      (_, idx) => `omw.${String(idx + 1).padStart(8, '0')}.n`
    )

    // 绑定首码到 fp_1 以验证 zh-* 补译同事务自动标脏 files.pinyin_state = 0
    db.prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 1)`).run(
      `/${allCodes[0]}`,
      allCodes[0]
    )
    const pathId = (
      db.prepare(`SELECT path_id FROM tag_paths WHERE leaf_code = ?`).get(allCodes[0]) as {
        path_id: number
      }
    ).path_id
    db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
       VALUES ('fp_1', ?, '', ?, 'visual', 0.9, 'ai', 1700000000000, 1700000000000)`
    ).run(allCodes[0], pathId)

    let chunkCallIndex = 0
    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockImplementation(async (_locale, opts) => {
        chunkCallIndex += 1
        const reqCodes = opts?.codes ?? []
        // 模拟第 2 分片瞬时失败，验证第 1、3 分片不受影响且 ok=false
        if (chunkCallIndex === 2) return null
        return reqCodes.map(
          (code): OmniTagAliasRow => ({
            tag_code: code,
            lemma: `词_${code.slice(4, 12)}`,
            is_canonical: true,
            n: 1,
            count: 10
          })
        )
      })

    const flushResults: Array<{ ok: boolean; count: number }> = []
    const microbatch = new HydrationMicrobatchAggregator({
      windowMs: 50,
      onFlush: async (codes, locale) => {
        const res = await ensureCodesHydrated(state.host, db, codes, locale, {
          timeoutMs: 2500,
          retries: 0,
          bypassEnsureRunning: true
        })
        flushResults.push({ ok: res.ok, count: res.hydratedCodes.length })
      }
    })

    // 50ms 前沿窗口内连续到达 3 条 TAIL_HOOK (500 + 500 + 200)
    microbatch.enqueue(allCodes.slice(0, 500))
    vi.advanceTimersByTime(15)
    microbatch.enqueue(allCodes.slice(500, 1000))
    vi.advanceTimersByTime(15)
    microbatch.enqueue(allCodes.slice(1000, 1200))

    // 尚未到 50ms 前沿窗口（仅过了 30ms），不提前触发
    expect(getSpy).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(25)

    // 仅 1 次微批冲刷，内部拆分为 3 次 <=500 分片 RPC (500 + 500 + 200)
    expect(flushResults).toHaveLength(1)
    expect(getSpy).toHaveBeenCalledTimes(3)
    expect(getSpy.mock.calls[0]?.[1]?.codes).toHaveLength(500)
    expect(getSpy.mock.calls[1]?.[1]?.codes).toHaveLength(500)
    expect(getSpy.mock.calls[2]?.[1]?.codes).toHaveLength(200)
    // 第 2 分片失败，但第 1、3 分片 700 条成功入库
    expect(flushResults[0]).toEqual({ ok: false, count: 700 })

    // zh-CN 写入同事务原子标脏 files.pinyin_state = 0
    const fileRow = db
      .prepare(`SELECT pinyin_state FROM files WHERE file_fingerprint = 'fp_1'`)
      .get() as { pinyin_state: number }
    expect(fileRow.pinyin_state).toBe(0)
  })

  it('独立双熔断器隔离：读修复单次失败不阻塞写侧，读修复成功不清零写侧失败波次，时机 ④ 同步清零', async () => {
    const state = createMockTaxonomyHost('en-US')

    // 1. 读修复单次失败 → 置 readRepairUnavailableUntil (5s)，不影响写侧
    vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValueOnce(null)
    const readRes = await ensureCodesHydrated(state.host, db, ['omw.02084071.n'], 'en-US', {
      isReadRepair: true,
      timeoutMs: 2500,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(readRes.ok).toBe(false)
    expect(state.host.getReadRepairUnavailableUntil!()).toBeGreaterThan(Date.now())
    expect(getWritePreResolveBreakerState().unavailableUntil).toBe(0)

    // 2. 写侧触发 2 个独立失败波次（未达 3 波次上限，不打开写侧熔断）
    vi.useFakeTimers()
    let writeCalls = 0
    configureControlledPreResolver({
      findLocalCode: () => undefined,
      inspectTags: async () => {
        writeCalls += 1
        throw new Error('timeout')
      },
      seedAliasRows: () => 0
    })
    await preResolveControlledCandidates(['wolf'], 'en-US')
    vi.advanceTimersByTime(5)
    await preResolveControlledCandidates(['fox'], 'en-US')
    expect(writeCalls).toBe(2)
    expect(getWritePreResolveBreakerState().consecutiveFailureWaves).toBe(2)

    // 3. 读修复熔断过期后成功一次：绝不清零写侧的 2 次失败波次
    state.host.setReadRepairUnavailableUntil!(0)
    vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValueOnce([
      { tag_code: 'omw.02084071.n', lemma: 'dog', is_canonical: true, n: 1, count: 10 }
    ])
    const readOk = await ensureCodesHydrated(state.host, db, ['omw.02084071.n'], 'en-US', {
      isReadRepair: true,
      timeoutMs: 2500,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(readOk.ok).toBe(true)
    expect(getWritePreResolveBreakerState().consecutiveFailureWaves).toBe(2)

    // 4. 写侧第 3 个失败波次 → 打开写侧熔断器
    vi.advanceTimersByTime(5)
    await preResolveControlledCandidates(['bear'], 'en-US')
    expect(getWritePreResolveBreakerState().unavailableUntil).toBeGreaterThan(Date.now())

    // 5. 时机 ④ Omni 恢复就绪 → 同步清零双熔断器与连续失败计数
    state.host.setReadRepairUnavailableUntil!(Date.now() + 5_000)
    await onOmniAliasHydrationReady(state.host)
    expect(state.host.getReadRepairUnavailableUntil!()).toBe(0)
    expect(getWritePreResolveBreakerState().unavailableUntil).toBe(0)
    expect(getWritePreResolveBreakerState().consecutiveFailureWaves).toBe(0)
  })

  it('A → B → A → B 四跳快速切语种 (<50ms/跳) 终态不变量、重入队次数 ≤ 1 与无漏标 pinyin_state', async () => {
    vi.useFakeTimers()
    const state = createMockTaxonomyHost('zh-CN')
    let activeLocale = 'zh-CN'
    setDisplayLocaleReader(() => activeLocale)

    // 预置 2 个受控码（1 个可解析，1 个 Omni 明确无解）
    const resolvableCode = 'omw.02084071.n'
    const unresolvableCode = 'omw.99999999.n'
    db.prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 1)`).run(
      `/${resolvableCode}`,
      resolvableCode
    )
    const p1 = (
      db.prepare(`SELECT path_id FROM tag_paths WHERE leaf_code = ?`).get(resolvableCode) as {
        path_id: number
      }
    ).path_id
    db.prepare(
      `INSERT INTO file_tag_relations (file_fingerprint, tag_code, via_parent_code, path_id, tag_group, confidence, source, created_at, updated_at)
       VALUES ('fp_1', ?, '', ?, 'visual', 0.9, 'ai', 1700000000000, 1700000000000)`
    ).run(resolvableCode, p1)
    // 孤儿 tag_paths.leaf_code（无 file_tag_relations 行，验证四源 UNION 覆盖）
    db.prepare(`INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES (?, ?, 1)`).run(
      `/${unresolvableCode}`,
      unresolvableCode
    )

    vi.spyOn(omniClient, 'getTaxonomyAliases').mockImplementation(async (locale, opts) => {
      const codes = opts?.codes ?? []
      return codes
        .filter(c => c === resolvableCode)
        .map(
          (c): OmniTagAliasRow => ({
            tag_code: c,
            lemma: locale === 'en-US' ? 'dog' : '狗',
            is_canonical: true,
            n: 1,
            count: 20
          })
        )
    })

    const microbatch = new HydrationMicrobatchAggregator({
      windowMs: 50,
      onFlush: async (codes, locale) => {
        await ensureCodesHydrated(state.host, db, codes, locale, {
          timeoutMs: 2500,
          retries: 0,
          bypassEnsureRunning: true
        })
      }
    })

    // 窗口内写入并触发 A(zh-CN) → B(en-US) → A(zh-CN) → B(en-US) 四跳（每跳 15ms < 50ms）
    microbatch.enqueue([resolvableCode, unresolvableCode], 'zh-CN')
    vi.advanceTimersByTime(15)
    activeLocale = 'en-US'
    state.currentLanguage = 'en-US'
    bumpDisplayLocaleEpoch()
    requestActiveControlledCodesHydration(state.host, 'en-US')

    vi.advanceTimersByTime(15)
    activeLocale = 'zh-CN'
    state.currentLanguage = 'zh-CN'
    bumpDisplayLocaleEpoch()
    requestActiveControlledCodesHydration(state.host, 'zh-CN')

    vi.advanceTimersByTime(15)
    activeLocale = 'en-US'
    state.currentLanguage = 'en-US'
    bumpDisplayLocaleEpoch()
    requestActiveControlledCodesHydration(state.host, 'en-US')

    // 推进 200ms 让微批与 trailing dirty 全部收敛
    await vi.advanceTimersByTimeAsync(200)

    // 校验重入队指标（requeueCount 最多 1 次，不会无限弹跳）
    expect(
      microbatch.getMetrics().hydration_microbatch_requeued_on_locale_switch
    ).toBeLessThanOrEqual(2)

    // 校验终态 B (en-US) 不变量：四源 UNION 全部受控码 ∈ tag_aliases(B) ∨ ∈ unresolvableCodes[B]
    const enAlias = db
      .prepare(
        `SELECT lemma FROM tag_aliases WHERE locale = 'en-US' AND tag_code = ? AND is_canonical = 1`
      )
      .get(resolvableCode) as { lemma?: string } | undefined
    expect(enAlias?.lemma).toBe('dog')
    expect(state.unresolvableCodeCache.get('en-US')?.has(unresolvableCode)).toBe(true)

    // 切回 zh-CN 后验证拼音不漏标
    db.prepare(`UPDATE files SET pinyin_state = 1 WHERE file_fingerprint = 'fp_1'`).run()
    activeLocale = 'zh-CN'
    state.currentLanguage = 'zh-CN'
    bumpDisplayLocaleEpoch()
    await hydrateActiveControlledCodes(state.host, 'zh-CN')
    const zhAlias = db
      .prepare(
        `SELECT lemma FROM tag_aliases WHERE locale = 'zh-CN' AND tag_code = ? AND is_canonical = 1`
      )
      .get(resolvableCode) as { lemma?: string } | undefined
    expect(zhAlias?.lemma).toBe('狗')
    const pinyinAfterZh = (
      db.prepare(`SELECT pinyin_state FROM files WHERE file_fingerprint = 'fp_1'`).get() as {
        pinyin_state: number
      }
    ).pinyin_state
    expect(pinyinAfterZh).toBe(0)
  })

  it('pendingLocales 连续失败 3 次移出并输出 warn，下一次时机 ③/④ 恢复补齐', async () => {
    const state = createMockTaxonomyHost('fr-FR')
    state.aliasHydrationGateOpen = true
    const warnSpy = vi.spyOn(logger, 'warn')

    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/omw.02084071.n', 'omw.02084071.n', 1)`
    ).run()

    // 连续 3 次 Omni 返回 null → 第 3 次超限移出 pendingLocales 并打 warn
    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValue(null)
    state.pendingAliasHydrationLocales.add('fr-FR')

    await onOmniAliasHydrationReady(state.host)
    expect(state.pendingAliasHydrationLocales.has('fr-FR')).toBe(true)
    await onOmniAliasHydrationReady(state.host)
    expect(state.pendingAliasHydrationLocales.has('fr-FR')).toBe(true)
    await onOmniAliasHydrationReady(state.host)
    expect(state.pendingAliasHydrationLocales.has('fr-FR')).toBe(false)
    expect(warnSpy.mock.calls.some(args => String(args[1] ?? '').includes('连续失败'))).toBe(true)

    // 下一生命周期事件（时机 ③ 切语种 / 显式触发）恢复补齐
    getSpy.mockResolvedValueOnce([
      { tag_code: 'omw.02084071.n', lemma: 'chien', is_canonical: true, n: 1, count: 10 }
    ])
    const ok = await hydrateActiveControlledCodes(state.host, 'fr-FR')
    expect(ok).toBe(true)
    const frRow = db
      .prepare(
        `SELECT lemma FROM tag_aliases WHERE locale = 'fr-FR' AND tag_code = 'omw.02084071.n'`
      )
      .get() as { lemma?: string } | undefined
    expect(frRow?.lemma).toBe('chien')
  })

  it('ensureActiveControlledCodesHydrated 在途期间再次触发通过原子 trailing dirty 补跑一轮', async () => {
    const state = createMockTaxonomyHost('en-US')
    setDisplayLocaleReader(() => state.currentLanguage)

    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/omw.02084071.n', 'omw.02084071.n', 1)`
    ).run()

    let resolveFirst!: (rows: OmniTagAliasRow[]) => void
    const firstPromise = new Promise<OmniTagAliasRow[]>(resolve => {
      resolveFirst = resolve
    })

    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce([
        { tag_code: 'omw.02084071.n', lemma: 'Hund', is_canonical: true, n: 1, count: 10 }
      ])

    // 1. 启动第一轮 en-US 补译（挂起在途）
    const p1 = hydrateActiveControlledCodes(state.host, 'en-US')
    // 2. 在途期间切换至 de-DE 并再次触发 → 置 dirty=true
    state.currentLanguage = 'de-DE'
    requestActiveControlledCodesHydration(state.host, 'de-DE')
    expect(state.host.getActiveHydrationDirtyFlag!()).toBe(true)

    // 3. 放行第一轮 → 自动以最新语种 de-DE 补跑第二轮
    resolveFirst([
      { tag_code: 'omw.02084071.n', lemma: 'dog', is_canonical: true, n: 1, count: 10 }
    ])
    await p1
    await vi.waitFor(() => {
      expect(getSpy).toHaveBeenCalledTimes(2)
    })

    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(getSpy.mock.calls[0]?.[0]).toBe('en-US')
    expect(getSpy.mock.calls[1]?.[0]).toBe('de-DE')
    expect(state.host.getActiveHydrationDirtyFlag!()).toBe(false)
  })

  it('display-locale-seam 严格丢弃旧 localeEpoch 乱序消息，且 AnalysisDbWriterProcess 任意重启触发 onWriterRestarted', () => {
    // 1. display-locale-seam 乱序丢弃
    expect(applyDisplayLocaleSnapshot('en-US', 5)).toBe(true)
    expect(readDisplayLocale()).toBe('en-US')
    expect(getDisplayLocaleEpoch()).toBe(5)
    // 旧 epoch 3 必须被丢弃
    expect(applyDisplayLocaleSnapshot('ja-JP', 3)).toBe(false)
    expect(readDisplayLocale()).toBe('en-US')
    // 新 epoch 6 被应用
    expect(applyDisplayLocaleSnapshot('de-DE', 6)).toBe(true)
    expect(readDisplayLocale()).toBe('de-DE')

    // 2. AnalysisDbWriterProcess：首次 READY 不触发 onWriterRestarted，崩溃重启后的第二次 READY 必触发
    const sentMessages: WriterInMessage[] = []
    const fakeChildren: Array<EventEmitter & { pid: number; postMessage: any; kill: any }> = []
    const onWriterRestarted = vi.fn()

    const writer = new AnalysisDbWriterProcess({
      getDbPath: () => ':memory:',
      getDisplayLocale: () => 'en-US',
      getDisplayLocaleEpoch: () => 6,
      onWriterRestarted,
      entryScriptPath: __filename,
      restartBaseDelayMs: 5,
      forkFn: () => {
        const child = Object.assign(new EventEmitter(), {
          pid: 1000 + fakeChildren.length,
          postMessage: (msg: WriterInMessage) => sentMessages.push(msg),
          kill: vi.fn()
        })
        fakeChildren.push(child)
        return child as any
      }
    })

    expect(writer.start()).toBe(true)
    expect(sentMessages[0]).toMatchObject({ type: 'INIT', displayLocale: 'en-US', localeEpoch: 6 })

    // 首次 READY
    fakeChildren[0].emit('message', {
      type: 'READY',
      pid: fakeChildren[0].pid
    } satisfies WriterOutMessage)
    expect(onWriterRestarted).not.toHaveBeenCalled()

    // 广播 SET_DISPLAY_LOCALE
    writer.updateDisplayLocale('ja-JP', 7)
    expect(sentMessages[sentMessages.length - 1]).toEqual({
      type: 'SET_DISPLAY_LOCALE',
      displayLocale: 'ja-JP',
      localeEpoch: 7
    })

    // 模拟崩溃 + 重启 READY → 触发 onWriterRestarted
    vi.useFakeTimers()
    fakeChildren[0].emit('exit', 1)
    vi.advanceTimersByTime(10)
    expect(fakeChildren).toHaveLength(2)
    fakeChildren[1].emit('message', {
      type: 'READY',
      pid: fakeChildren[1].pid
    } satisfies WriterOutMessage)
    expect(onWriterRestarted).toHaveBeenCalledTimes(1)

    void writer.dispose()
  })

  it('collectMissingActiveControlledCodes 四源 UNION 前置受控前缀过滤（排除 _ext./user./custom.）', () => {
    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/_ext.foo.12345678', '_ext.foo.12345678', 1)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/omw.02084071.n', 'omw.02084071.n', 1)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/hownet.123', 'hownet.123', 1)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (code_path, leaf_code, depth) VALUES ('/builtin.photo', 'builtin.photo', 1)`
    ).run()
    seedTagAliasesSingleTable(db, 'en-US', [
      { tagCode: 'builtin.photo', lemma: 'Photo', isCanonical: true }
    ])

    const missing = collectMissingActiveControlledCodes(db, 'en-US')
    expect(missing).toEqual(expect.arrayContaining(['omw.02084071.n', 'hownet.123']))
    expect(missing).not.toContain('_ext.foo.12345678')
    expect(missing).not.toContain('builtin.photo')
  })
})
