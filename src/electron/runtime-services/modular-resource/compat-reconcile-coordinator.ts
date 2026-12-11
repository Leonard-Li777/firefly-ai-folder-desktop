/**
 * Desktop 升级/回退后冷启动分层体检、极简 2 字段缓存、运行期分级写回与受限自动升级协调器
 * (v1.9 Spec §2.3, §3.3, §3.4, §3.5, Ticket 06)
 *
 * 核心不变量：
 * 1. 零 SQLite Migration：快照持久化为 2 字段 JSON `{ preflightBuildId, verdicts }`（tmp + fsync + rename）；
 * 2. 双因子命中：仅当 `preflightBuildId` 与 `fingerprint` 同时匹配时复水旧 verdict，隔离态绝不复活；
 * 3. 指纹防污染：`fingerprint` 仅覆盖排序必需文件 `relPath:size` + `.ffpc` 前 <= 178B 头部哈希 + 小元数据哈希，
 *    不含 `install_state` / `mtime` 且彻底排除 `*.pending-apply`；
 * 4. 减法白名单：`mountable = valid_verdicts \ check_failed`，健康模块共享的健康资源不被不兼容模块误杀；
 * 5. 自动升级严格受限：仅消费启动期未挂载的 `upgrade_required` 资源，绝不处理 `check_failed` 或运行期刚写回的资源。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import type { Database } from 'better-sqlite3'
import {
  logger,
  LogCategory,
  BUILTIN_MODULE_CATALOG_META,
  BUILTIN_PLUGIN_CATALOG_META,
  DESKTOP_PLUGIN_CONTRACT_RANGE,
  compareSemver,
  evaluatePluginCompatibility,
  mapDiagnosticToOfflineImportErrorCode,
  type DesktopCompatSnapshot,
  type DesktopCompatVerdictEntry,
  type ModuleAutoUpgradeState,
  type ModuleRuntimeCompatStatus,
  type OfflineImportUserErrorCode,
  type PendingApplyMeta,
  type PreflightItemResult,
  type VisualVocabHashPolicy
} from '@firefly/shared'
import {
  discardPendingApplyDir,
  isPendingApplyPath,
  isWindowsBusyError,
  readPendingApplyMeta,
  renameDirWithRetry,
  stagePendingApplyDirectory,
  PENDING_APPLY_META_FILENAME,
  PENDING_APPLY_SUFFIX
} from '../system/visual-vocab-txn'
import {
  PreflightBatchError,
  buildPreflightBatchRequest,
  runPreflightBatch,
  type PreflightBatchFn
} from './preflight-batch-client'
import { pluginAdmissionMutex, type PluginAdmissionLockToken } from './plugin-admission-mutex'

/** `.ffpc` 头部参与指纹计算的最大字节数（v1.9 §3.3） */
export const FFPC_HEADER_FINGERPRINT_BYTES = 178

/** 快照文件名 */
export const DESKTOP_COMPAT_SNAPSHOT_FILENAME = 'desktop_compat_snapshot.json'

/** 需要计入资源指纹的小元数据文件白名单 */
const FINGERPRINT_SMALL_META_FILES = ['.ready.json', 'current.json', 'vocab_v.meta.json'] as const

/** 运行期 /api/v1/engine/status 冻结遥测契约 (v1.9 §3.4，对齐 Rust plugin_dir::RejectedMount 与 omni-vision::VisualTaggerEncoderSlotHealth) */
export interface EngineStatusCompatTelemetry {
  mountManifest?: {
    mountedResources?: string[]
    rejectedMounts?: Array<{
      resourceId: string
      /** Rust omni-core `RejectedMount.reason` 原生字段 */
      reason?: string
      /** 可选结构化错误码（向后兼容历史/测试字段） */
      reasonCode?: string
      dir?: string
      detail?: string
    }>
  }
  visualVocab?: {
    activeVocabStatus?: string | null
    byEncoder?: Record<
      string,
      {
        /** Rust omni-vision `VisualTaggerEncoderSlotHealth` 原生字段 */
        encoderId?: number
        status?: string
        vocabStatus?: string | null
        code?: string
        error?: string
        /** 可选显式 resourceId / reasonCode / state（向后兼容测试桩） */
        resourceId?: string
        state?: string
        reasonCode?: string
        detail?: string
      }
    >
  }
}

/** 从 SSOT `BUILTIN_PLUGIN_CATALOG_META` 动态反查 `encoderId -> resourceId` */
function resolveResourceIdByEncoderId(encoderId: number): string | undefined {
  if (!Number.isFinite(encoderId)) return undefined
  for (const [resourceId, meta] of Object.entries(BUILTIN_PLUGIN_CATALOG_META)) {
    if ((meta as { encoderId?: number }).encoderId === encoderId) {
      return resourceId
    }
  }
  return undefined
}

/** 损坏/不兼容类运行期拒绝原因（触发持久化 verdicts[r] = upgrade_required） */
const PERSISTENT_CORRUPT_REASON_CODES = new Set([
  'ASSET_CORRUPT',
  'VISUAL_VOCAB_STALE',
  'VISUAL_VOCAB_CORRUPT',
  'VISUAL_VOCAB_HASH_MISMATCH',
  'DECRYPT_FAILED',
  'FFPC_KEY_EPOCH_TOO_OLD',
  'FFPC_KEY_EPOCH_TOO_NEW',
  'FFPC_HEADER_CORRUPT',
  'FFPC_MAGIC_INVALID',
  'INTEGRITY_MISMATCH',
  'MANIFEST_INVALID',
  'PLUGIN_CONTRACT_TOO_OLD',
  'PLUGIN_CONTRACT_TOO_NEW',
  'PLUGIN_INCOMPATIBLE_DESKTOP_VERSION'
])

/** 瞬时故障类原因（仅标内存态 check_failed，不污染持久化快照） */
const TRANSIENT_FAILURE_REASON_CODES = new Set([
  'IO_TIMEOUT',
  'TEMP_BUSY',
  'ENGINE_STARTING',
  'LOCAL_RUNTIME_UNAVAILABLE',
  'EBUSY',
  'EPERM'
])

/**
 * 计算 `omni-server` 目录下主二进制与同目录原生库的聚合摘要（排序 `(relPath, size, mtimeMs)`）
 */
export function computeOmniBinaryDigest(exePath?: string): string {
  if (!exePath || !fs.existsSync(exePath)) {
    return 'no-omni-binary'
  }
  try {
    const dir = path.dirname(exePath)
    const exeName = path.basename(exePath).toLowerCase()
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    const relevant: string[] = []
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const lower = entry.name.toLowerCase()
      const isNativeLib =
        lower === exeName ||
        lower.endsWith('.dll') ||
        lower.endsWith('.so') ||
        lower.endsWith('.dylib') ||
        lower.endsWith('.node') ||
        lower.endsWith('.exe')
      if (!isNativeLib) continue
      const fullPath = path.join(dir, entry.name)
      try {
        const st = fs.statSync(fullPath)
        relevant.push(`${entry.name}:${st.size}:${Math.trunc(st.mtimeMs)}`)
      } catch {}
    }
    relevant.sort()
    return crypto.createHash('sha256').update(relevant.join('|')).digest('hex').slice(0, 16)
  } catch {
    return 'omni-digest-err'
  }
}

/**
 * 计算当前内置插件目录摘要
 */
export function computeBuiltinCatalogHash(): string {
  const keys = Object.keys(BUILTIN_PLUGIN_CATALOG_META).sort()
  const resourcePayload = keys.map(k => {
    const m = (BUILTIN_PLUGIN_CATALOG_META as Record<string, any>)[k]
    const vMeta = m?.visualVocabMeta
    return {
      k,
      minV: m?.minCompatiblePluginVersion ?? '',
      matrixSha256: vMeta?.matrixSha256 ?? '',
      metaSha256: vMeta?.metaSha256 ?? '',
      bakeRev: vMeta?.bakeRevision ?? 0,
      minBakeRev: vMeta?.minBakeRevision ?? 0
    }
  })
  const modKeys = Object.keys(BUILTIN_MODULE_CATALOG_META).sort()
  const modulePayload = modKeys.map(k => ({
    k,
    v: (BUILTIN_MODULE_CATALOG_META as Record<string, any>)[k]?.version ?? ''
  }))
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ r: resourcePayload, m: modulePayload }))
    .digest('hex')
    .slice(0, 16)
}

/**
 * 计算 `preflightBuildId = sha256(desktopVersion + '|' + omniBinarySha256 + '|' + builtinCatalogHash).slice(0, 16)`
 */
export function computePreflightBuildId(opts: {
  desktopVersion: string
  exePath?: string
  omniBinarySha256?: string
  builtinCatalogHash?: string
}): string {
  const omniDigest = opts.omniBinarySha256 ?? computeOmniBinaryDigest(opts.exePath)
  const catalogDigest = opts.builtinCatalogHash ?? computeBuiltinCatalogHash()
  return crypto
    .createHash('sha256')
    .update(`${opts.desktopVersion}|${omniDigest}|${catalogDigest}`)
    .digest('hex')
    .slice(0, 16)
}

/**
 * 读取文件前 `<= 178B` 并返回 SHA-256 hex（空文件返回空串哈希）
 */
function computeFileHeader178Sha256(filePath: string): string {
  const fd = fs.openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(FFPC_HEADER_FINGERPRINT_BYTES)
    const bytesRead = fs.readSync(fd, buf, 0, FFPC_HEADER_FINGERPRINT_BYTES, 0)
    return crypto.createHash('sha256').update(buf.subarray(0, bytesRead)).digest('hex')
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * 计算单资源防污染指纹（排除 `install_state`、`mtime`、`*.pending-apply`）：
 * 覆盖排序资产文件 `(relPath:size:ffpcHeader178Sha256OrEmpty)` + `.ready.json` / `current.json` / `vocab_v.meta.json` 内容哈希。
 */
export function computeResourceCompatFingerprint(resourceDir: string): string {
  if (!resourceDir || !fs.existsSync(resourceDir) || isPendingApplyPath(resourceDir)) {
    return 'missing'
  }
  const stat = fs.statSync(resourceDir)
  if (!stat.isDirectory()) {
    const headerHash = resourceDir.toLowerCase().endsWith('.ffpc')
      ? computeFileHeader178Sha256(resourceDir)
      : ''
    return crypto
      .createHash('sha256')
      .update(`${path.basename(resourceDir)}:${stat.size}:${headerHash}`)
      .digest('hex')
      .slice(0, 16)
  }

  const fileEntries: string[] = []
  const metaHashes: string[] = []

  const walk = (curDir: string, relPrefix: string) => {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (isPendingApplyPath(entry.name)) continue
      if (
        entry.name.startsWith('.tmp-') ||
        entry.name.startsWith('.staging-') ||
        entry.name.startsWith('.backup-') ||
        entry.name.startsWith('.deleting-') ||
        entry.name.startsWith('.tombstone-') ||
        entry.name === PENDING_APPLY_META_FILENAME
      ) {
        continue
      }
      const fullPath = path.join(curDir, entry.name)
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        walk(fullPath, relPath)
      } else if (entry.isFile()) {
        if ((FINGERPRINT_SMALL_META_FILES as readonly string[]).includes(entry.name)) {
          try {
            const content = fs.readFileSync(fullPath)
            const sha = crypto.createHash('sha256').update(content).digest('hex')
            metaHashes.push(`${relPath}=${sha}`)
          } catch {}
          continue
        }
        if (entry.name.startsWith('.')) continue
        try {
          const st = fs.statSync(fullPath)
          const headerHash = entry.name.toLowerCase().endsWith('.ffpc')
            ? computeFileHeader178Sha256(fullPath)
            : ''
          fileEntries.push(`${relPath}:${st.size}:${headerHash}`)
        } catch {}
      }
    }
  }

  walk(resourceDir, '')
  fileEntries.sort()
  metaHashes.sort()
  return crypto
    .createHash('sha256')
    .update(`files=${fileEntries.join('|')};meta=${metaHashes.join('|')}`)
    .digest('hex')
    .slice(0, 16)
}

/**
 * 读取极简 2 字段 `desktop_compat_snapshot.json`；损坏时 warn 并返回空快照（AC-11d）
 */
export function readDesktopCompatSnapshot(snapshotPath: string): DesktopCompatSnapshot | null {
  if (!fs.existsSync(snapshotPath)) return null
  try {
    const raw = fs.readFileSync(snapshotPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as any).preflightBuildId !== 'string' ||
      !(parsed as any).verdicts ||
      typeof (parsed as any).verdicts !== 'object' ||
      Array.isArray((parsed as any).verdicts)
    ) {
      logger.warn(
        LogCategory.SYSTEM,
        `[CompatSnapshot] 快照结构损坏，将清空并全量重建: ${snapshotPath}`
      )
      return null
    }
    return {
      preflightBuildId: (parsed as any).preflightBuildId,
      verdicts: (parsed as any).verdicts as Record<string, DesktopCompatVerdictEntry>
    }
  } catch (err) {
    logger.warn(
      LogCategory.SYSTEM,
      `[CompatSnapshot] 读取或解析快照 JSON 失败，将清空并全量重建: ${snapshotPath}`,
      err
    )
    return null
  }
}

/**
 * 原子落盘极简 2 字段 `desktop_compat_snapshot.json`（tmp + fsync + rename）
 */
export function writeDesktopCompatSnapshotAtomic(
  snapshotPath: string,
  snapshot: DesktopCompatSnapshot
): void {
  const dir = path.dirname(snapshotPath)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  // 严格只落盘 2 个顶层字段
  const payload: DesktopCompatSnapshot = {
    preflightBuildId: snapshot.preflightBuildId,
    verdicts: snapshot.verdicts
  }
  const tmpPath = `${snapshotPath}.tmp-${process.pid}-${Date.now()}`
  const fd = fs.openSync(tmpPath, 'w')
  try {
    fs.writeSync(fd, JSON.stringify(payload, null, 2), 0, 'utf8')
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  fs.renameSync(tmpPath, snapshotPath)
}

export interface PendingApplyRecoveryItem {
  resourceId: string
  moduleId?: string
  status: 'applied' | 'discarded' | 'kept_on_db_error' | 'kept_on_unavailable'
  reason?: string
}

export interface RecoverPendingApplyOptions {
  sharedDir: string
  db?: Database
  exePath?: string
  preflightFn?: PreflightBatchFn
  lockToken?: PluginAdmissionLockToken
  /** 查询当前 DB 中的模块版本（用于判断 .pending-apply 是否已被更高版本取代） */
  getCurrentModuleVersion?: (moduleId: string) => string | undefined
  /** 查询资源当前是否处于 upgrade_required / 修复态（修复态允许同版本或重装覆盖） */
  isUpgradeRequiredResource?: (resourceId: string) => boolean
  /** DB 版本单事务提交回调（与目录换入同临界区执行） */
  commitModuleVersionTx?: (meta: PendingApplyMeta) => void
  /** 同临界区内显式 invalidate(resourceId) */
  onInvalidateResource?: (resourceId: string) => void
  /** 测试接缝：覆盖目录重命名 */
  renameDirFn?: (src: string, dst: string) => Promise<void>
}

/**
 * 冷启动 Step 2：持 PluginAdmissionMutex('startup-reconcile') 扫描并按持久化 hashPolicy 复验/应用 `*.pending-apply`
 * - 同临界区完成：目录换入 → DB 单事务提交 → invalidate(r)
 * - DB 事务失败：回滚目录恢复旧版并保留 `.pending-apply`
 * - 复验失败或元数据损坏：丢弃 `.pending-apply` 并记录告警
 */
export async function recoverPendingApplyDirectories(
  opts: RecoverPendingApplyOptions
): Promise<PendingApplyRecoveryItem[]> {
  const results: PendingApplyRecoveryItem[] = []
  if (!fs.existsSync(opts.sharedDir)) {
    return results
  }

  const doRename = opts.renameDirFn ?? renameDirWithRetry

  const runInsideLock = async (lockToken: PluginAdmissionLockToken) => {
    pluginAdmissionMutex.assertValidLockToken(lockToken)
    const entries = fs.readdirSync(opts.sharedDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.endsWith(PENDING_APPLY_SUFFIX)) continue
      const pendingDir = path.join(opts.sharedDir, entry.name)
      const baseName = entry.name.slice(0, -PENDING_APPLY_SUFFIX.length)
      const destDir = path.join(opts.sharedDir, baseName)
      const meta = readPendingApplyMeta(pendingDir)

      if (!meta || !meta.resourceId) {
        logger.warn(
          LogCategory.SYSTEM,
          `[CompatReconcile] .pending-apply 缺少有效元数据，已丢弃: ${pendingDir}`
        )
        discardPendingApplyDir(pendingDir)
        results.push({
          resourceId: baseName,
          status: 'discarded',
          reason: 'missing_or_corrupt_meta'
        })
        continue
      }

      const primaryModId = meta.moduleVersions?.[0]?.moduleId

      // 检查是否已被更高版本取代（非修复态且非 auto-upgrade 且 DB 当前版本严格高于 pending-apply 目标版本）
      if (
        opts.getCurrentModuleVersion &&
        meta.purpose !== 'auto-upgrade' &&
        !opts.isUpgradeRequiredResource?.(meta.resourceId) &&
        Array.isArray(meta.moduleVersions)
      ) {
        const superseded = meta.moduleVersions.some(mv => {
          const curVer = opts.getCurrentModuleVersion!(mv.moduleId)
          return Boolean(curVer) && compareSemver(mv.version, curVer!) < 0
        })
        if (superseded) {
          logger.warn(
            LogCategory.SYSTEM,
            `[CompatReconcile] .pending-apply 已被更高版本取代 (${meta.resourceId})，已丢弃`
          )
          discardPendingApplyDir(pendingDir)
          results.push({
            resourceId: meta.resourceId,
            moduleId: primaryModId,
            status: 'discarded',
            reason: 'superseded_by_higher_db_version'
          })
          continue
        }
      }

      // 按持久化 hashPolicy 复验（manual-import -> allow_outdated_offline; auto-upgrade/vocab-hotfix -> strict）
      const hashPolicy: VisualVocabHashPolicy =
        meta.hashPolicy === 'strict' || meta.hashPolicy === 'allow_outdated_offline'
          ? meta.hashPolicy
          : meta.purpose === 'manual-import'
            ? 'allow_outdated_offline'
            : 'strict'

      let preflightOk = false
      let preflightUnavailable = false
      let failReason: string | undefined
      try {
        const req = buildPreflightBatchRequest(
          [
            {
              resourceId: meta.resourceId,
              dir: pendingDir
            }
          ],
          hashPolicy
        )
        const batchRes = await runPreflightBatch(req, {
          preferredExecutable: opts.exePath,
          preflightFn: opts.preflightFn
        })
        const item = batchRes.results.find(r => r.resourceId === meta.resourceId)
        if (
          item &&
          (item.compatState === 'current' || item.compatState === 'compatible_outdated')
        ) {
          preflightOk = true
        } else {
          failReason = item?.diagnosticCode ?? 'PREFLIGHT_INCOMPATIBLE'
        }
      } catch (err) {
        if (
          err instanceof PreflightBatchError &&
          err.userErrorCode === 'LOCAL_RUNTIME_UNAVAILABLE'
        ) {
          preflightUnavailable = true
          failReason = err.diagnosticCode || err.userErrorCode
        } else {
          failReason =
            err instanceof PreflightBatchError
              ? err.diagnosticCode || err.userErrorCode
              : (err as Error)?.message || 'preflight_error'
        }
      }

      if (preflightUnavailable) {
        // 本地校验服务暂不可用时保留 .pending-apply 待下次启动复验，严禁误删用户待生效更新
        logger.warn(
          LogCategory.SYSTEM,
          `[CompatReconcile] 本地预检暂不可用，保留 .pending-apply 待下次启动复验 (${meta.resourceId}, reason=${failReason})`
        )
        results.push({
          resourceId: meta.resourceId,
          moduleId: primaryModId,
          status: 'kept_on_unavailable',
          reason: failReason
        })
        continue
      }

      if (!preflightOk) {
        logger.warn(
          LogCategory.SYSTEM,
          `[CompatReconcile] .pending-apply 复验未通过 (${meta.resourceId}, policy=${hashPolicy}, reason=${failReason})，已丢弃`
        )
        discardPendingApplyDir(pendingDir)
        results.push({
          resourceId: meta.resourceId,
          moduleId: primaryModId,
          status: 'discarded',
          reason: failReason
        })
        continue
      }

      // 复验通过：同临界区执行 目录换入 -> DB 事务 -> invalidate(r)
      const backupDir = `${destDir}.pending-bak-${process.pid}-${Date.now()}`
      const hadExisting = fs.existsSync(destDir)
      let movedExisting = false
      let movedPending = false
      const metaBackupPath = path.join(destDir, PENDING_APPLY_META_FILENAME)
      const savedMetaJson = fs.existsSync(path.join(pendingDir, PENDING_APPLY_META_FILENAME))
        ? fs.readFileSync(path.join(pendingDir, PENDING_APPLY_META_FILENAME), 'utf8')
        : null

      try {
        if (hadExisting) {
          await doRename(destDir, backupDir)
          movedExisting = true
        }
        await doRename(pendingDir, destDir)
        movedPending = true

        // 移除正式目录内的临时 meta 文件
        if (fs.existsSync(metaBackupPath)) {
          try {
            fs.rmSync(metaBackupPath, { force: true })
          } catch {}
        }

        // DB 版本事务提交
        if (opts.commitModuleVersionTx) {
          opts.commitModuleVersionTx(meta)
        } else if (opts.db && meta.moduleVersions && meta.moduleVersions.length > 0) {
          const tx = opts.db.transaction(() => {
            for (const mv of meta.moduleVersions!) {
              opts
                .db!.prepare(
                  `UPDATE builtin_modules SET version = ?, updated_at = strftime('%s', 'now') WHERE id = ?`
                )
                .run(mv.version, mv.moduleId)
            }
          })
          tx()
        }

        // 同临界区显式 invalidate(r)
        opts.onInvalidateResource?.(meta.resourceId)

        // 清理旧备份
        if (movedExisting && fs.existsSync(backupDir)) {
          try {
            fs.rmSync(backupDir, { recursive: true, force: true })
          } catch {}
        }

        results.push({
          resourceId: meta.resourceId,
          moduleId: primaryModId,
          status: 'applied'
        })
      } catch (commitErr) {
        logger.error(
          LogCategory.SYSTEM,
          `[CompatReconcile] .pending-apply 提交失败，回滚目录并保留 pending (${meta.resourceId}):`,
          commitErr
        )
        // 回滚目录并将 pending 还原，绝不丢弃待生效数据
        if (movedPending && fs.existsSync(destDir)) {
          try {
            await doRename(destDir, pendingDir)
            if (savedMetaJson) {
              fs.writeFileSync(
                path.join(pendingDir, PENDING_APPLY_META_FILENAME),
                savedMetaJson,
                'utf8'
              )
            }
          } catch {}
        }
        if (movedExisting && fs.existsSync(backupDir) && !fs.existsSync(destDir)) {
          try {
            await doRename(backupDir, destDir)
          } catch {}
        }
        results.push({
          resourceId: meta.resourceId,
          moduleId: primaryModId,
          status: 'kept_on_db_error',
          reason: (commitErr as Error)?.message || 'db_commit_failed'
        })
      }
    }
  }

  if (opts.lockToken) {
    await runInsideLock(opts.lockToken)
  } else {
    await pluginAdmissionMutex.runExclusive('startup-reconcile', runInsideLock)
  }

  return results
}

export interface StartupCompatResourceInput {
  resourceId: string
  physicalDir: string
  moduleId?: string
  /** 若关联模块在本地有版本与契约元数据，用于 TS 层预筛 */
  moduleVersion?: string
  minDesktopVersion?: string
  pluginContractVersion?: number
}

export interface StartupCompatCheckOptions {
  snapshotPath: string
  desktopVersion: string
  exePath?: string
  omniBinarySha256?: string
  builtinCatalogHash?: string
  resources: StartupCompatResourceInput[]
  preflightFn?: PreflightBatchFn
  /** 显式需要失效重验的资源集合（例如 Step 2 刚落盘的 pending-apply） */
  invalidatedResourceIds?: ReadonlySet<string>
}

export interface StartupCompatCheckResult {
  preflightBuildId: string
  snapshot: DesktopCompatSnapshot
  /** 双因子缓存命中的资源 ID */
  cacheHitResourceIds: string[]
  /** 实际触发批量预检的资源 ID */
  preflightedResourceIds: string[]
  /** 内存态 check_failed（预检子进程不可用，不触发自动重下，绝不复用旧版本 verdict） */
  checkFailedResourceIds: string[]
  /** 启动期未挂载的 upgrade_required 资源集合（唯一合法的自动升级队列输入） */
  startupUpgradeRequiredResourceIds: string[]
}

/**
 * 冷启动 Step 3–5：双因子缓存复水 + 增量/全量批量体检（allow_outdated_offline）+ 原子落盘 2 字段快照
 */
export async function runStartupCompatCheck(
  opts: StartupCompatCheckOptions
): Promise<StartupCompatCheckResult> {
  const preflightBuildId = computePreflightBuildId({
    desktopVersion: opts.desktopVersion,
    exePath: opts.exePath,
    omniBinarySha256: opts.omniBinarySha256,
    builtinCatalogHash: opts.builtinCatalogHash
  })

  const prevSnapshot = readDesktopCompatSnapshot(opts.snapshotPath)
  const buildMatched = prevSnapshot?.preflightBuildId === preflightBuildId

  const nextVerdicts: Record<string, DesktopCompatVerdictEntry> = {}
  const cacheHitResourceIds: string[] = []
  const preflightCandidates: Array<{
    input: StartupCompatResourceInput
    fingerprint: string
  }> = []
  const checkFailedResourceIds: string[] = []

  for (const res of opts.resources) {
    if (!fs.existsSync(res.physicalDir)) continue
    const fingerprint = computeResourceCompatFingerprint(res.physicalDir)
    const isInvalidated = opts.invalidatedResourceIds?.has(res.resourceId) ?? false
    const prevEntry = prevSnapshot?.verdicts?.[res.resourceId]

    // 双因子命中：preflightBuildId 与 fingerprint 必须同时匹配且未被显式 invalidate
    if (!isInvalidated && buildMatched && prevEntry && prevEntry.fingerprint === fingerprint) {
      nextVerdicts[res.resourceId] = prevEntry
      cacheHitResourceIds.push(res.resourceId)
      continue
    }

    // TS 侧快速协议滑窗/最低版本检查
    let tsIncompatibleReason: string | undefined
    if (res.minDesktopVersion !== undefined || res.pluginContractVersion !== undefined) {
      const compat = evaluatePluginCompatibility(
        opts.desktopVersion,
        DESKTOP_PLUGIN_CONTRACT_RANGE,
        {
          min_desktop_version: res.minDesktopVersion,
          plugin_contract_version: res.pluginContractVersion
        },
        'runtime'
      )
      if (!compat.compatible) {
        tsIncompatibleReason = compat.code
      }
    }
    if (!tsIncompatibleReason && res.moduleVersion) {
      const catMeta = (BUILTIN_PLUGIN_CATALOG_META as Record<string, any>)[res.resourceId]
      if (
        catMeta?.minCompatiblePluginVersion &&
        compareSemver(res.moduleVersion, catMeta.minCompatiblePluginVersion) < 0
      ) {
        tsIncompatibleReason = 'PLUGIN_VERSION_BELOW_MIN_COMPATIBLE'
      }
    }

    if (tsIncompatibleReason) {
      nextVerdicts[res.resourceId] = {
        compatState: 'upgrade_required',
        fingerprint,
        userErrorCode: mapDiagnosticToOfflineImportErrorCode(tsIncompatibleReason),
        updatedAt: new Date().toISOString()
      }
      continue
    }

    preflightCandidates.push({ input: res, fingerprint })
  }

  const preflightedResourceIds: string[] = []
  let preflightFailedUnavailable = false
  if (preflightCandidates.length > 0) {
    const req = buildPreflightBatchRequest(
      preflightCandidates.map(c => ({
        resourceId: c.input.resourceId,
        dir: c.input.physicalDir
      })),
      'allow_outdated_offline'
    )

    try {
      const batchRes = await runPreflightBatch(req, {
        preferredExecutable: opts.exePath,
        preflightFn: opts.preflightFn
      })
      const resultMap = new Map<string, PreflightItemResult>(
        batchRes.results.map(r => [r.resourceId, r])
      )

      for (const candidate of preflightCandidates) {
        const resId = candidate.input.resourceId
        preflightedResourceIds.push(resId)
        const item = resultMap.get(resId)
        if (!item || item.compatState === 'request_invalid') {
          checkFailedResourceIds.push(resId)
          continue
        }
        const nowIso = new Date().toISOString()
        if (item.compatState === 'incompatible') {
          nextVerdicts[resId] = {
            compatState: 'upgrade_required',
            fingerprint: candidate.fingerprint,
            userErrorCode: mapDiagnosticToOfflineImportErrorCode(item.diagnosticCode),
            updatedAt: nowIso
          }
        } else if (item.compatState === 'compatible_outdated') {
          nextVerdicts[resId] = {
            compatState: 'compatible_outdated',
            fingerprint: candidate.fingerprint,
            updatedAt: nowIso
          }
        } else {
          // 即使底层资产预检为 current，若模块版本低于内置目录 version 也记为 compatible_outdated
          const modCatalogMeta = candidate.input.moduleId
            ? (BUILTIN_MODULE_CATALOG_META as Record<string, any>)[candidate.input.moduleId]
            : undefined
          const versionBehind =
            Boolean(modCatalogMeta?.version) &&
            Boolean(candidate.input.moduleVersion) &&
            compareSemver(candidate.input.moduleVersion!, modCatalogMeta.version) < 0
          nextVerdicts[resId] = {
            compatState: versionBehind ? 'compatible_outdated' : 'current',
            fingerprint: candidate.fingerprint,
            updatedAt: nowIso
          }
        }
      }
    } catch (err) {
      // AC-11e：预检不可用（含自动重试 1 次后仍失败）时，严禁复用旧 preflightBuildId 的 verdict，
      // 仅标内存 check_failed，不标 upgrade_required 也不触发自动重下，且不覆盖磁盘快照
      preflightFailedUnavailable = true
      logger.warn(
        LogCategory.SYSTEM,
        '[CompatReconcile] 批量预检不可用，受影响资源仅标内存 check_failed（不复用旧版本 verdict 且不覆盖磁盘快照）:',
        err
      )
      for (const candidate of preflightCandidates) {
        checkFailedResourceIds.push(candidate.input.resourceId)
      }
    }
  }

  const nextSnapshot: DesktopCompatSnapshot = {
    preflightBuildId,
    verdicts: nextVerdicts
  }
  if (!preflightFailedUnavailable) {
    writeDesktopCompatSnapshotAtomic(opts.snapshotPath, nextSnapshot)
  }

  const startupUpgradeRequiredResourceIds = Object.entries(nextVerdicts)
    .filter(([, v]) => v.compatState === 'upgrade_required')
    .map(([resId]) => resId)

  return {
    preflightBuildId,
    snapshot: nextSnapshot,
    cacheHitResourceIds,
    preflightedResourceIds,
    checkFailedResourceIds,
    startupUpgradeRequiredResourceIds
  }
}

/**
 * 两步无环减法白名单过滤（v1.9 §2.3 Step 6）：
 * - 资源级：`mountable = valid_verdicts \ check_failed`
 * - 模块级：active 模块仅当全部必需资源均在 `mountable` 中时才健康；
 * - 最终只挂载至少被 1 个健康 active 模块依赖的资源，确保健康模块共享的健康资源不被不兼容模块误杀。
 */
export function filterMountableResourcesAcyclic(params: {
  activeModules: Array<{ moduleId: string; requiredResourceIds: string[] }>
  verdicts: Record<string, DesktopCompatVerdictEntry>
  checkFailedResources: ReadonlySet<string>
}): {
  healthyModuleIds: string[]
  isolatedModuleIds: string[]
  mountableResourceIds: Set<string>
} {
  const validResources = new Set<string>()
  for (const [resId, entry] of Object.entries(params.verdicts)) {
    if (
      (entry.compatState === 'current' || entry.compatState === 'compatible_outdated') &&
      !params.checkFailedResources.has(resId)
    ) {
      validResources.add(resId)
    }
  }

  const healthyModuleIds: string[] = []
  const isolatedModuleIds: string[] = []
  const mountableResourceIds = new Set<string>()

  for (const mod of params.activeModules) {
    const allHealthy =
      mod.requiredResourceIds.length > 0 &&
      mod.requiredResourceIds.every(r => validResources.has(r))
    if (allHealthy) {
      healthyModuleIds.push(mod.moduleId)
      for (const r of mod.requiredResourceIds) {
        mountableResourceIds.add(r)
      }
    } else {
      isolatedModuleIds.push(mod.moduleId)
    }
  }

  return {
    healthyModuleIds,
    isolatedModuleIds,
    mountableResourceIds
  }
}

/**
 * 计算模块级运行时兼容态（用于 UI 展示与手动激活门禁）
 */
export function computeModuleRuntimeCompatStatus(params: {
  requiredResourceIds: string[]
  verdicts: Record<string, DesktopCompatVerdictEntry>
  checkFailedResources: ReadonlySet<string>
  pendingReloadModules?: ReadonlySet<string>
  moduleId?: string
}): ModuleRuntimeCompatStatus {
  let hasCheckFailed = false
  let hasOutdated = false
  for (const r of params.requiredResourceIds) {
    if (params.checkFailedResources.has(r)) {
      hasCheckFailed = true
      continue
    }
    const v = params.verdicts[r]
    if (v?.compatState === 'upgrade_required') {
      return 'upgrade_required'
    }
    if (v?.compatState === 'compatible_outdated') {
      hasOutdated = true
    }
  }
  if (hasCheckFailed) return 'check_failed'
  if (hasOutdated) return 'compatible_outdated'
  return 'current'
}

export interface RuntimeWritebackResult {
  persistedUpgradeRequired: string[]
  markedCheckFailed: string[]
  clearedCheckFailed: string[]
}

/**
 * 运行期分级写回（消费 `/api/v1/engine/status` 冻结遥测结构，AC-3c / AC-12a / AC-12d）：
 * - 损坏/不兼容类原因（含回退超前词表 `ASSET_CORRUPT`、`VISUAL_VOCAB_STALE`）持锁写回持久快照 `upgrade_required`（下次冷启动再入队自动升级）；
 * - 瞬时故障仅标内存 `check_failed`；
 * - 成功挂载即复位内存 `check_failed`。
 */
export async function applyRuntimeEngineStatusWriteback(opts: {
  telemetry: EngineStatusCompatTelemetry
  snapshotPath: string
  preflightBuildId: string
  resolveResourceDir: (resourceId: string) => string | null
  checkFailedResources: Set<string>
  lockToken?: PluginAdmissionLockToken
}): Promise<RuntimeWritebackResult> {
  const persistedUpgradeRequired: string[] = []
  const markedCheckFailed: string[] = []
  const clearedCheckFailed: string[] = []

  const corruptItems: Array<{ resourceId: string; reasonCode: string }> = []
  const transientItems: string[] = []

  for (const rej of opts.telemetry.mountManifest?.rejectedMounts ?? []) {
    if (!rej.resourceId) continue
    const rawReason = rej.reasonCode || rej.reason || ''
    const code = rawReason.trim().toUpperCase()
    const isTransient =
      TRANSIENT_FAILURE_REASON_CODES.has(code) ||
      /\b(IO_TIMEOUT|TEMP_BUSY|ENGINE_STARTING|LOCAL_RUNTIME_UNAVAILABLE|EBUSY|EPERM)\b/.test(code)
    const isPersistentCorrupt =
      PERSISTENT_CORRUPT_REASON_CODES.has(code) ||
      code.includes('CORRUPT') ||
      code.includes('EPOCH') ||
      code.includes('STALE') ||
      code.includes('HASH') ||
      code.includes('MISMATCH') ||
      code.includes('DECRYPT') ||
      /缺少文件|物理体积|字节数不足|符号链接越界|非法相对路径|目录不可访问|不是目录/.test(rawReason)

    if (isTransient) {
      transientItems.push(rej.resourceId)
    } else if (isPersistentCorrupt) {
      corruptItems.push({ resourceId: rej.resourceId, reasonCode: code || 'ASSET_CORRUPT' })
    } else {
      transientItems.push(rej.resourceId)
    }
  }

  for (const [encoderKey, vocabInfo] of Object.entries(
    opts.telemetry.visualVocab?.byEncoder ?? {}
  )) {
    if (!vocabInfo) continue
    const encoderIdNum =
      typeof vocabInfo.encoderId === 'number' ? vocabInfo.encoderId : Number(encoderKey)
    const resId = vocabInfo.resourceId || resolveResourceIdByEncoderId(encoderIdNum)
    if (!resId) continue
    const code = (
      vocabInfo.code ||
      vocabInfo.reasonCode ||
      vocabInfo.status ||
      vocabInfo.state ||
      ''
    )
      .trim()
      .toUpperCase()
    if (
      code === 'ASSET_CORRUPT' ||
      code === 'VISUAL_VOCAB_STALE' ||
      code === 'CORRUPT' ||
      code === 'STALE' ||
      PERSISTENT_CORRUPT_REASON_CODES.has(code)
    ) {
      corruptItems.push({
        resourceId: resId,
        reasonCode:
          code === 'CORRUPT' ? 'ASSET_CORRUPT' : code === 'STALE' ? 'VISUAL_VOCAB_STALE' : code
      })
    }
  }

  // 1) 瞬时故障仅标内存 check_failed
  for (const resId of transientItems) {
    if (!opts.checkFailedResources.has(resId)) {
      opts.checkFailedResources.add(resId)
      markedCheckFailed.push(resId)
    }
  }

  // 2) 损坏/不兼容类持锁写回持久快照 verdicts[r] = upgrade_required
  if (corruptItems.length > 0) {
    const writeCorrupt = async (lockToken: PluginAdmissionLockToken) => {
      pluginAdmissionMutex.assertValidLockToken(lockToken)
      const current = readDesktopCompatSnapshot(opts.snapshotPath) ?? {
        preflightBuildId: opts.preflightBuildId,
        verdicts: {}
      }
      const nextVerdicts: Record<string, DesktopCompatVerdictEntry> = { ...current.verdicts }
      for (const item of corruptItems) {
        const dir = opts.resolveResourceDir(item.resourceId)
        const fp =
          dir && fs.existsSync(dir)
            ? computeResourceCompatFingerprint(dir)
            : (nextVerdicts[item.resourceId]?.fingerprint ?? 'runtime-rejected')
        nextVerdicts[item.resourceId] = {
          compatState: 'upgrade_required',
          fingerprint: fp,
          userErrorCode: mapDiagnosticToOfflineImportErrorCode(item.reasonCode),
          updatedAt: new Date().toISOString()
        }
        persistedUpgradeRequired.push(item.resourceId)
      }
      writeDesktopCompatSnapshotAtomic(opts.snapshotPath, {
        preflightBuildId: current.preflightBuildId || opts.preflightBuildId,
        verdicts: nextVerdicts
      })
    }

    if (opts.lockToken) {
      await writeCorrupt(opts.lockToken)
    } else {
      await pluginAdmissionMutex.runExclusive('runtime-rejection-writeback', writeCorrupt)
    }
  }

  // 3) 成功挂载的资源复位内存 check_failed（前提是未在本次 corrupt/transient 列表中）
  const badSet = new Set([...corruptItems.map(c => c.resourceId), ...transientItems])
  for (const mountedResId of opts.telemetry.mountManifest?.mountedResources ?? []) {
    if (!badSet.has(mountedResId) && opts.checkFailedResources.has(mountedResId)) {
      opts.checkFailedResources.delete(mountedResId)
      clearedCheckFailed.push(mountedResId)
    }
  }

  return {
    persistedUpgradeRequired,
    markedCheckFailed,
    clearedCheckFailed
  }
}

export interface AutoUpgradeResourceOutcome {
  resourceId: string
  status: 'upgraded' | 'pending_reload' | 'deferred_apply' | 'failed'
  userErrorCode?: OfflineImportUserErrorCode
  reason?: string
}

export interface StartupAutoUpgradeOptions {
  /** 仅允许传入启动期未挂载的 upgrade_required 资源集合 */
  startupUpgradeRequiredResourceIds: string[]
  snapshotPath: string
  preflightBuildId: string
  checkFailedResources: Set<string>
  pendingReloadModules: Set<string>
  /** 锁外下载并解压新包到暂存目录（返回暂存目录及对应模块信息） */
  downloadToStagingFn: (resourceId: string) => Promise<{
    stagingDir: string
    destDir: string
    moduleId?: string
    moduleVersion?: string
  }>
  /** 批量预检执行器（或通过 exePath 调用真二进制） */
  exePath?: string
  preflightFn?: PreflightBatchFn
  /** 持锁提交 DB 版本 */
  commitDbFn?: (info: { resourceId: string; moduleId?: string; moduleVersion?: string }) => void
  /** 释锁后触发热重载（失败仅置内存 pending_reload） */
  reloadRuntimeFn?: (resourceId: string) => Promise<void>
  /** 状态进度回调（用于向渲染层广播 autoUpgradeState） */
  onStateChange?: (
    resourceId: string,
    state: ModuleAutoUpgradeState,
    userErrorCode?: OfflineImportUserErrorCode
  ) => void
  /** 已确认需要升级桌面端（UPDATE_DESKTOP_REQUIRED）的资源集合，命中后停止重试 */
  blockedResources?: Set<string>
  /** 测试接缝：覆盖目录重命名以模拟 Windows EBUSY */
  renameDirFn?: (src: string, dst: string) => Promise<void>
}

/**
 * 受限自动升级循环（v1.9 §2.3 & Ticket 06）：
 * 1. 仅消费启动期未挂载的 `upgrade_required` 资源；
 * 2. 锁外下载 + `strict` 预检；远端无兼容版映射 `UPDATE_DESKTOP_REQUIRED` 停止重试；
 * 3. 持 `PluginAdmissionMutex('auto-upgrade')` 原子替换（遇 EBUSY 落盘 `.pending-apply`）+ DB 提交 + 更新快照 + 移出 `check_failed`；
 * 4. 释锁后热重载，失败仅置内存 `pending_reload`。
 */
export async function runStartupAutoUpgradeQueue(
  opts: StartupAutoUpgradeOptions
): Promise<AutoUpgradeResourceOutcome[]> {
  const outcomes: AutoUpgradeResourceOutcome[] = []
  const doRename = opts.renameDirFn ?? renameDirWithRetry

  for (const resourceId of opts.startupUpgradeRequiredResourceIds) {
    if (opts.blockedResources?.has(resourceId)) {
      outcomes.push({
        resourceId,
        status: 'failed',
        userErrorCode: 'UPDATE_DESKTOP_REQUIRED',
        reason: 'blocked_update_desktop_required'
      })
      continue
    }
    opts.onStateChange?.(resourceId, 'downloading')
    let downloaded: {
      stagingDir: string
      destDir: string
      moduleId?: string
      moduleVersion?: string
    } | null = null

    try {
      // 1) 锁外下载到暂存目录
      downloaded = await opts.downloadToStagingFn(resourceId)

      // 2) 锁外严格预检 (hashPolicy: 'strict')
      opts.onStateChange?.(resourceId, 'validating')
      const req = buildPreflightBatchRequest(
        [
          {
            resourceId,
            dir: downloaded.stagingDir
          }
        ],
        'strict'
      )
      const batchRes = await runPreflightBatch(req, {
        preferredExecutable: opts.exePath,
        preflightFn: opts.preflightFn
      })
      const item = batchRes.results.find(r => r.resourceId === resourceId)
      if (!item || item.compatState === 'incompatible' || item.compatState === 'request_invalid') {
        const diag = item?.diagnosticCode ?? 'PREFLIGHT_INCOMPATIBLE'
        const mapped = mapDiagnosticToOfflineImportErrorCode(diag)
        if (mapped === 'UPDATE_DESKTOP_REQUIRED') {
          opts.blockedResources?.add(resourceId)
        }
        opts.onStateChange?.(
          resourceId,
          mapped === 'UPDATE_DESKTOP_REQUIRED' ? 'failed_blocking' : 'failed_retryable',
          mapped
        )
        outcomes.push({
          resourceId,
          status: 'failed',
          userErrorCode: mapped,
          reason: diag
        })
        continue
      }

      // 3) 持锁原子替换 + DB 提交 + 快照更新 + 移出 check_failed
      opts.onStateChange?.(resourceId, 'swapping')
      let deferredApply = false
      await pluginAdmissionMutex.runExclusive('auto-upgrade', async lockToken => {
        pluginAdmissionMutex.assertValidLockToken(lockToken)
        const backupDir = `${downloaded!.destDir}.auto-bak-${process.pid}-${Date.now()}`
        const hadExisting = fs.existsSync(downloaded!.destDir)
        let movedExisting = false

        try {
          if (hadExisting) {
            await doRename(downloaded!.destDir, backupDir)
            movedExisting = true
          }
          await doRename(downloaded!.stagingDir, downloaded!.destDir)
        } catch (swapErr) {
          if (isWindowsBusyError(swapErr)) {
            if (movedExisting && !fs.existsSync(downloaded!.destDir)) {
              try {
                await doRename(backupDir, downloaded!.destDir)
              } catch {}
            }
            await stagePendingApplyDirectory({
              stagingDir: downloaded!.stagingDir,
              destDir: downloaded!.destDir,
              meta: {
                resourceId,
                targetVersion: downloaded!.moduleVersion ?? '0.0.0',
                preflightBuildId: opts.preflightBuildId,
                hashPolicy: 'strict',
                purpose: 'auto-upgrade',
                createdAt: new Date().toISOString(),
                ...(downloaded!.moduleId && downloaded!.moduleVersion
                  ? {
                      moduleVersions: [
                        { moduleId: downloaded!.moduleId, version: downloaded!.moduleVersion }
                      ]
                    }
                  : {})
              }
            })
            deferredApply = true
            return
          }
          if (movedExisting && !fs.existsSync(downloaded!.destDir)) {
            try {
              await doRename(backupDir, downloaded!.destDir)
            } catch {}
          }
          throw swapErr
        }

        // DB 提交
        opts.commitDbFn?.({
          resourceId,
          moduleId: downloaded!.moduleId,
          moduleVersion: downloaded!.moduleVersion
        })

        // 移出 check_failed 并更新快照 verdicts[r] = current
        opts.checkFailedResources.delete(resourceId)
        const snap = readDesktopCompatSnapshot(opts.snapshotPath) ?? {
          preflightBuildId: opts.preflightBuildId,
          verdicts: {}
        }
        snap.verdicts[resourceId] = {
          compatState: 'current',
          fingerprint: computeResourceCompatFingerprint(downloaded!.destDir),
          updatedAt: new Date().toISOString()
        }
        writeDesktopCompatSnapshotAtomic(opts.snapshotPath, {
          preflightBuildId: opts.preflightBuildId,
          verdicts: snap.verdicts
        })

        if (movedExisting && fs.existsSync(backupDir)) {
          try {
            fs.rmSync(backupDir, { recursive: true, force: true })
          } catch {}
        }
      })

      if (deferredApply) {
        if (downloaded.moduleId) {
          opts.pendingReloadModules.add(downloaded.moduleId)
        }
        opts.onStateChange?.(resourceId, 'pending_reload')
        outcomes.push({ resourceId, status: 'deferred_apply' })
        continue
      }

      // 4) 释锁后热重载（失败仅置内存 pending_reload，不回滚已成功升级）
      if (opts.reloadRuntimeFn) {
        try {
          await opts.reloadRuntimeFn(resourceId)
        } catch (reloadErr) {
          logger.warn(
            LogCategory.SYSTEM,
            `[CompatAutoUpgrade] 升级落盘成功但热重载失败，置内存态 pending_reload (${resourceId}):`,
            reloadErr
          )
          if (downloaded.moduleId) {
            opts.pendingReloadModules.add(downloaded.moduleId)
          }
          opts.onStateChange?.(resourceId, 'pending_reload')
          outcomes.push({
            resourceId,
            status: 'pending_reload',
            reason: (reloadErr as Error)?.message || 'reload_failed'
          })
          continue
        }
      }

      opts.onStateChange?.(resourceId, 'idle')
      outcomes.push({ resourceId, status: 'upgraded' })
    } catch (err) {
      const mapped =
        err instanceof PreflightBatchError
          ? err.userErrorCode
          : mapDiagnosticToOfflineImportErrorCode((err as { code?: string })?.code)
      opts.onStateChange?.(
        resourceId,
        mapped === 'UPDATE_DESKTOP_REQUIRED' ? 'failed_blocking' : 'failed_retryable',
        mapped
      )
      outcomes.push({
        resourceId,
        status: 'failed',
        userErrorCode: mapped,
        reason: (err as Error)?.message || String(err)
      })
    } finally {
      if (downloaded?.stagingDir && fs.existsSync(downloaded.stagingDir)) {
        try {
          fs.rmSync(downloaded.stagingDir, { recursive: true, force: true })
        } catch {}
      }
    }
  }

  return outcomes
}
