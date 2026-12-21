import { BrowserWindow } from 'electron'
import {
  LogCategory,
  logger,
  normalizeLocaleTag,
  ResourceLocator,
  updateRuntimeFileConstants
} from '@firefly/shared'
import type Database from 'better-sqlite3'
import { databaseService } from '../database/database-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { LocalWorkflowDao, LocalWorkflowRecord } from '../database/dao/modular-resource-dao'
import type {
  ConfigDbCloudSyncHost,
  ConfigDbDimensionsAndWorkflowsHost,
  ConfigDbTaxonomyHost,
  HydrationDeltaResult,
  TaxonomyAliasHydrateOptions,
  TaxonomySeedAttemptOutcome
} from './config-db-host'
import { controlledCodeHydrationMicrobatch } from './hydration-microbatch'
import {
  seedTagAliasesLangTable as seedTagAliasesLangTableImpl,
  triggerEmptyTableSelfHeal as triggerEmptyTableSelfHealImpl,
  seedTagAliasesWithBoundedRetry as seedTagAliasesWithBoundedRetryImpl,
  onOmniAliasHydrationReady as onOmniAliasHydrationReadyImpl,
  hydrateActiveControlledCodes as hydrateActiveControlledCodesImpl,
  requestActiveControlledCodesHydration as requestActiveControlledCodesHydrationImpl,
  ensureActiveControlledCodesHydrated as ensureActiveControlledCodesHydratedImpl,
  ensureCodesHydrated as ensureCodesHydratedImpl,
  handleSemanticPackVersionChange as handleSemanticPackVersionChangeImpl
} from './config-db-taxonomy-seeder'
import {
  loadInitialSystemConfigToDb as loadInitialSystemConfigToDbImpl,
  loadInitialFileConstantsToDb as loadInitialFileConstantsToDbImpl,
  loadInitialLocalWorkflowsToDb as loadInitialLocalWorkflowsToDbImpl,
  ensureUniversalGeneralWorkflowInDb as ensureUniversalGeneralWorkflowInDbImpl,
  createUniversalGeneralWorkflow as createUniversalGeneralWorkflowImpl,
  getLocalWorkflows as getLocalWorkflowsImpl,
  loadDimensionsFromAuthority as loadDimensionsFromAuthorityImpl,
  preloadFileDimensions as preloadFileDimensionsImpl,
  getFileDimensions as getFileDimensionsImpl,
  getDimensionNameBlacklist as getDimensionNameBlacklistImpl
} from './config-db-dimensions-and-workflows'
import { syncFromCloud as syncFromCloudImpl } from './config-db-cloud-sync'
import { shouldSkipConfigBroadcast, filterBroadcastConfigPayload } from '../../main/power-hub'

export const CONFIG_BROADCAST_DEBOUNCE_MS = 50
export const CONFIG_BROADCAST_MAX_WAIT_MS = 250

export type { HydrationDeltaResult, TaxonomyAliasHydrateOptions }

// ADR-0038 / Issue #682 与主设计 §7/§8（Fix-03）：
// 原 builtin identity / fileDimension 灌库链路（buildBuiltinTagIdentity / buildBuiltinImportPlan
// / tag_aliases 单表 / file_tags source='builtin' 行）已随单体 tag_aliases 表一并废弃删除，
// 受控别名初值统一走下方 seedTagAliasesLangTable 的分表补录。

export class ConfigDbManager {
  private static instance: ConfigDbManager | null = null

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
  private configBroadcastDebounceTimer: NodeJS.Timeout | null = null
  private configBroadcastMaxWaitTimer: NodeJS.Timeout | null = null
  private lastBroadcastFullConfig: Record<string, unknown> | undefined = undefined
  /** 受控码补译闸门：仅在 Omni 就绪事件之后放行，启动瞬间不再打必然失败的批次请求 */
  private aliasHydrationGateOpen = false
  /** 闸门未开/补译失败时挂起的语种，待下一次 Omni 就绪事件一次性冲刷 */
  private pendingAliasHydrationLocales = new Set<string>()
  /** 各语种挂起补译的连续失败重试计数（超过 3 次移出 pendingLocales 并记 warn） */
  private pendingAliasHydrationRetryCounts = new Map<string, number>()
  /** 按语种的补译单飞表，杜绝 onInstanceChanged 与 pull 双通路并发重复回源 */
  private inFlightAliasHydration = new Map<string, Promise<boolean>>()
  /** 活跃受控码补译在途期间收到新触发时的原子 trailing dirty 标志 */
  private activeHydrationDirty = false
  /** 读修复专用熔断截止时间戳（ms），与写侧预解析熔断彻底隔离 */
  private readRepairUnavailableUntil = 0
  /** 上次完成中文拼音对账时的 zhAliasEpoch */
  private lastPinyinAliasEpoch = 0
  /** 上次完成中文拼音对账时的 zh-* 语种 */
  private lastPinyinZhLocale: string | null = null
  /** 上次观测到的 semantic.pack 版本号（变更时清空正负缓存与 unresolvableCodes） */
  private lastSemanticPackVersion: string | null = null

  private readonly taxonomyHost: ConfigDbTaxonomyHost
  private readonly dimensionsHost: ConfigDbDimensionsAndWorkflowsHost
  private readonly cloudSyncHost: ConfigDbCloudSyncHost

  private constructor() {
    this.taxonomyHost = {
      getCurrentLanguage: () => this.currentLanguage,
      getTaxonomySeedEpoch: () => this.taxonomySeedEpoch,
      getInFlightSeedPromises: () => this.inFlightSeedPromises,
      getUnresolvableCodeCache: () => this.unresolvableCodeCache,
      setTaxonomyRetryTimer: timer => {
        this.taxonomyRetryTimer = timer
      },
      clearTaxonomyRetryTimer: () => this.clearTaxonomyRetryTimer(),
      isAliasHydrationGateOpen: () => this.aliasHydrationGateOpen,
      setAliasHydrationGateOpen: open => {
        this.aliasHydrationGateOpen = open
      },
      getPendingAliasHydrationLocales: () => this.pendingAliasHydrationLocales,
      getPendingAliasHydrationRetryCounts: () => this.pendingAliasHydrationRetryCounts,
      getInFlightAliasHydration: () => this.inFlightAliasHydration,
      getActiveHydrationDirtyFlag: () => this.activeHydrationDirty,
      setActiveHydrationDirtyFlag: dirty => {
        this.activeHydrationDirty = dirty
      },
      getReadRepairUnavailableUntil: () => this.readRepairUnavailableUntil,
      setReadRepairUnavailableUntil: untilMs => {
        this.readRepairUnavailableUntil = untilMs
      },
      getLastPinyinAliasEpoch: () => this.lastPinyinAliasEpoch,
      setLastPinyinAliasEpoch: epoch => {
        this.lastPinyinAliasEpoch = epoch
      },
      getLastPinyinZhLocale: () => this.lastPinyinZhLocale,
      setLastPinyinZhLocale: locale => {
        this.lastPinyinZhLocale = locale
      },
      getLastSemanticPackVersion: () => this.lastSemanticPackVersion,
      setLastSemanticPackVersion: version => {
        this.lastSemanticPackVersion = version
      }
    }

    // 绑定 50ms 前沿按语种分桶微批聚合器的主进程冲刷处理器
    controlledCodeHydrationMicrobatch.setFlushHandler(async (codes, locale) => {
      const db = databaseService.db
      if (!db || codes.length === 0) return
      await this.ensureCodesHydrated(db, codes, locale, {
        timeoutMs: 2500,
        retries: 0,
        bypassEnsureRunning: true
      })
    })

    this.dimensionsHost = {
      getCurrentLanguage: () => this.currentLanguage,
      getFileDimensionsCache: () => this.fileDimensionsCache,
      setFileDimensionsCache: dims => {
        this.fileDimensionsCache = dims
      },
      getLocalWorkflowsCache: () => this.localWorkflows,
      setLocalWorkflowsCache: workflows => {
        this.localWorkflows = workflows
      },
      getConfigFilePath: filename => this.getConfigFilePath(filename),
      ensureUniversalGeneralWorkflowInDb: db => this.ensureUniversalGeneralWorkflowInDb(db),
      loadDimensionsFromAuthority: (language, db) => this.loadDimensionsFromAuthority(language, db),
      getFileDimensions: () => this.getFileDimensions()
    }

    this.cloudSyncHost = {
      getCurrentLanguage: () => this.currentLanguage,
      loadAllConfigsFromDb: db => this.loadAllConfigsFromDb(db),
      broadcastConfigUpdate: () => this.broadcastConfigUpdate()
    }
  }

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
   * 分表初值灌表（主设计 §2/§7）
   */
  async seedTagAliasesLangTable(
    db: Database.Database,
    language: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<void> {
    await seedTagAliasesLangTableImpl(this.taxonomyHost, db, language, options)
  }

  /**
   * 仅当当前语言在 tag_aliases 中尚无记录时触发有界补灌（供 initialization.ts 推/拉双出口调用）
   */
  async triggerEmptyTableSelfHeal(): Promise<void> {
    await triggerEmptyTableSelfHealImpl(this.taxonomyHost)
  }

  /**
   * 执行一次初值灌表；若请求返回 null 且未遇到 503 MODULE_NOT_INSTALLED，则启用有界后台退避重试（≤ 3 次：1s/4s/16s）
   */
  async seedTagAliasesWithBoundedRetry(db: Database.Database, language: string): Promise<void> {
    await seedTagAliasesWithBoundedRetryImpl(this.taxonomyHost, db, language)
  }

  /**
   * Omni 就绪（首次启动 / 崩溃重启 / 实例接管）后放行受控码补译，并冲刷启动期挂起的语种。
   */
  async onOmniAliasHydrationReady(): Promise<void> {
    await onOmniAliasHydrationReadyImpl(this.taxonomyHost)
  }

  /** 登记待补译语种（供写侧熔断/降级钩子调用，仅登记 locale 不存单码） */
  markLocalePendingHydration(locale?: string): void {
    const normalized = normalizeLocaleTag(locale || this.currentLanguage)
    if (normalized && normalized !== 'und') {
      this.pendingAliasHydrationLocales.add(normalized)
    }
  }

  /** 检查受控码在指定语种下是否已命中 unresolvableCodes 负缓存 */
  isCodeUnresolvable(code: string, locale?: string): boolean {
    const normalized = normalizeLocaleTag(locale || this.currentLanguage)
    const set = this.unresolvableCodeCache.get(normalized)
    return set ? set.has(code) : false
  }

  /** 检查读修复专用熔断器是否处于打开态（不影响写侧预解析） */
  isReadRepairBreakerOpen(nowMs: number = Date.now()): boolean {
    return nowMs < this.readRepairUnavailableUntil
  }

  /** semantic.pack 版本变更时清空正负缓存与 unresolvableCodes */
  onSemanticPackVersionChanged(version: string | null | undefined): boolean {
    return handleSemanticPackVersionChangeImpl(this.taxonomyHost, version)
  }

  /**
   * 补译当前已挂载但本语言缺规范名的受控码（支持在途期间 trailing dirty 续跑）。
   */
  async hydrateActiveControlledCodes(language?: string): Promise<boolean> {
    return hydrateActiveControlledCodesImpl(this.taxonomyHost, language)
  }

  /**
   * 触发活跃受控码补译（在途期间标记 dirty，待当前轮完成后自动按最新语种再跑一轮）。
   */
  requestActiveControlledCodesHydration(language?: string): void {
    requestActiveControlledCodesHydrationImpl(this.taxonomyHost, language ?? this.currentLanguage)
  }

  /**
   * Issue 02 Step 5：切语言后 < 1ms 精准补译活跃受控码。
   */
  async ensureActiveControlledCodesHydrated(
    db: Database.Database,
    safeLocale: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<boolean> {
    return ensureActiveControlledCodesHydratedImpl(this.taxonomyHost, db, safeLocale, options)
  }

  /**
   * 按显式 code 列表补齐当前语言规范名（云端缓存下行回灌 Step 5 / 微批冲刷同源入口）。
   */
  async ensureCodesHydrated(
    db: Database.Database,
    codes: Array<string | undefined | null>,
    locale: string,
    options?: TaxonomyAliasHydrateOptions
  ): Promise<HydrationDeltaResult> {
    return ensureCodesHydratedImpl(this.taxonomyHost, db, codes, locale, options)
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

  private loadInitialSystemConfigToDb(
    db: Database.Database,
    language: string,
    forceLocalizedRefresh: boolean = false
  ): void {
    loadInitialSystemConfigToDbImpl(this.dimensionsHost, db, language, forceLocalizedRefresh)
  }

  private loadInitialFileConstantsToDb(db: Database.Database): void {
    loadInitialFileConstantsToDbImpl(this.dimensionsHost, db)
  }

  private loadInitialLocalWorkflowsToDb(db: Database.Database, language: string): void {
    loadInitialLocalWorkflowsToDbImpl(this.dimensionsHost, db, language)
  }

  /**
   * 确保官方通用文件工作流持久化落库到 local_workflows 表中，物理满足外键约束
   */
  ensureUniversalGeneralWorkflowInDb(db?: Database.Database): LocalWorkflowRecord {
    return ensureUniversalGeneralWorkflowInDbImpl(db)
  }

  /**
   * 构造官方标准通用文件工作流 (不设包含规则白名单，全格式放行)
   */
  createUniversalGeneralWorkflow(): LocalWorkflowRecord {
    return createUniversalGeneralWorkflowImpl()
  }

  /**
   * 获取本地工作流列表（从数据中枢缓存获取，无缓存时回退 DB 查询）
   */
  getLocalWorkflows(filter?: { source?: string; category?: string }): LocalWorkflowRecord[] {
    return getLocalWorkflowsImpl(this.dimensionsHost, filter)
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
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 解析 app_config[${row.key}] JSON 失败，保留原始字符串:`,
          err
        )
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
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 解析 system_config[${row.key}] JSON 失败，保留原始字符串:`,
          err
        )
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
          logger.debug(
            LogCategory.CONFIG,
            `ConfigDbManager: 解析 file_constants[${row.key}] JSON 失败，保留原始字符串:`,
            err
          )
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
   * 从权威数据源构建受控维度列表（PRD-0059 核心架构重构）
   */
  loadDimensionsFromAuthority(language: string, db?: Database.Database): Array<any> {
    return loadDimensionsFromAuthorityImpl(this.dimensionsHost, language, db)
  }

  /**
   * 启动期异步预载维度数据源并缓存 (PRD-0059)
   */
  async preloadFileDimensions(language: string): Promise<void> {
    await preloadFileDimensionsImpl(this.dimensionsHost, language)
  }

  /**
   * 获取维度数据 (PRD-0059 权威维度数据源重构)
   */
  getFileDimensions(): Array<any> {
    return getFileDimensionsImpl(this.dimensionsHost)
  }

  getFileConstant<T = any>(key: string): T | undefined {
    return this.fileConstantsMap.get(key) as T
  }

  /**
   * 维度名黑名单（R-G2-07 按名拒绝的数据源）
   */
  getDimensionNameBlacklist(): Set<string> {
    return getDimensionNameBlacklistImpl(this.dimensionsHost)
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
   */
  async syncFromCloud(options?: { forceFull?: boolean }): Promise<void> {
    await syncFromCloudImpl(this.cloudSyncHost, options)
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

  /** 清理配置广播节流定时器与快照（供关停与单元测试重置） */
  clearPendingConfigBroadcast(): void {
    if (this.configBroadcastDebounceTimer) {
      clearTimeout(this.configBroadcastDebounceTimer)
      this.configBroadcastDebounceTimer = null
    }
    if (this.configBroadcastMaxWaitTimer) {
      clearTimeout(this.configBroadcastMaxWaitTimer)
      this.configBroadcastMaxWaitTimer = null
    }
  }

  /**
   * 节流广播配置更新：50ms 防抖 + maxWait = 250ms，
   * 复用 shouldSkipConfigBroadcast 过滤心跳与无实质变更，始终发射最新完整配置。
   */
  private broadcastConfigUpdate(): void {
    if (this.configBroadcastDebounceTimer) {
      clearTimeout(this.configBroadcastDebounceTimer)
    }
    this.configBroadcastDebounceTimer = setTimeout(() => {
      this.flushConfigBroadcast()
    }, CONFIG_BROADCAST_DEBOUNCE_MS)

    if (!this.configBroadcastMaxWaitTimer) {
      this.configBroadcastMaxWaitTimer = setTimeout(() => {
        this.flushConfigBroadcast()
      }, CONFIG_BROADCAST_MAX_WAIT_MS)
    }
  }

  private flushConfigBroadcast(): void {
    this.clearPendingConfigBroadcast()

    const fullConfig = this.getAllConfigsCombined()
    if (shouldSkipConfigBroadcast(fullConfig, this.lastBroadcastFullConfig)) {
      return
    }
    const previousBroadcast = this.lastBroadcastFullConfig
    try {
      this.lastBroadcastFullConfig = structuredClone(fullConfig)
    } catch {
      this.lastBroadcastFullConfig = { ...fullConfig }
    }

    const changedDbKeys: Record<string, unknown> = {}
    const candidateKeys = new Set<string>([
      ...Object.keys(fullConfig),
      ...(previousBroadcast ? Object.keys(previousBroadcast) : [])
    ])
    for (const key of candidateKeys) {
      const prevVal = previousBroadcast?.[key]
      const nextVal = fullConfig[key]
      let isSame = prevVal === nextVal
      if (!isSame && prevVal !== undefined && nextVal !== undefined) {
        try {
          isSame = JSON.stringify(prevVal) === JSON.stringify(nextVal)
        } catch {
          isSame = false
        }
      }
      if (!isSame) {
        changedDbKeys[key] = nextVal
      }
    }

    const allWindows = BrowserWindow.getAllWindows()
    allWindows.forEach(win => {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send('configDb:change', fullConfig)
      }
    })

    // 1. 桥接通知 ConfigOrchestrator 主进程订阅者（独立 try/catch，严禁订阅者异常阻断渲染进程 config:change 广播）
    try {
      const orchestrator = ConfigOrchestrator.getInstance()
      if (Object.keys(changedDbKeys).length > 0) {
        orchestrator.notifyDbManagedConfigChanges(changedDbKeys)
      }
    } catch (error) {
      logger.warn(
        LogCategory.CONFIG,
        'ConfigDbManager: 桥接通知 ConfigOrchestrator 主进程订阅者失败:',
        error
      )
    }

    // 2. 同时通过常规 config:change 通道广播，确保 useConfigStore 缓存刷新
    try {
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
