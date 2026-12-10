import type Database from 'better-sqlite3'
import type { LocalWorkflowRecord } from '../database/dao/modular-resource-dao'

export interface TaxonomySeedAttemptOutcome {
  succeeded: boolean
  stopRetry: boolean
}

export interface TaxonomyAliasHydrateOptions {
  timeoutMs?: number
  retries?: number
  bypassEnsureRunning?: boolean
  /** 读修复路径标记：单次瞬时失败即置 readRepairUnavailableUntil (5s)，与写侧熔断器完全物理隔离 */
  isReadRepair?: boolean
}

/** 主进程差集补译返回契约（zh-* 补译写入别名时已于 seedTagAliasesSingleTable 同事务原子置位 files.pinyin_state = 0） */
export interface HydrationDeltaResult {
  ok: boolean
  hydratedCodes: string[]
}

export interface ConfigDbTaxonomyHost {
  getCurrentLanguage(): string
  getTaxonomySeedEpoch(): number
  getInFlightSeedPromises(): Map<string, Promise<TaxonomySeedAttemptOutcome>>
  getUnresolvableCodeCache(): Map<string, Set<string>>
  setTaxonomyRetryTimer(timer: NodeJS.Timeout | null): void
  clearTaxonomyRetryTimer(): void
  isAliasHydrationGateOpen(): boolean
  setAliasHydrationGateOpen(open: boolean): void
  getPendingAliasHydrationLocales(): Set<string>
  getInFlightAliasHydration(): Map<string, Promise<boolean>>
  /** 每个 locale 在当前恢复周期内的连续失败重试计数（上限 3 次，超限移出记 warn） */
  getPendingAliasHydrationRetryCounts?(): Map<string, number>
  /** ensureActiveControlledCodesHydrated 原子 trailing dirty 标志（在途再触发时置位，finally 重读最新语种补跑） */
  getActiveHydrationDirtyFlag?(): boolean
  setActiveHydrationDirtyFlag?(dirty: boolean): void
  /** 读修复专用熔断截止时间戳（ms），与写侧 writePreResolveUnavailableUntil 物理隔离 */
  getReadRepairUnavailableUntil?(): number
  setReadRepairUnavailableUntil?(until: number): void
  /** 上次完成拼音对齐时的 zhAliasEpoch 与中文 locale（避免无变更往返全库重算） */
  getLastPinyinAliasEpoch?(): number
  setLastPinyinAliasEpoch?(epoch: number): void
  getLastPinyinZhLocale?(): string | null
  setLastPinyinZhLocale?(locale: string | null): void
  /** 上次感知到的 semantic.pack 版本号（变更时清空正负缓存与 unresolvableCodes） */
  getLastSemanticPackVersion?(): string | null
  setLastSemanticPackVersion?(version: string | null): void
}

export interface ConfigDbDimensionsAndWorkflowsHost {
  getCurrentLanguage(): string
  getFileDimensionsCache(): Array<any>
  setFileDimensionsCache(dims: Array<any>): void
  getLocalWorkflowsCache(): LocalWorkflowRecord[]
  setLocalWorkflowsCache(workflows: LocalWorkflowRecord[]): void
  getConfigFilePath(filename: string): string
  ensureUniversalGeneralWorkflowInDb(db?: Database.Database): LocalWorkflowRecord
  loadDimensionsFromAuthority(language: string, db?: Database.Database): Array<any>
  getFileDimensions(): Array<any>
}

export interface ConfigDbCloudSyncHost {
  getCurrentLanguage(): string
  loadAllConfigsFromDb(db: Database.Database): void
  broadcastConfigUpdate(): void
}
