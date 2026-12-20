// @vitest-environment node
/**
 * Ticket 04 (Spec §3.3):
 * ConfigDbManager 双出口防空表死锁、订阅即拉取、单飞去重、语言代际防覆盖、负缓存隔离与有界退避测试
 */
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => {
  const electronMock = {
    app: {
      isReady: vi.fn(() => true),
      getPath: vi.fn(() => process.cwd()),
      getAppPath: vi.fn(() => process.cwd()),
      getVersion: vi.fn(() => '2.2.0'),
      on: vi.fn(),
      whenReady: vi.fn(async () => true)
    },
    BrowserWindow: {
      getAllWindows: vi.fn(() => []),
      getFocusedWindow: vi.fn(() => null)
    },
    ipcMain: {
      handle: vi.fn(),
      on: vi.fn(),
      removeHandler: vi.fn(),
      removeAllListeners: vi.fn()
    },
    powerMonitor: {
      on: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      isOnBatteryPower: vi.fn(() => false)
    },
    shell: {
      openExternal: vi.fn(),
      openPath: vi.fn()
    },
    net: {
      request: vi.fn(),
      isOnline: vi.fn(() => true)
    },
    nativeImage: {
      createFromPath: vi.fn(() => ({ toDataURL: vi.fn(() => ''), isEmpty: vi.fn(() => false) }))
    },
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => false),
      encryptString: vi.fn((s: string) => Buffer.from(s)),
      decryptString: vi.fn((b: Buffer) => b.toString())
    },
    dialog: { showSaveDialog: vi.fn(), showMessageBox: vi.fn() }
  }
  return {
    __esModule: true,
    ...electronMock,
    default: electronMock
  }
})

vi.mock('electron-conf', () => ({
  Conf: vi.fn().mockImplementation(() => ({
    get: vi.fn(),
    set: vi.fn()
  }))
}))

vi.mock('@firefly/server', () => ({
  WORKSPACE_CONSTANTS: {
    SUPABASE_URL: 'https://example.supabase.co',
    SUPABASE_ANON_KEY: 'anon-key'
  },
  cloudAnalysisService: {
    setSupabaseClient: vi.fn(),
    setIdentityProvider: vi.fn(),
    initialize: vi.fn(async () => {})
  }
}))

import { GENESIS_V1_SCHEMA } from '../../database/database'
import { databaseService } from '../../database/database-service'
import { ConfigDbManager } from '../config-db-manager'
import { omniClient } from '../../../services/omni-client'
import { omniService } from '../../system/omni-service'
import { logger } from '@firefly/shared'

describe('Ticket 04: ConfigDbManager 空库自愈补译、单飞、代际围栏与有界退避', () => {
  let db: Database.Database

  function countAliases(locale: string): number {
    const row = db
      .prepare('SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?')
      .get(locale) as { cnt: number }
    return row.cnt
  }

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(GENESIS_V1_SCHEMA)
    vi.spyOn(databaseService, 'db', 'get').mockReturnValue(db as any)
    vi.spyOn(databaseService, 'rebuildDebugTagViewsForLanguage').mockImplementation(() => {})
    const mgr = ConfigDbManager.getInstance()
    mgr.clearTaxonomyRetryTimer()
    mgr.clearUnresolvableCodeCache()
    ;(mgr as any).currentLanguage = 'zh-CN'
    ;(mgr as any).initialized = false
    // 单例跨用例复用：复位补译闸门/挂起语种/单飞表，避免上一条用例的就绪事件泄漏到本用例
    ;(mgr as any).aliasHydrationGateOpen = false
    ;(mgr as any).pendingAliasHydrationLocales.clear()
    ;(mgr as any).inFlightAliasHydration.clear()
  })

  afterEach(() => {
    vi.useRealTimers()
    ConfigDbManager.getInstance().clearTaxonomyRetryTimer()
    vi.restoreAllMocks()
    if (db && db.open) {
      db.close()
    }
  })

  it('omniClient.getTaxonomyAliases 透传 { timeoutMs, retries, bypassEnsureRunning } 并在 503 MODULE_NOT_INSTALLED 时立即停试', async () => {
    const ensureSpy = vi.spyOn(omniService, 'ensureRunning').mockResolvedValue(true)
    vi.spyOn(omniService, 'getBaseUrl').mockReturnValue('http://127.0.0.1:38299')
    const fetchSpy = vi.spyOn(omniService, 'omniFetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: 'MODULE_NOT_INSTALLED' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' }
        })
    )

    const coldRows = await omniClient.getTaxonomyAliases('zh-CN', {
      source: 'dimension,tag',
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })

    expect(coldRows).toBeNull()
    expect(ensureSpy).not.toHaveBeenCalled()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(fetchSpy.mock.calls[0]?.[1]).toMatchObject({ kind: 'call', timeoutMs: 3000 })
    expect(omniClient.getLastTaxonomyAliasesError()).toMatchObject({
      status: 503,
      errorCode: 'MODULE_NOT_INSTALLED'
    })

    // 即使 retries=2，遇到 503 MODULE_NOT_INSTALLED 也只请求 1 次即提前停试
    fetchSpy.mockClear()
    const nonRetried = await omniClient.getTaxonomyAliases('en-US', {
      source: 'dimension,tag',
      retries: 2,
      bypassEnsureRunning: true
    })
    expect(nonRetried).toBeNull()
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('null 绝不入负缓存可再次恢复；Array 缺码入 unresolvableCodeCache 并打首次 warn', async () => {
    const warnSpy = vi.spyOn(logger, 'warn')
    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([
        { tag_code: 'omw.00001740-n', lemma: '动物', is_canonical: 1, n: 1, count: 5 }
      ])
      .mockResolvedValueOnce([
        { tag_code: 'omw.00001740-n', lemma: '动物', is_canonical: 1, n: 1, count: 5 }
      ])

    const mgr = ConfigDbManager.getInstance()

    // 1. 首次 Omni 未就绪返回 null：仅 warn，绝不将 missing codes 加入负缓存
    await mgr.ensureCodesHydrated(db, ['omw.00001740-n', 'omw.99999999-n'], 'zh-CN', {
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(countAliases('zh-CN')).toBe(0)
    expect(warnSpy).toHaveBeenCalled()

    // 2. Omni 上线后二次调用：同一批 code 未被负缓存屏蔽，重新发起请求并成功入库；
    //    其中未被 Omni 返回的 omw.99999999-n 进入负缓存并记首次 warn
    warnSpy.mockClear()
    await mgr.ensureCodesHydrated(db, ['omw.00001740-n', 'omw.99999999-n'], 'zh-CN', {
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(countAliases('zh-CN')).toBe(1)
    expect(warnSpy).toHaveBeenCalledTimes(1)

    // 3. 第三次只查询已知无解码 omw.99999999-n：命中负缓存跳过网络请求，且不再重复 warn
    warnSpy.mockClear()
    await mgr.ensureCodesHydrated(db, ['omw.99999999-n'], 'zh-CN', {
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('inFlightSeedPromises 同语种并发单飞去重 & 冷启动透传 bypassEnsureRunning 参数', async () => {
    let resolveDeferred!: (rows: any[]) => void
    const deferred = new Promise<any[]>(resolve => {
      resolveDeferred = resolve
    })
    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockReturnValue(deferred)

    const mgr = ConfigDbManager.getInstance()
    const p1 = mgr.seedTagAliasesLangTable(db, 'zh-CN')
    const p2 = mgr.seedTagAliasesLangTable(db, 'zh-CN')
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy).toHaveBeenCalledWith('zh-CN', {
      source: 'dimension,tag',
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })

    resolveDeferred([
      { tag_code: 'builtin.document', lemma: '文档', is_canonical: 1, n: 1, count: 1 }
    ])
    await Promise.all([p1, p2])
    expect(countAliases('zh-CN')).toBe(1)
  })

  it('taxonomySeedEpoch 防旧语言异步回灌覆盖切换后的新语言', async () => {
    let resolveEn!: (rows: any[]) => void
    const enDeferred = new Promise<any[]>(resolve => {
      resolveEn = resolve
    })

    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockImplementation(async locale => {
      if (locale === 'en-US') return enDeferred
      return [
        { tag_code: 'builtin.document', lemma: 'ドキュメント', is_canonical: 1, n: 1, count: 1 }
      ]
    })

    const mgr = ConfigDbManager.getInstance()
    vi.spyOn(mgr, 'loadFromJson').mockImplementation(() => {})
    vi.spyOn(mgr as any, 'preloadFileDimensions').mockResolvedValue(undefined)
    vi.spyOn(mgr as any, 'broadcastConfigUpdate').mockImplementation(() => {})

    // 1. 发起 en-US 慢请求（epoch 停留在切换前）
    const enTask = mgr.seedTagAliasesLangTable(db, 'en-US')

    // 2. 尚未返回时用户切换语言至 ja-JP（递增 taxonomySeedEpoch）
    await mgr.initialize('ja-JP', true)
    await vi.waitFor(() => {
      expect(countAliases('ja-JP')).toBe(1)
    })

    // 3. 迟到的 en-US 响应到达，被 epoch 围栏丢弃，绝不污染数据库
    resolveEn([
      { tag_code: 'builtin.document', lemma: 'Document', is_canonical: 1, n: 1, count: 1 }
    ])
    await enTask

    expect(countAliases('en-US')).toBe(0)
    expect(countAliases('ja-JP')).toBe(1)
    expect(getSpy).toHaveBeenCalled()
  })

  it('后台有界退避重试按 1s/4s/16s 最多重试 3 次，且遇 503 MODULE_NOT_INSTALLED 立即停止重试', async () => {
    vi.useFakeTimers()
    const mgr = ConfigDbManager.getInstance()

    // 子场景 A：非 503 缺模的瞬时失败（null），严格 1 initial + 3 retries（1s / 4s / 16s）= 4 次
    vi.spyOn(omniClient, 'getLastTaxonomyAliasesError').mockReturnValue(null)
    const getSpy = vi.spyOn(omniClient, 'getTaxonomyAliases').mockResolvedValue(null)

    await mgr.seedTagAliasesWithBoundedRetry(db, 'zh-CN')
    expect(getSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(999)
    expect(getSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1) // +1000ms -> 重试 #1
    expect(getSpy).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(3999)
    expect(getSpy).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1) // +4000ms -> 重试 #2
    expect(getSpy).toHaveBeenCalledTimes(3)

    await vi.advanceTimersByTimeAsync(15999)
    expect(getSpy).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1) // +16000ms -> 重试 #3
    expect(getSpy).toHaveBeenCalledTimes(4)

    // 超过第 3 次后不再有第 4 次退避重试
    await vi.advanceTimersByTimeAsync(60_000)
    expect(getSpy).toHaveBeenCalledTimes(4)

    // 子场景 B：遇到 503 MODULE_NOT_INSTALLED，首次即停止重试（不调度 1s/4s/16s）
    getSpy.mockClear()
    vi.spyOn(omniClient, 'getLastTaxonomyAliasesError').mockReturnValue({
      status: 503,
      errorCode: 'MODULE_NOT_INSTALLED',
      at: Date.now()
    })
    await mgr.seedTagAliasesWithBoundedRetry(db, 'en-US')
    expect(getSpy).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it('启动期已有别名表时不再空打补译请求，Omni 就绪后一次性差集回源并落库，二次就绪零请求', async () => {
    const mgr = ConfigDbManager.getInstance()
    // 已有分类树种子行 → 走 existingCnt > 0 分支（本机常态）
    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, n, count)
       VALUES ('zh-CN', 'builtin.document', '文档', 1, 1, 1)`
    ).run()
    // 本库已物化路径挂着一条缺中文规范名的 OMW 义原（对应生产日志里那批 omw.* 祖先码）
    db.prepare(
      `INSERT INTO tag_paths (leaf_code, via_parent_code, code_path, depth)
       VALUES ('omw.00001740.a', '', '/omw.00001740.a', 1)`
    ).run()
    const pathId = (db.prepare('SELECT path_id FROM tag_paths').get() as { path_id: number })
      .path_id
    db.prepare(
      `INSERT INTO tag_path_ancestors (ancestor_code, path_id) VALUES ('omw.00001740.a', ?)`
    ).run(pathId)

    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockResolvedValue([
        { tag_code: 'omw.00001740.a', lemma: '状态', is_canonical: 1, n: 1, count: 3 }
      ])

    // 1. 启动期（Omni 尚未监听）：只挂起，绝不发批次请求
    await mgr.seedTagAliasesLangTable(db, 'zh-CN', {
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })
    expect(getSpy).not.toHaveBeenCalled()

    // 2. Omni 就绪：一次性差集回源，canonical 行落本地 tag_aliases
    await mgr.onOmniAliasHydrationReady()
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(getSpy.mock.calls[0]?.[1]).toMatchObject({ codes: ['omw.00001740.a'] })
    expect(countAliases('zh-CN')).toBe(2)
    expect(
      db
        .prepare(
          `SELECT lemma, is_canonical FROM tag_aliases
           WHERE locale = 'zh-CN' AND tag_code = 'omw.00001740.a'`
        )
        .get()
    ).toMatchObject({ lemma: '状态', is_canonical: 1 })

    // 3. 二次就绪（Omni 重启）：差集已归零，零新增请求
    await mgr.onOmniAliasHydrationReady()
    expect(getSpy).toHaveBeenCalledTimes(1)
  })

  it('补译请求失败时返回 false 并重新挂起语种，供下一次 Omni 就绪事件重试', async () => {
    db.prepare(
      `INSERT INTO tag_aliases (locale, tag_code, lemma, is_canonical, n, count)
       VALUES ('zh-CN', 'builtin.document', '文档', 1, 1, 1)`
    ).run()
    db.prepare(
      `INSERT INTO tag_paths (leaf_code, via_parent_code, code_path, depth)
       VALUES ('omw.00001740.a', '', '/omw.00001740.a', 1)`
    ).run()
    const pathId = (db.prepare('SELECT path_id FROM tag_paths').get() as { path_id: number })
      .path_id
    db.prepare(
      `INSERT INTO tag_path_ancestors (ancestor_code, path_id) VALUES ('omw.00001740.a', ?)`
    ).run(pathId)

    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([
        { tag_code: 'omw.00001740.a', lemma: '状态', is_canonical: 1, n: 1, count: 3 }
      ])

    const mgr = ConfigDbManager.getInstance()
    // 首次就绪仍失败 → 语种重新挂起，不入负缓存
    await mgr.onOmniAliasHydrationReady()
    expect(getSpy).toHaveBeenCalledTimes(1)
    expect(countAliases('zh-CN')).toBe(1)

    // 下一次就绪事件冲刷挂起语种 → 补译成功并落库
    await mgr.onOmniAliasHydrationReady()
    expect(getSpy).toHaveBeenCalledTimes(2)
    expect(countAliases('zh-CN')).toBe(2)
  })

  it('initialization.ts registerConfigDbTaxonomySelfHeal: 订阅 onInstanceChanged(无代际过滤) 且 ensureRunning 后立即 pull 补灌空表', async () => {
    let instanceChangedCb: ((gen: number) => void) | undefined
    vi.spyOn(omniService, 'onInstanceChanged').mockImplementation(cb => {
      instanceChangedCb = cb
      return () => {}
    })
    const ensureSpy = vi.spyOn(omniService, 'ensureRunning').mockResolvedValue(true)

    const getSpy = vi
      .spyOn(omniClient, 'getTaxonomyAliases')
      .mockResolvedValueOnce([
        { tag_code: 'builtin.image', lemma: '图片', is_canonical: 1, n: 1, count: 2 }
      ])
      .mockResolvedValueOnce([
        { tag_code: 'builtin.image', lemma: 'Image', is_canonical: 1, n: 1, count: 2 }
      ])

    const { registerConfigDbTaxonomySelfHeal } = await import('../../../main/initialization')

    // 1. Pull 通路：绑定订阅后即使 Omni 早前已完成启动，await ensureRunning() 仍立即 pull 检查并灌表
    await registerConfigDbTaxonomySelfHeal()
    expect(ensureSpy).toHaveBeenCalledTimes(1)
    expect(countAliases('zh-CN')).toBe(1)

    // 2. Push 通路：切换空库并触发无代际过滤的 onInstanceChanged（即便是较小的 gen=1 也必须响应）
    db.prepare('DELETE FROM tag_aliases').run()
    expect(countAliases('zh-CN')).toBe(0)
    expect(instanceChangedCb).toBeDefined()

    instanceChangedCb!(1)
    await vi.waitFor(() => {
      expect(countAliases('zh-CN')).toBe(1)
    })
    expect(getSpy).toHaveBeenCalledTimes(2)
  })

  it('loadInitialLocalWorkflowsToDb 命中未变更种子印记时跳过重复大 JSON 解析与写库，印记失效时自动重导', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const { LocalWorkflowDao } = await import('../../database/dao/modular-resource-dao')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-wf-seed-'))
    const wfPath = path.join(tmpDir, 'local_workflow_zh-CN.json')
    try {
      fs.writeFileSync(
        wfPath,
        JSON.stringify([
          {
            id: 'builtin.workflow.sample-seed',
            name: '样本工作流',
            persona: 'general',
            category: 'office',
            summary: '测试种子跳过',
            workspace_config: {}
          }
        ]),
        'utf-8'
      )

      const mgr = ConfigDbManager.getInstance()
      const pathSpy = vi
        .spyOn(mgr as any, 'getConfigFilePath')
        .mockImplementation(((name: string) =>
          name === 'local_workflow_zh-CN.json' ? wfPath : path.join(tmpDir, name)) as any)
      const upsertSpy = vi.spyOn(LocalWorkflowDao.prototype, 'upsert')

      // 首次导入：应执行 upsert 并写入 LOCAL_WORKFLOWS_SEED_STAMP
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'zh-CN')
      expect(upsertSpy).toHaveBeenCalledTimes(2)
      const stampRow = db
        .prepare(`SELECT value FROM system_config WHERE key = 'LOCAL_WORKFLOWS_SEED_STAMP'`)
        .get() as { value: string } | undefined
      expect(stampRow).toBeDefined()
      expect(
        db.prepare(`SELECT COUNT(*) AS cnt FROM local_workflows WHERE source = 'official'`).get()
      ).toEqual({ cnt: 2 })

      // 二次导入（同文件大小与 mtime）：应命中种子印记，零 upsert 事务
      upsertSpy.mockClear()
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'zh-CN')
      expect(upsertSpy).not.toHaveBeenCalled()

      // 若官方流意外被删空，印记守卫应自动失效并重新导入
      db.prepare(`DELETE FROM local_workflows`).run()
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'zh-CN')
      expect(upsertSpy).toHaveBeenCalledTimes(2)
      expect(
        db.prepare(`SELECT COUNT(*) AS cnt FROM local_workflows WHERE source = 'official'`).get()
      ).toEqual({ cnt: 2 })

      // 变更 JSON 文件内容（尺寸变化）：印记应自动失效重导
      upsertSpy.mockClear()
      fs.writeFileSync(
        wfPath,
        JSON.stringify([
          {
            id: 'builtin.workflow.sample-seed',
            name: '样本工作流-已更新',
            persona: 'general',
            category: 'office',
            summary: '内容变更触发重导',
            workspace_config: {}
          },
          {
            id: 'builtin.workflow.sample-seed-2',
            name: '样本工作流2',
            persona: 'general',
            category: 'office',
            summary: '新增工作流',
            workspace_config: {}
          }
        ]),
        'utf-8'
      )
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'zh-CN')
      expect(upsertSpy).toHaveBeenCalledTimes(3)

      // 切换语言（zh-CN -> en-US）：即便共用同文件名兜底也因语种变化重新导入
      upsertSpy.mockClear()
      const enPath = path.join(tmpDir, 'local_workflow_en-US.json')
      fs.writeFileSync(
        enPath,
        JSON.stringify([
          {
            id: 'builtin.workflow.sample-seed-en',
            name: 'Sample EN Workflow',
            persona: 'general',
            category: 'office',
            summary: 'Language switch re-seed',
            workspace_config: {}
          }
        ]),
        'utf-8'
      )
      pathSpy.mockImplementation(((name: string) =>
        name === 'local_workflow_en-US.json' ? enPath : path.join(tmpDir, name)) as any)
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'en-US')
      expect(upsertSpy).toHaveBeenCalledTimes(2)

      pathSpy.mockRestore()
      upsertSpy.mockRestore()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('ensureCompatibilityTables 覆盖全部 12 种历史脏语言变体并一次性清理，干净库跳过冗余全表扫描', () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_vectors (id INTEGER PRIMARY KEY);
      INSERT INTO files (file_fingerprint, extension, language)
      VALUES ('fp_01', '.txt', 'zh'),
             ('fp_02', '.txt', 'zh_CN'),
             ('fp_03', '.txt', 'zh-cn'),
             ('fp_04', '.txt', 'en'),
             ('fp_05', '.txt', 'en_US'),
             ('fp_06', '.txt', 'en-us'),
             ('fp_07', '.txt', 'ja'),
             ('fp_08', '.txt', 'ja_JP'),
             ('fp_09', '.txt', 'ja-jp'),
             ('fp_10', '.txt', 'ko'),
             ('fp_11', '.txt', 'ko_KR'),
             ('fp_12', '.txt', 'ko-kr');
    `)

    const prevDb = (databaseService as any)._db
    ;(databaseService as any)._db = db
    try {
      ;(databaseService as any).ensureCompatibilityTables()
      expect(
        db
          .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='file_vectors'`)
          .get()
      ).toBeUndefined()
      const langs = db
        .prepare(`SELECT file_fingerprint, language FROM files ORDER BY file_fingerprint ASC`)
        .all() as Array<{ file_fingerprint: string; language: string }>
      expect(langs).toEqual([
        { file_fingerprint: 'fp_01', language: 'zh-CN' },
        { file_fingerprint: 'fp_02', language: 'zh-CN' },
        { file_fingerprint: 'fp_03', language: 'zh-CN' },
        { file_fingerprint: 'fp_04', language: 'en-US' },
        { file_fingerprint: 'fp_05', language: 'en-US' },
        { file_fingerprint: 'fp_06', language: 'en-US' },
        { file_fingerprint: 'fp_07', language: 'ja-JP' },
        { file_fingerprint: 'fp_08', language: 'ja-JP' },
        { file_fingerprint: 'fp_09', language: 'ja-JP' },
        { file_fingerprint: 'fp_10', language: 'ko-KR' },
        { file_fingerprint: 'fp_11', language: 'ko-KR' },
        { file_fingerprint: 'fp_12', language: 'ko-KR' }
      ])

      // 干净库再次执行：不应触发 UPDATE/DROP 写事务
      const execSpy = vi.spyOn(db, 'exec')
      ;(databaseService as any).ensureCompatibilityTables()
      expect(execSpy).not.toHaveBeenCalled()
    } finally {
      ;(databaseService as any)._db = prevDb
    }
  })

  it('切语种或启动自愈时，同步已绑定官方工作区的默认提示词为当前语言并保留用户 overrides，且不改非官方流', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-wf-i18n-sync-'))
    const zhPath = path.join(tmpDir, 'local_workflow_zh-CN.json')
    const enPath = path.join(tmpDir, 'local_workflow_en-US.json')

    const zhQuality = '侧重画面稳定性、清晰度与叙事完整性，黑屏或严重抖动片段降分'
    const zhTag = '优先提炼拍摄场景、景别机位、人物动作、画面情绪与素材用途'
    const enQuality =
      'Focus on picture stability, clarity, and narrative integrity. Scores will be reduced for clips with black screens or severe shaking.'
    const enTag =
      'Prioritize extracting shooting scenes, shot framing/camera angles, subject actions, visual mood, and footage usage.'

    try {
      fs.writeFileSync(
        zhPath,
        JSON.stringify([
          {
            id: 'builtin.workflow.video-creator',
            name: '视频创作库',
            persona: 'creator',
            category: 'creative',
            summary: '视频剪辑工作流',
            workspace_config: {
              schemaVersion: 1,
              status: 'ready',
              policyVersion: 1,
              presetVersion: 4,
              workflowId: 'builtin.workflow.video-creator',
              customExcludeRules: [],
              customIncludeRules: [],
              baseAIConfig: {
                qualityScorePrompt: zhQuality,
                tagGenerationPrompt: zhTag,
                unitRecognitionPrompt: ''
              }
            }
          }
        ]),
        'utf-8'
      )
      fs.writeFileSync(
        enPath,
        JSON.stringify([
          {
            id: 'builtin.workflow.video-creator',
            name: 'Video Creator Library',
            persona: 'creator',
            category: 'creative',
            summary: 'Video editing workflow',
            workspace_config: {
              schemaVersion: 1,
              status: 'ready',
              policyVersion: 1,
              presetVersion: 4,
              workflowId: 'builtin.workflow.video-creator',
              customExcludeRules: [],
              customIncludeRules: [],
              baseAIConfig: {
                qualityScorePrompt: enQuality,
                tagGenerationPrompt: enTag,
                unitRecognitionPrompt: ''
              }
            }
          }
        ]),
        'utf-8'
      )

      // 构造一张导入的非官方工作流，验证不会被覆盖
      db.prepare(
        `INSERT INTO local_workflows (id, author, name, version, persona, category, summary, source, status, workspace_config)
         VALUES (?, 'Community Author', ?, '1.0.0', 'general', 'office', 'custom', 'imported', 'published', ?)`
      ).run(
        'wf_usr_custom',
        'Custom Imported Workflow',
        JSON.stringify({
          schemaVersion: 1,
          status: 'ready',
          policyVersion: 1,
          baseAIConfig: {
            qualityScorePrompt: 'Imported English Prompt',
            tagGenerationPrompt: 'Imported Tag Prompt'
          }
        })
      )

      const mgr = ConfigDbManager.getInstance()
      const pathSpy = vi.spyOn(mgr as any, 'getConfigFilePath').mockImplementation(((
        name: string
      ) => {
        if (name === 'local_workflow_zh-CN.json') return zhPath
        if (name === 'local_workflow_en-US.json') return enPath
        return path.join(tmpDir, name)
      }) as any)

      // 1. 中文态先落库官方工作流
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'zh-CN')

      // 2. 插入 2 个已绑定工作区（1 个官方流含中文基线+用户自定义 tag override；1 个非官方导入流）
      const insertWs = db.prepare(
        `INSERT INTO workspaces (workspace_id, name, path, bound_workflow_id, workspace_config)
         VALUES (?, ?, ?, ?, ?)`
      )
      insertWs.run(
        101,
        'VideoDir',
        'D:\\Videos',
        'builtin.workflow.video-creator',
        JSON.stringify({
          schemaVersion: 1,
          status: 'ready',
          policyVersion: 3,
          presetVersion: 4,
          workflowId: 'builtin.workflow.video-creator',
          customExcludeRules: [],
          customIncludeRules: [],
          baseAIConfig: {
            analysisMode: 'full',
            qualityScorePrompt: zhQuality,
            tagGenerationPrompt: zhTag,
            unitRecognitionPrompt: ''
          },
          overrides: {
            tagGenerationPrompt: 'My Custom Tag Prompt'
          }
        })
      )
      insertWs.run(
        102,
        'CustomDir',
        'D:\\Custom',
        'wf_usr_custom',
        JSON.stringify({
          schemaVersion: 1,
          status: 'ready',
          policyVersion: 2,
          workflowId: 'wf_usr_custom',
          customExcludeRules: [],
          customIncludeRules: [],
          baseAIConfig: {
            analysisMode: 'full',
            qualityScorePrompt: 'Old Custom Prompt',
            tagGenerationPrompt: 'Old Custom Tag'
          }
        })
      )

      // 3. 切换到 en-US：官方工作区 baseAIConfig 应同步为英文，policyVersion 递增，用户 override 原样保留；非官方流不受影响
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'en-US')

      const ws101After = JSON.parse(
        (
          db.prepare(`SELECT workspace_config FROM workspaces WHERE workspace_id = 101`).get() as {
            workspace_config: string
          }
        ).workspace_config
      )
      expect(ws101After.baseAIConfig.qualityScorePrompt).toBe(enQuality)
      expect(ws101After.baseAIConfig.tagGenerationPrompt).toBe(enTag)
      expect(ws101After.overrides.tagGenerationPrompt).toBe('My Custom Tag Prompt')
      expect(ws101After.policyVersion).toBe(4)

      const ws102After = JSON.parse(
        (
          db.prepare(`SELECT workspace_config FROM workspaces WHERE workspace_id = 102`).get() as {
            workspace_config: string
          }
        ).workspace_config
      )
      expect(ws102After.baseAIConfig.qualityScorePrompt).toBe('Old Custom Prompt')
      expect(ws102After.policyVersion).toBe(2)

      // 4. 幂等验证：再次在 en-US 下命中种子印记快路径，已同步工作区不重复递增 policyVersion
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'en-US')
      const ws101Idempotent = JSON.parse(
        (
          db.prepare(`SELECT workspace_config FROM workspaces WHERE workspace_id = 101`).get() as {
            workspace_config: string
          }
        ).workspace_config
      )
      expect(ws101Idempotent.policyVersion).toBe(4)

      // 5. 存量自愈验证：即便命中种子印记快路径，若某个工作区仍残留旧中文基线，也应自动自愈为英文
      db.prepare(`UPDATE workspaces SET workspace_config = ? WHERE workspace_id = 101`).run(
        JSON.stringify({
          ...ws101Idempotent,
          baseAIConfig: {
            ...ws101Idempotent.baseAIConfig,
            qualityScorePrompt: zhQuality
          }
        })
      )
      ;(mgr as any).loadInitialLocalWorkflowsToDb(db, 'en-US')
      const ws101Healed = JSON.parse(
        (
          db.prepare(`SELECT workspace_config FROM workspaces WHERE workspace_id = 101`).get() as {
            workspace_config: string
          }
        ).workspace_config
      )
      expect(ws101Healed.baseAIConfig.qualityScorePrompt).toBe(enQuality)
      expect(ws101Healed.policyVersion).toBe(5)

      pathSpy.mockRestore()
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
