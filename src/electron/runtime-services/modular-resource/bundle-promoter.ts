/**
 * 离线总包物理目录提升、事务协调与回滚自愈器 (Bundle Promoter)
 *
 * 核心不变量与准则 (System Invariants):
 * 1. 准入规则严格优先级判定：
 *    幂等跳过与 DB 自愈 (SKIPPED_SAME) > 同版本异哈希硬冲突 (VERSION_CONFLICT) >
 *    物理替换 active 保护 (MODULE_ACTIVE_CONFLICT) > 降级拦截 (DOWNGRADE_REJECTED) > 正常升级/新装 (PROCEED)；
 * 2. Phase 1 物理提升与共享资产所有权持久化：
 *    移动前先将 created_resource_ids / reused_resource_ids 持久化写入 SQLite 并 fsync；
 *    旧目录原子重命名为 .old-<jobId>，新目录重命名就位，5 次指数退避 (100ms~1600ms)；
 * 3. Phase 2 数据库单事务提交：
 *    开启 SQLite BEGIN IMMEDIATE 事务，upsert builtin_modules / resource_downloads / module_resource_downloads；
 * 4. Windows 安全失败回滚 (先清后移防 EEXIST 铁律)：
 *    若新正式目录已生成且伴随 .old 备份，先强制 rmSync 删除新目录，再原子重命名还原 .old，杜绝 EEXIST 瘫痪；
 *    依据 created_resource_ids 仅清理独占创建资产，reused_resource_ids 绝不误删；
 * 5. 卸载物理保留与回滚自愈：
 *    卸载时重命名保留为 .uninstalled-<timestamp> (7天)，回滚时按时间倒序验签后自愈恢复。
 */

import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { valid, lt } from 'semver'
import type { Database } from 'better-sqlite3'
import {
  logger,
  LogCategory,
  PluginPathResolver,
  SecurityViolationError,
  BUILTIN_MODULE_CATALOG_META,
  deriveTargetLocalPath,
  invalidateReadyMarkers,
  normalizeCapabilitySlot,
  aggregateOfflineCompatStates,
  compareCoreSemver,
  getOfflineImportUserErrorMessage,
  getPlainResourceDisplayName,
  mapDiagnosticToOfflineImportErrorCode,
  type ModuleRuntimeCompatStatus,
  type OfflineImportCompatState,
  type OfflineImportOutdatedResource,
  type PluginAdmissionPurpose,
  type PreflightItemResult,
  type VisualVocabHashPolicy
} from '@firefly/shared'
import {
  isVisualVocabPluginResource,
  isWindowsBusyError,
  stagePendingApplyDirectory,
  verifyStagedVisualVocabDir,
  writeBasicReadyMarkerCleaningLegacy,
  writePluginReadyMarkerWithVisualVocab,
  type VerifyVisualVocabResult
} from '../system/visual-vocab-txn'
import { omniService } from '../system/omni-service'
import { existsAsync, mkdirp, readdirTyped, statOrNull } from '../../infra/fs'
import { ResourceIoDispatcher } from './bundle-extractor-dispatcher'
import type { OfflinePackageDao } from './offline-package-dao'
import {
  partitionResourcesByDiskState,
  ResourceConflictError,
  type ResourceDecl
} from './deterministic-hasher'
import { ROOT_ED25519_PK, verifyManifestSignature } from './offline-bundle-exporter'
import {
  PreflightBatchError,
  buildPreflightBatchRequest,
  runPreflightBatch,
  type PreflightBatchFn
} from './preflight-batch-client'
import { pluginAdmissionMutex, type PluginAdmissionLockToken } from './plugin-admission-mutex'
import { OfflinePackageVerificationError } from './offline-package-base'

export type BundlePromoterErrorCode =
  | 'VERSION_CONFLICT'
  | 'MODULE_ACTIVE_CONFLICT'
  | 'DOWNGRADE_REJECTED'
  | 'RESOURCE_CONFLICT'
  | 'RECOVERY_REQUIRED'
  | 'IO_FAILURE'

export class BundlePromoterError extends Error {
  readonly code: BundlePromoterErrorCode
  readonly details?: string

  constructor(code: BundlePromoterErrorCode, message: string, details?: string) {
    super(message)
    this.name = 'BundlePromoterError'
    this.code = code
    this.details = details
  }
}

export interface IncomingModuleMeta {
  moduleId: string
  name?: string
  version: string
  category?: string
  capability_slot?: string
  total_bytes?: number
  manifestRawBytes?: Buffer | string
  catalog_meta_json?: string
  resources: Array<{
    resource_id: string
    asset_name: string
    target_local_path: string
    expected_bytes?: number
    expected_sha256?: string
  }>
}

export type AdmissionDecision =
  | { decision: 'SKIPPED_SAME'; moduleId: string; version: string; reason: string }
  | { decision: 'PROCEED'; moduleId: string; version: string; isUpgrade: boolean }

export interface PromotionOptions {
  jobId: string
  stagingDir: string
  baseDir: string
  pluginsRootDir?: string
  incomingModules: IncomingModuleMeta[]
  dao: OfflinePackageDao
  db: Database
  maxRetries?: number
  /** 顶层准入意图路由（默认 'manual-import'，v1.9 §2.2） */
  purpose?: PluginAdmissionPurpose
  /** 外部已持有的互斥锁令牌（内部透传防重入死锁） */
  lockToken?: PluginAdmissionLockToken
  /** 测试接缝：注入自定义批量预检执行器 (v1.9 §4.1) */
  preflightFn?: PreflightBatchFn
  /** 视觉词表策略（manual-import 默认 'allow_outdated_offline'，auto-upgrade 默认 'strict'） */
  hashPolicy?: VisualVocabHashPolicy
  /** 查询模块当前运行时兼容态，用于对 compatible_outdated / upgrade_required 放行替换 */
  getModuleCompatStatus?: (moduleId: string) => ModuleRuntimeCompatStatus | undefined
  /** Windows EBUSY/EPERM 时允许降级写入 `<destDir>.pending-apply`（不提前改 DB） */
  deferOnBusy?: boolean
  /** 持久化到 `.pending-apply-meta.json` 的 preflightBuildId */
  preflightBuildId?: string
  /** 测试接缝：覆盖目录移动操作以模拟 Windows EBUSY */
  moveDirFn?: (src: string, dst: string) => Promise<void>
}

export interface PromotionResult {
  ok: true
  promotedModuleIds: string[]
  skippedModuleIds: string[]
  createdResourceIds: string[]
  reusedResourceIds: string[]
  /** 本次提升的聚合兼容态（v1.9 §3.5） */
  compatState: 'current' | 'compatible_outdated'
  /** 仅包含本次导入涉及的滞后资源 */
  outdatedResources: OfflineImportOutdatedResource[]
  /** 是否因 Windows 文件占用触发了 `<destDir>.pending-apply` 延迟生效 */
  deferredApply?: boolean
  pendingResourceIds?: string[]
}

/**
 * 指数退避辅助函数
 */
async function retryWithBackoff<T>(action: () => T, maxRetries = 5, baseDelayMs = 100): Promise<T> {
  let attempt = 0
  while (attempt <= maxRetries) {
    try {
      return action()
    } catch (err) {
      attempt++
      if (attempt > maxRetries) {
        throw err
      }
      const delay = baseDelayMs * Math.pow(2, attempt - 1) // 100, 200, 400, 800, 1600
      logger.warn(
        LogCategory.SYSTEM,
        `[BundlePromoter] 操作失败，进行第 ${attempt}/${maxRetries} 次指数退避 (${delay}ms):`,
        (err as Error)?.message
      )
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  throw new Error('超出重试上限')
}

/**
 * 离线总包物理提升、事务协调与安全回滚执行器
 */
export class BundlePromoter {
  /**
   * 1. 准入规则严格优先级判定算法 (Admission Evaluation)
   *
   * 顺序：
   * 1. 幂等跳过与 DB 自愈 (SKIPPED_SAME)
   * 2. 同版本异哈希硬冲突拦截 (VERSION_CONFLICT) - 先于 active 判定，根除二段式报错
   * 3. 物理替换时的 active 冲突保护 (MODULE_ACTIVE_CONFLICT)
   * 4. 降级拦截 (DOWNGRADE_REJECTED)
   * 5. 正常升级/新装 (PROCEED)
   */
  static evaluateAdmission(
    incoming: IncomingModuleMeta,
    baseDir: string,
    db: Database,
    options?: {
      pluginsRootDir?: string
      purpose?: PluginAdmissionPurpose
      currentCompatStatus?: ModuleRuntimeCompatStatus
    }
  ): AdmissionDecision {
    const { moduleId, version: incomingVersion, manifestRawBytes } = incoming
    const pluginsRootDir = options?.pluginsRootDir ?? path.join(baseDir, 'modules')
    const purpose: PluginAdmissionPurpose = options?.purpose ?? 'manual-import'
    const currentCompatStatus = options?.currentCompatStatus

    // vocab-hotfix：针对运行中的 compatible_outdated 视觉资源仅走词表事务，不触发模块级同版本或 active 阻断
    if (purpose === 'vocab-hotfix') {
      return {
        decision: 'PROCEED',
        moduleId,
        version: incomingVersion,
        isUpgrade: true
      }
    }

    // 计算传入清单的 SHA-256
    const incomingBuffer = Buffer.isBuffer(manifestRawBytes)
      ? manifestRawBytes
      : Buffer.from(manifestRawBytes || '', 'utf-8')
    const incomingSha256 = crypto
      .createHash('sha256')
      .update(incomingBuffer)
      .digest('hex')
      .toLowerCase()

    // 检索本地数据库中的模块记录
    const stmt = db.prepare('SELECT id, version, install_state FROM builtin_modules WHERE id = ?')
    const existingDbRecord = stmt.get(moduleId) as
      | { id: string; version: string; install_state: string }
      | undefined

    // 优先检查 SSOT 清单目录 `_module_manifests/<moduleId>`，兼容回退旧 `_shared/<moduleId>`
    const ssotManifestDir = PluginPathResolver.getModuleManifestDirForRoot(pluginsRootDir, moduleId)
    const legacyManifestDir = path.join(pluginsRootDir, '_shared', moduleId)
    const formalModuleDir = fs.existsSync(path.join(ssotManifestDir, 'manifest.json'))
      ? ssotManifestDir
      : legacyManifestDir
    const formalManifestPath = path.join(formalModuleDir, 'manifest.json')
    const formalSigPath = path.join(formalModuleDir, 'manifest.sig')

    let existingVersion: string | null = null
    let existingManifestSha256: string | null = null

    if (fs.existsSync(formalManifestPath)) {
      try {
        const rawContent = fs.readFileSync(formalManifestPath)
        // 若存在签名，需验证签名合法性作为权威基准
        if (fs.existsSync(formalSigPath)) {
          const sig = fs.readFileSync(formalSigPath, 'utf-8').trim()
          if (verifyManifestSignature(rawContent, sig, ROOT_ED25519_PK)) {
            existingManifestSha256 = crypto
              .createHash('sha256')
              .update(rawContent)
              .digest('hex')
              .toLowerCase()
            const parsed = JSON.parse(rawContent.toString('utf-8'))
            existingVersion = parsed.module?.version ?? parsed.version ?? null
          }
        } else {
          existingManifestSha256 = crypto
            .createHash('sha256')
            .update(rawContent)
            .digest('hex')
            .toLowerCase()
          const parsed = JSON.parse(rawContent.toString('utf-8'))
          existingVersion = parsed.module?.version ?? parsed.version ?? null
        }
      } catch (readErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[BundlePromoter] 读取现有正式清单失败: ${formalManifestPath}`,
          readErr
        )
      }
    }

    // 若物理不存在但 DB 有记录，以 DB 版本为准；反之亦然
    const currentVersion = existingVersion ?? existingDbRecord?.version
    const currentInstallState = existingDbRecord?.install_state ?? 'not_installed'

    // 规则 1：幂等跳过与 DB 自愈 (最高优先级，绝不报 active 冲突)
    if (
      currentVersion &&
      incomingVersion === currentVersion &&
      existingManifestSha256 &&
      incomingSha256 === existingManifestSha256
    ) {
      return {
        decision: 'SKIPPED_SAME',
        moduleId,
        version: incomingVersion,
        reason: '版本与清单哈希完全一致，执行幂等复用与 DB 状态自愈'
      }
    }

    // 规则 2：同版本异哈希硬冲突拦截 (先于 active 运行检查)
    if (
      currentVersion &&
      incomingVersion === currentVersion &&
      existingManifestSha256 &&
      incomingSha256 !== existingManifestSha256
    ) {
      throw new BundlePromoterError(
        'VERSION_CONFLICT',
        `插件 ${moduleId} 版本相同但内容校验不一致，请重新下载官方完整安装包后再试`,
        `existingSha256=${existingManifestSha256}, incomingSha256=${incomingSha256}`
      )
    }

    // 规则 3：物理替换时的 active 冲突保护
    // v1.9 §2.2: auto-upgrade 已在锁外完成 strict 预检，放行替换；
    // manual-import 对当前处于 compatible_outdated 或 upgrade_required 的目标放行替换，避免离线更新死锁
    const allowActiveReplace =
      purpose === 'auto-upgrade' ||
      (purpose === 'manual-import' &&
        (currentCompatStatus === 'compatible_outdated' ||
          currentCompatStatus === 'upgrade_required'))
    if (currentInstallState === 'active' && !allowActiveReplace) {
      throw new BundlePromoterError(
        'MODULE_ACTIVE_CONFLICT',
        `插件 ${moduleId} 当前正在运行中，禁止原地覆盖替换。请先切换至其他同类型插件或将该插件卸载后，再导入更新。`
      )
    }

    // 规则 4：降级拦截
    // v1.9 §2.2: auto-upgrade 与 upgrade_required 隔离态经预检通过后允许修复降级（如 Desktop 回退场景）
    const allowRepairDowngrade =
      purpose === 'auto-upgrade' ||
      (purpose === 'manual-import' && currentCompatStatus === 'upgrade_required')
    if (
      !allowRepairDowngrade &&
      currentVersion &&
      valid(incomingVersion) &&
      valid(currentVersion)
    ) {
      if (lt(incomingVersion, currentVersion)) {
        throw new BundlePromoterError(
          'DOWNGRADE_REJECTED',
          `检测到插件 ${moduleId} 本地已存在更高版本 (${currentVersion} > ${incomingVersion})，拒绝降级覆盖。如确需降级请先手动卸载高版本。`
        )
      }
    }

    // 规则 5：正常升级 / 新装
    return {
      decision: 'PROCEED',
      moduleId,
      version: incomingVersion,
      isUpgrade: Boolean(currentVersion)
    }
  }

  /**
   * 2. 执行完整的两阶段物理提升与事务协调
   */
  static async executePromotion(options: PromotionOptions): Promise<PromotionResult> {
    const purpose: PluginAdmissionPurpose = options.purpose ?? 'manual-import'
    if (options.lockToken) {
      pluginAdmissionMutex.assertValidLockToken(options.lockToken)
      return await this.executePromotionLocked(options, options.lockToken)
    }
    return await pluginAdmissionMutex.runExclusive(purpose, async lockToken =>
      this.executePromotionLocked(options, lockToken)
    )
  }

  private static async executePromotionLocked(
    options: PromotionOptions,
    _lockToken: PluginAdmissionLockToken
  ): Promise<PromotionResult> {
    const { jobId, stagingDir, baseDir, incomingModules, dao, db, maxRetries = 5 } = options
    const pluginsRootDir = options.pluginsRootDir ?? path.join(baseDir, 'modules')
    const purpose: PluginAdmissionPurpose = options.purpose ?? 'manual-import'
    const hashPolicy: VisualVocabHashPolicy =
      options.hashPolicy ?? (purpose === 'auto-upgrade' ? 'strict' : 'allow_outdated_offline')

    const promotedModuleIds: string[] = []
    const skippedModuleIds: string[] = []
    const modulesToPhysicallyPromote: IncomingModuleMeta[] = []

    // 步骤 0：全量准入评估与前置校验
    for (const mod of incomingModules) {
      const decision = this.evaluateAdmission(mod, baseDir, db, {
        pluginsRootDir,
        purpose,
        currentCompatStatus: options.getModuleCompatStatus?.(mod.moduleId)
      })
      if (decision.decision === 'SKIPPED_SAME') {
        skippedModuleIds.push(mod.moduleId)
      } else {
        modulesToPhysicallyPromote.push(mod)
      }
    }

    // 收集所有待提升及同版本跳过模块涉及的共享物理资产声明 (全量覆盖以保证 DB 缺失/损坏时自愈资产绑定关系)
    const declaredResourcesMap = new Map<string, ResourceDecl>()
    for (const mod of incomingModules) {
      for (const res of mod.resources) {
        if (!declaredResourcesMap.has(res.resource_id)) {
          declaredResourcesMap.set(res.resource_id, {
            resource_id: res.resource_id,
            target_local_path: res.target_local_path,
            expected_sha256: res.expected_sha256
          })
        }
      }
    }
    const declaredResources = Array.from(declaredResourcesMap.values())
    const sharedModulesDir = path.join(pluginsRootDir, '_shared')
    await mkdirp(sharedModulesDir)

    // 步骤 1：静态所有权划分与前置持久化 (Crash-Window Ownership Guard)
    let createdResourceIds: string[] = []
    let reusedResourceIds: string[] = []
    try {
      const partitioned = await partitionResourcesByDiskState(declaredResources, sharedModulesDir)
      createdResourceIds = partitioned.createdResourceIds
      reusedResourceIds = partitioned.reusedResourceIds
    } catch (partitionErr) {
      if (partitionErr instanceof ResourceConflictError) {
        throw new BundlePromoterError(
          'RESOURCE_CONFLICT',
          `共享资产 ${partitionErr.resourceId} 内容哈希冲突: 期望 ${partitionErr.expectedSha256}, 实际 ${partitionErr.actualSha256}`
        )
      }
      throw partitionErr
    }

    // 步骤 1.5：解耦「物理移动」与「兼容门禁」—— 单次批量预检覆盖全部 createdResourceIds + reusedResourceIds (v1.9 §2.2, AC-6)
    const preVerifiedVisualMap = new Map<
      string,
      {
        isVisual: boolean
        compatState?: OfflineImportCompatState
        verifyRes?: VerifyVisualVocabResult
      }
    >()
    const resourceCompatStates: OfflineImportCompatState[] = []
    const outdatedReasonsMap = new Map<
      string,
      Set<'plugin_version_behind' | 'visual_vocab_behind'>
    >()
    const markOutdated = (
      resourceId: string,
      reason: 'plugin_version_behind' | 'visual_vocab_behind'
    ) => {
      let set = outdatedReasonsMap.get(resourceId)
      if (!set) {
        set = new Set()
        outdatedReasonsMap.set(resourceId, set)
      }
      set.add(reason)
    }

    try {
      const batchEntries: Array<{ resourceId: string; dir: string; isCreated: boolean }> = []
      for (const res of declaredResources) {
        const relPath =
          res.target_local_path ||
          deriveTargetLocalPath(res.resource_id) ||
          `modules/_shared/${res.resource_id}`
        let formalAssetPath: string
        try {
          formalAssetPath = PluginPathResolver.resolvePhysicalPathForRoot(pluginsRootDir, relPath)
        } catch (secErr) {
          throw new BundlePromoterError(
            'IO_FAILURE',
            secErr instanceof SecurityViolationError
              ? secErr.message
              : `非法资产目标路径逃逸: ${relPath}`
          )
        }

        const isCreated = createdResourceIds.includes(res.resource_id)
        const targetDirToCheck = isCreated ? path.resolve(stagingDir, relPath) : formalAssetPath
        const targetStat = await statOrNull(targetDirToCheck)
        if (targetStat?.isDirectory() || isVisualVocabPluginResource(res.resource_id)) {
          batchEntries.push({
            resourceId: res.resource_id,
            dir: targetDirToCheck,
            isCreated
          })
        }
      }

      // 优先执行单次 Rust 批量预检（覆盖 staged + reused 全部资源；生产环境必经 runPreflightBatch）
      let preflightByResourceId = new Map<string, PreflightItemResult>()
      if (batchEntries.length > 0) {
        const req = buildPreflightBatchRequest(
          batchEntries.map(e => ({ resourceId: e.resourceId, dir: e.dir })),
          hashPolicy
        )
        const exePath = omniService?.resolveOmniExecutable?.() ?? undefined
        const batchRes = await runPreflightBatch(req, {
          preferredExecutable: exePath,
          preflightFn: options.preflightFn
        })
        for (const itemRes of batchRes.results) {
          preflightByResourceId.set(itemRes.resourceId, itemRes)
        }

        // 检查任一资源不兼容 -> 整包原子中止（零目录与 SQLite 变更）
        for (const itemRes of batchRes.results) {
          if (!itemRes.ok || itemRes.compatState === 'incompatible') {
            const userErrorCode = mapDiagnosticToOfflineImportErrorCode(itemRes.diagnosticCode)
            throw new OfflinePackageVerificationError(
              getOfflineImportUserErrorMessage(userErrorCode),
              userErrorCode,
              itemRes.diagnosticCode
            )
          }
          if (itemRes.compatState === 'compatible_outdated') {
            resourceCompatStates.push('compatible_outdated')
            markOutdated(itemRes.resourceId, 'visual_vocab_behind')
          } else {
            resourceCompatStates.push('current')
          }
        }
      }

      // 对每个涉及的模块比对当前推荐目录版本，识别 plugin_version_behind（仅限本次导入涉及资源）
      for (const mod of incomingModules) {
        const catalogMod = BUILTIN_MODULE_CATALOG_META[mod.moduleId]
        if (catalogMod?.version) {
          const cmp = compareCoreSemver(mod.version, catalogMod.version)
          if (cmp !== null && cmp < 0) {
            resourceCompatStates.push('compatible_outdated')
            for (const res of mod.resources) {
              markOutdated(res.resource_id, 'plugin_version_behind')
            }
          }
        }
      }

      // 对所有需要落盘/复用的视觉资源执行策略隔离门禁（若已有 preflightResult 则直接复用，零二次冷启）
      for (const entry of batchEntries) {
        const preflightResult = preflightByResourceId.get(entry.resourceId)
        if (
          !entry.isCreated &&
          !preflightResult &&
          !isVisualVocabPluginResource(entry.resourceId)
        ) {
          continue
        }
        const verified = await verifyStagedVisualVocabDir({
          dirPath: entry.dir,
          resourceId: entry.resourceId,
          callerTag: 'BundlePromoter',
          exePath: preflightResult ? undefined : omniService?.resolveOmniExecutable?.(),
          hashPolicy,
          preflightResult
        })
        preVerifiedVisualMap.set(entry.resourceId, verified)
        if (verified.isVisual && verified.compatState === 'compatible_outdated') {
          resourceCompatStates.push('compatible_outdated')
          markOutdated(entry.resourceId, 'visual_vocab_behind')
        }
      }
    } catch (preVerifyErr) {
      dao.updateJobStatus(jobId, 'FAILED')
      throw preVerifyErr
    }

    const aggregatedCompatState = aggregateOfflineCompatStates(resourceCompatStates)
    if (aggregatedCompatState === 'incompatible') {
      dao.updateJobStatus(jobId, 'FAILED')
      throw new OfflinePackageVerificationError(
        getOfflineImportUserErrorMessage('REDOWNLOAD_PACKAGE_REQUIRED'),
        'REDOWNLOAD_PACKAGE_REQUIRED',
        'COMPAT_INCOMPATIBLE'
      )
    }

    const outdatedResources: OfflineImportOutdatedResource[] = Array.from(
      outdatedReasonsMap.entries()
    ).map(([resourceId, reasons]) => ({
      resourceId,
      displayName: getPlainResourceDisplayName(resourceId),
      reasons: Array.from(reasons)
    }))

    // 若启用 deferOnBusy 且在目录替换时遇 Windows EBUSY/EPERM，记录延迟生效资源，暂存期绝不提前修改 DB
    const pendingResourceIds: string[] = []
    const moveDirExec =
      options.moveDirFn ??
      ((sourcePath: string, targetPath: string) =>
        ResourceIoDispatcher.run({
          type: 'MOVE_DIR',
          sourcePath,
          targetPath
        }))

    // 在进入物理操作前，一次性原子更新协调表状态为 PROMOTING 并锁定资源归属集合
    dao.updateJobStatus(jobId, 'PROMOTING', {
      created_resource_ids: createdResourceIds,
      reused_resource_ids: reusedResourceIds
    })

    try {
      // ------------------------------------------------------------------
      // Phase 1: 物理目录单版本提升协议 (.old-<jobId> 隔离与退避)
      // ------------------------------------------------------------------

      // A. 提升模块目录
      for (const mod of modulesToPhysicallyPromote) {
        const formalDir = path.join(sharedModulesDir, mod.moduleId)
        const oldBackupDir = path.join(sharedModulesDir, `${mod.moduleId}.old-${jobId}`)
        const stagedModuleDir = path.join(stagingDir, mod.moduleId)

        // 若 formalDir 存在，先原子重命名为 .old-<jobId> 备份
        if (await existsAsync(formalDir)) {
          await retryWithBackoff(
            () =>
              ResourceIoDispatcher.run({
                type: 'MOVE_DIR',
                sourcePath: formalDir,
                targetPath: oldBackupDir
              }),
            maxRetries
          )
        }

        // 将暂存目录原子重命名就位 (若暂存目录不存在直接显式报警阻断)
        if (!(await existsAsync(stagedModuleDir))) {
          throw new BundlePromoterError('IO_FAILURE', `暂存区缺少模块物理目录: ${stagedModuleDir}`)
        }
        await retryWithBackoff(
          () =>
            ResourceIoDispatcher.run({
              type: 'MOVE_DIR',
              sourcePath: stagedModuleDir,
              targetPath: formalDir
            }),
          maxRetries
        )

        promotedModuleIds.push(mod.moduleId)
      }

      // B. 提升共享物理资产 (Shared Resource Identity Guard)
      for (const res of declaredResources) {
        const relPath =
          res.target_local_path ||
          deriveTargetLocalPath(res.resource_id) ||
          `modules/_shared/${res.resource_id}`
        let formalAssetPath: string
        try {
          formalAssetPath = PluginPathResolver.resolvePhysicalPathForRoot(pluginsRootDir, relPath)
        } catch (secErr) {
          throw new BundlePromoterError(
            'IO_FAILURE',
            secErr instanceof SecurityViolationError
              ? secErr.message
              : `非法资产目标路径逃逸: ${relPath}`
          )
        }
        const stagedAssetPath = path.resolve(stagingDir, relPath)

        if (createdResourceIds.includes(res.resource_id)) {
          // 独占新创建资产：从暂存区移动到正式目录
          if (await existsAsync(stagedAssetPath)) {
            await mkdirp(path.dirname(formalAssetPath))
            // 先清后移防 Windows EEXIST；deferOnBusy 模式下先尝试原子 rename 备份，遇 EBUSY 保持现役目录 100% 完整并落盘 .pending-apply
            let deferredThisResource = false
            if (options.deferOnBusy) {
              const backupDir = `${formalAssetPath}.promote-bak-${process.pid}-${Date.now()}`
              const hadExisting = await existsAsync(formalAssetPath)
              let movedExisting = false
              try {
                if (hadExisting) {
                  await moveDirExec(formalAssetPath, backupDir)
                  movedExisting = true
                }
                await moveDirExec(stagedAssetPath, formalAssetPath)
                if (movedExisting) {
                  await ResourceIoDispatcher.run({
                    type: 'REMOVE_DIR',
                    targetPath: backupDir
                  }).catch(() => {})
                }
              } catch (swapErr) {
                if (movedExisting && !(await existsAsync(formalAssetPath))) {
                  try {
                    await moveDirExec(backupDir, formalAssetPath)
                  } catch {}
                }
                if (isWindowsBusyError(swapErr)) {
                  const relatedMods = incomingModules
                    .filter(m => m.resources.some(r => r.resource_id === res.resource_id))
                    .map(m => ({ moduleId: m.moduleId, version: m.version }))
                  await stagePendingApplyDirectory({
                    stagingDir: stagedAssetPath,
                    destDir: formalAssetPath,
                    meta: {
                      resourceId: res.resource_id,
                      targetVersion: relatedMods[0]?.version || '1.0.0',
                      preflightBuildId: options.preflightBuildId || 'offline-import',
                      hashPolicy,
                      purpose,
                      moduleVersions: relatedMods
                    }
                  })
                  pendingResourceIds.push(res.resource_id)
                  deferredThisResource = true
                } else {
                  throw swapErr
                }
              }
            } else {
              if (await existsAsync(formalAssetPath)) {
                await invalidateReadyMarkers(formalAssetPath)
                await retryWithBackoff(
                  () =>
                    ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: formalAssetPath }),
                  maxRetries
                )
              }
              await retryWithBackoff(
                () => moveDirExec(stagedAssetPath, formalAssetPath),
                maxRetries
              )
            }
            if (deferredThisResource) {
              continue
            }
            const formalStat = await statOrNull(formalAssetPath)
            if (formalStat?.isDirectory()) {
              const verified = preVerifiedVisualMap.get(res.resource_id)
              if (!verified || !verified.isVisual) {
                await writePluginReadyMarkerWithVisualVocab(formalAssetPath, {
                  resourceId: res.resource_id,
                  sharedSubDir: path.basename(formalAssetPath)
                })
              } else if (verified.verifyRes?.ok) {
                await writePluginReadyMarkerWithVisualVocab(formalAssetPath, {
                  resourceId: res.resource_id,
                  sharedSubDir: path.basename(formalAssetPath),
                  verifyRes: verified.verifyRes
                })
              } else {
                await writeBasicReadyMarkerCleaningLegacy(formalAssetPath, {
                  resourceId: res.resource_id,
                  sharedSubDir: path.basename(formalAssetPath)
                })
              }
            }
          }
        }
      }

      // 物理提升 100% 完毕，更新协调表状态为 PROMOTED
      dao.updateJobStatus(jobId, 'PROMOTED')

      // ------------------------------------------------------------------
      // Phase 2: 数据库单事务持久化 (BEGIN IMMEDIATE)
      // 暂存期对 deferred_apply (pendingResourceIds) 严禁提前修改 DB (v1.9 §2.4)
      // ------------------------------------------------------------------
      const pendingResourceSet = new Set(pendingResourceIds)
      const nowMs = Date.now()
      const tx = db.transaction(() => {
        // 1. 处理所有已提升模块的 DB upsert（若其依赖资源已进入 pending-apply，延迟至冷启动同临界区提交 DB）
        for (const mod of modulesToPhysicallyPromote) {
          if (mod.resources.some(r => pendingResourceSet.has(r.resource_id))) {
            continue
          }
          const insertOrUpdateModule = db.prepare(`
            INSERT INTO builtin_modules (
              id, version, category, capability_slot, total_bytes, catalog_meta_json,
              install_state, installed_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'installed_inactive', ?)
            ON CONFLICT(id) DO UPDATE SET
              version = excluded.version,
              category = COALESCE(excluded.category, builtin_modules.category),
              capability_slot = COALESCE(excluded.capability_slot, builtin_modules.capability_slot),
              total_bytes = excluded.total_bytes,
              catalog_meta_json = COALESCE(excluded.catalog_meta_json, builtin_modules.catalog_meta_json),
              install_state = 'installed_inactive',
              installed_at = COALESCE(builtin_modules.installed_at, excluded.installed_at)
          `)

          insertOrUpdateModule.run(
            mod.moduleId,
            mod.version,
            mod.category ?? 'tool',
            normalizeCapabilitySlot(mod.capability_slot),
            mod.total_bytes ?? 0,
            mod.catalog_meta_json ?? null,
            nowMs
          )
        }

        // 2. 处理 SKIPPED_SAME 模块的 DB 状态自愈 (支持 DB 缺失时重建记录或异常状态自愈为 installed_inactive)
        const incomingMap = new Map(incomingModules.map(m => [m.moduleId, m]))
        for (const modId of skippedModuleIds) {
          const mod = incomingMap.get(modId)
          if (!mod) continue
          const healStmt = db.prepare(`
            INSERT INTO builtin_modules (
              id, version, category, capability_slot, total_bytes, catalog_meta_json,
              install_state, installed_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'installed_inactive', ?)
            ON CONFLICT(id) DO UPDATE SET
              install_state = CASE
                WHEN builtin_modules.install_state IN ('not_installed', 'error') THEN 'installed_inactive'
                ELSE builtin_modules.install_state
              END,
              version = excluded.version
          `)
          healStmt.run(
            mod.moduleId,
            mod.version,
            mod.category ?? 'tool',
            normalizeCapabilitySlot(mod.capability_slot),
            mod.total_bytes ?? 0,
            mod.catalog_meta_json ?? null,
            nowMs
          )
        }

        // 3. 处理所有声明资源的 resource_downloads 表 upsert
        // 恪守不可动摇防篡改铁律：严禁改写 target_local_path 与 expected_sha256
        for (const res of declaredResources) {
          if (pendingResourceSet.has(res.resource_id)) {
            continue
          }
          const insertOrUpdateResource = db.prepare(`
            INSERT INTO resource_downloads (
              resource_id, asset_name, target_local_path, active_source_key,
              expected_bytes, expected_sha256, actual_sha256, download_state,
              created_at, updated_at
            ) VALUES (?, ?, ?, 'auto', 0, ?, ?, 'completed', ?, ?)
            ON CONFLICT(resource_id) DO UPDATE SET
              actual_sha256 = COALESCE(excluded.actual_sha256, resource_downloads.actual_sha256),
              download_state = 'completed',
              updated_at = excluded.updated_at
          `)

          const targetSha = res.expected_sha256 ?? ''
          const relPath =
            res.target_local_path ||
            deriveTargetLocalPath(res.resource_id) ||
            `modules/_shared/${res.resource_id}`
          insertOrUpdateResource.run(
            res.resource_id,
            res.asset_name || path.basename(relPath),
            relPath,
            targetSha,
            targetSha,
            nowMs,
            nowMs
          )
        }

        // 4. 建立 module_resource_downloads 关联绑定
        const insertRelation = db.prepare(`
          INSERT OR IGNORE INTO module_resource_downloads (module_id, resource_id, created_at)
          VALUES (?, ?, ?)
        `)
        for (const mod of incomingModules) {
          for (const res of mod.resources) {
            insertRelation.run(mod.moduleId, res.resource_id, nowMs)
          }
        }

        // 5. 同事务更新协调表为 DB_COMMITTED
        dao.updateJobStatus(jobId, 'DB_COMMITTED', { nowMs })
      })

      // 执行事务提交
      tx()

      await omniService?.reloadVisualAssets?.().catch(() => {})

      // 异步清理 .old-<jobId> 备份目录
      for (const mod of modulesToPhysicallyPromote) {
        const oldBackupDir = path.join(sharedModulesDir, `${mod.moduleId}.old-${jobId}`)
        try {
          if (await existsAsync(oldBackupDir)) {
            await ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: oldBackupDir })
          }
        } catch (cleanErr) {
          logger.warn(
            LogCategory.SYSTEM,
            `[BundlePromoter] 异步清理旧备份目录失败: ${oldBackupDir}`,
            cleanErr
          )
        }
      }

      return {
        ok: true,
        promotedModuleIds,
        skippedModuleIds,
        createdResourceIds,
        reusedResourceIds,
        compatState: aggregatedCompatState,
        outdatedResources,
        ...(pendingResourceIds.length > 0 ? { deferredApply: true, pendingResourceIds } : {})
      }
    } catch (promotionError) {
      logger.error(
        LogCategory.SYSTEM,
        '[BundlePromoter] 物理提升或事务持久化异常，启动 Windows 安全回滚:',
        promotionError
      )

      // 触发 Windows 先清后移安全回滚
      await this.rollbackPromotion({
        jobId,
        baseDir,
        pluginsRootDir,
        modules: modulesToPhysicallyPromote,
        createdResourceIds,
        dao,
        maxRetries
      })

      throw promotionError
    }
  }

  /**
   * 3. Windows 安全失败回滚 (先清后移防 EEXIST 铁律)
   */
  static async rollbackPromotion(options: {
    jobId: string
    baseDir: string
    pluginsRootDir?: string
    modules: IncomingModuleMeta[]
    createdResourceIds: string[]
    dao: OfflinePackageDao
    maxRetries?: number
  }): Promise<void> {
    const { jobId, baseDir, modules, createdResourceIds, dao, maxRetries = 5 } = options
    const pluginsRootDir = options.pluginsRootDir ?? path.join(baseDir, 'modules')
    const sharedModulesDir = path.join(pluginsRootDir, '_shared')

    let rollbackLocked = false

    // A. 模块目录反向安全恢复 (以 oldBackupDir 存在性为首要判断依据，先清后移防 EEXIST)
    for (const mod of modules) {
      const formalDir = path.join(sharedModulesDir, mod.moduleId)
      const oldBackupDir = path.join(sharedModulesDir, `${mod.moduleId}.old-${jobId}`)

      try {
        if (await existsAsync(oldBackupDir)) {
          // 只要存在旧备份目录，无论 formalDir 当前是否存在，均须先清 formalDir 再还原 oldBackupDir
          if (await existsAsync(formalDir)) {
            // 步骤 1：先强制删除未完成的新正式目录 (彻底杜绝 Windows 目标目录已存在导致 EEXIST/EPERM 瘫痪)
            await retryWithBackoff(
              () => ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: formalDir }),
              maxRetries
            )
          }

          // 步骤 2：再原子重命名还原 .old 备份目录
          await retryWithBackoff(
            () =>
              ResourceIoDispatcher.run({
                type: 'MOVE_DIR',
                sourcePath: oldBackupDir,
                targetPath: formalDir
              }),
            maxRetries
          )
        } else if (await existsAsync(formalDir)) {
          // 全新模块导入中途失败（无 old 备份）：直接强制删除新生成的正式目录
          await retryWithBackoff(
            () => ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: formalDir }),
            maxRetries
          )
        }
      } catch (restoreErr) {
        logger.error(
          LogCategory.SYSTEM,
          `[BundlePromoter] 回滚还原模块目录遭遇持续锁定: ${mod.moduleId}`,
          restoreErr
        )
        rollbackLocked = true
      }
    }

    // B. 仅删除本 job 独占创建的物理资产，存量复用资产绝不误删 (去重与路径穿越纵深校验)
    const uniqueCreatedResIds = Array.from(new Set(createdResourceIds))
    const resourceDeclMap = new Map<string, string>()
    for (const mod of modules) {
      for (const res of mod.resources) {
        if (!resourceDeclMap.has(res.resource_id)) {
          resourceDeclMap.set(res.resource_id, res.target_local_path)
        }
      }
    }

    for (const resId of uniqueCreatedResIds) {
      const targetLocalPath = resourceDeclMap.get(resId)
      if (!targetLocalPath) continue
      let formalAssetPath: string
      try {
        formalAssetPath = PluginPathResolver.resolvePhysicalPathForRoot(
          pluginsRootDir,
          targetLocalPath
        )
      } catch (secErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[BundlePromoter] 回滚跳过非法资产路径: ${resId} (${targetLocalPath})`,
          secErr
        )
        continue
      }

      try {
        if (await existsAsync(formalAssetPath)) {
          await retryWithBackoff(
            () => ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: formalAssetPath }),
            maxRetries
          )
        }
      } catch (rmResErr) {
        logger.warn(
          LogCategory.SYSTEM,
          `[BundlePromoter] 清理独占创建资产失败: ${formalAssetPath}`,
          rmResErr
        )
      }
    }

    // C. 更新协调表终态：若被锁死标记为 RECOVERY_REQUIRED，否则收敛为 FAILED
    const finalStatus = rollbackLocked ? 'RECOVERY_REQUIRED' : 'FAILED'
    dao.updateJobStatus(jobId, finalStatus)
  }

  /**
   * 4. 卸载保留 7 天机制 (Retention on Uninstall)
   */
  static async uninstallWithRetention(
    moduleId: string,
    baseDir: string,
    db: Database,
    maxRetries = 5,
    pluginsRootDir?: string
  ): Promise<{ ok: true; retentionDir: string }> {
    const resolvedPluginsRoot = pluginsRootDir ?? path.join(baseDir, 'modules')
    const formalDir = path.join(resolvedPluginsRoot, '_shared', moduleId)
    const timestamp = Date.now()
    const retentionDir = path.join(
      resolvedPluginsRoot,
      '_shared',
      `${moduleId}.uninstalled-${timestamp}`
    )

    if (await existsAsync(formalDir)) {
      await retryWithBackoff(
        () =>
          ResourceIoDispatcher.run({
            type: 'MOVE_DIR',
            sourcePath: formalDir,
            targetPath: retentionDir
          }),
        maxRetries
      )
    }

    const stmt = db.prepare(`
      UPDATE builtin_modules
      SET install_state = 'not_installed'
      WHERE id = ?
    `)
    stmt.run(moduleId)

    return { ok: true, retentionDir }
  }

  /**
   * 5. 从保留目录回滚自愈恢复 (Rollback from Retention)
   */
  static async rollbackFromRetention(
    moduleId: string,
    baseDir: string,
    db: Database,
    maxRetries = 5,
    pluginsRootDir?: string,
    publicKeyPem: string = ROOT_ED25519_PK
  ): Promise<{ ok: true; restoredVersion: string }> {
    const resolvedPluginsRoot = pluginsRootDir ?? path.join(baseDir, 'modules')
    const sharedDir = path.join(resolvedPluginsRoot, '_shared')
    const prefix = `${moduleId}.uninstalled-`

    if (!(await existsAsync(sharedDir))) {
      throw new BundlePromoterError('RECOVERY_REQUIRED', `共享目录不存在: ${sharedDir}`)
    }

    // 扫描匹配最新的 .uninstalled-* 候选目录
    const entries = await readdirTyped(sharedDir)
    const candidates = entries
      .map(e => e.name)
      .filter(name => name.startsWith(prefix))
      .sort((a, b) => {
        const timeA = parseInt(a.replace(prefix, ''), 10) || 0
        const timeB = parseInt(b.replace(prefix, ''), 10) || 0
        return timeB - timeA // 降序取最新
      })

    if (candidates.length === 0) {
      throw new BundlePromoterError(
        'RECOVERY_REQUIRED',
        `未找到模块 ${moduleId} 的任何卸载备份目录`
      )
    }

    const latestCandidateDir = path.join(sharedDir, candidates[0])
    const manifestPath = path.join(latestCandidateDir, 'manifest.json')
    const sigPath = path.join(latestCandidateDir, 'manifest.sig')

    if (!(await existsAsync(manifestPath)) || !(await existsAsync(sigPath))) {
      throw new BundlePromoterError(
        'RECOVERY_REQUIRED',
        `备份目录 ${candidates[0]} 缺少 manifest.json 或 manifest.sig，无法安全自愈恢复`
      )
    }

    const rawManifest = await fs.promises.readFile(manifestPath)
    const sigHex = (await fs.promises.readFile(sigPath, 'utf-8')).trim()

    // 权威 Ed25519 验签防篡改
    if (!verifyManifestSignature(rawManifest, sigHex, publicKeyPem)) {
      throw new BundlePromoterError(
        'RECOVERY_REQUIRED',
        `备份目录 ${candidates[0]} 官方验签失败，已被非法篡改，严禁自愈恢复！`
      )
    }

    const parsed = JSON.parse(rawManifest.toString('utf-8'))
    const restoredVersion = parsed.module?.version ?? parsed.version ?? '1.0.0'
    const formalDir = path.join(sharedDir, moduleId)

    // 若正式目录已存在残存，先清理再还原
    if (await existsAsync(formalDir)) {
      await retryWithBackoff(
        () => ResourceIoDispatcher.run({ type: 'REMOVE_DIR', targetPath: formalDir }),
        maxRetries
      )
    }
    await retryWithBackoff(
      () =>
        ResourceIoDispatcher.run({
          type: 'MOVE_DIR',
          sourcePath: latestCandidateDir,
          targetPath: formalDir
        }),
      maxRetries
    )

    // 数据库事务恢复为 installed_inactive 并重新建立资源关联
    const nowMs = Date.now()
    const tx = db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO builtin_modules (id, version, install_state, installed_at)
        VALUES (?, ?, 'installed_inactive', ?)
        ON CONFLICT(id) DO UPDATE SET
          install_state = 'installed_inactive',
          version = excluded.version
      `)
      stmt.run(moduleId, restoredVersion, nowMs)

      // 若 manifest 中包含 resources 声明，恢复关联
      const resources = parsed.resources || parsed.module?.resources
      if (Array.isArray(resources)) {
        const linkStmt = db.prepare(`
          INSERT OR IGNORE INTO module_resource_downloads (module_id, resource_id, created_at)
          VALUES (?, ?, ?)
        `)
        for (const res of resources) {
          if (res?.resource_id) {
            linkStmt.run(moduleId, res.resource_id, nowMs)
          }
        }
      }
    })
    tx()

    return { ok: true, restoredVersion }
  }
}
