import { LogCategory, logger } from '@firefly/shared'
import type Database from 'better-sqlite3'
import { databaseService } from '../database/database-service'
import { normalizeSupportedLocale, seedTagAliasesSingleTable } from '../database/database'
import { omniClient, OmniTagAliasRow } from '../../services/omni-client'
import type {
  ConfigDbTaxonomyHost,
  TaxonomyAliasHydrateOptions,
  TaxonomySeedAttemptOutcome
} from './config-db-host'

export const TAXONOMY_RETRY_DELAYS_MS = [1000, 4000, 16000] as const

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
 * ① 规范名写入前降级同 (locale,tag_code) 旧规范名；② 规范名 ON CONFLICT 保 count 不回退；
 * ③ 同义词冲突绝不降级既有规范名。所有 tag_code 经受控前缀过滤（撞 CHECK 物理免疫 _ext/user）。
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
 * 分表初值灌表（主设计 §2/§7）：
 * - 仅当目标语言分表**首次创建**（表为空）时，以 `source=dimension,tag` 拉受控分类树全集建表；
 * - 分表已有数据（含运行时动态/_ext 词）一律幂等跳过，绝不回源——防止启动重复请求 Omni、
 *   也防止把其它语言分表的运行时词倒灌进来。
 * 分类树外的词库开放概念不在启动期灌入（防 13 万词膨胀），由运行时「首见回源」按需补镜像。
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
  const safeLocale = normalizeSupportedLocale(currentLanguage)
  const existingCnt =
    (
      db.prepare(`SELECT COUNT(*) AS cnt FROM tag_aliases WHERE locale = ?`).get(safeLocale) as
        { cnt: number } | undefined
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
  const safeLocale = normalizeSupportedLocale(language)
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
  const safeLocale = normalizeSupportedLocale(language)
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
    // 已有基础种子时仍需补译本库活跃但缺该 locale 规范名的受控码（切语言 <1ms 差集）。
    // ⚠️ 启动瞬间 Omni 尚未监听（ECONNREFUSED），此处只登记挂起、不发请求：
    //    由 Omni 就绪事件驱动 requestActiveControlledCodesHydration 一次性差集回源并落库。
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
  // 基础种子后补译本库已挂载活跃码（切语言场景）；此时 Omni 已实证可用，闸门直接放行
  host.setAliasHydrationGateOpen(true)
  await ensureActiveControlledCodesHydrated(host, db, safeLocale, options)
  return { succeeded: true, stopRetry: false }
}

/**
 * Omni 就绪（首次启动 / 崩溃重启 / 实例接管）后放行受控码补译，并冲刷启动期挂起的语种。
 *
 * 为什么不在启动期直接补译：启动瞬间 Omni 尚未监听（ECONNREFUSED / fetch failed），
 * 而该链路自带 bypassEnsureRunning 不会主动拉起引擎，等于每次启动都白打一次 530 码批次请求；
 * 改由本事件驱动后，「启动一次 → 就绪后补一次 → 差集归零」，后续启动零请求。
 */
export async function onOmniAliasHydrationReady(host: ConfigDbTaxonomyHost): Promise<void> {
  host.setAliasHydrationGateOpen(true)
  const db = databaseService.db
  if (!db) return
  const pendingLocales = host.getPendingAliasHydrationLocales()
  const locales = new Set(pendingLocales)
  pendingLocales.clear()
  // 当前语言始终补一次：兼容「从未触发过 seed」的边缘时序（差集为空时零请求）
  locales.add(normalizeSupportedLocale(host.getCurrentLanguage()))
  for (const locale of locales) {
    const succeeded = await hydrateActiveControlledCodes(host, locale)
    if (succeeded) continue
    pendingLocales.add(locale)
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
export async function hydrateActiveControlledCodes(
  host: ConfigDbTaxonomyHost,
  language?: string
): Promise<boolean> {
  const db = databaseService.db
  if (!db) return false
  const safeLocale = normalizeSupportedLocale(language ?? host.getCurrentLanguage())
  const inFlightAliasHydration = host.getInFlightAliasHydration()
  const existing = inFlightAliasHydration.get(safeLocale)
  if (existing) return existing
  const task = ensureActiveControlledCodesHydrated(host, db, safeLocale).finally(() => {
    if (inFlightAliasHydration.get(safeLocale) === task) {
      inFlightAliasHydration.delete(safeLocale)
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
  const safeLocale = normalizeSupportedLocale(locale)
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
    if (!succeeded) pendingLocales.add(safeLocale)
  })
}

/**
 * Issue 02 Step 5：切语言后 < 1ms 精准补译活跃受控码。
 * 经 tag_path_ancestors 单句 SQL 提取本库已挂载、但新 locale 尚缺 is_canonical=1 的受控码，
 * 一次性向 Omni 批量拉取规范名落单表（仅差集，绝不 13 万全库膨胀）。
 * @returns 是否已达成终态（差集为空或成功落库）
 */
export async function ensureActiveControlledCodesHydrated(
  host: ConfigDbTaxonomyHost,
  db: Database.Database,
  safeLocale: string,
  options?: TaxonomyAliasHydrateOptions
): Promise<boolean> {
  // 单句 UNION 合并文件级 tag_path_ancestors 与视频时间轴 file_chunk_tags 中的受控码，
  // 切语言时由 SQLite 直接去重差集补译，避免画面时间轴回退显示落库时的中文名
  const missing = db
    .prepare(
      `SELECT DISTINCT active.code AS code FROM (
         SELECT tpa.ancestor_code AS code
         FROM tag_path_ancestors tpa
         WHERE (tpa.ancestor_code GLOB 'omw.*' OR tpa.ancestor_code GLOB 'hownet.*' OR tpa.ancestor_code GLOB 'builtin.*')
         UNION
         SELECT fct.tag_code AS code
         FROM file_chunk_tags fct
         WHERE (fct.tag_code GLOB 'omw.*' OR fct.tag_code GLOB 'hownet.*' OR fct.tag_code GLOB 'builtin.*')
       ) active
       WHERE NOT EXISTS (
         SELECT 1 FROM tag_aliases ta
         WHERE ta.locale = ? AND ta.tag_code = active.code AND ta.is_canonical = 1
       )`
    )
    .all(safeLocale) as Array<{ code: string }>

  return ensureCodesHydrated(
    host,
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
export async function ensureCodesHydrated(
  host: ConfigDbTaxonomyHost,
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
  const present = new Set(
    (
      db
        .prepare(
          `SELECT tag_code FROM tag_aliases
           WHERE locale = ? AND is_canonical = 1 AND tag_code IN (SELECT value FROM json_each(?))`
        )
        .all(safeLocale, JSON.stringify(controlled)) as Array<{ tag_code: string }>
    ).map(r => r.tag_code)
  )
  const unresolvableCodeCache = host.getUnresolvableCodeCache()
  const unresolvable = unresolvableCodeCache.get(safeLocale)
  const missing = controlled.filter(code => !present.has(code) && !unresolvable?.has(code))
  if (missing.length === 0) return true

  const startEpoch = host.getTaxonomySeedEpoch()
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
      seedAliasRowsToSingleTable(db, safeLocale, rows)
      // 视图规范名子查询依赖单表 canonical 行，补译后立即重建（语言白名单由视图内部负责）
      databaseService.rebuildDebugTagViewsForLanguage(safeLocale)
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
      `ConfigDbManager: 显式受控码补译 ${missing.length}→${rows.length} 行 (${safeLocale}), 耗时=${Date.now() - t0}ms`
    )
    return true
  } catch (err) {
    // 补译失败不阻塞切语言/回灌（离线可降级到 code slug），显式告警不静默吞且不入负缓存
    logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 显式受控码补译失败:', err)
    return false
  }
}
