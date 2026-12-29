import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import { app as electronApp } from 'electron'
import { Conf } from 'electron-conf'
import { setDisplayLocaleReader } from '../runtime-services/database/database-service/display-locale-seam'
import { SILENT_INTERNAL_CONFIG_KEYS } from './silent-config-keys'
import {
  logger,
  LogCategory,
  ResourceLocator,
  defaultRendererConfig,
  CONFIG_METADATA,
  CONFIG_KEY_TO_RENDERER_FIELD_MAP,
  APP_CONFIG_KEYS,
  DB_MANAGED_KEYS
} from '@firefly/shared'
import type { AppConfig, TierConstants } from '@firefly/types'
import type {
  ConfigChangeHandler,
  ConfigChangeSource,
  ConfigKey,
  UnifiedAppConfig,
  UnifiedConfigUpdate
} from '@firefly/types/config-types'
import type { ConfigDbManager } from '../runtime-services/config/config-db-manager'
import { DEFAULT_BUILD_TIME_AI_ENGINE, getDefaultUnifiedConfig } from './config.default'
import { AIServiceConfigManager, llamaModelManager } from '@firefly/electron-llamaIndex-service'
import type { AIServiceConfig } from '@firefly/types/ai-config-types'

interface UpdateOptions {
  source?: ConfigChangeSource
  preventAutoReload?: boolean
}

/**
 * 云同步的整体替换配置项 —— 这些 key 的值应整体替换，不与默认值递归合并。
 * 例如 OPERATION_PRICES.purchase_firecores 是 Record<string, number>，
 * 云端新增/删除购买档位后，旧档位不应从默认值中"复活"。
 */

function deepMerge<T>(...sources: Array<Record<string, any> | undefined>): T {
  const result: Record<string, any> = {}

  for (const source of sources) {
    if (!source) continue
    Object.entries(source).forEach(([key, value]) => {
      if (DB_MANAGED_KEYS.has(key)) {
        if (value !== undefined) {
          result[key] = value
        }
      } else if (Array.isArray(value)) {
        result[key] = value.slice()
      } else if (value && typeof value === 'object') {
        result[key] = deepMerge(result[key] || {}, value)
      } else if (value !== undefined) {
        result[key] = value
      }
    })
  }

  return result as T
}

function getValueByPath(target: Record<string, any>, path: string): unknown {
  const segments = path.split('.')
  let current: any = target

  for (const segment of segments) {
    if (current == null) {
      return undefined
    }
    current = current[segment]
  }

  return current
}

function areValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true

  // null 和 undefined 视为相等
  if ((a === null || a === undefined) && (b === null || b === undefined)) {
    return true
  }

  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) < Number.EPSILON
  }

  // 处理数组和对象的深度对比（简单实现，适用于配置项）
  if (
    (Array.isArray(a) && Array.isArray(b)) ||
    (a && b && typeof a === 'object' && typeof b === 'object')
  ) {
    try {
      return JSON.stringify(a) === JSON.stringify(b)
    } catch (e) {
      return false
    }
  }

  return false
}

export class ConfigOrchestrator extends EventEmitter {
  private static instance: ConfigOrchestrator | null = null
  private static configDbManager: ConfigDbManager | null = null

  /** 注册 ConfigDbManager 实例，替代动态 require */
  static registerConfigDbManager(mgr: ConfigDbManager): void {
    ConfigOrchestrator.configDbManager = mgr
    if (ConfigOrchestrator.instance) {
      ConfigOrchestrator.instance.preDbCacheGeneration += 1
      ConfigOrchestrator.instance.preDbSystemConfigCache = null
      ConfigOrchestrator.instance.preDbSystemConfigCacheByLang.clear()
      ConfigOrchestrator.instance.inFlightPreDbLoads.clear()
    }
  }

  /** 获取已注册的 ConfigDbManager 实例（供关停清理挂起广播定时器） */
  static getConfigDbManager(): ConfigDbManager | null {
    return ConfigOrchestrator.configDbManager
  }

  private rendererStore: Conf<AppConfig>
  private unifiedStore: Conf<Record<string, unknown>>
  private boundUserDataPath: string | undefined
  private rendererCache: AppConfig
  private cachedConfig: UnifiedAppConfig
  private cachedFlatValues: Map<ConfigKey, unknown> = new Map()
  private runtimeOverrides: Partial<UnifiedAppConfig> = {}
  private preDbSystemConfigCache: {
    language: string
    latestNews?: unknown
    nextVersion?: unknown
  } | null = null
  /** 按语种缓存无库态系统配置（含缺失语种的负缓存），避免反复同步读盘回退 */
  private preDbSystemConfigCacheByLang = new Map<
    string,
    {
      language: string
      latestNews?: unknown
      nextVersion?: unknown
    }
  >()
  /** 无库态配置缓存代际号：setConfigDbManager 时递增，防止在途异步读盘晚归回写旧状态 */
  private preDbCacheGeneration = 0
  /** 按语种去重无库态异步读盘 Promise，避免同语种并发重复读盘 */
  private inFlightPreDbLoads = new Map<
    string,
    Promise<{
      language: string
      latestNews?: unknown
      nextVersion?: unknown
    }>
  >()
  private aiConfigManager: AIServiceConfigManager
  private valueChangeHandlers = new Map<ConfigKey, Set<ConfigChangeHandler<any>>>()

  private static readCurrentElectronUserDataPath(): string | undefined {
    try {
      if (electronApp && typeof electronApp.getPath === 'function') {
        return electronApp.getPath('userData')
      }
      const { app } = require('electron')
      return app && typeof app.getPath === 'function' ? app.getPath('userData') : undefined
    } catch {
      return undefined
    }
  }

  private constructor() {
    super()
    const userDataPath = ConfigOrchestrator.readCurrentElectronUserDataPath()
    this.boundUserDataPath = userDataPath
    this.rendererStore = new Conf<AppConfig>({
      name: 'firefly-ai-folder-config',
      defaults: defaultRendererConfig,
      ...(userDataPath ? { cwd: userDataPath } : {})
    })
    this.unifiedStore = new Conf<Record<string, unknown>>({
      name: 'firefly-unified-config',
      defaults: {},
      ...(userDataPath ? { cwd: userDataPath } : {})
    })
    this.rendererCache = this.rendererStore.store

    // 强制应用构建时指定的 AI 引擎，确保 package.json 中的设置优先于用户本地保存的配置
    const buildTimeEngine = DEFAULT_BUILD_TIME_AI_ENGINE
    if (buildTimeEngine) {
      this.runtimeOverrides = {
        ai: {
          AI_ENGINE: buildTimeEngine as any
        } as any
      }
    }

    this.cachedConfig = this.rebuildCache()
    this.aiConfigManager = new AIServiceConfigManager(this)

    // Stage2 S-B：向 FTS 展示 locale 纯缝注册真实读取器（fts-projection resolveDisplayName 消费），
    // 使 fts-projection.ts 无需静态 import 本文件（本文件顶层 electron-conf 依赖链严禁卷入
    // utilityProcess 写进程子入口）；写进程侧由 INIT 握手消息注入读取器覆盖。
    setDisplayLocaleReader(() => this.getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN')
  }

  /**
   * 当打包/开发态共享 chunk 早于 worktree-bootstrap 的 `app.setPath('userData')` 求值导致单例首建在
   * 默认 `Electron` 目录时，检测到 `userData` 变更后立即就地重绑 store 并刷新路径默认缓存，保留既有事件监听。
   */
  private rebindToUserDataPath(nextUserDataPath: string): void {
    this.boundUserDataPath = nextUserDataPath
    this.rendererStore = new Conf<AppConfig>({
      name: 'firefly-ai-folder-config',
      defaults: defaultRendererConfig,
      cwd: nextUserDataPath
    })
    this.unifiedStore = new Conf<Record<string, unknown>>({
      name: 'firefly-unified-config',
      defaults: {},
      cwd: nextUserDataPath
    })
    this.rendererCache = this.rendererStore.store
    this.cachedConfig = this.rebuildCache()
  }

  static getInstance(): ConfigOrchestrator {
    if (!ConfigOrchestrator.instance) {
      ConfigOrchestrator.instance = new ConfigOrchestrator()
    } else {
      const currentUserDataPath = ConfigOrchestrator.readCurrentElectronUserDataPath()
      if (
        currentUserDataPath &&
        ConfigOrchestrator.instance.boundUserDataPath !== currentUserDataPath
      ) {
        ConfigOrchestrator.instance.rebindToUserDataPath(currentUserDataPath)
      }
    }
    return ConfigOrchestrator.instance
  }

  static __dangerouslyResetForTests(): void {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST) {
      ConfigOrchestrator.instance = null
      ConfigOrchestrator.configDbManager = null
    }
  }

  /**
   * 获取兼容旧渲染进程的完整配置对象
   */
  getConfig(): AppConfig {
    const config = this.getRendererConfig()

    // 注入 unified-config 中的关键配置项到 AppConfig 顶层（用于兼容）
    const language = this.getValue('DEFAULT_LANGUAGE') as any
    const theme = this.getValue('THEME_MODE') as any
    const showEmptyTags = this.getValue('SHOW_EMPTY_TAGS') as boolean
    const nextVersion = this.getValue('NEXT_VERSION') as any
    const latestNews = this.getValue('LATEST_NEWS') as any

    return {
      ...config,
      language,
      theme,
      showEmptyTags,
      nextVersion,
      LATEST_NEWS: latestNews,
      ui: {
        ...(config.ui || {}),
        showEmptyTags
      }
    }
  }

  getRendererConfig(): AppConfig {
    // 返回扁平化的配置，以保持与旧渲染进程代码的兼容性
    return this.getFlattenedConfig() as unknown as AppConfig
  }

  /**
   * 获取AI服务配置（带增强逻辑）
   */
  async getAIConfig(): Promise<AIServiceConfig> {
    const aiConfig = await this.aiConfigManager.getAIServiceConfig()

    if (aiConfig.mode === 'local' && aiConfig.local.modelId) {
      const selectedModelId = aiConfig.local.modelId

      try {
        // 增强多模态路径
        if (!aiConfig.local.mmprojPath) {
          const multiModalConfig = await llamaModelManager.getMultiModalModelConfig(selectedModelId)
          if (multiModalConfig?.mmprojPath) {
            aiConfig.local.mmprojPath = multiModalConfig.mmprojPath
          }
        }

        // 增强模型路径对齐
        if (
          !aiConfig.local.modelPath ||
          aiConfig.local.modelPath.endsWith(`${selectedModelId}.gguf`)
        ) {
          const modelFilePath = await llamaModelManager.getModelPath(selectedModelId)
          if (modelFilePath) {
            aiConfig.local.modelPath = modelFilePath
          }
        }
      } catch (e) {
        logger.warn(LogCategory.CONFIG, 'Orchestrator: 增强AI配置失败', e)
      }
    }

    return aiConfig
  }

  /**
   * 获取指定模型的配置
   */
  getModelConfig(modelId: string): any | null {
    return this.aiConfigManager.getModelConfig(modelId)
  }

  /**
   * 更新配置（兼容旧版 Partial<AppConfig> 格式）
   */
  async updateConfig(updates: Partial<AppConfig>): Promise<void> {
    const entries = Object.entries(updates)

    for (const [field, value] of entries) {
      // 1. 尝试通过映射表寻找 ConfigKey
      const configKey = Object.keys(CONFIG_KEY_TO_RENDERER_FIELD_MAP).find(
        key => CONFIG_KEY_TO_RENDERER_FIELD_MAP[key as ConfigKey] === field
      ) as ConfigKey | undefined

      if (configKey) {
        await this.updateValue(configKey, value)
        continue
      }

      // 2. 特殊处理未映射的顶层字段
      // PRD-0044：selectedModelId/modelPath 旧字段名兼容注入随三配置键一并删除
      if (field === 'language') {
        await this.updateValue('DEFAULT_LANGUAGE', value)
      } else if (field === 'theme') {
        await this.updateValue('THEME_MODE', value)
      } else if (field === 'showEmptyTags') {
        await this.updateValue('SHOW_EMPTY_TAGS', value)
      } else if (field === 'showMissingFiles') {
        await this.updateValue('SHOW_MISSING_FILES', value)
      }
    }
  }

  /**
   * 获取扁平化的配置对象 (过滤掉秘密字段)
   */
  getFlattenedConfig(): Record<string, unknown> {
    const flatConfig: Record<string, unknown> = {}
    this.cachedFlatValues.forEach((_value, key) => {
      // 过滤秘密字段
      const metadata = CONFIG_METADATA[key]
      if (metadata && (metadata as any).secret) {
        return
      }

      // 对 DB_MANAGED_KEYS，通过 getValue() 获取，确保拦截器生效（从 ConfigDbManager 读取）
      // 其余 key 直接取缓存值，避免不必要的开销
      const effectiveValue = DB_MANAGED_KEYS.has(key) ? this.getValue(key) : _value

      // 优先使用渲染进程对应的字段名
      const rendererField = CONFIG_KEY_TO_RENDERER_FIELD_MAP[key]
      if (rendererField) {
        flatConfig[rendererField] = effectiveValue
      }
      // 同时保留 ConfigKey 作为键，以支持 getConfigValue('KEY') 的直接访问
      flatConfig[key] = effectiveValue
    })
    return flatConfig
  }

  getConfigSnapshot(): UnifiedAppConfig {
    return { ...this.cachedConfig }
  }

  getValue<T = unknown>(key: ConfigKey): T {
    // 拦截：DB_MANAGED_KEYS 的值由 ConfigDbManager 统一管理，不走 electron-conf
    if (DB_MANAGED_KEYS.has(key)) {
      const mgr = ConfigOrchestrator.configDbManager
      if (mgr) {
        const val = APP_CONFIG_KEYS.has(key)
          ? (mgr.getAppValue(key) as T)
          : (mgr.getSystemValue(key) as T)
        if (val !== undefined) return val
      } else if (key === 'LATEST_NEWS' || key === 'NEXT_VERSION') {
        // 无库态/未登录态（数据库门控未放行，ConfigDbManager 尚未注册）下，
        // 直接只读本地预置 system-config_<lang>.json 提供 LATEST_NEWS / NEXT_VERSION，
        // 避免生产包登录前顶部最新消息退化为空数组并显示硬编码兜底文案。
        const preDbVal = this.getPreDbSystemConfigValue<T>(key)
        if (preDbVal !== undefined) return preDbVal
      }
    }
    const rawVal = this.cachedFlatValues.get(key) as T
    if (key === 'ANALYSIS_MODE' && (rawVal as any) === 'document') {
      return 'simple' as T
    }
    return rawVal
  }

  /**
   * 无库态（ConfigDbManager 未注册）按当前语言只读加载本地预置 system-config_<lang>.json
   * 仅服务于公开展示项 LATEST_NEWS / NEXT_VERSION，按语种内存缓存，切换 DEFAULT_LANGUAGE 时自动重读。
   */
  private getPreDbSystemConfigValue<T>(key: 'LATEST_NEWS' | 'NEXT_VERSION'): T | undefined {
    const rawLang = this.getValue<string>('DEFAULT_LANGUAGE')
    const normalizedLang = typeof rawLang === 'string' ? rawLang.trim().replace(/_/g, '-') : ''
    const isValidLang = /^[A-Za-z0-9-]{2,32}$/.test(normalizedLang)
    const cacheKey = isValidLang ? normalizedLang : 'zh-CN'

    if (!this.preDbSystemConfigCache || this.preDbSystemConfigCache.language !== cacheKey) {
      if (normalizedLang && !isValidLang) {
        logger.warn(
          LogCategory.CONFIG,
          `[ConfigOrchestrator] 无库态语种标识非法 (${rawLang})，回退至 zh-CN`
        )
      }
      const cached = this.preDbSystemConfigCacheByLang.get(cacheKey)
      if (cached) {
        this.preDbSystemConfigCache = cached
      } else {
        const loaded = this.loadPreDbSystemConfigForLanguage(cacheKey)
        this.preDbSystemConfigCacheByLang.set(cacheKey, loaded)
        this.preDbSystemConfigCache = loaded
      }
    }

    const value =
      key === 'LATEST_NEWS'
        ? this.preDbSystemConfigCache.latestNews
        : this.preDbSystemConfigCache.nextVersion
    return (value !== undefined ? structuredClone(value) : undefined) as T | undefined
  }

  private buildPreDbCandidateFiles(language: string): string[] {
    const canonicalByLower: Record<string, string> = {
      'zh-cn': 'zh-CN',
      'en-us': 'en-US',
      'ja-jp': 'ja-JP',
      'ko-kr': 'ko-KR',
      'de-de': 'de-DE',
      'fr-fr': 'fr-FR',
      'es-es': 'es-ES',
      'pt-pt': 'pt-PT',
      'ru-ru': 'ru-RU',
      'ar-eg': 'ar-EG'
    }
    const baseLangFallback: Record<string, string> = {
      zh: 'zh-CN',
      en: 'en-US',
      ja: 'ja-JP',
      ko: 'ko-KR',
      de: 'de-DE',
      fr: 'fr-FR',
      es: 'es-ES',
      pt: 'pt-PT',
      ru: 'ru-RU',
      ar: 'ar-EG'
    }

    const lower = language.toLowerCase()
    const base = lower.split('-')[0]
    const candidates: string[] = []
    const pushUnique = (langTag: string | undefined) => {
      if (!langTag) return
      const fileName = `system-config_${langTag}.json`
      if (!candidates.includes(fileName)) {
        candidates.push(fileName)
      }
    }

    pushUnique(canonicalByLower[lower] || language)
    pushUnique(baseLangFallback[base])
    pushUnique('zh-CN')
    return candidates
  }

  private loadPreDbSystemConfigForLanguage(language: string): {
    language: string
    latestNews?: unknown
    nextVersion?: unknown
  } {
    const candidateFiles = this.buildPreDbCandidateFiles(language)
    const missingPaths: string[] = []

    for (let idx = 0; idx < candidateFiles.length; idx++) {
      const fileName = candidateFiles[idx]
      let filePath = fileName
      try {
        filePath = ResourceLocator.resolveConfig(fileName)
        const raw = fs.readFileSync(filePath, 'utf-8')
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态本地预置配置结构非法，非 JSON 对象 (${filePath})`
          )
          continue
        }

        const record = parsed as Record<string, unknown>
        const latestNews = Array.isArray(record.latestNews) ? record.latestNews : undefined
        if (record.latestNews !== undefined && latestNews === undefined) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态本地预置配置 latestNews 非数组，已忽略 (${filePath})`
          )
        }

        const nextVersion =
          record.nextVersion &&
          typeof record.nextVersion === 'object' &&
          !Array.isArray(record.nextVersion)
            ? record.nextVersion
            : undefined
        if (record.nextVersion !== undefined && nextVersion === undefined) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态本地预置配置 nextVersion 非对象，已忽略 (${filePath})`
          )
        }

        if (idx > 0 && missingPaths.length > 0) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态目标语种预置配置缺失 (lang=${language})，已回退至 ${fileName}`
          )
        }

        return { language, latestNews, nextVersion }
      } catch (err: unknown) {
        const errno = err as NodeJS.ErrnoException
        if (errno?.code === 'ENOENT') {
          missingPaths.push(filePath)
          continue
        }
        logger.warn(
          LogCategory.CONFIG,
          `[ConfigOrchestrator] 无库态读取本地预置配置失败 (${filePath}):`,
          err
        )
        continue
      }
    }

    if (missingPaths.length > 0) {
      logger.warn(
        LogCategory.CONFIG,
        `[ConfigOrchestrator] 无库态未找到本地预置配置文件 (lang=${language}, lastTried=${missingPaths[missingPaths.length - 1]})`
      )
    }
    return { language }
  }

  /**
   * 异步预加载无库态本地预置 system-config_<lang>.json 并写入按语种缓存（含缺失负缓存），
   * 避免冷启动阶段同步读盘阻塞事件循环。
   * 具备同语种 in-flight Promise 去重与 generation 代际校验，防止并发重复读盘及跨态晚归污染。
   */
  public async preloadPreDbSystemConfigAsync(language?: string): Promise<void> {
    const rawLang = language ?? this.getValue<string>('DEFAULT_LANGUAGE')
    const normalizedLang = typeof rawLang === 'string' ? rawLang.trim().replace(/_/g, '-') : ''
    const isValidLang = /^[A-Za-z0-9-]{2,32}$/.test(normalizedLang)
    const cacheKey = isValidLang ? normalizedLang : 'zh-CN'
    if (this.preDbSystemConfigCacheByLang.has(cacheKey)) {
      this.preDbSystemConfigCache = this.preDbSystemConfigCacheByLang.get(cacheKey) ?? null
      return
    }
    const gen = this.preDbCacheGeneration
    let pending = this.inFlightPreDbLoads.get(cacheKey)
    if (!pending) {
      pending = this.loadPreDbSystemConfigForLanguageAsync(cacheKey).finally(() => {
        if (this.inFlightPreDbLoads.get(cacheKey) === pending) {
          this.inFlightPreDbLoads.delete(cacheKey)
        }
      })
      this.inFlightPreDbLoads.set(cacheKey, pending)
    }
    const loaded = await pending
    if (this.preDbCacheGeneration !== gen) {
      return
    }
    this.preDbSystemConfigCacheByLang.set(cacheKey, loaded)
    const currentRawLang = this.getValue<string>('DEFAULT_LANGUAGE')
    const currentNormalized =
      typeof currentRawLang === 'string' ? currentRawLang.trim().replace(/_/g, '-') : ''
    const currentKey = /^[A-Za-z0-9-]{2,32}$/.test(currentNormalized) ? currentNormalized : 'zh-CN'
    if (currentKey === cacheKey) {
      this.preDbSystemConfigCache = loaded
    }
  }

  private async loadPreDbSystemConfigForLanguageAsync(language: string): Promise<{
    language: string
    latestNews?: unknown
    nextVersion?: unknown
  }> {
    const candidateFiles = this.buildPreDbCandidateFiles(language)
    const missingPaths: string[] = []

    for (let idx = 0; idx < candidateFiles.length; idx++) {
      const fileName = candidateFiles[idx]
      let filePath = fileName
      try {
        filePath = ResourceLocator.resolveConfig(fileName)
        const raw = await fsp.readFile(filePath, 'utf-8')
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态本地预置配置结构非法，非 JSON 对象 (${filePath})`
          )
          continue
        }

        const record = parsed as Record<string, unknown>
        const latestNews = Array.isArray(record.latestNews) ? record.latestNews : undefined
        const nextVersion =
          record.nextVersion &&
          typeof record.nextVersion === 'object' &&
          !Array.isArray(record.nextVersion)
            ? record.nextVersion
            : undefined

        if (idx > 0 && missingPaths.length > 0) {
          logger.warn(
            LogCategory.CONFIG,
            `[ConfigOrchestrator] 无库态目标语种预置配置缺失 (lang=${language})，已回退至 ${fileName}`
          )
        }

        return { language, latestNews, nextVersion }
      } catch (err: unknown) {
        const errno = err as NodeJS.ErrnoException
        if (errno?.code === 'ENOENT') {
          missingPaths.push(filePath)
          continue
        }
        logger.warn(
          LogCategory.CONFIG,
          `[ConfigOrchestrator] 异步读取无库态本地预置配置失败 (${filePath}):`,
          err
        )
        continue
      }
    }

    if (missingPaths.length > 0) {
      logger.warn(
        LogCategory.CONFIG,
        `[ConfigOrchestrator] 无库态未找到本地预置配置文件 (lang=${language}, lastTried=${missingPaths[missingPaths.length - 1]})`
      )
    }
    return { language }
  }

  /**
   * 检查用户是否在本地持久化层显式配置了指定 key (而非仅回退默认值)
   */
  hasUserConfig(key: ConfigKey): boolean {
    const metadata = CONFIG_METADATA[key]
    if (!metadata) return false
    return this.unifiedStore.has(metadata.path)
  }

  /**
   * 获取 TIER_CONSTANTS 配置（带类型安全）
   */
  getTierConstants(): TierConstants {
    return this.getValue<TierConstants>('TIER_CONSTANTS')
  }

  updateRendererConfig(updates: Partial<AppConfig>): void {
    if (!updates || Object.keys(updates).length === 0) {
      return
    }

    const previous = this.rendererCache
    this.rendererCache = { ...previous, ...updates }

    // 同步到统一配置系统 (反向同步)
    const unifiedUpdates: Partial<Record<ConfigKey, unknown>> = {}

    // 映射回 ConfigKey (根据 path 或 key 匹配)
    Object.entries(updates).forEach(([key, value]) => {
      // 检查 key 是否直接是 ConfigKey
      if ((CONFIG_METADATA as Record<string, unknown>)[key as string]) {
        unifiedUpdates[key as ConfigKey] = value
      } else {
        // 尝试反向查找 CONFIG_KEY_TO_RENDERER_FIELD_MAP
        const rendererFieldMap = CONFIG_KEY_TO_RENDERER_FIELD_MAP as Record<string, string | null>
        const reverseConfigKey = (Object.keys(rendererFieldMap) as ConfigKey[]).find(
          k => rendererFieldMap[k as string] === key
        )
        if (reverseConfigKey) {
          unifiedUpdates[reverseConfigKey] = value
        } else {
          // 尝试寻找映射 (简单的启发式搜索)
          const configMetadata = CONFIG_METADATA as Record<
            string,
            { path: string; key: string } | undefined
          >
          const configKey = (Object.keys(configMetadata) as ConfigKey[]).find(k => {
            const meta = configMetadata[k as string]
            return meta && (meta.path.endsWith(`.${key}`) || meta.key === key)
          })
          if (configKey) {
            unifiedUpdates[configKey] = value
          }
        }
      }

      // 同时也更新旧存储以保持持久性
      if (value === undefined) {
        this.rendererStore.delete(key as keyof AppConfig)
      } else {
        this.rendererStore.set(key as keyof AppConfig, value)
      }
    })

    if (Object.keys(unifiedUpdates).length > 0) {
      // 注意：这里由于是 UI 同步回来的，不触发 autoReload 循环
      void this.updateValues(unifiedUpdates, { source: 'renderer', preventAutoReload: true })
    }

    this.emit('renderer-change', this.rendererCache, previous)
  }

  updateUnifiedConfig(partial: UnifiedConfigUpdate, source: ConfigChangeSource = 'user'): void {
    if (!partial || Object.keys(partial).length === 0) {
      return
    }

    this.writeUnifiedPartial(partial)
    void this.flushAndEmitChanges(source, [])
  }

  setValue(key: ConfigKey, value: unknown): void {
    void this.updateValue(key, value).catch(err => {
      logger.warn(LogCategory.CONFIG, `[ConfigOrchestrator] setValue(${key}) 失败:`, err)
    })
  }

  async updateValue(key: ConfigKey, value: unknown, options?: UpdateOptions): Promise<void> {
    await this.updateValues({ [key]: value }, options)
  }

  /**
   * 检查嵌套点分路径是否存在于给定对象中（用于 runtimeOverrides 命中校验）
   */
  private hasNestedPath(obj: unknown, dotPath: string): boolean {
    if (!obj || typeof obj !== 'object') return false
    const segments = dotPath.split('.')
    let cursor: unknown = obj
    for (const seg of segments) {
      if (!cursor || typeof cursor !== 'object' || !(seg in (cursor as Record<string, unknown>))) {
        return false
      }
      cursor = (cursor as Record<string, unknown>)[seg]
    }
    return cursor !== undefined
  }

  /**
   * 沿嵌套点分路径逐层 Copy-on-Write 浅克隆至叶子节点，绝不就地修改旧快照对象
   */
  private setNestedValueCopyOnWrite<T extends Record<string, unknown>>(
    root: T,
    dotPath: string,
    value: unknown
  ): T {
    const segments = dotPath.split('.')
    const cloneLevel = (node: unknown, idx: number): Record<string, unknown> => {
      const base: Record<string, unknown> =
        node && typeof node === 'object' && !Array.isArray(node)
          ? { ...(node as Record<string, unknown>) }
          : {}
      const key = segments[idx]
      if (idx === segments.length - 1) {
        base[key] = value
      } else {
        base[key] = cloneLevel(base[key], idx + 1)
      }
      return base
    }
    return cloneLevel(root, 0) as T
  }

  /**
   * 批量更新多个配置项
   */
  async updateValues(
    updates: Partial<Record<ConfigKey, unknown>>,
    options?: UpdateOptions
  ): Promise<void> {
    const pendingEntries: Array<{
      key: ConfigKey
      path: string
      normalized: unknown
      rendererField?: string | null
    }> = []
    // 在更新前保存旧值快照，供 flushAndEmitChanges 计算 previousValue
    const previousFlat = new Map(this.cachedFlatValues)

    Object.entries(updates).forEach(([k, value]) => {
      const key = k as ConfigKey

      // DB_MANAGED_KEYS 为只读，跳过写入（数据由 ConfigDbManager 管理）
      if (DB_MANAGED_KEYS.has(key)) {
        logger.debug(
          LogCategory.CONFIG,
          `ConfigOrchestrator: 跳过对只读 DB 管理 key 的写入: ${key}`
        )
        return
      }

      const metadata = CONFIG_METADATA[key]
      if (!metadata) return

      const normalized = this.normalizeValue(
        metadata.path,
        metadata.dataType,
        value,
        metadata.min,
        metadata.max,
        metadata.enum
      )
      const current = this.cachedFlatValues.get(key)

      if (!areValuesEqual(current, normalized)) {
        pendingEntries.push({
          key,
          path: metadata.path,
          normalized,
          rendererField: CONFIG_KEY_TO_RENDERER_FIELD_MAP[key]
        })
      }
    })

    if (pendingEntries.length === 0) {
      return
    }

    // Spec T3 静默直写通道：必须同时满足全部 5 项准入条件，否则回落标准 flushAndEmitChanges
    const canUseSilentFastPath =
      this.cachedConfig != null &&
      this.listenerCount('value-change') === 0 &&
      pendingEntries.every(
        entry =>
          SILENT_INTERNAL_CONFIG_KEYS.has(entry.key) &&
          !entry.rendererField &&
          entry.normalized !== undefined &&
          (this.valueChangeHandlers.get(entry.key)?.size ?? 0) === 0 &&
          this.listenerCount(`value-change:${entry.key}`) === 0 &&
          !this.hasNestedPath(this.runtimeOverrides, entry.path)
      )

    if (canUseSilentFastPath) {
      // 强制先批量落盘 unifiedStore；落盘抛错时 best-effort 回滚本批次已落盘键，且严禁修改 cachedConfig / cachedFlatValues
      const previousPersisted = pendingEntries.map(entry => ({
        path: entry.path,
        previousValue: this.unifiedStore.get(entry.path)
      }))
      const writtenIndices: number[] = []
      try {
        for (let i = 0; i < pendingEntries.length; i += 1) {
          const entry = pendingEntries[i]
          this.unifiedStore.set(entry.path, entry.normalized as unknown)
          writtenIndices.push(i)
        }
      } catch (error) {
        for (let i = writtenIndices.length - 1; i >= 0; i -= 1) {
          const prev = previousPersisted[writtenIndices[i]]
          try {
            if (prev.previousValue === undefined) {
              this.unifiedStore.delete(prev.path)
            } else {
              this.unifiedStore.set(prev.path, prev.previousValue as unknown)
            }
          } catch (rollbackError) {
            logger.warn(
              LogCategory.CONFIG,
              `[ConfigOrchestrator] 静默内部键回滚失败 (${prev.path}):`,
              rollbackError
            )
          }
        }
        logger.warn(
          LogCategory.CONFIG,
          '[ConfigOrchestrator] 静默内部键落盘失败，保持内存缓存不变:',
          error
        )
        throw error
      }

      let nextConfig = this.cachedConfig as unknown as Record<string, unknown>
      for (const entry of pendingEntries) {
        nextConfig = this.setNestedValueCopyOnWrite(nextConfig, entry.path, entry.normalized)
      }
      this.cachedConfig = nextConfig as unknown as UnifiedAppConfig
      for (const entry of pendingEntries) {
        this.cachedFlatValues.set(entry.key, entry.normalized as unknown)
      }
      return
    }

    const changedKeys: ConfigKey[] = []
    for (const entry of pendingEntries) {
      const { key, path: configPath, normalized, rendererField } = entry
      if (normalized === undefined) {
        this.unifiedStore.delete(configPath)
      } else {
        this.unifiedStore.set(configPath, normalized as unknown)
        // 立即覆盖 cachedFlatValues，确保 flushAndEmitChanges 发送的是正确的值
        // （不能放 flush 后面，因为 flush 内的 rebuildCache 已用 merged 数据发 IPC）
        this.cachedFlatValues.set(key, normalized as unknown)
      }

      // 同时更新旧存储以保持兼容性和持久性
      if (rendererField) {
        if (normalized === undefined) {
          this.rendererStore.delete(rendererField as any)
        } else {
          this.rendererStore.set(rendererField as any, normalized as any)
        }
        this.rendererCache = { ...this.rendererCache, [rendererField]: normalized }
      }

      changedKeys.push(key)
    }

    if (changedKeys.length > 0) {
      await this.flushAndEmitChanges(
        options?.source ?? 'user',
        changedKeys,
        options?.preventAutoReload,
        previousFlat
      )
      // flushAndEmitChanges 重建 cachedFlatValues 后，覆盖 runtime 级别的值为正确的值
      // 因为 unifiedStore.set 写入后，deepMerge 会叠加旧 leaf 条目
      Object.entries(updates).forEach(([k, value]) => {
        if (value !== undefined) {
          const key = k as ConfigKey
          this.cachedFlatValues.set(key, value as unknown)
        }
      })
    }
  }

  onRendererConfigChange(
    callback: (newConfig: AppConfig, previous: AppConfig) => void
  ): () => void {
    this.on('renderer-change', callback)
    return () => this.off('renderer-change', callback)
  }

  /**
   * 注册配置项变更监听器 (支持异步)
   */
  onValueChange<T = unknown>(key: ConfigKey, handler: ConfigChangeHandler<T>): () => void {
    if (!this.valueChangeHandlers.has(key)) {
      this.valueChangeHandlers.set(key, new Set())
    }
    this.valueChangeHandlers.get(key)!.add(handler)
    return () => {
      this.valueChangeHandlers.get(key)?.delete(handler)
    }
  }

  /**
   * 监听所有配置变更（批量）
   */
  onConfigChange(handler: (changes: Partial<Record<ConfigKey, unknown>>) => void): () => void {
    this.on('config-batch-change', handler)
    return () => this.off('config-batch-change', handler)
  }

  /**
   * 桥接 ConfigDbManager（云端 SSOT 下行 / 本地库重载）产生的 DB_MANAGED_KEYS 实质变更，
   * 发射至 config-batch-change，确保 UserTierService / av-enhance 等主进程订阅者及时响应
   * TIER_CONSTANTS 等云端配置就绪。
   */
  notifyDbManagedConfigChanges(changes: Partial<Record<ConfigKey, unknown>>): void {
    const filtered: Partial<Record<ConfigKey, unknown>> = {}
    for (const [rawKey, value] of Object.entries(changes)) {
      if (!DB_MANAGED_KEYS.has(rawKey)) continue
      filtered[rawKey as ConfigKey] = value
    }
    const keys = Object.keys(filtered)
    if (keys.length === 0) return

    logger.info(
      LogCategory.CONFIG,
      `[ConfigOrchestrator] notifyDbManagedConfigChanges changedKeys=${JSON.stringify(keys)}`
    )
    for (const listener of [...this.listeners('config-batch-change')]) {
      try {
        ;(listener as (c: Partial<Record<ConfigKey, unknown>>) => void)(filtered)
      } catch (err) {
        logger.error(
          LogCategory.CONFIG,
          '[ConfigOrchestrator] notifyDbManagedConfigChanges 订阅者执行异常:',
          err
        )
      }
    }
  }

  private async flushAndEmitChanges(
    source: ConfigChangeSource,
    changedKeys: ConfigKey[],
    preventAutoReload?: boolean,
    previousFlatOverride?: Map<ConfigKey, unknown>
  ): Promise<void> {
    const previousConfig = this.cachedConfig
    const previousFlat = previousFlatOverride ?? new Map(this.cachedFlatValues)

    // 在 rebuildCache 前保存 changedKeys 的当前正确值（rebuildCache 的 deepMerge 可能叠加旧数据）
    const savedOverrides = new Map<ConfigKey, unknown>()
    for (const key of changedKeys) {
      const val = this.cachedFlatValues.get(key)
      savedOverrides.set(key, val)
    }

    this.rebuildCache()

    // 恢复 changedKeys 的正确值，确保后续 IPC 发送的数据是准确的
    for (const [key, val] of savedOverrides) {
      if (val !== undefined) {
        this.cachedFlatValues.set(key, val)
      }
    }

    logger.info(
      LogCategory.CONFIG,
      `[ConfigOrchestrator] flushAndEmitChanges source=${source} changedKeys=${JSON.stringify(changedKeys)}`
    )

    const changes: Partial<Record<ConfigKey, unknown>> = {}

    // 我们必须按照顺序处理每个变更的 key 并等待其 handler
    for (const key of changedKeys) {
      const previousValue = previousFlat.get(key)
      const nextValue = this.cachedFlatValues.get(key)

      if (areValuesEqual(previousValue, nextValue)) {
        continue
      }

      // 如果是秘密字段，不通过 IPC 发送到渲染进程
      const metadata = CONFIG_METADATA[key]
      if (metadata && (metadata as any).secret) {
        // Skip adding to 'changes' for IPC emission
      } else {
        changes[key] = nextValue
      }

      // 1. 发射 legacy 事件 (EventEmitter 是同步的)
      this.emitValueChange(key, nextValue, previousValue, source, preventAutoReload)

      // 2. 调用并等待专用 handler (核心修复：支持并等待异步操作)
      const handlers = this.valueChangeHandlers.get(key)
      if (handlers) {
        for (const handler of handlers) {
          try {
            await handler(nextValue, previousValue as any, { preventAutoReload, source })
          } catch (err) {
            logger.error(LogCategory.CONFIG, `ConfigOrchestrator: Handler for ${key} failed`, err)
          }
        }
      }
    }

    if (Object.keys(changes).length > 0) {
      this.emit('config-batch-change', changes)
    }

    // 向渲染进程发送全量扁平化版本以供同步
    this.emit('unified-change', this.getFlattenedConfig(), previousConfig)
  }

  private emitValueChange(
    key: ConfigKey,
    value: unknown,
    previousValue: unknown,
    source: ConfigChangeSource,
    preventAutoReload?: boolean
  ): void {
    this.emit('value-change', { key, value, previousValue, source, preventAutoReload })
    this.emit(`value-change:${key}`, value, previousValue, { source, preventAutoReload })
  }

  private rebuildCache(): UnifiedAppConfig {
    const defaults = getDefaultUnifiedConfig()
    const merged = deepMerge<UnifiedAppConfig>(
      defaults,
      this.unifiedStore.store,
      this.runtimeOverrides
    )

    // 兼容性逻辑：若 EXTRACT_PAGES 未设置，回退到 PDF_EXTRACT_PAGES
    const extractPagesPath = CONFIG_METADATA['EXTRACT_PAGES']?.path
    const legacyPath = 'analysis.PDF_EXTRACT_PAGES'

    if (extractPagesPath && this.unifiedStore.get(extractPagesPath) === undefined) {
      const legacyValue = this.unifiedStore.get(legacyPath)
      if (legacyValue !== undefined) {
        // 更新合并后的配置对象，以便后续 buildFlatMap 能拿到正确的值
        if (merged.analysis) {
          merged.analysis.EXTRACT_PAGES = legacyValue as number
        }
      }
    }

    // 升级与兼容性逻辑：为老用户的 IGNORE_RULES 补齐 isCzkawka 字段
    if (merged.analysis?.IGNORE_RULES && Array.isArray(merged.analysis.IGNORE_RULES)) {
      const defaultRulesMap = new Map<string, any>()
      ;(defaults.analysis?.IGNORE_RULES || []).forEach(r => {
        defaultRulesMap.set(r.id, r)
        if (r.value) defaultRulesMap.set(r.value.toLowerCase(), r)
      })

      let hasUpgradedCzkawka = false
      const upgradedRules = merged.analysis.IGNORE_RULES.map(rule => {
        if (rule.isCzkawka === undefined) {
          hasUpgradedCzkawka = true
          // 优先通过 ID 或 Value 匹配系统预设定义
          const matchedDefault =
            defaultRulesMap.get(rule.id) || defaultRulesMap.get(rule.value?.toLowerCase())
          if (matchedDefault && matchedDefault.isCzkawka !== undefined) {
            return { ...rule, isCzkawka: matchedDefault.isCzkawka }
          }
          // 自定义规则回退策略：目录和非临时文件的系统规则默认保护，临时/扩展名/构建目录默认允许清理
          const isCleanTarget = [
            '.tmp',
            '.log',
            '.bak',
            '.old',
            '.dmp',
            'dist',
            'build',
            'out',
            'target'
          ].some(t => (rule.value || '').toLowerCase().includes(t))
          const isCzkawka = (rule.type === 'directory' || rule.type === 'file') && !isCleanTarget
          return { ...rule, isCzkawka }
        }
        return rule
      })

      merged.analysis.IGNORE_RULES = upgradedRules
      if (hasUpgradedCzkawka && this.unifiedStore.has('analysis.IGNORE_RULES')) {
        this.unifiedStore.set('analysis.IGNORE_RULES', upgradedRules)
      }
    }

    this.cachedConfig = merged
    this.cachedFlatValues = this.buildFlatMap(merged)
    return merged
  }

  private buildFlatMap(config: UnifiedAppConfig): Map<ConfigKey, unknown> {
    const map = new Map<ConfigKey, unknown>()
    Object.entries(CONFIG_METADATA).forEach(([key, metadata]) => {
      const value = getValueByPath(config, metadata.path)
      map.set(key as ConfigKey, value)
    })
    return map
  }

  private normalizeValue(
    path: string,
    dataType: 'string' | 'number' | 'boolean' | 'array' | 'object',
    value: unknown,
    min?: number,
    max?: number,
    allowed?: readonly unknown[]
  ): unknown {
    const fallback = getValueByPath(
      getDefaultUnifiedConfig() as unknown as Record<string, unknown>,
      path
    )

    if (value === undefined || value === null) {
      return fallback
    }

    if (dataType === 'array') {
      if (Array.isArray(value)) {
        return value
      }
      // 如果值是 JSON 字符串，尝试解析
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value)
          if (Array.isArray(parsed)) return parsed
        } catch {
          // ignore
        }
      }
      logger.warn(LogCategory.CONFIG, `配置项 ${path} 的值类型不正确(应为array)，回退到默认值`)
      return fallback
    }

    if (dataType === 'object') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value
      }
      if (typeof value === 'string') {
        try {
          const parsed = JSON.parse(value)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
        } catch {
          // ignore
        }
      }
      logger.warn(LogCategory.CONFIG, `配置项 ${path} 的值类型不正确(应为object)，回退到默认值`)
      return fallback
    }

    if (dataType === 'number') {
      const numeric = Number(value)
      if (Number.isNaN(numeric)) {
        logger.warn(LogCategory.CONFIG, `配置项 ${path} 的值 ${value} 无法解析为数字，回退到默认值`)
        return fallback
      }
      if (typeof min === 'number' && numeric < min) {
        return min
      }
      if (typeof max === 'number' && numeric > max) {
        return max
      }
      return numeric
    }

    if (dataType === 'boolean') {
      if (typeof value === 'boolean') {
        return value
      }
      return value === 'true'
    }

    if (dataType === 'string') {
      const stringValue = String(value)
      if (allowed && allowed.length > 0 && !allowed.includes(stringValue)) {
        logger.warn(
          LogCategory.CONFIG,
          `配置项 ${path} 的值 ${stringValue} 不在允许集合中，回退默认值`
        )
        return fallback
      }
      return stringValue
    }

    return value
  }

  private writeUnifiedPartial(partial: UnifiedConfigUpdate, prefix?: string): void {
    Object.entries(partial).forEach(([key, value]) => {
      const currentPath = prefix ? `${prefix}.${key}` : key
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        this.writeUnifiedPartial(value as UnifiedConfigUpdate, currentPath)
      } else if (value !== undefined) {
        this.unifiedStore.set(currentPath, value as unknown)
      }
    })
  }
}
