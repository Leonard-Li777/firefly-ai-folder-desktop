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
