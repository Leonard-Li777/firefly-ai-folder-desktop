/**
 * 萤核千寻 → 完整版纯净空库原子热继承（场景 A）
 */

import crypto from 'crypto'
import fs from 'fs'
import path from 'path'

export type AlightImportState = 'not_started' | 'importing' | 'imported' | 'declined' | 'n/a'

export interface FullDbPristineCheck {
  filesCount: number
  userWorkspacesCount: number
  installedExtensionsCount: number
  hasManualBusinessSettings: boolean
  region: 'cn' | 'intl'
}

export interface AlightImportStateStore {
  getState(): AlightImportState
  setState(next: AlightImportState): void
  setEmbeddingProfile?(profile: string): void
}

export interface SqliteLikeDb {
  pragma(sql: string, options?: { simple?: boolean }): unknown
  prepare(sql: string): { all(...args: unknown[]): unknown[]; get(...args: unknown[]): unknown }
  backup(destinationFile: string): Promise<unknown>
  close(): void
}

export interface SidecarReconcileInput {
  expectedVectorCount: number
  expectedGeneration: number
  sidecarVectorCount: number | null
  sidecarGeneration: number | null
  sidecarPath: string
}

export interface SidecarReconcileResult {
  reused: boolean
  needsRebuild: boolean
  reason?: string
}

export interface ModelAssetSpec {
  moduleId: string
  version: string
  sha256: string
  dim: number
  sourceFilePath: string
  targetFilePath: string
}

export interface ModelReregisterResult {
  registered: boolean
  method?: 'hardlink' | 'staged_copy'
  fallbackToDownload?: boolean
  reason?: string
}

export interface AlightInheritanceOptions {
  appDataDir: string
  targetDbPath: string
  region: 'cn' | 'intl'
  pristine: FullDbPristineCheck
  stateStore: AlightImportStateStore
  targetMaxMigrationVersion: number
  targetKnownMigrations?: Set<string>
  userDeclined?: boolean
  openDb: (dbPath: string, options?: { readonly?: boolean; timeout?: number }) => SqliteLikeDb
  closeTargetConnections: () => Promise<void> | void
  runForwardMigrations: (tempDb: SqliteLikeDb, fromVersion: number) => Promise<void> | void
  sidecar?: SidecarReconcileInput
  bundledModel?: ModelAssetSpec
  probeSidecarExclusiveLock?: () => Promise<boolean> | boolean
}

export interface AlightInheritanceResult {
  ok: boolean
  state: AlightImportState
  reason:
    | 'imported'
    | 'declined'
    | 'not_pristine'
    | 'already_terminal'
    | 'source_not_found'
    | 'schema_version_skew'
    | 'source_locked'
    | 'migration_or_io_failed'
  userMessage?: string
  cleanedStaleTempDb?: boolean
  sidecarResult?: SidecarReconcileResult
  modelResult?: ModelReregisterResult
}

export function resolveAlightSourceDbPath(appDataDir: string, region: 'cn' | 'intl'): string {
  return path.join(appDataDir, 'firefly-alight_v1', `firefly-ai-folder_v4_${region}.db`)
}

export function resolveImportingDbPath(targetDbPath: string): string {
  return `${targetDbPath}.importing.db`
}

export function isFullDbPristine(check: FullDbPristineCheck): boolean {
  return (
    check.filesCount === 0 &&
    check.userWorkspacesCount === 0 &&
    check.installedExtensionsCount === 0 &&
    !check.hasManualBusinessSettings
  )
}

function cleanupTempArtifacts(importingDbPath: string): boolean {
  let cleaned = false
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${importingDbPath}${suffix}`
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true })
      cleaned = true
    }
  }
  return cleaned
}

function computeFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex').toLowerCase()
}

export function reconcileSidecarCache(input: SidecarReconcileInput): SidecarReconcileResult {
  try {
    if (!fs.existsSync(input.sidecarPath)) {
      return { reused: false, needsRebuild: true, reason: 'sidecar_missing' }
    }
    if (
      input.sidecarVectorCount !== input.expectedVectorCount ||
      input.sidecarGeneration !== input.expectedGeneration
    ) {
      return { reused: false, needsRebuild: true, reason: 'sidecar_mismatch' }
    }
    return { reused: true, needsRebuild: false }
  } catch (err) {
    console.warn('[alight-inheritance] sidecar probe failed, will rebuild:', err)
    return { reused: false, needsRebuild: true, reason: 'sidecar_probe_error' }
  }
}

export function reregisterBundledModel(
  spec: ModelAssetSpec,
  stateStore: AlightImportStateStore
): ModelReregisterResult {
  if (!spec.sourceFilePath || !fs.existsSync(spec.sourceFilePath)) {
    return { registered: false, fallbackToDownload: true, reason: 'source_model_missing' }
  }
  const actualSha = computeFileSha256(spec.sourceFilePath)
  if (actualSha !== spec.sha256.toLowerCase()) {
    return { registered: false, fallbackToDownload: true, reason: 'source_model_sha256_mismatch' }
  }

  fs.mkdirSync(path.dirname(spec.targetFilePath), { recursive: true })
  let method: 'hardlink' | 'staged_copy' = 'hardlink'
  try {
    if (fs.existsSync(spec.targetFilePath)) fs.rmSync(spec.targetFilePath, { force: true })
    fs.linkSync(spec.sourceFilePath, spec.targetFilePath)
  } catch (linkErr) {
    console.warn('[alight-inheritance] hardlink failed, falling back to staged copy:', linkErr)
    method = 'staged_copy'
    const stagedPath = `${spec.targetFilePath}.staging.${process.pid}`
    fs.copyFileSync(spec.sourceFilePath, stagedPath)
    if (computeFileSha256(stagedPath) !== spec.sha256.toLowerCase()) {
      fs.rmSync(stagedPath, { force: true })
      return { registered: false, fallbackToDownload: true, reason: 'staged_copy_sha256_mismatch' }
    }
    fs.renameSync(stagedPath, spec.targetFilePath)
  }

  stateStore.setEmbeddingProfile?.('gemma_unified')
  return { registered: true, method }
}

export function computeVideoContinuationPlan(
  videoDurationSec: number,
  existingAnalyzedEndSec: number,
  fullEditionLimitSec: number
): {
  needsContinuation: boolean
  recomputeExistingRange: false
  existingPreservedRange: [number, number]
  appendRange: [number, number] | null
} {
  const effectiveTargetEnd = Math.min(videoDurationSec, fullEditionLimitSec)
  const preservedEnd = Math.max(0, Math.min(existingAnalyzedEndSec, effectiveTargetEnd))
  if (effectiveTargetEnd <= preservedEnd) {
    return {
      needsContinuation: false,
      recomputeExistingRange: false,
      existingPreservedRange: [0, preservedEnd],
      appendRange: null
    }
  }
  return {
    needsContinuation: true,
    recomputeExistingRange: false,
    existingPreservedRange: [0, preservedEnd],
    appendRange: [preservedEnd, effectiveTargetEnd]
  }
}

export async function runAlightPristineInheritance(
  options: AlightInheritanceOptions
): Promise<AlightInheritanceResult> {
  const {
    appDataDir,
    targetDbPath,
    region,
    pristine,
    stateStore,
    targetMaxMigrationVersion,
    targetKnownMigrations,
    userDeclined,
    openDb,
    closeTargetConnections,
    runForwardMigrations,
    sidecar,
    bundledModel,
    probeSidecarExclusiveLock
  } = options

  const importingDbPath = resolveImportingDbPath(targetDbPath)
  let cleanedStaleTempDb = false

  if (stateStore.getState() === 'importing') {
    cleanedStaleTempDb = cleanupTempArtifacts(importingDbPath)
    stateStore.setState('not_started')
  }

  const currentState = stateStore.getState()
  if (currentState === 'imported' || currentState === 'declined' || currentState === 'n/a') {
    return { ok: true, state: currentState, reason: 'already_terminal', cleanedStaleTempDb }
  }

  if (!isFullDbPristine(pristine) || pristine.region !== region) {
    stateStore.setState('n/a')
    return { ok: false, state: 'n/a', reason: 'not_pristine', cleanedStaleTempDb }
  }

  if (userDeclined) {
    stateStore.setState('declined')
    return { ok: false, state: 'declined', reason: 'declined', cleanedStaleTempDb }
  }

  const sourceDbPath = resolveAlightSourceDbPath(appDataDir, region)
  if (!fs.existsSync(sourceDbPath)) {
    return { ok: false, state: 'not_started', reason: 'source_not_found', cleanedStaleTempDb }
  }

  let sourceVersion = 0
  let roDb: SqliteLikeDb | null = null
  try {
    roDb = openDb(sourceDbPath, { readonly: true, timeout: 200 })
    const rawVersion = roDb.pragma('user_version', { simple: true })
    sourceVersion = typeof rawVersion === 'number' ? rawVersion : Number(rawVersion) || 0

    if (sourceVersion > targetMaxMigrationVersion) {
      return {
        ok: false,
        state: 'not_started',
        reason: 'schema_version_skew',
        userMessage: '萤核千寻版本较新，请先升级萤核完整版',
        cleanedStaleTempDb
      }
    }

    if (targetKnownMigrations && targetKnownMigrations.size > 0) {
      try {
        const rows = roDb.prepare('SELECT name FROM schema_migrations').all() as Array<{
          name?: string
        }>
        if (rows.some(r => r.name && !targetKnownMigrations.has(r.name))) {
          return {
            ok: false,
            state: 'not_started',
            reason: 'schema_version_skew',
            userMessage: '萤核千寻版本较新，请先升级萤核完整版',
            cleanedStaleTempDb
          }
        }
      } catch (err) {
        if (!/no such table/i.test(String((err as Error)?.message ?? err))) {
          throw err
        }
        // 表不存在时以 user_version 为准
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/SQLITE_BUSY|database is locked/i.test(msg)) {
      return {
        ok: false,
        state: 'not_started',
        reason: 'source_locked',
        userMessage: '请先退出萤核千寻后再继续导入',
        cleanedStaleTempDb
      }
    }
    return {
      ok: false,
      state: 'not_started',
      reason: 'migration_or_io_failed',
      userMessage: msg,
      cleanedStaleTempDb
    }
  } finally {
    roDb?.close()
  }

  if (probeSidecarExclusiveLock) {
    const sidecarFree = await probeSidecarExclusiveLock()
    if (!sidecarFree) {
      return {
        ok: false,
        state: 'not_started',
        reason: 'source_locked',
        userMessage: '请先退出萤核千寻后再继续导入',
        cleanedStaleTempDb
      }
    }
  }

  stateStore.setState('importing')
  let rwSource: SqliteLikeDb | null = null
  let tempDb: SqliteLikeDb | null = null
  try {
    rwSource = openDb(sourceDbPath, { readonly: false, timeout: 200 })
    rwSource.pragma('busy_timeout = 200')
    const ckpt = rwSource.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy?: number }>
    if (Array.isArray(ckpt) && ckpt[0] && typeof ckpt[0].busy === 'number' && ckpt[0].busy !== 0) {
      stateStore.setState('not_started')
      return {
        ok: false,
        state: 'not_started',
        reason: 'source_locked',
        userMessage: '请先退出萤核千寻后再继续导入',
        cleanedStaleTempDb
      }
    }

    cleanupTempArtifacts(importingDbPath)
    fs.mkdirSync(path.dirname(importingDbPath), { recursive: true })
    await rwSource.backup(importingDbPath)
    rwSource.close()
    rwSource = null

    tempDb = openDb(importingDbPath, { readonly: false, timeout: 1000 })
    await runForwardMigrations(tempDb, sourceVersion)
    const quickCheck = String(tempDb.pragma('quick_check', { simple: true }) || '')
    if (quickCheck.toLowerCase() !== 'ok') {
      throw new Error(`PRAGMA quick_check failed: ${quickCheck}`)
    }
    tempDb.close()
    tempDb = null

    await closeTargetConnections()
    for (const suffix of ['-wal', '-shm']) {
      const side = `${targetDbPath}${suffix}`
      if (fs.existsSync(side)) fs.rmSync(side, { force: true })
    }
    fs.renameSync(importingDbPath, targetDbPath)
  } catch (err) {
    tempDb?.close()
    rwSource?.close()
    cleanupTempArtifacts(importingDbPath)
    stateStore.setState('not_started')
    const msg = err instanceof Error ? err.message : String(err)
    if (/SQLITE_BUSY|database is locked/i.test(msg)) {
      return {
        ok: false,
        state: 'not_started',
        reason: 'source_locked',
        userMessage: '请先退出萤核千寻后再继续导入',
        cleanedStaleTempDb
      }
    }
    return {
      ok: false,
      state: 'not_started',
      reason: 'migration_or_io_failed',
      userMessage: msg,
      cleanedStaleTempDb
    }
  }

  const sidecarResult = sidecar ? reconcileSidecarCache(sidecar) : undefined
  const modelResult = bundledModel ? reregisterBundledModel(bundledModel, stateStore) : undefined

  stateStore.setState('imported')
  return {
    ok: true,
    state: 'imported',
    reason: 'imported',
    cleanedStaleTempDb,
    sidecarResult,
    modelResult
  }
}
