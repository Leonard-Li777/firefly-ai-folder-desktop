import type Database from 'better-sqlite3'
import type { TagProvenanceGroup } from '@firefly/shared'
import type { IdleTaskHandle } from '@pro/perf/scheduler'

export interface IdleCheckpointRecord {
  busy: number
  log: number
  checkpointed: number
  reason: string
  at: number
}

/**
 * Narrow host interface exposed by DatabaseQueryProxyMixin to its decomposed submodules.
 * Keeps module dependencies strictly acyclic (query-proxy -> submodules -> query-proxy-host).
 */
export interface DatabaseQueryProxyHost {
  readonly db: Database.Database | null
  readonly dbPath?: string
  readonly currentLanguage: string
  readonly isBodyFtsContentless?: boolean
  readonly isIntegrityCheckRunning?: boolean
  readonly isQuarantined?: boolean
  acquireMaintenanceLock?: () => boolean
  releaseMaintenanceLock?: () => void
  cancelScheduledFtsBodyBackfill?: () => void
  assertNotQuarantined?: () => void
  addDirectory(dirPath: string, existingWorkspaceId?: number): Promise<number>
  findRootWorkspaceDirectory(p: string): Promise<{ id?: number } | null>
  clearDimensionsCache(): void
  resolveDimensionCode(dimensionId?: number | string, dimensionName?: string): string | null
  resolveTagCode(tagName: string, viaParentCode?: string): string | null
  resolveBatchTagProvenanceGroup(
    tagCode: string,
    viaParentCode?: string,
    isControlled?: boolean
  ): TagProvenanceGroup
  resolveBatchTagScopeMode(
    parentCode: string,
    cache: Map<string, 'single' | 'multi' | 'skip'>,
    db: Database.Database
  ): 'single' | 'multi' | 'skip'
  scheduleIdleCheckpoint(reason: string): void
  getIdleCheckpointHandle(): IdleTaskHandle | null
  setIdleCheckpointHandle(handle: IdleTaskHandle | null): void
  incrementIdleCheckpointCount(): number
  getLastIdleCheckpointRecord(): IdleCheckpointRecord | null
  setLastIdleCheckpointRecord(record: IdleCheckpointRecord | null): void
}
