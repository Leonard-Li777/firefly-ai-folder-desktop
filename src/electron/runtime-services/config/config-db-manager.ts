import { app } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import {
  LogCategory,
  logger,
  getSharedSchemaName,
  isTestEnvironment,
  ResourceLocator,
  updateRuntimeFileConstants,
  CONTROLLED_DIMENSION_ROOT_CODES,
  getCanonicalConceptName,
  CATEGORY_EXT_MAP,
  CATEGORY_MIME_MAP,
  EXT_TO_MIME_MAP,
  BROWSER_NATIVE_IMAGE_EXTS,
  DECODABLE_IMAGE_EXTS
} from '@firefly/shared'
import { createSupabaseClient } from '../system/supabase-client-factory'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import { SystemIdentityService } from '../system/system-identity-service'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale, seedTagAliasesSingleTable } from '../database/database'
import { omniClient, OmniTagAliasRow } from '../../services/omni-client'

import { userTierService } from '../user-tier/user-tier-service'
import { BrowserWindow } from 'electron'
import type Database from 'better-sqlite3'
import { LocalWorkflowDao, LocalWorkflowRecord } from '../database/dao/modular-resource-dao'
import { t } from '@app/languages'
// 第 71 个运行时通用流唯一基线：与未绑定工作流默认值同源对齐（§2.1 唯一事实源统一替换）
import {
  DEFAULT_UNBOUND_AI_CONFIG,
  CURRENT_WORKFLOW_PRESET_VERSION
} from '../../config/local-workflow-source'
// ADR-0038 / Issue #682 与主设计 §7/§8（Fix-03）：
// 原 builtin identity / fileDimension 灌库链路（buildBuiltinTagIdentity / buildBuiltinImportPlan
// / tag_aliases 单表 / file_tags source='builtin' 行）已随单体 tag_aliases 表一并废弃删除，
// 受控别名初值统一走下方 seedTagAliasesLangTable 的分表补录。

interface TaxonomySeedAttemptOutcome {
  succeeded: boolean
  stopRetry: boolean
}

export interface TaxonomyAliasHydrateOptions {
  timeoutMs?: number
  retries?: number
  bypassEnsureRunning?: boolean
}

export class ConfigDbManager {
  private static instance: ConfigDbManager | null = null
  private static readonly TAXONOMY_RETRY_DELAYS_MS = [1000, 4000, 16000] as const

  private appConfigMap = new Map<string, any>()
  private systemConfigMap = new Map<string, any>()
  private fileConstantsMap = new Map<string, any>()
  private fileDimensionsCache: Array<any> = []
  private initialized = false
  private currentLanguage = 'zh-CN'
  private localWorkflows: LocalWorkflowRecord[] = []
  private taxonomySeedEpoch = 0
  private inFlightSeedPromises = new Map<string, Promise<TaxonomySeedAttemptOutcome>>()
  private unresolvableCodeCache = new Map<string, Set<string>>()
  private taxonomyRetryTimer: NodeJS.Timeout | null = null
  /** 受控码补译闸门：仅在 Omni 就绪事件之后放行，启动瞬间不再打必然失败的批次请求 */
  private aliasHydrationGateOpen = false
  /** 闸门未开/补译失败时挂起的语种，待下一次 Omni 就绪事件一次性冲刷 */
  private pendingAliasHydrationLocales = new Set<string>()
  /** 按语种的补译单飞表，杜绝 onInstanceChanged 与 pull 双通路并发重复回源 */
  private inFlightAliasHydration = new Map<string, Promise<boolean>>()

  private constructor() {}

  /** 清空无法解析的受控码负缓存（Omni 实例切换/重启后调用） */
  clearUnresolvableCodeCache(): void {
    this.unresolvableCodeCache.clear()
  }

  /** 取消挂起的别名表后台退避重试定时器 */
  clearTaxonomyRetryTimer(): void {
    if (this.taxonomyRetryTimer) {
      clearTimeout(this.taxonomyRetryTimer)
      this.taxonomyRetryTimer = null
    }
  }

  private bumpTaxonomySeedEpochOnLocaleChange(nextLanguage: string): void {
    if (this.currentLanguage !== nextLanguage) {
      this.fileDimensionsCache = []
      this.taxonomySeedEpoch++
      this.inFlightSeedPromises.clear()
      this.pendingAliasHydrationLocales.clear()
      this.inFlightAliasHydration.clear()
      this.clearTaxonomyRetryTimer()
    }
  }

  private isModuleNotInstalledFailure(err?: unknown): boolean {
    const lastErr = omniClient.getLastTaxonomyAliasesError?.()
    if (lastErr?.status === 503 && lastErr?.errorCode === 'MODULE_NOT_INSTALLED') {
      return true
    }
    if (err && typeof err === 'object') {
      const anyErr = err as { status?: unknown; code?: unknown; error?: unknown; message?: unknown }
      if (
        anyErr.status === 503 &&
        (anyErr.code === 'MODULE_NOT_INSTALLED' || anyErr.error === 'MODULE_NOT_INSTALLED')
      ) {
        return true
      }
      if (typeof anyErr.message === 'string' && anyErr.message.includes('MODULE_NOT_INSTALLED')) {
        return true
      }
    }
    return false
  }

  /**
   * 获取当前生效的配置语言 (SSOT)
   */
  getCurrentLanguage(): string {
    return this.currentLanguage
  }

  static getInstance(): ConfigDbManager {
    if (!ConfigDbManager.instance) {
      ConfigDbManager.instance = new ConfigDbManager()
    }
    return ConfigDbManager.instance
  }

  /**
   * 初始化：从 SQLite 读取配置到内存并广播
   * 注意：JSON 加载已移至 loadFromJson()，由 databaseService 的 post-migration 回调调用
   */
  async initialize(language: string = 'zh-CN', force: boolean = false): Promise<void> {
    if (this.initialized && this.currentLanguage === language && !force) {
      return
    }

    this.bumpTaxonomySeedEpochOnLocaleChange(language)
    this.currentLanguage = language
    const db = databaseService.db
    if (!db) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 数据库未就绪，无法初始化配置')
      return
    }

    // Issue 02 / Ticket 04：别名镜像已收敛为创世单表 tag_aliases(locale, ...)，无需按语言动态建表。
    // 初始化期异步补录该 locale 的受控分类树初值并启用有界后台退避重试（≤ 3 次：1s/4s/16s；503 缺模停试）。
    // 不阻塞启动；失败仅告警——分析同事务「首见回源」仍是兜底写路径。
    void this.seedTagAliasesWithBoundedRetry(db, language).catch(err => {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 别名初值补录异常:', err)
    })

    try {
      this.loadFromJson(db, language, force)

      // PRD-0059: 启动期异步预载维度数据源并物化到内存缓存
      await this.preloadFileDimensions(language)

      this.initialized = true
      logger.info(LogCategory.CONFIG, `ConfigDbManager: 配置初始化成功 (语言: ${language})`)

      // 广播更新通知给渲染进程
      this.broadcastConfigUpdate()
    } catch (error) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 初始化失败:', error)
    }
  }

  /**
   * 分表初值灌表（主设计 §2/§7）：
   * - 仅当目标语言分表**首次创建**（表为空）时，以 `source=dimension,tag` 拉受控分类树全集建表；
   * - 分表已有数据（含运行时动态/_ext 词）一律幂等跳过，绝不回源——防止启动重复请求 Omni、
   *   也防止把其它语言分表的运行时词倒灌进来。
   * 分类树外的词库开放概念不在启动期灌入（防 13 万词膨胀），由运行时「首见回源」按需补镜像。
   * @param db 主库连接
   * @param language 目标 locale，如 zh-CN
   */
  async seedTagAliasesLangTable(
    db: Database.Database,
    language: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<void> {
    await this.seedTagAliasesLangTableInternal(db, language, options)
  }

  /**
   * 仅当当前语言在 tag_aliases 中尚无记录时触发有界补灌（供 initialization.ts 推/拉双出口调用）
   */
  async triggerEmptyTableSelfHeal(): Promise<void> {
    const db = databaseService.db
    if (!db) return
    const safeLocale = normalizeSupportedLocale(this.currentLanguage)
    const existingCnt =
      (
        db.prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`).get(safeLocale) as
          { cnt: number } | undefined
      )?.cnt ?? 0
    if (existingCnt > 0) return
    await this.seedTagAliasesWithBoundedRetry(db, this.currentLanguage)
  }

  /**
   * 执行一次初值灌表；若请求返回 null 且未遇到 503 MODULE_NOT_INSTALLED，则启用有界后台退避重试（≤ 3 次：1s/4s/16s）
   */
  async seedTagAliasesWithBoundedRetry(db: Database.Database, language: string): Promise<void> {
    this.clearTaxonomyRetryTimer()
    const startEpoch = this.taxonomySeedEpoch
    const safeLocale = normalizeSupportedLocale(language)
    const outcome = await this.seedTagAliasesLangTableInternal(db, safeLocale, {
      timeoutMs: 3000,
      retries: 0,
      bypassEnsureRunning: true
    })
    if (startEpoch !== this.taxonomySeedEpoch || outcome.succeeded) return
    if (outcome.stopRetry) {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: 遇到 503 MODULE_NOT_INSTALLED，停止 ${safeLocale} 别名表后台退避重试`
      )
      return
    }
    this.scheduleNextTaxonomyRetry(db, safeLocale, startEpoch, 0)
  }

  private scheduleNextTaxonomyRetry(
    db: Database.Database,
    safeLocale: string,
    startEpoch: number,
    retryIndex: number
  ): void {
    if (retryIndex >= ConfigDbManager.TAXONOMY_RETRY_DELAYS_MS.length) {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: ${safeLocale} 别名表后台退避重试已达上限 (${ConfigDbManager.TAXONOMY_RETRY_DELAYS_MS.length} 次)，停止重试`
      )
      return
    }
    if (startEpoch !== this.taxonomySeedEpoch) return

    const delayMs = ConfigDbManager.TAXONOMY_RETRY_DELAYS_MS[retryIndex]
    this.taxonomyRetryTimer = setTimeout(() => {
      this.taxonomyRetryTimer = null
      void (async () => {
        if (startEpoch !== this.taxonomySeedEpoch) return
        const liveDb = databaseService.db ?? db
        if (!liveDb) return
        const cnt =
          (
            liveDb
              .prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`)
              .get(safeLocale) as { cnt: number } | undefined
          )?.cnt ?? 0
        if (cnt > 0) return

        const outcome = await this.seedTagAliasesLangTableInternal(liveDb, safeLocale, {
          timeoutMs: 3000,
          retries: 0,
          bypassEnsureRunning: true
        })
        if (startEpoch !== this.taxonomySeedEpoch || outcome.succeeded) return
        if (outcome.stopRetry) {
          logger.warn(
            LogCategory.CONFIG,
            `ConfigDbManager: 退避重试期间遇 503 MODULE_NOT_INSTALLED，立即停止 ${safeLocale} 别名补录`
          )
          return
        }
        this.scheduleNextTaxonomyRetry(liveDb, safeLocale, startEpoch, retryIndex + 1)
      })()
    }, delayMs)
    this.taxonomyRetryTimer.unref?.()
  }

  private async seedTagAliasesLangTableInternal(
    db: Database.Database,
    language: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<TaxonomySeedAttemptOutcome> {
    const safeLocale = normalizeSupportedLocale(language)
    const startEpoch = this.taxonomySeedEpoch
    const singleFlightKey = `${startEpoch}:${safeLocale}`
    const existingPromise = this.inFlightSeedPromises.get(singleFlightKey)
    if (existingPromise) {
      return existingPromise
    }

    const task = this.runSeedTagAliasesLangTable(db, safeLocale, startEpoch, options).finally(
      () => {
        if (this.inFlightSeedPromises.get(singleFlightKey) === task) {
          this.inFlightSeedPromises.delete(singleFlightKey)
        }
      }
    )
    this.inFlightSeedPromises.set(singleFlightKey, task)
    return task
  }

  private async runSeedTagAliasesLangTable(
    db: Database.Database,
    safeLocale: string,
    startEpoch: number,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<TaxonomySeedAttemptOutcome> {
    const existingCnt =
      (
        db.prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`).get(safeLocale) as
          | {
              cnt: number
            }
          | undefined
      )?.cnt ?? 0

    // 首次灌入该 locale 才拉全集；已有数据一律幂等跳过，不回源（防启动重复请求 Omni）。
    if (existingCnt > 0) {
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: tag_aliases[${safeLocale}] 已有 ${existingCnt} 行，跳过初值灌表`
      )
      // 已有基础种子时仍需补译本库活跃但缺该 locale 规范名的受控码（切语言 <1ms 差集）。
      // ⚠️ 启动瞬间 Omni 尚未监听（ECONNREFUSED），此处只登记挂起、不发请求：
      //    由 Omni 就绪事件驱动 requestActiveControlledCodesHydration 一次性差集回源并落库。
      this.requestActiveControlledCodesHydration(safeLocale)
      return { succeeded: true, stopRetry: false }
    }

    // 防膨胀铁律：只镜像「受控分类树」(source=dimension,tag)，绝不全量拉 13 万词库。
    const SEED_SOURCES = 'dimension,tag'
    let rows: OmniTagAliasRow[] | null = null
    try {
      rows = await omniClient.getTaxonomyAliases(safeLocale, {
        source: SEED_SOURCES,
        timeoutMs: options?.timeoutMs ?? 3000,
        retries: options?.retries ?? 0,
        bypassEnsureRunning: options?.bypassEnsureRunning ?? true
      })
    } catch (err) {
      if (startEpoch !== this.taxonomySeedEpoch) {
        return { succeeded: false, stopRetry: true }
      }
      const stopRetry = this.isModuleNotInstalledFailure(err)
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: Omni 未返回 ${safeLocale} 别名（请求异常，不入负缓存）:`,
        err
      )
      return { succeeded: false, stopRetry }
    }

    if (startEpoch !== this.taxonomySeedEpoch) {
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 语种代际已切换 (${startEpoch} -> ${this.taxonomySeedEpoch})，丢弃过期 ${safeLocale} 初值补录结果`
      )
      return { succeeded: false, stopRetry: true }
    }

    if (rows === null) {
      const stopRetry = this.isModuleNotInstalledFailure()
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: Omni 未返回 ${safeLocale} 别名（服务未就绪或请求失败，保持待自愈、不入负缓存）`
      )
      return { succeeded: false, stopRetry }
    }

    if (rows.length === 0) {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: Omni 未返回 ${safeLocale} 别名（返回空集合或语义包缺失），展示走 code slug 兜底、后续分析首见补录`
      )
      return { succeeded: true, stopRetry: false }
    }

    const t0 = Date.now()
    this.seedAliasRowsToSingleTable(db, safeLocale, rows)
    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: tag_aliases[${safeLocale}] 初值灌表完成 rows=${rows.length}, 来源=受控分类树(source=dimension,tag), 耗时=${Date.now() - t0}ms`
    )
    if (startEpoch !== this.taxonomySeedEpoch) {
      return { succeeded: false, stopRetry: true }
    }
    // 基础种子后补译本库已挂载活跃码（切语言场景）；此时 Omni 已实证可用，闸门直接放行
    this.aliasHydrationGateOpen = true
    await this.ensureActiveControlledCodesHydrated(db, safeLocale, options)
    return { succeeded: true, stopRetry: false }
  }

  /**
   * R2-4 成对规范名三步 Upsert（单事务，防 uq_tag_aliases_one_canonical 撞约束）：
   * ① 规范名写入前降级同 (locale,tag_code) 旧规范名；② 规范名 ON CONFLICT 保 count 不回退；
   * ③ 同义词冲突绝不降级既有规范名。所有 tag_code 经受控前缀过滤（撞 CHECK 物理免疫 _ext/user）。
   */
  private seedAliasRowsToSingleTable(
    db: Database.Database,
    safeLocale: string,
    rows: OmniTagAliasRow[]
  ): void {
    seedTagAliasesSingleTable(
      db,
      safeLocale,
      rows.map(r => ({
        tagCode: r.tag_code,
        lemma: r.lemma,
        isCanonical: Boolean(r.is_canonical),
        n: r.n,
        count: r.count
      }))
    )
  }

  /**
   * Omni 就绪（首次启动 / 崩溃重启 / 实例接管）后放行受控码补译，并冲刷启动期挂起的语种。
   *
   * 为什么不在启动期直接补译：启动瞬间 Omni 尚未监听（ECONNREFUSED / fetch failed），
   * 而该链路自带 bypassEnsureRunning 不会主动拉起引擎，等于每次启动都白打一次 530 码批次请求；
   * 改由本事件驱动后，「启动一次 → 就绪后补一次 → 差集归零」，后续启动零请求。
   */
  async onOmniAliasHydrationReady(): Promise<void> {
    this.aliasHydrationGateOpen = true
    const db = databaseService.db
    if (!db) return
    const locales = new Set(this.pendingAliasHydrationLocales)
    this.pendingAliasHydrationLocales.clear()
    // 当前语言始终补一次：兼容「从未触发过 seed」的边缘时序（差集为空时零请求）
    locales.add(normalizeSupportedLocale(this.currentLanguage))
    for (const locale of locales) {
      const succeeded = await this.hydrateActiveControlledCodes(locale)
      if (succeeded) continue
      this.pendingAliasHydrationLocales.add(locale)
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: ${locale} 受控码补译未完成，已挂起至下一次 Omni 就绪事件重试`
      )
    }
  }

  /**
   * 补译当前已挂载但本语言缺规范名的受控码（差集回源 + canonical 行落 tag_aliases）。
   * 幂等：差集为空时零请求；单飞保证 onInstanceChanged 与 pull 双通路不会并发重复回源。
   * @returns 是否已达成「无待补译差集」终态（失败返回 false，供调用方重新挂起）
   */
  async hydrateActiveControlledCodes(language?: string): Promise<boolean> {
    const db = databaseService.db
    if (!db) return false
    const safeLocale = normalizeSupportedLocale(language ?? this.currentLanguage)
    const existing = this.inFlightAliasHydration.get(safeLocale)
    if (existing) return existing
    const task = this.ensureActiveControlledCodesHydrated(db, safeLocale).finally(() => {
      if (this.inFlightAliasHydration.get(safeLocale) === task) {
        this.inFlightAliasHydration.delete(safeLocale)
      }
    })
    this.inFlightAliasHydration.set(safeLocale, task)
    return task
  }

  /**
   * 闸门未开（Omni 未就绪）时只登记语种、不发请求；已开则立即补译并回挂失败语种。
   */
  private requestActiveControlledCodesHydration(locale: string): void {
    const safeLocale = normalizeSupportedLocale(locale)
    if (!this.aliasHydrationGateOpen) {
      this.pendingAliasHydrationLocales.add(safeLocale)
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: Omni 未就绪，${safeLocale} 受控码补译已挂起（就绪后一次性差集回源）`
      )
      return
    }
    void this.hydrateActiveControlledCodes(safeLocale).then(succeeded => {
      if (!succeeded) this.pendingAliasHydrationLocales.add(safeLocale)
    })
  }

  /**
   * Issue 02 Step 5：切语言后 < 1ms 精准补译活跃受控码。
   * 经 tag_path_ancestors 单句 SQL 提取本库已挂载、但新 locale 尚缺 is_canonical=1 的受控码，
   * 一次性向 Omni 批量拉取规范名落单表（仅差集，绝不 13 万全库膨胀）。
   * @returns 是否已达成终态（差集为空或成功落库）
   */
  async ensureActiveControlledCodesHydrated(
    db: Database.Database,
    safeLocale: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<boolean> {
    const missing = db
      .prepare(
        `SELECT DISTINCT tpa.ancestor_code AS code
         FROM tag_path_ancestors tpa
         WHERE (tpa.ancestor_code GLOB 'omw.*' OR tpa.ancestor_code GLOB 'hownet.*' OR tpa.ancestor_code GLOB 'builtin.*')
           AND NOT EXISTS (
             SELECT 1 FROM tag_aliases ta
             WHERE ta.locale = ? AND ta.tag_code = tpa.ancestor_code AND ta.is_canonical = 1
           )`
      )
      .all(safeLocale) as Array<{ code: string }>
    return this.ensureCodesHydrated(
      db,
      missing.map(r => r.code),
      safeLocale,
      options
    )
  }

  /**
   * 按显式 code 列表补齐当前语言规范名（云端缓存下行回灌 Step 5 同源入口）。
   * 先在本地单表做差集，仅对缺失规范名的受控码发一次批量请求，绝不写 _ext/user 污染码。
   */
  async ensureCodesHydrated(
    db: Database.Database,
    codes: Array<string | undefined | null>,
    locale: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<boolean> {
    const safeLocale = normalizeSupportedLocale(locale)
    const controlled = Array.from(
      new Set(
        codes
          .map(code => (typeof code === 'string' ? code.trim() : ''))
          .filter(
            code =>
              code.startsWith('omw.') || code.startsWith('hownet.') || code.startsWith('builtin.')
          )
      )
    )
    if (controlled.length === 0 || !db) return true
    const placeholders = controlled.map(() => '?').join(',')
    const present = new Set(
      (
        db
          .prepare(
            `SELECT tag_code FROM tag_aliases
             WHERE locale = ? AND is_canonical = 1 AND tag_code IN (${placeholders})`
          )
          .all(safeLocale, ...controlled) as Array<{ tag_code: string }>
      ).map(r => r.tag_code)
    )
    const unresolvable = this.unresolvableCodeCache.get(safeLocale)
    const missing = controlled.filter(code => !present.has(code) && !unresolvable?.has(code))
    if (missing.length === 0) return true

    const startEpoch = this.taxonomySeedEpoch
    const t0 = Date.now()
    try {
      const reqOptions: {
        codes: string[]
        timeoutMs?: number
        retries?: number
        bypassEnsureRunning?: boolean
      } = { codes: missing }
      if (options?.timeoutMs !== undefined) reqOptions.timeoutMs = options.timeoutMs
      if (options?.retries !== undefined) reqOptions.retries = options.retries
      if (options?.bypassEnsureRunning !== undefined) {
        reqOptions.bypassEnsureRunning = options.bypassEnsureRunning
      }

      const rows = await omniClient.getTaxonomyAliases(safeLocale, reqOptions)
      if (startEpoch !== this.taxonomySeedEpoch) {
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 语种代际已切换 (${startEpoch} -> ${this.taxonomySeedEpoch})，丢弃过期受控码补译结果 (${safeLocale})`
        )
        return true
      }
      if (rows === null) {
        // 请求失败/服务未就绪：仅记 warn，绝不入 unresolvableCodeCache 负缓存，返回 false 供调用方重新挂起
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 显式受控码补译未返回数据 (${safeLocale}, count=${missing.length})，保留待重试状态、绝不入负缓存`
        )
        return false
      }

      if (rows.length > 0) {
        this.seedAliasRowsToSingleTable(db, safeLocale, rows)
        // 视图规范名子查询依赖单表 canonical 行，补译后立即重建（语言白名单由视图内部负责）
        databaseService.rebuildDebugTagViewsForLanguage(safeLocale)
      }

      const returnedCodes = new Set(rows.map(r => r.tag_code))
      const unresolved = missing.filter(code => !returnedCodes.has(code))
      if (unresolved.length > 0) {
        let localeUnresolvable = this.unresolvableCodeCache.get(safeLocale)
        if (!localeUnresolvable) {
          localeUnresolvable = new Set<string>()
          this.unresolvableCodeCache.set(safeLocale, localeUnresolvable)
        }
        const newlyAdded: string[] = []
        for (const code of unresolved) {
          if (!localeUnresolvable.has(code)) {
            localeUnresolvable.add(code)
            newlyAdded.push(code)
          }
        }
        if (newlyAdded.length > 0) {
          logger.warn(
            LogCategory.CONFIG,
            `ConfigDbManager: Omni 未收录受控码 (${safeLocale})，已写入会话负缓存: ${newlyAdded.join(', ')}`
          )
        }
      }

      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 显式受控码补译 ${missing.length}→${rows.length} 行 (${safeLocale}), 耗时=${Date.now() - t0}ms`
      )
      return true
    } catch (err) {
      // 补译失败不阻塞切语言/回灌（离线可降级到 code slug），显式告警不静默吞且不入负缓存
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 显式受控码补译失败:', err)
      return false
    }
  }

  /**
   * 迁移后回调：从本地 JSON 文件加载初始配置到数据库
   * 由 databaseService 的 post-migration 机制调用，确保在数据库迁移完成后执行
   * 注意：app_config 不再从本地 JSON 落库（云端 SSOT，由 syncFromCloud 下行覆盖）；
   * file_constants / system_config 保留种子导入语义，详见各方法注释。
   */
  loadFromJson = (
    db: Database.Database,
    language?: string,
    forceLocalizedRefresh: boolean = false
  ): void => {
    try {
      const resolvedLanguage = language || this.currentLanguage || 'zh-CN'
      this.bumpTaxonomySeedEpochOnLocaleChange(resolvedLanguage)
      this.currentLanguage = resolvedLanguage

      // 1. app_config：云端 SSOT（TIER_CONSTANTS/OPERATION_PRICES/PAYMENT_INFO 等），
      //    由 syncFromCloud() 下行覆盖写入，禁止从本地 JSON 先 DELETE 再 INSERT OR REPLACE
      //    （旧 loadInitialAppConfigToDb 已删：会把云端权威值冻回 JSON 旧值，违背云端唯一合法标准）

      // 2. 清空并导入 file_constants（种子导入：由 @firefly/shared JSON SSOT 派生，云端无托管端点）
      this.loadInitialFileConstantsToDb(db)

      // 3. 增量导入 system_config（含模型配置）（种子导入：本地模型预置/Ollama/服务商/维度策略）
      this.loadInitialSystemConfigToDb(db, resolvedLanguage, forceLocalizedRefresh)
      this.loadInitialLocalWorkflowsToDb(db, resolvedLanguage)

      // 4. ADR-0038 / Issue #682：创世主库不再灌入 builtin 与 omw 受控标签
      //    受控分类树与多语言别名改由 Omni semantic.pack + taxonomy HTTP API 托管
      // 5. 不再向主库导入 OMW 词网预置数据

      // 6. 将所有配置加载到内存中
      this.loadAllConfigsFromDb(db)

      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 从本地 JSON 加载初始配置完成 (语言: ${resolvedLanguage})`
      )
    } catch (error) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 从本地 JSON 加载配置失败:', error)
    }
  }

  /**
   * 从 system-config_[lang].json 和 model_[lang].json 读取初始配置写入 system_config 表（增量合并，DEC-03）
   * 绝对禁止执行 DELETE FROM system_config，确保离线启动不丢失云端同步策略
   * 【种子导入，非客户端配置变更写库】仅首次启动无云端托管数据时落本地基础配置（模型/Ollama/服务商/维度策略），
   * 统一使用 INSERT OR IGNORE 幂等落库；DIMENSION_POLICIES 走 INSERT OR REPLACE 以便预置策略升级时刷新。
   */
  private loadInitialSystemConfigToDb(
    db: Database.Database,
    language: string,
    forceLocalizedRefresh: boolean = false
  ): void {
    try {
      const insertStmt = db.prepare(
        `INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
      )
      const replaceStmt = db.prepare(
        `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
      )

      // 1. 加载 system-config_[lang].json
      const systemConfigPath = this.getConfigFilePath(`system-config_${language}.json`)
      try {
        const raw = fs.readFileSync(systemConfigPath, 'utf-8')
        const parsed = JSON.parse(raw)

          // 映射为全大写字段
          const mappings: Record<string, string> = {
            nextVersion: 'NEXT_VERSION',
            latestNews: 'LATEST_NEWS'
          }

          db.transaction(() => {
            Object.entries(parsed).forEach(([key, value]) => {
              const upperKey = mappings[key] || key.toUpperCase()
              // 语言切换强制刷新时，LATEST_NEWS 等多语言展示项必须覆写单主库中的旧语种残留，
              // 避免「中文 → 英文 → 中文」切换后顶部最新消息仍滞留英文。
              const stmt =
                forceLocalizedRefresh && upperKey === 'LATEST_NEWS' ? replaceStmt : insertStmt
              stmt.run(upperKey, JSON.stringify(value), new Date().toISOString())
            })
          })()

          logger.debug(LogCategory.CONFIG, `ConfigDbManager: 成功增量导入初始 system_config 数据`)
        } catch (err: any) {
          if (err?.code === 'ENOENT') {
            logger.warn(
              LogCategory.CONFIG,
              `ConfigDbManager: 初始 system-config 配置文件不存在: ${systemConfigPath}`
            )
          } else {
            logger.error(
              LogCategory.CONFIG,
              `ConfigDbManager: 导入 system-config_${language}.json 失败:`,
              err
            )
          }
        }

      // 2. 加载 model_[lang].json、ollama_[lang].json、providers_[lang].json
      const now = new Date().toISOString()

      // 加载 model_[lang].json（desktop 本地 extraResources，由 generate:dims 双写至 engine）
      const localPresetPath = ResourceLocator.resolveModelConfig(`model_${language}.json`)
      if (fs.existsSync(localPresetPath)) {
        try {
          const content = fs.readFileSync(localPresetPath, 'utf-8')
          if (content && content.trim() !== '') {
            const config = JSON.parse(content)
            insertStmt.run('LOCAL_MODEL_CONFIGS', JSON.stringify(config), now)
            logger.debug(
              LogCategory.CONFIG,
              `ConfigDbManager: 成功导入初始 LOCAL_MODEL_CONFIGS 数据`
            )
          }
        } catch (err) {
          logger.error(
            LogCategory.CONFIG,
            `ConfigDbManager: 导入 model_${language}.json 失败:`,
            err
          )
        }
      } else {
        logger.warn(LogCategory.CONFIG, `ConfigDbManager: 模型配置文件不存在: ${localPresetPath}`)
      }

      // 加载 ollama_[lang].json
      const ollamaPresetPath = ResourceLocator.resolveModelConfig(`ollama_${language}.json`)
      if (fs.existsSync(ollamaPresetPath)) {
        try {
          const content = fs.readFileSync(ollamaPresetPath, 'utf-8')
          if (content && content.trim() !== '') {
            const config = JSON.parse(content)
            insertStmt.run('LOCAL_MODEL_CONFIGS_OLLAMA', JSON.stringify(config), now)
            logger.debug(
              LogCategory.CONFIG,
              `ConfigDbManager: 成功导入初始 LOCAL_MODEL_CONFIGS_OLLAMA 数据`
            )
          }
        } catch (err) {
          logger.error(
            LogCategory.CONFIG,
            `ConfigDbManager: 导入 ollama_${language}.json 失败:`,
            err
          )
        }
      } else {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: Ollama 模型配置文件不存在: ${ollamaPresetPath}`
        )
      }

      // 加载 providers_[lang].json 到 CLOUD_MODEL_CONFIGS
      const providersPresetPath = ResourceLocator.resolveModelConfig(`providers_${language}.json`)
      if (fs.existsSync(providersPresetPath)) {
        try {
          const content = fs.readFileSync(providersPresetPath, 'utf-8')
          if (content && content.trim() !== '') {
            const localPresets = JSON.parse(content)
            if (Array.isArray(localPresets)) {
              // 映射预设确保包含 provider 字段
              const mappedPresets = localPresets.map((p: any) => ({ ...p, provider: p.id }))
              insertStmt.run('CLOUD_MODEL_CONFIGS', JSON.stringify(mappedPresets), now)
              logger.debug(
                LogCategory.CONFIG,
                `ConfigDbManager: 成功导入初始 CLOUD_MODEL_CONFIGS 数据 (${mappedPresets.length} 个服务商)`
              )
            }
          }
        } catch (err) {
          logger.error(
            LogCategory.CONFIG,
            `ConfigDbManager: 导入 providers_${language}.json 失败:`,
            err
          )
        }
      } else {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 云端模型配置文件不存在: ${providersPresetPath}`
        )
      }

      // 3. 构建并写入/更新初始 DIMENSION_POLICIES 策略项（DEC-03 & PRD-0059）
      // 必须使用 INSERT OR REPLACE 确保预置策略（如 isPanDimension、isMultiSelect）变更时能同步刷新主库策略，
      // 避免旧库中的历史策略因 INSERT OR IGNORE 永久冻结
      try {
        const presetPolicyPath = this.resolvePresetPolicyPath()
        if (presetPolicyPath && fs.existsSync(presetPolicyPath)) {
          const raw = fs.readFileSync(presetPolicyPath, 'utf-8')
          db.prepare(
            `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('DIMENSION_POLICIES', ?, ?)`
          ).run(raw, now)
          logger.debug(
            LogCategory.CONFIG,
            'ConfigDbManager: 成功从 preset 导入并刷新 DIMENSION_POLICIES 数据'
          )
        }
      } catch (policyErr) {
        logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 写入 DIMENSION_POLICIES 失败:', policyErr)
      }
    } catch (error) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 导入初始 system_config 失败:', error)
    }
  }

  /**
   * 将源自 file-extension-policies.json (SSOT) 的全局文件常量配置写入 file_constants 表（先清空再导入）
   * 【种子导入，非客户端配置变更写库】file_constants 由 @firefly/shared JSON SSOT 派生，云端无对应托管端点，
   * 必须保留以支撑离线首启；云端下行不覆盖此表。
   */
  private loadInitialFileConstantsToDb(db: Database.Database): void {
    try {
      // 默认基于 @firefly/shared (file-extension-policies.json) 单一事实源派生标准常量
      const defaultConstants: Record<string, any> = {
        group_ext_map: CATEGORY_EXT_MAP,
        group_mime_map: CATEGORY_MIME_MAP,
        ext_to_mime_map: EXT_TO_MIME_MAP,
        browser_native_image_exts: BROWSER_NATIVE_IMAGE_EXTS,
        decodable_image_exts: DECODABLE_IMAGE_EXTS
      }

      let parsed = defaultConstants
      const configPath = this.getConfigFilePath('file-constants.json')
      if (fs.existsSync(configPath)) {
        try {
          const raw = fs.readFileSync(configPath, 'utf-8')
          parsed = { ...defaultConstants, ...JSON.parse(raw) }
        } catch (e: any) {
          logger.warn(
            LogCategory.CONFIG,
            `ConfigDbManager: 解析外部 file-constants.json 异常: ${e.message}`
          )
        }
      }

      const insertStmt = db.prepare(
        `INSERT OR REPLACE INTO file_constants (key, value, updated_at) VALUES (?, ?, ?)`
      )

      db.transaction(() => {
        db.prepare('DELETE FROM file_constants').run()
        Object.entries(parsed).forEach(([key, value]) => {
          insertStmt.run(key, JSON.stringify(value), new Date().toISOString())
        })
      })()

      // 同步更新 @firefly/shared 运行时常量缓存
      updateRuntimeFileConstants(parsed)

      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 成功导入初始 file_constants 数据 (SSOT 对齐)`
      )
    } catch (error) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 导入初始 file_constants 失败:', error)
    }
  }

  /**
   * 从 local_workflow_{language}.json 读取初始官方工作流配置写入 DB
   */
  private loadInitialLocalWorkflowsToDb(db: Database.Database, language: string): void {
    try {
      let configPath = this.getConfigFilePath(`local_workflow_${language}.json`)
      if (!fs.existsSync(configPath)) {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 未找到语言 [${language}] 的工作流配置，降级使用 local_workflow_zh-CN.json`
        )
        configPath = this.getConfigFilePath('local_workflow_zh-CN.json')
      }

      if (!fs.existsSync(configPath)) {
        logger.error(
          LogCategory.CONFIG,
          `ConfigDbManager: 初始 local_workflow 配置文件不存在: ${configPath}`
        )
        return
      }

      // 启动防卡顿快路径：仅当文件尺寸/mtime 与语种印记未变，且全部官方流与通用流完整存在时才跳过解析与写库
      const fileStat = fs.statSync(configPath)
      const seedPrefix = `${language}|${path.basename(configPath)}|${fileStat.size}|${Math.trunc(fileStat.mtimeMs)}`
      try {
        const storedStampRow = db
          .prepare(
            `SELECT value FROM system_config WHERE key = 'LOCAL_WORKFLOWS_SEED_STAMP' LIMIT 1`
          )
          .get() as { value: string } | undefined
        const storedStamp = storedStampRow?.value ? JSON.parse(storedStampRow.value) : undefined
        if (typeof storedStamp === 'string' && storedStamp.startsWith(`${seedPrefix}|`)) {
          const expectedCount = Number(storedStamp.slice(seedPrefix.length + 1))
          const officialCountRow = db
            .prepare(`SELECT COUNT(*) AS cnt FROM local_workflows WHERE source = 'official'`)
            .get() as { cnt: number } | undefined
          const generalInboxRow = db
            .prepare(
              `SELECT 1 FROM local_workflows WHERE id = 'builtin.workflow.general-inbox' LIMIT 1`
            )
            .get()
          if (
            Number.isFinite(expectedCount) &&
            expectedCount > 0 &&
            (officialCountRow?.cnt ?? 0) >= expectedCount &&
            generalInboxRow
          ) {
            logger.debug(
              LogCategory.CONFIG,
              `ConfigDbManager: local_workflows 种子印记未变化 (${storedStamp})，跳过重复 JSON 解析与事务 upsert`
            )
            return
          }
        }
      } catch {
        // 印记探测异常时按正常全量导入兜底，不阻断初始化
      }

      const raw = fs.readFileSync(configPath, 'utf-8')
      let workflows: any[] = []
      try {
        workflows = JSON.parse(raw)
      } catch (e) {
        logger.error(LogCategory.CONFIG, 'ConfigDbManager: 解析 local_workflow JSON 失败:', e)
        return
      }

      if (!Array.isArray(workflows) || workflows.length === 0) {
        logger.error(LogCategory.CONFIG, 'ConfigDbManager: local_workflow 配置格式非法或内容为空')
        return
      }

      const dao = new LocalWorkflowDao(db)
      let failedUpserts = 0
      db.transaction(() => {
        for (const item of workflows) {
          try {
            dao.upsert({
              id: item.id,
              user_id: null,
              author: item.author || 'Firefly Official',
              name: item.name,
              version: item.version || '1.0.0',
              persona: item.persona,
              category: item.category,
              summary: item.summary,
              source: 'official',
              status: item.status || 'published',
              workspace_config:
                typeof item.workspace_config === 'object'
                  ? JSON.stringify(item.workspace_config)
                  : item.workspace_config,
              naming_pattern: item.naming_pattern,
              naming_template: item.naming_template,
              preset_directory_tree:
                typeof item.preset_directory_tree === 'object'
                  ? JSON.stringify(item.preset_directory_tree)
                  : item.preset_directory_tree,
              preview_tree:
                typeof item.preview_tree === 'object'
                  ? JSON.stringify(item.preview_tree)
                  : item.preview_tree,
              icon_svg: item.icon_svg
            } as any)
          } catch (err) {
            failedUpserts += 1
            logger.error(LogCategory.CONFIG, `ConfigDbManager: 写入工作流失败 [${item.id}]:`, err)
          }
        }
        // 确保官方通用文件工作流始终落库持久化，满足外键约束
        try {
          this.ensureUniversalGeneralWorkflowInDb(db)
        } catch (err) {
          failedUpserts += 1
          logger.error(LogCategory.CONFIG, 'ConfigDbManager: 写入官方通用工作流失败:', err)
        }
        if (failedUpserts === 0) {
          const seedStamp = `${seedPrefix}|${workflows.length}`
          db.prepare(
            `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES ('LOCAL_WORKFLOWS_SEED_STAMP', ?, ?)`
          ).run(JSON.stringify(seedStamp), new Date().toISOString())
        }
      })()

      // 紧接着 loadAllConfigsFromDb 会统一反序列化一次 local_workflows，此处不再冗余全表 getAll()
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 初始 local_workflows 配置写入完成 (${workflows.length} 个官方流, 语言: ${language})`
      )
    } catch (error) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 加载初始 local_workflow 失败:', error)
    }
  }

  /**
   * 确保官方通用文件工作流持久化落库到 local_workflows 表中，物理满足外键约束
   */
  ensureUniversalGeneralWorkflowInDb(db?: Database.Database): LocalWorkflowRecord {
    const targetDb = db || databaseService.db
    const universalWf = this.createUniversalGeneralWorkflow()
    if (targetDb) {
      try {
        const dao = new LocalWorkflowDao(targetDb)
        dao.upsert({
          id: universalWf.id,
          user_id: null,
          author: universalWf.author || 'Firefly Official',
          name: universalWf.name,
          version: universalWf.version || '1.0.0',
          persona: universalWf.persona,
          category: universalWf.category,
          summary: universalWf.summary,
          source: 'official',
          status: universalWf.status || 'published',
          workspace_config:
            typeof universalWf.workspace_config === 'object'
              ? JSON.stringify(universalWf.workspace_config)
              : universalWf.workspace_config,
          naming_pattern: universalWf.naming_pattern,
          naming_template: universalWf.naming_template,
          preset_directory_tree:
            typeof universalWf.preset_directory_tree === 'object'
              ? JSON.stringify(universalWf.preset_directory_tree)
              : universalWf.preset_directory_tree,
          preview_tree:
            typeof universalWf.preview_tree === 'object'
              ? JSON.stringify(universalWf.preview_tree)
              : universalWf.preview_tree,
          icon_svg: universalWf.icon_svg
        } as any)
      } catch (err) {
        logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 写入通用工作流到 DB 异常:', err)
      }
    }
    return universalWf
  }

  /**
   * 构造官方标准通用文件工作流 (不设包含规则白名单，全格式放行)
   */
  createUniversalGeneralWorkflow(): LocalWorkflowRecord {
    return {
      id: 'builtin.workflow.general-inbox',
      user_id: null,
      author: 'Firefly Official',
      name: t('通用文件收纳与分类体系'),
      version: '1.0.0',
      persona: 'general',
      category: 'office',
      summary: t('适用于日常杂项文件、通用资料与冷门未分类文件的综合整理体系，全格式放行不设限'),
      source: 'official',
      status: 'published',
      naming_pattern: t('[创建日期]_[业务分类]_[文件名称]'),
      naming_template: '[{TAG:属性}]{SMART_NAME}_{CRE:YYYYMMDD}',
      preset_directory_tree: JSON.stringify([
        {
          name: t('01-收件整理'),
          children: [{ name: t('待处理与临时中转') }, { name: t('近期常用') }]
        },
        {
          name: t('02-分类存放'),
          children: [
            { name: t('文档与资料') },
            { name: t('媒体与图片') },
            { name: t('应用与软件') }
          ]
        },
        {
          name: t('03-长期归档'),
          children: [{ name: t('已完结归档') }, { name: t('重要备份') }]
        }
      ]),
      preview_tree: null,
      icon_svg:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
      workspace_config: JSON.stringify({
        schemaVersion: 1,
        status: 'ready',
        policyVersion: 1,
        presetVersion: CURRENT_WORKFLOW_PRESET_VERSION,
        workflowId: 'builtin.workflow.general-inbox',
        extensionWeights: {},
        customExcludeRules: [],
        customIncludeRules: [],
        // 【窄边界适配】第 71 个通用流唯一基线：统一直接消费 DEFAULT_UNBOUND_AI_CONFIG，
        // 彻底删除 quick_name/classic_light/256 旧默认值（§2.1 唯一事实源统一替换点 2）
        baseAIConfig: DEFAULT_UNBOUND_AI_CONFIG,
        workflowPluginDefaults: [],
        configuredAt: 1762425600000
      }),
      created_at: '2026-01-01T00:00:00.000Z',
      modified_at: '2026-01-01T00:00:00.000Z'
    }
  }

  /**
   * 获取本地工作流列表（从数据中枢缓存获取，无缓存时回退 DB 查询）
   */
  getLocalWorkflows(filter?: { source?: string; category?: string }): LocalWorkflowRecord[] {
    let list = this.localWorkflows
    if (list.length === 0) {
      const db = databaseService.db
      if (db) {
        try {
          const dao = new LocalWorkflowDao(db)
          this.localWorkflows = dao.getAll()
          list = this.localWorkflows
        } catch (err) {
          logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 兜底查询 local_workflows 失败:', err)
        }
      }
    }
    // 确保列表常驻包含官方预置的通用文件工作流（零白名单限制），且确保持久化入库以满足外键约束
    if (!list.some(w => w.id === 'builtin.workflow.general-inbox')) {
      const universalWf = this.ensureUniversalGeneralWorkflowInDb()
      list = [universalWf, ...list]
      this.localWorkflows = list
    }
    if (filter?.source) {
      list = list.filter(w => w.source === filter.source)
    }
    if (filter?.category) {
      list = list.filter(w => w.category === filter.category)
    }
    return list
  }

  // 依据 ADR-0038 / PRD Issue #686：创世主库彻底废除 omw_* 与 hownet_* 导入，静态语义数据全量由只读语义包 semantic.pack 托管

  /**
   * 从本地 SQLite 读取全部数据到内存中
   */
  private loadAllConfigsFromDb(db: any): void {
    this.appConfigMap.clear()
    this.systemConfigMap.clear()
    this.fileConstantsMap.clear()

    const appConfigs = db.prepare('SELECT key, value FROM app_config').all() as Array<{
      key: string
      value: string
    }>
    appConfigs.forEach(row => {
      try {
        this.appConfigMap.set(row.key.toUpperCase(), JSON.parse(row.value))
      } catch (err) {
        this.appConfigMap.set(row.key.toUpperCase(), row.value)
      }
    })

    const systemConfigs = db.prepare('SELECT key, value FROM system_config').all() as Array<{
      key: string
      value: string
    }>
    systemConfigs.forEach(row => {
      try {
        this.systemConfigMap.set(row.key.toUpperCase(), JSON.parse(row.value))
      } catch (err) {
        this.systemConfigMap.set(row.key.toUpperCase(), row.value)
      }
    })

    try {
      const constantRows = db.prepare('SELECT key, value FROM file_constants').all() as Array<{
        key: string
        value: string
      }>
      const constantsObj: Record<string, any> = {}
      constantRows.forEach(row => {
        try {
          const val = JSON.parse(row.value)
          this.fileConstantsMap.set(row.key, val)
          constantsObj[row.key] = val
        } catch (err) {
          this.fileConstantsMap.set(row.key, row.value)
          constantsObj[row.key] = row.value
        }
      })
      updateRuntimeFileConstants(constantsObj)
    } catch (err) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 读取 file_constants 失败:', err)
    }

    try {
      const dao = new LocalWorkflowDao(db)
      this.localWorkflows = dao.getAll()
    } catch (err) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 读取 local_workflows 失败:', err)
    }

    this.fileDimensionsCache = []
  }

  /**
   * 显式清空维度缓存，迫使下一次 getFileDimensions 从磁盘和数据库动态策略重新加载
   */
  invalidateDimensionCache(): void {
    this.fileDimensionsCache = []
  }

  /**
   * 5 个受控 OMW 根维度（当 identity 中尚未包含时补齐，达到权威全集 96 个受控维度）
   */
  private static readonly OMW_CONTROLLED_DIMENSIONS = [
    { id: 201, code: 'omw.00202784.v', en: 'Action', zh: '动作', parentCodes: [] },
    { id: 202, code: 'omw.00001740.a', en: 'State', zh: '状态', parentCodes: [] },
    { id: 203, code: 'omw.03234306.n', en: 'Entity', zh: '实体', parentCodes: [] },
    { id: 204, code: 'omw.13841863.n', en: 'Time', zh: '时间', parentCodes: [] },
    { id: 205, code: 'omw.00001740.a.en', en: 'Description', zh: '描述', parentCodes: [] }
  ]

  /**
   * 定位预置受控身份字典路径 (builtin-tag-identity.json)
   */
  private resolveBuiltinIdentityPath(): string | null {
    const candidates = [
      ResourceLocator.resolveResourcePath('presetResources/taxonomy/builtin-tag-identity.json'),
      ResourceLocator.resolveResourcePath('taxonomy/builtin-tag-identity.json'),
      path.resolve(
        process.cwd(),
        'apps/desktop/build/presetResources/taxonomy/builtin-tag-identity.json'
      ),
      path.resolve(process.cwd(), 'build/presetResources/taxonomy/builtin-tag-identity.json'),
      path.resolve(
        __dirname,
        '../../../../build/presetResources/taxonomy/builtin-tag-identity.json'
      ),
      path.resolve(
        __dirname,
        '../../../../../apps/desktop/build/presetResources/taxonomy/builtin-tag-identity.json'
      )
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) return p
    }
    return null
  }

  /**
   * 定位预置维度策略文件路径 (dimension-policies.json)
   */
  private resolvePresetPolicyPath(): string | null {
    const candidates = [
      this.getConfigFilePath('dimension-policies.json'),
      ResourceLocator.resolveResourcePath('configs/dimension-policies.json'),
      path.resolve(
        process.cwd(),
        'apps/desktop/build/extraResources/configs/dimension-policies.json'
      ),
      path.resolve(process.cwd(), 'build/extraResources/configs/dimension-policies.json'),
      path.resolve(__dirname, '../../../../build/extraResources/configs/dimension-policies.json'),
      path.resolve(
        __dirname,
        '../../../../../apps/desktop/build/extraResources/configs/dimension-policies.json'
      )
    ]
    for (const p of candidates) {
      if (fs.existsSync(p)) return p
    }
    return null
  }

  /**
   * 从权威数据源构建受控维度列表（PRD-0059 核心架构重构）
   *
   * 【已裁定目标态（PRD-0059 v1.1 §1）】主源 = **本地 AOT 受控事实源**，不经 Omni HTTP 拉取：
   *   · 桌面主进程严禁直接解密/挂载 `semantic.pack`（AGENTS.md 硬性契约）；
   *   · Omni 侧亦未提供 `/api/v1/taxonomy/dimensions` 端点（全仓 0 命中，仅 `taxonomy/aliases`）；
   *   · 故读取侧以随包分发的 `builtin-tag-identity.json`（+ OMW 根维度常量）为权威源，
   *     展示名经 `tag_aliases` 分表按 locale 还原 —— 即原设计中的「三级降级第 3 级」，
   *     经裁定**升格为确定性主路径**（随包分发、无网络依赖、单测可复现）。
   *
   * 1. 主源：内置受控事实源 (builtin-tag-identity.json + OMW 受控根维度)，以稳定 code 为唯一主键
   * 2. 展示名：优先从当前语言 tag_aliases 单表还原，回退别名表与 en/slug
   * 3. 增量策略：从 system_config.DIMENSION_POLICIES 或 dimension-policies.json 合并门限与 flag
   * （原第 4 段「用户维度 source='dimension'」已删除 —— 该功能不存在，见函数尾部说明）
   */
  loadDimensionsFromAuthority(language: string, db?: Database.Database): Array<any> {
    const dimensions: Array<any> = []
    const dimCodeSet = new Set<string>()

    // 1. 尝试从单表 tag_aliases 加载当前语言规范展示名 (tag_code -> lemma WHERE is_canonical = 1)
    const aliasMap = new Map<string, string>()
    if (db) {
      const safeLocale = normalizeSupportedLocale(language)
      try {
        const rows = db
          .prepare(
            `SELECT tag_code, lemma FROM tag_aliases
             WHERE locale = ? AND is_canonical = 1`
          )
          .all(safeLocale) as Array<{ tag_code: string; lemma: string }>
        for (const r of rows) {
          aliasMap.set(r.tag_code, r.lemma)
        }
      } catch (err) {
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 读取 tag_aliases(${safeLocale}) 规范名失败，降级本地别名:`,
          err
        )
      }
    }

    // 2. 加载 DIMENSION_POLICIES 增量策略 (门限、适用格式、上下文线索、flags)
    let policies: Record<string, any> = {}
    if (db) {
      try {
        const row = db
          .prepare(`SELECT value FROM system_config WHERE key = 'DIMENSION_POLICIES' LIMIT 1`)
          .get() as { value: string } | undefined
        if (row?.value) {
          policies = JSON.parse(row.value)
        }
      } catch (policyErr) {
        logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 读取 DIMENSION_POLICIES 失败:', policyErr)
      }
    }
    if (Object.keys(policies).length === 0) {
      const presetPolicyPath = this.resolvePresetPolicyPath()
      if (presetPolicyPath && fs.existsSync(presetPolicyPath)) {
        try {
          policies = JSON.parse(fs.readFileSync(presetPolicyPath, 'utf-8'))
        } catch (error) {
          logger.warn(
            LogCategory.CONFIG,
            'ConfigDbManager: 解析预置 DIMENSION_POLICIES 失败:',
            error
          )
        }
      }
    }

    // 辅助策略查找：优先按 code，其次按 id 查找策略项
    const getPolicy = (code: string, id?: number) => {
      if (policies[code]) return policies[code]
      if (id !== undefined) {
        for (const p of Object.values(policies)) {
          if (p && typeof p === 'object' && p.id === id) return p
        }
      }
      return undefined
    }

    // 3. 加载预置权威事实源 builtin-tag-identity.json
    const identityPath = this.resolveBuiltinIdentityPath()
    let identityData: any = null
    if (identityPath && fs.existsSync(identityPath)) {
      try {
        identityData = JSON.parse(fs.readFileSync(identityPath, 'utf-8'))
      } catch (err) {
        logger.warn(LogCategory.CONFIG, `ConfigDbManager: 读取 builtin-tag-identity 失败:`, err)
      }
    }

    if (identityData && Array.isArray(identityData.dimensions)) {
      // 3.1 聚合子标签词表：按 dimId 或 parentCodes 聚合成 tags 数组
      const dimTagsMap = new Map<number, string[]>()
      const codeTagsMap = new Map<string, string[]>()
      if (Array.isArray(identityData.tags)) {
        for (const t of identityData.tags) {
          const isZh = language.toLowerCase().startsWith('zh')
          const canonical = isZh ? getCanonicalConceptName(t.code) : undefined
          const identityAlias = t.aliases?.[language] || t.aliases?.['zh-CN'] || t.en
          const dbAlias = aliasMap.get(t.code)
          // 若 dbAlias 为单字且 identityAlias 存在且长度大于 1（例如 '内' vs '内部', '共' vs '公开'），严禁被单字污染覆盖
          const safeDbAlias =
            dbAlias && isZh && dbAlias.length === 1 && identityAlias && identityAlias.length > 1
              ? undefined
              : dbAlias
          const tagDisplay = canonical || safeDbAlias || identityAlias || t.code
          if (t.dimId !== undefined) {
            const list = dimTagsMap.get(t.dimId) || []
            list.push(tagDisplay)
            dimTagsMap.set(t.dimId, list)
          }
          if (Array.isArray(t.parentCodes)) {
            for (const p of t.parentCodes) {
              const list = codeTagsMap.get(p) || []
              list.push(tagDisplay)
              codeTagsMap.set(p, list)
            }
          }
        }
      }

      // 3.2 遍历构建受控维度
      for (const d of identityData.dimensions) {
        const code = d.code
        if (!code || dimCodeSet.has(code)) continue
        dimCodeSet.add(code)

        const policy = getPolicy(code, d.dimId)
        const dimName =
          aliasMap.get(code) || d.aliases?.[language] || d.aliases?.['zh-CN'] || d.en || code

        const aft = policy?.applicableFileTypes || policy?.applicable_file_types || ['*']
        const ch = policy?.contextHints || policy?.context_hints || []
        const threshold = policy?.threshold !== undefined ? policy.threshold : 0.6
        const parentCodes = Array.isArray(d.parentCodes) ? [...d.parentCodes] : []
        const depth = d.depth !== undefined ? d.depth : parentCodes.length > 0 ? 2 : 1
        const codeTags = codeTagsMap.get(code) || []
        const dimTags = d.dimId !== undefined ? dimTagsMap.get(d.dimId) || [] : []
        const childTags = Array.from(new Set([...codeTags, ...dimTags]))

        const isExtensionDim =
          policy?.metadata?.flag?.isExtensionDimension !== undefined
            ? Boolean(policy.metadata.flag.isExtensionDimension)
            : Boolean(code.endsWith('_extensions') || code.endsWith('.extensions'))

        const metaObj: any = {
          flag: {
            isPanDimension: Boolean(policy?.metadata?.flag?.isPanDimension),
            isRequiresAI: Boolean(policy?.metadata?.flag?.isRequiresAI),
            isMultiSelect: Boolean(policy?.metadata?.flag?.isMultiSelect),
            isExtensionDimension: isExtensionDim
          }
        }

        dimensions.push({
          id: policy?.id ?? d.dimId,
          code,
          name: dimName,
          level: depth,
          depth,
          tags: childTags,
          description: '', // PRD-0059 AC-4: 维度元数据描述退役
          applicableFileTypes: aft,
          applicable_file_types: aft,
          contextHints: ch,
          context_hints: ch,
          triggerConditions: d.triggerConditions || [],
          parentCodes,
          threshold,
          metadata: metaObj
        })
      }
    }

    // 4. 补充受控 OMW 根维度（若尚未包含）以补齐权威全集 96 个受控维度
    for (const omw of ConfigDbManager.OMW_CONTROLLED_DIMENSIONS) {
      if (dimCodeSet.has(omw.code)) continue
      dimCodeSet.add(omw.code)
      const policy = getPolicy(omw.code, omw.id)
      const dimName = aliasMap.get(omw.code) || (language.startsWith('zh') ? omw.zh : omw.en)
      const aft = policy?.applicableFileTypes || policy?.applicable_file_types || ['*']
      const ch = policy?.contextHints || policy?.context_hints || []
      const threshold = policy?.threshold !== undefined ? policy.threshold : 0.6
      const metaObj: any = {
        flag: {
          isPanDimension: Boolean(policy?.metadata?.flag?.isPanDimension),
          isRequiresAI: Boolean(policy?.metadata?.flag?.isRequiresAI),
          isMultiSelect: Boolean(policy?.metadata?.flag?.isMultiSelect),
          isExtensionDimension: Boolean(policy?.metadata?.flag?.isExtensionDimension)
        }
      }

      dimensions.push({
        id: policy?.id ?? omw.id,
        code: omw.code,
        name: dimName,
        level: 1,
        depth: 1,
        tags: [],
        description: '',
        applicableFileTypes: aft,
        applicable_file_types: aft,
        contextHints: ch,
        context_hints: ch,
        triggerConditions: [],
        parentCodes: omw.parentCodes,
        threshold,
        metadata: metaObj
      })
    }

    // 【已删除】原「5. 补充数据库中动态创建的用户维度（source='dimension'）」整段。
    // 依据：PRD-0060 v2.2（'dimension' 移出 file_tags.source CHECK）与 PRD-0060 v2.3。
    // 经全仓取证，「用户自定义维度」功能**在代码中不存在** ——
    //   · 无创建入口：database-adapter.ts 的 dimensions.create 全仓零调用方；
    //   · 无写入者：全仓 6 个 INSERT INTO file_tags 点，source 仅取 'builtin'/'expanded'/'user'；
    //   · 无读取者：`file_tags.source` 已收紧为 ('expanded','user')。
    // 该段恒返回空集，属纯死代码，故整段删除。loadDimensionsFromAuthority 收敛为三段式：
    //   ① 内置受控事实源 builtin-tag-identity.json  ② 受控 OMW 根维度常量  ③ DIMENSION_POLICIES 策略覆盖

    return dimensions
  }

  /**
   * 启动期异步预载维度数据源并缓存 (PRD-0059)
   */
  async preloadFileDimensions(language: string): Promise<void> {
    try {
      const db = databaseService.db
      const dims = this.loadDimensionsFromAuthority(language, db || undefined)
      this.fileDimensionsCache = dims
      logger.debug(
        LogCategory.CONFIG,
        `ConfigDbManager: 维度数据源预载完成，共 ${dims.length} 个维度 (语言: ${language})`
      )
    } catch (err) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 预载维度数据源异常:', err)
    }
  }

  /**
   * 获取维度数据 (PRD-0059 权威维度数据源重构)
   * 1. 优先微秒级返回已预载并物化的内存缓存 fileDimensionsCache
   * 2. 若未缓存 (离线/单测)，执行三级降级状态机从权威事实源同步组装并回填缓存
   */
  getFileDimensions(): Array<any> {
    if (this.fileDimensionsCache.length > 0) {
      return this.fileDimensionsCache
    }

    try {
      const language = this.currentLanguage || 'zh-CN'
      const db = databaseService.db
      const dims = this.loadDimensionsFromAuthority(language, db || undefined)
      this.fileDimensionsCache = dims
      return this.fileDimensionsCache
    } catch (err) {
      logger.error(LogCategory.CONFIG, 'ConfigDbManager: 获取维度数据失败:', err)
      return []
    }
  }

  getFileConstant<T = any>(key: string): T | undefined {
    return this.fileConstantsMap.get(key) as T
  }

  /**
   * 维度名黑名单（R-G2-07 按名拒绝的数据源）
   *
   * 从权威维度集 getFileDimensions() 收集全部维度展示名（当前语言），
   * 供标签准入闸 isTagAdmissible 的 dimensionNames 入参消费：AI 误将维度名
   * 本身作为内容标签时按名拒绝（如「作者」同时是 OMW 受控根维度 hownet.*[作者]）。
   *
   * - 单一事实源：直接派生自 getFileDimensions()，不另建维度名副本；
   * - 随语言变化：维度名走 tag_aliases 还原，语言切换后 invalidateDimensionCache()
   *   会清空 fileDimensionsCache，本方法下次调用即按新语言重建；
   * - 过滤空串与占位 code 名，避免把兜底值误当维度名。
   */
  getDimensionNameBlacklist(): Set<string> {
    const set = new Set<string>()
    try {
      for (const dim of this.getFileDimensions()) {
        const name = typeof dim?.name === 'string' ? dim.name.trim() : ''
        // 占位名 = code 本身（维度别名缺失时的兜底），不属于用户可读维度名，排除
        if (name && name !== dim?.code) {
          set.add(name)
        }
      }
    } catch (err) {
      // 降级不静默：黑名单构建失败时上报，闸门退化为仅按受控根 code 拦截（仍安全）
      logger.warn(
        LogCategory.CONFIG,
        'ConfigDbManager: 构建维度名黑名单失败，闸门退化为仅受控根 code 拦截:',
        err
      )
    }
    return set
  }

  getAllFileConstants(): Record<string, any> {
    return Object.fromEntries(this.fileConstantsMap)
  }

  private getExtraResourcesDir(subdir: string): string {
    return ResourceLocator.resolveResourcePath(subdir)
  }

  private getConfigFilePath(filename: string): string {
    return ResourceLocator.resolveConfig(filename)
  }

  /**
   * 异步从云端同步配置（启动时仅同步一次，非阻塞）
   * 【云端 SSOT 下行，非客户端配置变更写库】调用方 = 云端权威返回（cloud → local 单向），
   * 客户端不本地写库再"要求云端迎合"；本方法严格遵从"先云端 RPC 成功、后采纳返回更新本地缓存"原则。
   */
  async syncFromCloud(options?: { forceFull?: boolean }): Promise<void> {
    // 集成测试环境下禁止远程配置同步，避免干扰测试结果
    if (isTestEnvironment()) {
      logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 检测到测试环境，跳过同步')
      return
    }

    // 企业版禁止远程配置同步（通过 can_offline 门控判断）
    try {
      const tierData = userTierService.getCachedData()
      if (tierData?.computed_limits?.can_offline === true) {
        logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 检测到企业版离线授权，跳过云端配置同步')
        return
      }
    } catch {
      // userTierService 尚未就绪，继续执行同步
    }

    const machineId = SystemIdentityService.getInstance().getMachineId()
    const signature = SystemIdentityService.getInstance().getSignature()

    if (!machineId || !signature) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 机器身份未就绪，跳过云端配置同步')
      return
    }

    const supabase = createSupabaseClient(
      WORKSPACE_CONSTANTS.SUPABASE_URL,
      WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
      machineId,
      signature,
      this.currentLanguage
    )

    const db = databaseService.db
    if (!db) return

    // V4 创世架构：云端统一收口为 app_configs(namespace, key, locale, value, config_version, is_deleted)
    // 本地 SQLite 严格保留 app_config / system_config / file_constants 三表与 D1-D4 离线首启种子不变
    const sharedSchema = getSharedSchemaName()
    const syncVersionKey = `_CLOUD_APP_CONFIGS_SYNC_VERSION_${this.currentLanguage}`

    let lastSyncVersion = 0
    if (!options?.forceFull) {
      try {
        const verRow = db
          .prepare('SELECT value FROM system_config WHERE key = ?')
          .get(syncVersionKey) as { value: string } | undefined
        if (verRow?.value !== undefined) {
          const parsed = Number(JSON.parse(verRow.value))
          if (Number.isFinite(parsed) && parsed > 0) lastSyncVersion = parsed
        }
      } catch {
        lastSyncVersion = 0
      }
    }

    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: 开始按 locale=${this.currentLanguage} + config_version>${lastSyncVersion} 增量拉取云端 app_configs...`
    )

    // ── Schema 再生对账（防增量水位线永久失效）─────────────────────────────
    // full_reset 等脚本执行 DROP SCHEMA CASCADE 后会连带删除序列
    // seq_app_configs_revision，重建后 config_version 从 1 重新递增。
    // 若客户端 SQLite 持久化了高于重建后 max(version) 的旧水位，
    // 下方 .gt('config_version', lastSyncVersion) 会永久过滤掉重建后的全部行，
    // 表现为「云端明明有 TIER_CONSTANTS / OPERATION_PRICES，客户端却读到 undefined」。
    // 这里做一次轻量对账：云端 max(config_version) 低于本地水位 ⇒ 判定 schema 已再生，
    // 重置水位为 0 强制本轮全量重拉（幂等，INSERT OR REPLACE 不会重复写入副作用）。
    try {
      const probe = await supabase
        .schema(sharedSchema)
        .from('app_configs')
        .select('config_version')
        .order('config_version', { ascending: false })
        .limit(1)
      if (!probe.error && Array.isArray(probe.data) && probe.data.length > 0) {
        const cloudMaxVersion = Number(probe.data[0]?.config_version)
        if (
          Number.isFinite(cloudMaxVersion) &&
          cloudMaxVersion > 0 &&
          lastSyncVersion > cloudMaxVersion
        ) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigDbManager] 检测到云端 schema 已再生（云端 max(config_version)=${cloudMaxVersion} < ` +
              `本地水位=${lastSyncVersion}），重置增量水位为 0 强制全量重拉，避免配置永久丢失`
          )
          lastSyncVersion = 0
        }
      } else if (!probe.error && Array.isArray(probe.data) && probe.data.length === 0) {
        // 云端 app_configs 完全为空：首次建库或全量重置后尚未同步。
        // 保留 lastSyncVersion 原值——空表本身无可拉取内容，等脚本回灌后再拉。
        logger.debug(
          LogCategory.CONFIG,
          'ConfigDbManager: 云端 app_configs 为空（首次建库或重置后未回灌）'
        )
      }
    } catch (probeErr) {
      // 对账探针失败不阻断主流程：保留原水位，由主查询兜底
      const probeErrMsg =
        probeErr instanceof Error ? probeErr.message : String(probeErr ?? 'unknown')
      logger.debug(
        LogCategory.CONFIG,
        'ConfigDbManager: schema 再生对账探针失败（非致命）:',
        probeErrMsg
      )
    }

    const maxRetries = 3
    let lastError: any = null

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        let query = supabase
          .schema(sharedSchema)
          .from('app_configs')
          .select('namespace, key, locale, value, config_version, is_deleted')
          .in('namespace', ['app', 'system', 'file_constants'])
          .in('locale', ['*', this.currentLanguage])
          .order('config_version', { ascending: true })

        if (lastSyncVersion > 0) {
          query = query.gt('config_version', lastSyncVersion)
        }

        const { data: rows, error: fetchError } = await query
        if (fetchError) {
          throw new Error(fetchError.message || '拉取云端 app_configs 失败')
        }

        const deltaRows = (rows || []) as Array<{
          namespace: string
          key: string
          locale: string
          value: any
          config_version: number
          is_deleted: boolean
        }>

        if (deltaRows.length === 0) {
          logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 云端 app_configs 无增量变更')
          return
        }

        // 同一 (namespace, key) 语言特化行优先于 '*' 通配行
        const sortedRows = [...deltaRows].sort((a, b) => {
          const prioA = a.locale === '*' ? 0 : 1
          const prioB = b.locale === '*' ? 0 : 1
          if (prioA !== prioB) return prioA - prioB
          return Number(a.config_version || 0) - Number(b.config_version || 0)
        })

        let maxVersion = lastSyncVersion
        for (const r of deltaRows) {
          const v = Number(r.config_version || 0)
          if (Number.isFinite(v) && v > maxVersion) maxVersion = v
        }

        // 在单个本地事务中按 namespace 分发落地并传播 is_deleted 软删墓碑 + 持久化最新水位
        db.transaction(() => {
          const now = new Date().toISOString()
          const appInsert = db.prepare(
            `INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)`
          )
          const appDelete = db.prepare(`DELETE FROM app_config WHERE key = ?`)
          const systemInsert = db.prepare(
            `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
          )
          const systemDelete = db.prepare(`DELETE FROM system_config WHERE key = ?`)
          const constantsInsert = db.prepare(
            `INSERT OR REPLACE INTO file_constants (key, value, updated_at) VALUES (?, ?, ?)`
          )
          const constantsDelete = db.prepare(`DELETE FROM file_constants WHERE key = ?`)

          for (const row of sortedRows) {
            if (!row.key) continue
            const normalizedKey = row.key.toUpperCase()
            if (row.namespace === 'app') {
              if (row.is_deleted) {
                appDelete.run(normalizedKey)
              } else {
                appInsert.run(normalizedKey, JSON.stringify(row.value), now)
              }
            } else if (row.namespace === 'system') {
              if (row.is_deleted) {
                systemDelete.run(normalizedKey)
              } else {
                let finalValue = row.value
                if (
                  normalizedKey === 'NEXT_VERSION' &&
                  finalValue &&
                  typeof finalValue === 'object'
                ) {
                  finalValue = { ...finalValue, language: this.currentLanguage }
                }
                systemInsert.run(normalizedKey, JSON.stringify(finalValue), now)
              }
            } else if (row.namespace === 'file_constants') {
              if (row.is_deleted) {
                constantsDelete.run(normalizedKey)
              } else {
                constantsInsert.run(normalizedKey, JSON.stringify(row.value), now)
              }
            }
          }

          if (maxVersion > lastSyncVersion) {
            systemInsert.run(syncVersionKey, JSON.stringify(maxVersion), now)
          }
        })()

        // 重新加载至内存并广播
        this.loadAllConfigsFromDb(db)
        logger.info(
          LogCategory.CONFIG,
          `ConfigDbManager: 云端 app_configs 增量同步成功 (${deltaRows.length} 条, version=${maxVersion})`
        )
        this.broadcastConfigUpdate()

        // 触发 Omni 维度执行策略热重载 (DEC-04)
        void omniClient.reloadDimensionPolicies().catch(err => {
          logger.debug(
            LogCategory.CONFIG,
            'ConfigDbManager: 触发 Omni 策略热重载失败(非致命):',
            err
          )
        })
        return
      } catch (error: any) {
        lastError = error
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 云端同步失败 (尝试 ${attempt}/${maxRetries}): ${error.message}`
        )
        if (attempt < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
        }
      }
    }

    logger.error(LogCategory.CONFIG, 'ConfigDbManager: 云端同步最终失败:', lastError)
  }

  /**
   * 泛型获取方法
   */
  getAppValue<T = any>(key: string): T | undefined {
    const cached = this.appConfigMap.get(key.toUpperCase()) as T
    if (cached !== undefined) return cached
    // 如果内存缓存未命中，尝试直接从数据库读取（兼容 appConfigMap 尚未加载的场景）
    try {
      const db = databaseService.db
      if (db) {
        const row = db
          .prepare('SELECT value FROM app_config WHERE key = ?')
          .get(key.toUpperCase()) as { value: string } | undefined
        if (row) {
          const parsed = JSON.parse(row.value) as T
          this.appConfigMap.set(key.toUpperCase(), parsed)
          return parsed
        }
      }
    } catch (error) {
      logger.warn(LogCategory.CONFIG, `ConfigDbManager: 读取 app_config(${key}) 失败:`, error)
    }
    return undefined
  }

  getSystemValue<T = any>(key: string): T | undefined {
    return this.systemConfigMap.get(key.toUpperCase()) as T
  }

  getAllAppConfig(): Record<string, any> {
    return Object.fromEntries(this.appConfigMap)
  }

  getAllSystemConfig(): Record<string, any> {
    return Object.fromEntries(this.systemConfigMap)
  }

  getAllConfigsCombined(): Record<string, any> {
    return {
      ...this.getAllAppConfig(),
      ...this.getAllSystemConfig()
    }
  }

  getTierConstants(): any {
    return this.getAppValue('TIER_CONSTANTS')
  }

  getOperationPrices(): any {
    return this.getAppValue('OPERATION_PRICES')
  }

  getPaymentInfo(): any {
    return this.getAppValue('PAYMENT_INFO')
  }

  private broadcastConfigUpdate(): void {
    const allWindows = BrowserWindow.getAllWindows()
    const fullConfig = this.getAllConfigsCombined()
    allWindows.forEach(win => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('configDb:change', fullConfig)
      }
    })

    // 同时通过常规 config:change 通道广播，确保 useConfigStore 缓存刷新
    try {
      const { ConfigOrchestrator } = require('../../config/config-orchestrator')
      const { filterBroadcastConfigPayload } = require('../../main/power-hub')
      const flattened = filterBroadcastConfigPayload(
        ConfigOrchestrator.getInstance().getFlattenedConfig()
      )
      allWindows.forEach(win => {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          win.webContents.send('config:change', flattened)
        }
      })
    } catch (error) {
      // ConfigOrchestrator 未就绪时记录告警，避免静默吞错
      logger.warn(
        LogCategory.CONFIG,
        'ConfigDbManager: 广播 config:change 失败（ConfigOrchestrator 可能未就绪）:',
        error
      )
    }
  }
}
