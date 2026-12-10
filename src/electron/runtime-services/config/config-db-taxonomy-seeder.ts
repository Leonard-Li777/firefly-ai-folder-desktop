import { LogCategory, logger, isControlledTagCode, normalizeLocaleTag } from '@firefly/shared'
import {
  onOmniReadyResetPreResolver,
  onSemanticPackVersionChangedResetPreResolver
} from '@firefly/core-engine'
import type Database from 'better-sqlite3'
import { databaseService } from '../database/database-service'
import {
  getDisplayLocaleEpoch,
  readDisplayLocale
} from '../database/database-service/display-locale-seam'
import {
  getZhAliasEpoch,
  normalizeSupportedLocale,
  seedTagAliasesSingleTable
} from '../database/database'
import {
  markAllFilesPinyinDirty,
  markFilesPinyinDirtyForTagCodes,
  PINYIN_DIRTY_FULL_SCAN_THRESHOLD
} from '../database/fts-projection'
import { omniClient, OmniTagAliasRow } from '../../services/omni-client'
import type {
  ConfigDbTaxonomyHost,
  HydrationDeltaResult,
  TaxonomyAliasHydrateOptions,
  TaxonomySeedAttemptOutcome
} from './config-db-host'

export const TAXONOMY_RETRY_DELAYS_MS = [1000, 4000, 16000] as const
/** 差集补译分片上限（Spec §2.2：≤ 500 码/批） */
export const HYDRATION_CHUNK_SIZE = 500
/** pendingLocales 单次恢复周期最大重试次数（超限移出记 warn，等待下一生命周期事件重置） */
export const PENDING_LOCALE_MAX_RETRIES = 3
/** 读修复专用熔断窗口（5s），与写侧 writePreResolveUnavailableUntil 物理隔离 */
export const READ_REPAIR_BREAKER_DURATION_MS = 5_000
/** tag_paths 全量扫描退化阈值（Spec §2.2：≥ 5,000 行退化为仅扫描活跃文件引用的 leaf_code） */
export const TAG_PATHS_FULL_SCAN_THRESHOLD = 5_000

/**
 * 解析目标补译语种：保留合法 BCP 47（含 zh-TW 等），仅对非法/缺失/und 回退 normalizeSupportedLocale。
 */
function resolveHydrationLocale(locale?: string | null): string {
  const normalized = normalizeLocaleTag(locale)
  if (normalized && normalized !== 'und') {
    return normalized
  }
  return normalizeSupportedLocale(locale ?? 'zh-CN')
}

export function isModuleNotInstalledFailure(err?: unknown): boolean {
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
 * R2-4 成对规范名三步 Upsert（单事务，防 uq_tag_aliases_one_canonical 撞约束）：
 * 底层收口至 seedTagAliasesSingleTable，zh-* 新增/变更别名在同一同步 SQLite 事务内原子标脏 pinyin_state = 0 并递增 zhAliasEpoch。
 */
export function seedAliasRowsToSingleTable(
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
 * 检测到 semantic.pack 版本变更并完成回源后，同步清空正负缓存与读修复 unresolvableCodes。
 */
export function handleSemanticPackVersionChange(
  host: ConfigDbTaxonomyHost,
  nextVersion: string | null | undefined
): boolean {
  const trimmed = typeof nextVersion === 'string' ? nextVersion.trim() : ''
  if (!trimmed) return false
  const prev = host.getLastSemanticPackVersion?.() ?? null
  if (prev === trimmed) return false
  host.setLastSemanticPackVersion?.(trimmed)
  if (prev !== null) {
    host.getUnresolvableCodeCache().clear()
    onSemanticPackVersionChangedResetPreResolver()
    logger.info(
      LogCategory.CONFIG,
      `ConfigDbManager: 检测到 semantic.pack 版本变更 (${prev} -> ${trimmed})，已清空正负缓存与 unresolvableCodes`
    )
    return true
  }
  return false
}

/**
 * 分表初值灌表（主设计 §2/§7）：
 * - 仅当目标语言在 tag_aliases 中尚无记录时拉受控分类树全集；
 * - 已有数据一律幂等跳过，并挂起活跃受控码差集补译。
 */
export async function seedTagAliasesLangTable(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  language: string,
  options?: TaxonomyAliasHydrateOptions
): Promise<void> {
  await seedTagAliasesLangTableInternal(host, db, language, options)
}

/**
 * 仅当当前语言在 tag_aliases 中尚无记录时触发有界补灌（供 initialization.ts 推/拉双出口调用）
 */
export async function triggerEmptyTableSelfHeal(host: ConfigDbTaxonomyHost): Promise<void> {
  const db = databaseService.db
  if (!db) return
  const currentLanguage = host.getCurrentLanguage()
  const safeLocale = resolveHydrationLocale(currentLanguage)
  const existingCnt =
    (
      db.prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`).get(safeLocale) as
        | { cnt: number }
        | undefined
    )?.cnt ?? 0
  if (existingCnt > 0) return
  await seedTagAliasesWithBoundedRetry(host, db, currentLanguage)
}

/**
 * 执行一次初值灌表；若请求返回 null 且未遇到 503 MODULE_NOT_INSTALLED，则启用有界后台退避重试（≤ 3 次：1s/4s/16s）
 */
export async function seedTagAliasesWithBoundedRetry(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  language: string
): Promise<void> {
  host.clearTaxonomyRetryTimer()
  const startEpoch = host.getTaxonomySeedEpoch()
  const safeLocale = resolveHydrationLocale(language)
  const outcome = await seedTagAliasesLangTableInternal(host, db, safeLocale, {
    timeoutMs: 3000,
    retries: 0,
    bypassEnsureRunning: true
  })
  if (startEpoch !== host.getTaxonomySeedEpoch() || outcome.succeeded) return
  if (outcome.stopRetry) {
    logger.warn(
      LogCategory.CONFIG,
      `ConfigDbManager: 遇到 503 MODULE_NOT_INSTALLED，停止 ${safeLocale} 别名表后台退避重试`
    )
    return
  }
  scheduleNextTaxonomyRetry(host, db, safeLocale, startEpoch, 0)
}

export function scheduleNextTaxonomyRetry(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  safeLocale: string,
  startEpoch: number,
  retryIndex: number
): void {
  if (retryIndex >= TAXONOMY_RETRY_DELAYS_MS.length) {
    logger.warn(
      LogCategory.CONFIG,
      `ConfigDbManager: ${safeLocale} 别名表后台退避重试已达上限 (${TAXONOMY_RETRY_DELAYS_MS.length} 次)，停止重试`
    )
    return
  }
  if (startEpoch !== host.getTaxonomySeedEpoch()) return

  const delayMs = TAXONOMY_RETRY_DELAYS_MS[retryIndex]
  const timer = setTimeout(() => {
    host.setTaxonomyRetryTimer(null)
    void (async () => {
      if (startEpoch !== host.getTaxonomySeedEpoch()) return
      const liveDb = databaseService.db ?? db
      if (!liveDb) return
      const cnt =
        (
          liveDb
            .prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`)
            .get(safeLocale) as { cnt: number } | undefined
        )?.cnt ?? 0
      if (cnt > 0) return

      const outcome = await seedTagAliasesLangTableInternal(host, liveDb, safeLocale, {
        timeoutMs: 3000,
        retries: 0,
        bypassEnsureRunning: true
      })
      if (startEpoch !== host.getTaxonomySeedEpoch() || outcome.succeeded) return
      if (outcome.stopRetry) {
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 退避重试期间遇 503 MODULE_NOT_INSTALLED，立即停止 ${safeLocale} 别名补录`
        )
        return
      }
      scheduleNextTaxonomyRetry(host, liveDb, safeLocale, startEpoch, retryIndex + 1)
    })()
  }, delayMs)
  timer.unref?.()
  host.setTaxonomyRetryTimer(timer)
}

export async function seedTagAliasesLangTableInternal(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  language: string,
  options?: TaxonomyAliasHydrateOptions
): Promise<TaxonomySeedAttemptOutcome> {
  const safeLocale = resolveHydrationLocale(language)
  const startEpoch = host.getTaxonomySeedEpoch()
  const singleFlightKey = `${startEpoch}:${safeLocale}`
  const inFlightSeedPromises = host.getInFlightSeedPromises()
  const existingPromise = inFlightSeedPromises.get(singleFlightKey)
  if (existingPromise) {
    return existingPromise
  }

  const task = runSeedTagAliasesLangTable(host, db, safeLocale, startEpoch, options).finally(() => {
    if (inFlightSeedPromises.get(singleFlightKey) === task) {
      inFlightSeedPromises.delete(singleFlightKey)
    }
  })
  inFlightSeedPromises.set(singleFlightKey, task)
  return task
}

export async function runSeedTagAliasesLangTable(
  host: ConfigDbTaxonomyHost,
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
    requestActiveControlledCodesHydration(host, safeLocale)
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
    if (startEpoch !== host.getTaxonomySeedEpoch()) {
      return { succeeded: false, stopRetry: true }
    }
    const stopRetry = isModuleNotInstalledFailure(err)
    logger.warn(
      LogCategory.CONFIG,
      `ConfigDbManager: Omni 未返回 ${safeLocale} 别名（请求异常，不入负缓存）:`,
      err
    )
    return { succeeded: false, stopRetry }
  }

  if (startEpoch !== host.getTaxonomySeedEpoch()) {
    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: 语种代际已切换 (${startEpoch} -> ${host.getTaxonomySeedEpoch()})，丢弃过期 ${safeLocale} 初值补录结果`
    )
    return { succeeded: false, stopRetry: true }
  }

  if (rows === null) {
    const stopRetry = isModuleNotInstalledFailure()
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
  seedAliasRowsToSingleTable(db, safeLocale, rows)
  logger.debug(
    LogCategory.CONFIG,
    `ConfigDbManager: tag_aliases[${safeLocale}] 初值灌表完成 rows=${rows.length}, 来源=受控分类树(source=dimension,tag), 耗时=${Date.now() - t0}ms`
  )
  if (startEpoch !== host.getTaxonomySeedEpoch()) {
    return { succeeded: false, stopRetry: true }
  }
  // 时机 ①：排在 seedTagAliasesSingleTable 创世播种完成之后，此时 Omni 已实证可用
  host.setAliasHydrationGateOpen(true)
  await ensureActiveControlledCodesHydrated(host, db, safeLocale, options)
  return { succeeded: true, stopRetry: false }
}

/**
 * 登记失败语种入 pendingLocales，并在单次恢复周期内强制执行最多 3 次重试上限：
 * 超限时移出 pendingLocales 并输出 warn 日志（等待下一生命周期事件重置）。
 */
export function recordPendingLocaleFailure(host: ConfigDbTaxonomyHost, locale: string): boolean {
  const safeLocale = resolveHydrationLocale(locale)
  const pendingLocales = host.getPendingAliasHydrationLocales?.()
  const retryCounts = host.getPendingAliasHydrationRetryCounts?.()
  const nextCount = (retryCounts?.get(safeLocale) ?? 0) + 1
  if (nextCount >= PENDING_LOCALE_MAX_RETRIES) {
    pendingLocales?.delete(safeLocale)
    retryCounts?.set(safeLocale, nextCount)
    logger.warn(
      LogCategory.CONFIG,
      `ConfigDbManager: ${safeLocale} 受控码补译连续失败已达上限 (${PENDING_LOCALE_MAX_RETRIES} 次)，已移出 pendingLocales 等待下一生命周期事件重置`
    )
    return false
  }
  retryCounts?.set(safeLocale, nextCount)
  pendingLocales?.add(safeLocale)
  return true
}

/**
 * 生命周期事件（切语种 / Omni 重启恢复）重置 pendingLocales 重试计数。
 */
export function resetPendingLocaleRetryCounts(host: ConfigDbTaxonomyHost, locale?: string): void {
  const retryCounts = host.getPendingAliasHydrationRetryCounts?.()
  if (!retryCounts) return
  if (locale) {
    retryCounts.delete(resolveHydrationLocale(locale))
  } else {
    retryCounts.clear()
  }
}

/**
 * 时机 ④：Omni 恢复就绪后放行受控码补译：
 * - 同步清空 negativeCache 与双熔断器（readRepairUnavailableUntil / writePreResolveUnavailableUntil 与连续失败计数）；
 * - 冲刷 pendingLocales（单次恢复周期最多重试 3 次，超限移出记 warn）。
 */
export async function onOmniAliasHydrationReady(host: ConfigDbTaxonomyHost): Promise<void> {
  host.setAliasHydrationGateOpen(true)
  host.setReadRepairUnavailableUntil?.(0)
  onOmniReadyResetPreResolver()

  const db = databaseService.db
  if (!db) return
  const pendingLocales = host.getPendingAliasHydrationLocales()
  const retryCounts = host.getPendingAliasHydrationRetryCounts?.()
  const locales = new Set(pendingLocales)
  pendingLocales.clear()
  // 当前语言始终补一次：兼容「从未触发过 seed」或之前超限移出后由新一轮 Omni 就绪事件重新自愈的场景
  const currentLocale = resolveHydrationLocale(host.getCurrentLanguage())
  locales.add(currentLocale)
  // 若当前语种之前因超限移出，新一次 Omni 就绪生命周期事件重置其计数以允许重新自愈
  if ((retryCounts?.get(currentLocale) ?? 0) >= PENDING_LOCALE_MAX_RETRIES) {
    retryCounts?.delete(currentLocale)
  }

  for (const locale of locales) {
    const succeeded = await hydrateActiveControlledCodes(host, locale)
    if (succeeded) {
      retryCounts?.delete(locale)
      continue
    }
    const kept = recordPendingLocaleFailure(host, locale)
    if (kept) {
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: ${locale} 受控码补译未完成，已挂起至下一次 Omni 就绪事件重试`
      )
    }
  }
}

/**
 * 切至 zh-* 语种时，在补译完成回调内按 lastPinyinAliasEpoch 判断是否需对受控码关联文件分片标脏 pinyin_state = 0：
 * - 避免 zh-CN ↔ en-US 无变更往返反复全库重算；
 * - 若离开 zh-* 期间有新 zh-* 别名写入或发生 zh-CN ↔ zh-TW 切换，则原子标脏受控码关联文件。
 */
export function reconcileZhPinyinAfterLocaleSwitch(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  targetLocale: string
): boolean {
  const safeLocale = resolveHydrationLocale(targetLocale)
  if (!safeLocale.toLowerCase().startsWith('zh')) {
    return false
  }
  const currentZhEpoch = getZhAliasEpoch()
  const lastEpoch = host.getLastPinyinAliasEpoch?.() ?? -1
  const lastZhLocale = host.getLastPinyinZhLocale?.() ?? null

  if (lastEpoch === currentZhEpoch && lastZhLocale === safeLocale) {
    return false
  }

  // 首次初始化建立基线或检测到 epoch / zh 变体变化时标脏受控码关联文件
  const activeControlledRows = db
    .prepare(
      `SELECT DISTINCT code FROM (
         SELECT tag_code AS code FROM file_tag_relations
         WHERE tag_code GLOB 'omw.*' OR tag_code GLOB 'hownet.*' OR tag_code GLOB 'builtin.*'
         UNION
         SELECT tag_code AS code FROM file_chunk_tags
         WHERE tag_code GLOB 'omw.*' OR tag_code GLOB 'hownet.*' OR tag_code GLOB 'builtin.*'
       )`
    )
    .all() as Array<{ code: string }>

  let dirtied = false
  if (activeControlledRows.length > PINYIN_DIRTY_FULL_SCAN_THRESHOLD) {
    dirtied = markAllFilesPinyinDirty(db) > 0
  } else if (activeControlledRows.length > 0) {
    dirtied =
      markFilesPinyinDirtyForTagCodes(
        db,
        activeControlledRows.map(r => r.code)
      ) > 0
  }

  host.setLastPinyinAliasEpoch?.(currentZhEpoch)
  host.setLastPinyinZhLocale?.(safeLocale)
  return dirtied
}

/**
 * 补译当前已挂载但本语言缺规范名的受控码（差集回源 + canonical 行落 tag_aliases）。
 * 实施 per-locale singleflight + 原子 trailing `dirty` 重武装：
 * - 在途期间再次触发时置位 `dirty = true` 并复用在途 Promise；
 * - `finally` 内清理 `inFlight` 前原子消费 `dirty`，并在重试瞬间重新读取最新 `readDisplayLocale()` 与 `getDisplayLocaleEpoch()` 启动下一轮。
 */
export async function hydrateActiveControlledCodes(
  host: ConfigDbTaxonomyHost,
  language?: string
): Promise<boolean> {
  const db = databaseService.db
  if (!db) return false
  const safeLocale = resolveHydrationLocale(language ?? host.getCurrentLanguage())
  const inFlightAliasHydration = host.getInFlightAliasHydration()
  const existing =
    inFlightAliasHydration.get(safeLocale) ?? inFlightAliasHydration.values().next().value
  if (existing) {
    host.setActiveHydrationDirtyFlag?.(true)
    return existing
  }

  const task = ensureActiveControlledCodesHydrated(host, db, safeLocale)
    .then(succeeded => {
      if (succeeded && safeLocale.toLowerCase().startsWith('zh')) {
        try {
          reconcileZhPinyinAfterLocaleSwitch(host, db, safeLocale)
        } catch (err) {
          logger.warn(
            LogCategory.CONFIG,
            `ConfigDbManager: 切至 ${safeLocale} 后同步拼音标脏异常（不阻断补译）:`,
            err
          )
        }
      }
      return succeeded
    })
    .finally(() => {
      // 原子消费 trailing dirty（在清理 inFlight 前读取并复位，严禁闭包捕获首次触发的旧语种）
      const shouldRearm = Boolean(host.getActiveHydrationDirtyFlag?.())
      host.setActiveHydrationDirtyFlag?.(false)
      if (inFlightAliasHydration.get(safeLocale) === task) {
        inFlightAliasHydration.delete(safeLocale)
      }
      if (shouldRearm) {
        const latestLocale = resolveHydrationLocale(
          readDisplayLocale() || host.getCurrentLanguage()
        )
        const latestEpoch = getDisplayLocaleEpoch()
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 消费 trailing dirty，按最新语种重武装补译 (locale=${latestLocale}, localeEpoch=${latestEpoch})`
        )
        void hydrateActiveControlledCodes(host, latestLocale)
      }
    })
  inFlightAliasHydration.set(safeLocale, task)
  return task
}

/**
 * 闸门未开（Omni 未就绪）时只登记语种、不发请求；已开则立即补译并回挂失败语种。
 */
export function requestActiveControlledCodesHydration(
  host: ConfigDbTaxonomyHost,
  locale: string
): void {
  const safeLocale = resolveHydrationLocale(locale)
  const pendingLocales = host.getPendingAliasHydrationLocales()
  if (!host.isAliasHydrationGateOpen()) {
    pendingLocales.add(safeLocale)
    logger.debug(
      LogCategory.CONFIG,
      `ConfigDbManager: Omni 未就绪，${safeLocale} 受控码补译已挂起（就绪后一次性差集回源）`
    )
    return
  }
  void hydrateActiveControlledCodes(host, safeLocale).then(succeeded => {
    if (!succeeded) {
      recordPendingLocaleFailure(host, safeLocale)
    } else {
      host.getPendingAliasHydrationRetryCounts?.().delete(safeLocale)
    }
  })
}

/**
 * 扫描四源 UNION 活跃受控码并显式前置受控前缀过滤：
 * 1) file_tag_relations.tag_code
 * 2) file_chunk_tags.tag_code
 * 3) tag_path_ancestors.ancestor_code
 * 4) tag_paths.leaf_code（tag_paths < 5,000 行全量纳入；≥ 5,000 行退化为仅扫描活跃文件引用的 leaf_code）
 */
export function collectMissingActiveControlledCodes(
  db: Database.Database,
  safeLocale: string
): string[] {
  const tagPathsCnt =
    (db.prepare(`SELECT COUNT(*) AS cnt FROM tag_paths`).get() as { cnt: number } | undefined)
      ?.cnt ?? 0

  const tagPathsBranch =
    tagPathsCnt >= TAG_PATHS_FULL_SCAN_THRESHOLD
      ? `SELECT tp.leaf_code AS code
         FROM tag_paths tp
         JOIN file_tag_relations ftr ON ftr.path_id = tp.path_id
         WHERE (tp.leaf_code GLOB 'omw.*' OR tp.leaf_code GLOB 'hownet.*' OR tp.leaf_code GLOB 'builtin.*')`
      : `SELECT tp.leaf_code AS code
         FROM tag_paths tp
         WHERE (tp.leaf_code GLOB 'omw.*' OR tp.leaf_code GLOB 'hownet.*' OR tp.leaf_code GLOB 'builtin.*')`

  const rows = db
    .prepare(
      `SELECT DISTINCT active.code AS code FROM (
         SELECT ftr.tag_code AS code
         FROM file_tag_relations ftr
         WHERE (ftr.tag_code GLOB 'omw.*' OR ftr.tag_code GLOB 'hownet.*' OR ftr.tag_code GLOB 'builtin.*')
         UNION
         SELECT fct.tag_code AS code
         FROM file_chunk_tags fct
         WHERE (fct.tag_code GLOB 'omw.*' OR fct.tag_code GLOB 'hownet.*' OR fct.tag_code GLOB 'builtin.*')
         UNION
         SELECT tpa.ancestor_code AS code
         FROM tag_path_ancestors tpa
         WHERE (tpa.ancestor_code GLOB 'omw.*' OR tpa.ancestor_code GLOB 'hownet.*' OR tpa.ancestor_code GLOB 'builtin.*')
         UNION
         ${tagPathsBranch}
       ) active
       WHERE NOT EXISTS (
         SELECT 1 FROM tag_aliases ta
         WHERE ta.locale = ? AND ta.tag_code = active.code AND ta.is_canonical = 1
       )`
    )
    .all(safeLocale) as Array<{ code: string }>

  return rows.map(r => r.code)
}

/**
 * 切语言 / 启动 / 子进程重启 / Omni 恢复时的活跃受控码全量差集补译。
 * @returns 是否已达成终态（差集为空或全部分片成功落库）
 */
export async function ensureActiveControlledCodesHydrated(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  safeLocale: string,
  options?: TaxonomyAliasHydrateOptions
): Promise<boolean> {
  const resolvedLocale = resolveHydrationLocale(safeLocale)
  const missingCodes = collectMissingActiveControlledCodes(db, resolvedLocale)
  const res = await ensureCodesHydrated(host, db, missingCodes, resolvedLocale, options)
  return res.ok
}

/**
 * 按显式 code 列表分片（≤ 500 码/批）补齐目标语种规范名。
 * - 严禁跨增量调用复用 singleflight，避免丢码；
 * - 不在此处重复执行拼音标脏（已收口至 seedTagAliasesSingleTable 同事务内部）；
 * - 部分分片失败时，已成功分片的码照常返回 hydratedCodes，失败分片登记 pendingLocales，仅全成功返回 ok: true；
 * - 读修复路径（options.isReadRepair = true）受独立 readRepairUnavailableUntil (5s) 保护，绝不影响写侧熔断器。
 */
export async function ensureCodesHydrated(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  codes: Array<string | undefined | null>,
  locale: string,
  options?: TaxonomyAliasHydrateOptions
): Promise<HydrationDeltaResult> {
  const safeLocale = resolveHydrationLocale(locale)
  const controlled = Array.from(
    new Set(
      codes
        .map(code => (typeof code === 'string' ? code.trim() : ''))
        .filter(code => isControlledTagCode(code))
    )
  )
  if (controlled.length === 0 || !db) {
    return { ok: true, hydratedCodes: [] }
  }

  // 读修复专用熔断器：熔断期内快速失败，仅登记受影响 locale 入 pendingLocales，绝不干扰写侧
  if (options?.isReadRepair && (host.getReadRepairUnavailableUntil?.() ?? 0) > Date.now()) {
    host.getPendingAliasHydrationLocales?.().add(safeLocale)
    return { ok: false, hydratedCodes: [] }
  }

  const unresolvableCodeCache = host.getUnresolvableCodeCache()
  const startEpoch = host.getTaxonomySeedEpoch()
  const hydratedCodesSet = new Set<string>()
  let allChunksOk = true

  for (let offset = 0; offset < controlled.length; offset += HYDRATION_CHUNK_SIZE) {
    const chunk = controlled.slice(offset, offset + HYDRATION_CHUNK_SIZE)

    if (options?.isReadRepair && (host.getReadRepairUnavailableUntil?.() ?? 0) > Date.now()) {
      allChunksOk = false
      host.getPendingAliasHydrationLocales?.().add(safeLocale)
      break
    }

    const present = new Set(
      (
        db
          .prepare(
            `SELECT tag_code FROM tag_aliases
             WHERE locale = ? AND is_canonical = 1 AND tag_code IN (SELECT value FROM json_each(?))`
          )
          .all(safeLocale, JSON.stringify(chunk)) as Array<{ tag_code: string }>
      ).map(r => r.tag_code)
    )
    const unresolvable = unresolvableCodeCache.get(safeLocale)
    const missing = chunk.filter(code => !present.has(code) && !unresolvable?.has(code))
    if (missing.length === 0) continue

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
      if (startEpoch !== host.getTaxonomySeedEpoch()) {
        logger.debug(
          LogCategory.CONFIG,
          `ConfigDbManager: 语种代际已切换 (${startEpoch} -> ${host.getTaxonomySeedEpoch()})，丢弃过期受控码补译结果 (${safeLocale})`
        )
        break
      }

      if (rows === null) {
        allChunksOk = false
        if (options?.isReadRepair) {
          host.setReadRepairUnavailableUntil?.(Date.now() + READ_REPAIR_BREAKER_DURATION_MS)
        }
        host.getPendingAliasHydrationLocales?.().add(safeLocale)
        logger.warn(
          LogCategory.CONFIG,
          `ConfigDbManager: 显式受控码补译未返回数据 (${safeLocale}, count=${missing.length})，保留待重试状态、绝不入负缓存`
        )
        continue
      }

      if (rows.length > 0) {
        // zh-* 拼音标脏与 zhAliasEpoch 递增已原子收口至 seedTagAliasesSingleTable 同事务内部
        seedAliasRowsToSingleTable(db, safeLocale, rows)
        for (const r of rows) {
          if (r?.tag_code) hydratedCodesSet.add(r.tag_code)
        }
      }

      const returnedCodes = new Set(rows.map(r => r.tag_code))
      const unresolved = missing.filter(code => !returnedCodes.has(code))
      if (unresolved.length > 0) {
        let localeUnresolvable = unresolvableCodeCache.get(safeLocale)
        if (!localeUnresolvable) {
          localeUnresolvable = new Set<string>()
          unresolvableCodeCache.set(safeLocale, localeUnresolvable)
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
        `ConfigDbManager: 显式受控码补译分片 ${missing.length}→${rows.length} 行 (${safeLocale}), 耗时=${Date.now() - t0}ms`
      )
    } catch (err) {
      allChunksOk = false
      if (options?.isReadRepair) {
        host.setReadRepairUnavailableUntil?.(Date.now() + READ_REPAIR_BREAKER_DURATION_MS)
      }
      host.getPendingAliasHydrationLocales?.().add(safeLocale)
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 显式受控码补译失败:', err)
    }
  }

  if (hydratedCodesSet.size > 0) {
    try {
      databaseService.rebuildDebugTagViewsForLanguage(safeLocale)
    } catch (err) {
      logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 补译后重建调试视图失败:', err)
    }
  }

  return {
    ok: allChunksOk,
    hydratedCodes: Array.from(hydratedCodesSet)
  }
}
