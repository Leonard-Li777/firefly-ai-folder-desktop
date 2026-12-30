/**
 * 插件中心与资源下载生命周期协调器 (ModularResourceService)
 *
 * 作为深模块（Deep Module），将 BuiltinModuleDao、ResourceDownloadDao 与底层文件/网络原语
 * （三级探活拓扑、后备预置包直通、固定 4MiB 块网格断点续传、双轨源 AIMD 退避、
 * 启动期自愈与 IN-04 catalog_version 防回退）收拢在统一的高杠杆接口背后。
 *
 * @doc-anchor: docs/specs/plugin-download-multithread-hash-verify-and-preset-fallback-spec.md
 */

import * as path from 'path'
import { BUILTIN_PLUGIN_CATALOG_META, type BuiltinSharedResourceId } from '@firefly/shared'
import {
  type BuiltinModuleRecord,
  type ResourceDownloadRecord,
  type PluginCapabilitySlot,
  type SlotPolicy,
  type BackendType,
  type EmbeddingEpochRecord
} from '../database/dao/modular-resource-dao'
import { type PendingDeletionItem } from '../modular-resource'
import { ModuleSizeCalculator } from '../modular-resource/module-size-calculator'
import { type VerifiedDownloadResult } from './file-download-service'
import {
  validatePluginDirectory,
  probeDirectoryWritableAndSpace,
  getDiskFreeSpace,
  ModularResourceError,
  RESERVED_DEVICE_REG,
  isReservedDeviceName,
  resolvePhysicalPath
} from './plugin-dir-validator'
import {
  dirMigrationCoordinator,
  DirMigrationCoordinator,
  type DirMigrationProgressPayload
} from './dir-migration-coordinator'
import type {
  DirRuntimePhase,
  PluginDirErrorCode,
  PluginDirInfo,
  ValidatePluginDirResult
} from '@firefly/types/config-types'

// ─── 目录种子 / 运行时拓扑协调器 / 共享类型：单一事实源移至独立子文件，本文件复用 ───
import type {
  CatalogResourceSpec,
  CatalogModuleEntry,
  ModuleDownloadProgressEvent,
  BuiltinModuleView,
  ResourceValidationEntry,
  FastReadyBarrierResult,
  TopologyChangeNotificationOptions
} from './types'
import { emitRuntimeContextChange } from './workspace-runtime-context-bus'
import {
  mrStateSyncCpuEngineStateToConfig,
  mrStateSyncEmbeddingProfileToConfig,
  mrStateExecuteUpdateModuleState
} from '../modular-resource/modular-resource-state-executor'
import {
  mrInstallerUninstallModule,
  mrInstallerFindReadyBackupModulesSync,
  mrInstallerAssertModuleResourcesReadyForActivation,
  mrInstallerStopOmniProcessForUninstall,
  mrInstallerDownloadAndInstallSingleResource,
  mrInstallerDownloadResourceToStaging,
  mrInstallerProcessBackgroundInstallQueue,
  mrInstallerEnqueueBackgroundInstalls,
  mrInstallerInstallModule
} from '../modular-resource/modular-resource-installer'
import {
  mrCatalogResolveModuleResourceSpecs,
  mrCatalogBuildModuleView,
  mrCatalogSyncCatalogSync,
  mrCatalogTriggerCompanionBackfill,
  mrCatalogIsClassicEngineCoreReady,
  mrCatalogReconcileBuiltinModuleBindingsSync,
  mrCatalogRebuildBuiltinModulesTableForGenesisDrift,
  mrCatalogIsBuiltinModulesCategoryGateDrifted,
  mrCatalogEnsureDefaultSeeds
} from '../modular-resource/modular-resource-catalog'
import {
  mrBarrierNotifyRuntimePluginTopologyChanged,
  mrBarrierGetMountableResourcesSnapshot,
  mrBarrierProcessBackgroundVerification,
  mrBarrierScheduleBackgroundFullVerification,
  mrBarrierRunFastReadyBarrier
} from '../modular-resource/modular-resource-barrier'
import {
  mrPreflightCheckL2LocalPresetPreflight,
  mrPreflightIsolateCorruptDirectory,
  mrPreflightCheckL1TargetDirPreflight,
  mrPreflightLoadResourceBom,
  mrPreflightLoadBomFilesForResource,
  mrPreflightGetCandidateBomPaths,
  mrPreflightEnsureVerified
} from '../modular-resource/modular-resource-preflight'
import {
  mrDirCleanupOldPluginDirectory,
  mrDirCancelDirMigration,
  mrDirApplyInitialPluginDirectory,
  mrDirChangePluginDirectory,
  mrDirGetPluginDirInfo,
  mrDirValidatePluginDir
} from '../modular-resource/modular-resource-dir-manager'
import {
  mrReconcileReconcileOnStartup,
  mrReconcileHealInstalledModulesFromDisk
} from '../modular-resource/modular-resource-reconcile'
import {
  mrQueryGetModule,
  mrQueryGetActiveModuleBySlot,
  mrQueryDeactivateModule,
  mrQueryActivateModule,
  mrQueryListModules,
  mrQuerySyncCatalog
} from '../modular-resource/modular-resource-queries'

import type { IModularResourceService } from '../modular-resource/modular-resource-types'
import {
  mrOfflineExportOfflineBundle,
  mrOfflineExportOfflinePackage,
  mrOfflineRequestRestart,
  mrOfflineHasPendingTombstones,
  mrOfflineGetPendingTombstones
} from '../modular-resource/modular-resource-offline'
import {
  DESKTOP_COMPAT_SNAPSHOT_FILENAME,
  applyRuntimeEngineStatusWriteback,
  computeModuleRuntimeCompatStatus,
  readDesktopCompatSnapshot,
  runStartupAutoUpgradeQueue,
  type EngineStatusCompatTelemetry,
  type AutoUpgradeResourceOutcome
} from '../modular-resource/compat-reconcile-coordinator'
import { ModularResourceServiceBase } from './modular-resource-service-base'
import { getDecisionLifecycleHostHooks } from '../ai/decision-runtime-singleton'

export type { PluginCapabilitySlot, SlotPolicy, BackendType, EmbeddingEpochRecord }

export {
  validatePluginDirectory,
  probeDirectoryWritableAndSpace,
  getDiskFreeSpace,
  ModularResourceError,
  RESERVED_DEVICE_REG,
  isReservedDeviceName,
  resolvePhysicalPath,
  dirMigrationCoordinator,
  DirMigrationCoordinator
}
export type {
  VerifiedDownloadResult,
  DirRuntimePhase,
  PluginDirErrorCode,
  PluginDirInfo,
  ValidatePluginDirResult,
  DirMigrationProgressPayload
}
export type { IModularResourceService } from '../modular-resource/modular-resource-types'
export {
  mapTaskStatesToModuleState,
  LEGACY_HEAL_MARKER_FILENAME,
  hasAnyReadyMarkerFile,
  resolveSharedSubDir,
  parseExclusiveSlotsFromIndexSql
} from './modular-resource-service-base'
export type { ModularResourceServiceOptions } from './modular-resource-service-base'

export class ModularResourceService
  extends ModularResourceServiceBase
  implements IModularResourceService
{
  private static instance: ModularResourceService | null = null
  protected healDiskInFlightPromise: Promise<string[]> | null = null

  static getInstance(): ModularResourceService {
    if (!ModularResourceService.instance) {
      ModularResourceService.instance = new ModularResourceService()
    }
    return ModularResourceService.instance
  }

  /**
   * 获取模块体积缓存统计（供观测与测试断言）
   */
  public getModuleSizeCacheStats() {
    return this.moduleSizeCalculator.getStats()
  }

  /**
   * 注入自定义 ModuleSizeCalculator（供单元测试隔离 Worker 失败/命中行为）
   */
  public setModuleSizeCalculatorForTesting(calculator: ModuleSizeCalculator): void {
    this.moduleSizeCalculator = calculator
  }

  /**
   * 校验候选插件存储目录合法性
   */
  public async validatePluginDir(targetPath: string): Promise<ValidatePluginDirResult> {
    return mrDirValidatePluginDir(this, targetPath)
  }

  /**
   * 获取插件目录详细信息与运行态状态
   */
  public async getPluginDirInfo(): Promise<PluginDirInfo> {
    return mrDirGetPluginDirInfo(this)
  }

  public setMigrationCoordinator(coordinator: DirMigrationCoordinator): void {
    this.migrationCoordinatorInstance = coordinator
  }

  public getMigrationCoordinator(): DirMigrationCoordinator {
    return this.migrationCoordinatorInstance
  }

  /**
   * 全局写闸门校验 (DIR_CHANGE_GATE_ACTIVE)
   */
  public assertWriteGateAllowed(): void {
    if (this.dirRuntimePhase !== 'STABLE') {
      throw new ModularResourceError(
        'DIR_CHANGE_GATE_ACTIVE',
        'Plugin directory change is pending restart. All write operations are frozen.'
      )
    }
  }

  /**
   * 触发插件目录迁移事务 (两阶段流式复制与崩溃自愈 Journal)
   */
  public async changePluginDirectory(targetPath: string): Promise<{
    success: boolean
    migrationId?: string
    errorCode?: PluginDirErrorCode
  }> {
    return mrDirChangePluginDirectory(this, targetPath)
  }

  /**
   * 首次运行引导期专用：设定插件安装目录（不迁移、不进入 PENDING_RESTART）
   *
   * 与 changePluginDirectory() 的区别（欢迎向导 5 步流程的关键前提）：
   * - changePluginDirectory() 面向「已有资源的运行期换目录」，DirMigrationCoordinator 在
   *   提交成功后必定把相位切到 PENDING_RESTART 并冻结所有写操作（IN-01：内存根目录
   *   生命周期内恒定，需重启才对齐）。若欢迎向导在选完目录后紧接着安装，
   *   installModule() / updateModuleState() 会被 assertWriteGateAllowed() 以
   *   DIR_CHANGE_GATE_ACTIVE 直接拦截。
   * - 本方法只在「相位 STABLE + 当前根目录没有任何已就绪模块」的严格前提下生效：
   *   此刻没有文件需要搬迁，也没有已运行的插件进程或已加载模型绑定旧根目录，
   *   因此复用同一套 11 步校验管线后，持久化配置并一次性对齐本进程内存根目录，
   *   让紧接着的安装直接落到用户选的文件夹，全程无需重启。
   * - 插件中心设置页继续走 changePluginDirectory() 迁移事务，语义完全不变。
   *
   * 下次启动时 main/index.ts 会从 PLUGIN_MODULES_PATH 重新 initialize
   * PluginPathResolver，启动期锁定仍由 SSOT 解析器负责。
   */
  public async applyInitialPluginDirectory(targetPath: string): Promise<{
    success: boolean
    appliedPath?: string
    errorCode?: PluginDirErrorCode
  }> {
    return mrDirApplyInitialPluginDirectory(this, targetPath)
  }

  /**
   * 取消正在进行的目录迁移 (仅在 PRECHECK / STAGING / VERIFYING 生效)
   */
  public async cancelDirMigration(): Promise<{
    cancelled: boolean
    errorCode?: PluginDirErrorCode
  }> {
    return mrDirCancelDirMigration(this)
  }

  /**
   * 清理历史旧目录残留资产 (Issue 04)
   *
   * 两阶段延迟安全清理：
   * 1. 验证目标目录不是系统目录、不是当前生效根目录、未被未决 Journal 引用；
   * 2. 计算将释放的磁盘空间；
   * 3. 重命名为 .deleting-* 隔离；
   * 4. 异步流式安全删除；
   * 5. 持久化清空 PREVIOUS_PLUGIN_MODULES_PATH 配置项。
   */
  public async cleanupOldPluginDirectory(): Promise<{
    success: boolean
    freedBytes: number
    errorCode?: PluginDirErrorCode
  }> {
    return mrDirCleanupOldPluginDirectory(this)
  }

  /**
   * 忽略历史旧目录清理提示
   */
  public dismissOldDirCleanup(): void {
    this.oldDirCleanupDismissed = true
  }

  /**
   * 是否已忽略旧目录清理提示
   */
  public isOldDirCleanupDismissed(): boolean {
    return this.oldDirCleanupDismissed
  }

  /**
   * 测试/自定义目录删除函数注入接缝
   */
  public setDeleteDirectoryFn(fn: (dirPath: string) => Promise<boolean>): void {
    this.deleteDirectoryFn = fn
  }

  /**
   * 将相对路径解析为基于 pluginsRootDir 的绝对物理路径（严禁绝对路径或目录穿越）
   */
  public resolvePhysicalPath(targetLocalPath: string): string {
    return resolvePhysicalPath(this.getPluginsRootDir(), targetLocalPath)
  }

  /**
   * 获取下载归档缓存路径
   */
  public resolveDownloadArchivePath(resourceId: string, assetName: string): string {
    const safeAsset = assetName.replace(/[^a-zA-Z0-9._-]/g, '_')
    return path.join(this.getBaseDir(), 'downloads', 'tmp', `${resourceId}_${safeAsset}`)
  }

  /**
   * 测试接缝：覆盖指定资源的 BOM 散列文件清单
   */
  public setResourceBomOverride(
    resourceId: string,
    files: Array<{ name: string; size: number; sha256: string }>
  ): void {
    this.resourceBomOverrides.set(resourceId, files)
  }

  /**
   * 推理引擎加载门控：等待指定模块完成真实文件 SHA-256 异步校验
   */
  public async ensureVerified(moduleId: string): Promise<boolean> {
    return mrPreflightEnsureVerified(this, moduleId)
  }

  /**
   * 读取资源的 BOM 文件清单定义
   */
  /**
   * 候选 BOM 路径解析（严格适配打包态、开发态与 monorepo 子工作区不同 cwd）
   */
  private getCandidateBomPaths(): string[] {
    return mrPreflightGetCandidateBomPaths(this)
  }

  /**
   * 按资源 ID 获取预期文件清单（优先读取 BOM 文件，用于解压完成后的物理对账）
   */
  private loadBomFilesForResource(
    resourceId: string
  ): Array<{ name: string; size: number; sha256: string }> {
    return mrPreflightLoadBomFilesForResource(this, resourceId)
  }

  /**
   * 读取全部资源的 BOM 文件清单定义
   */
  public loadResourceBom(): Array<{ name: string; size: number; sha256: string }> {
    return mrPreflightLoadResourceBom(this)
  }

  /**
   * L1 物理探活：检查目标解压目录是否健全
   * 返回 'fast_hit' | 'slow_healed' | 'stale' | 'corrupted' | 'not_found'
   */
  private async checkL1TargetDirPreflight(
    targetAbsDir: string,
    spec: CatalogResourceSpec
  ): Promise<'fast_hit' | 'slow_healed' | 'stale' | 'corrupted' | 'not_found'> {
    return mrPreflightCheckL1TargetDirPreflight(this, targetAbsDir, spec)
  }

  /**
   * 将损坏目录原子隔离至同卷 .corrupt-<uuid>
   */
  private async isolateCorruptDirectory(targetAbsDir: string): Promise<void> {
    return mrPreflightIsolateCorruptDirectory(this, targetAbsDir)
  }

  /**
   * L2 物理探活：探测本地预置包并验证（优先匹配 presetResources/<resource_id>/<asset_name>，向下兼容平放）
   */
  private async checkL2LocalPresetPreflight(
    spec: CatalogResourceSpec,
    targetAbsDir: string
  ): Promise<boolean> {
    return mrPreflightCheckL2LocalPresetPreflight(this, spec, targetAbsDir)
  }

  /**
   * 同步执行目录元数据更新（确保 DEFAULT_CATALOG_SEEDS 全量模块落地）
   *
   * 幂等补灌铁律：严禁以 `existing.length === 0`（空库）为灌库守卫——存量库新增内置模块
   * （如 media_enhance 四个 coming_soon 预占位、file_ai_cover）依赖此处补行，否则插件中心
   * 读库渲染将永久缺失新模块，而目录插件配置 Tab 读静态常量正常显示，两视图漂移。
   * syncCatalogSync 自带 catalog_version 回归保护与 IN-04 铁律（绝不覆盖本地
   * install_state/user_config/config_json），无条件执行安全；服务生命周期内单次执行。
   */
  public ensureDefaultSeeds(): void {
    mrCatalogEnsureDefaultSeeds(this)
  }

  /**
   * 判定 builtin_modules 的 category CHECK 白名单是否落后于当前种子清单
   *
   * 判据必须语义化（检查种子用到的每个 category 是否出现在库表 CHECK 里），
   * **严禁拿 sqlite_master.sql 与 GENESIS 原文做整段文本比对**——SQLite 存储时会
   * 移除 `IF NOT EXISTS` 并规整尾部括号，文本比对恒不相等，会把「检测漂移」退化成
   * 「每次启动无脑重建」（表数据虽回灌，但属高危操作且白做）。
   *
   * @returns true 表示确有 category 被旧 CHECK 挡住，需要表级重建
   */
  private isBuiltinModulesCategoryGateDrifted(tableSql: string): boolean {
    return mrCatalogIsBuiltinModulesCategoryGateDrifted(this, tableSql)
  }

  /**
   * 表级自愈重建（创世基线漂移，仅供 ensureDefaultSeeds 失败分支调用，严禁扩作通用迁移路径）
   *
   * SQLite 表级 CHECK 于建表时固化，存量库的 builtin_modules 在 GENESIS 扩充约束白名单
   * （如新增 media_enhance 分类）后无法 ALTER，新种子行会被 CHECK 物理拒绝。
   * builtin_modules 为纯派生表（种子元数据 + 本地安装状态），检测到 category 白名单漂移时：
   * 备份本地状态行 → 临时关闭外键（防 DROP 级联清空 resource_downloads 等引用行）→
   * DROP 后按 GENESIS_V1_SCHEMA 全量重建 + 本地状态行回灌（单事务原子，失败整体回滚）→
   * 外键恢复。注：V4 已正式上线（ADR-0090），此处仅为 builtin_modules 纯派生表 CHECK 约束自愈兜底，
   * 严禁扩作通用迁移路径，常规 Schema 变更须递增 database.ts migrations 执行向后兼容的平滑升级。
   *
   * 幂等性由业务结果保证：重建并重试补灌成功后种子行全部在库，下次启动 upsert 不再被拒，
   * failedRows 为空即不会再次进入本方法，无需额外持久化「已自愈」标记。
   *
   * @returns 是否实际执行了重建（category 白名单已完整时返回 false——失败另有原因，不做无谓重建）
   */
  private rebuildBuiltinModulesTableForGenesisDrift(): boolean {
    return mrCatalogRebuildBuiltinModulesTableForGenesisDrift(this)
  }

  /**
   * 启动期同步绑定与表结构自愈调和 (Spec §2.2.4, §2.6)
   *
   * 必须在 `openDatabase()` 之后、`reconcileOnStartup()` 与 `omniService.start()` 之前同步执行：
   * 1. 单资源粒度原子修复偏离 `deriveTargetLocalPath(id)` 的 `target_local_path`；标注未知资源 `unknown_resource`；
   * 2. 清理 `OBSOLETE_SHARED_RESOURCE_IDS` (`sherpa-onnx-runtime`) 绑定与目录；
   * 3. 补齐 `BUILTIN_MODULE_CATALOG_META` 缺失绑定（含存量 `engine_classic_light` 补绑 `mobile-clip` 并保活）；
   * 4. 校验 `ux_exclusive_active_slot` SQL 白名单与 `EXCLUSIVE_CAPABILITY_SLOTS` 双向一致性。
   */
  public reconcileBuiltinModuleBindingsSync(): {
    repairedPaths: string[]
    failedRepairs: string[]
    removedObsolete: string[]
    backfilledBindings: Array<{ moduleId: string; resourceId: string }>
    schemaIndexDriftDetected: boolean
  } {
    return mrCatalogReconcileBuiltinModuleBindingsSync(this)
  }

  /**
   * 为 engine_classic_light 保活场景判断当前语言核心资产是否就绪
   * 中文环境要求 bekko-a8m + chinese-clip；非中文环境要求 bekko-a8m + mobile-clip
   */
  private isClassicEngineCoreReady(boundResources: ResourceDownloadRecord[]): boolean {
    return mrCatalogIsClassicEngineCoreReady(this, boundResources)
  }

  /**
   * 后台静默补下载伴随资源（如存量 engine_classic_light 缺失的 mobile-clip），完成后热刷新挂载
   */
  private triggerCompanionBackfill(moduleId: string, resourceId: BuiltinSharedResourceId): void {
    mrCatalogTriggerCompanionBackfill(this, moduleId, resourceId)
  }

  /**
   * 启动期自愈与孤儿清理：
   * 1. 扫描清理遗留的 .tmp-* / .deleting-* / 历史 .tombstone-* 与陈旧 active-mounts-*.json；
   * 2. 清理此前被标记为 pending_delete 且已无模块引用的资源目录与记录；
   * 3. 对账 builtin_modules 与 resource_downloads：保障单资源故障隔离与 engine_classic_light 保活；
   * 4. 执行 OfflinePackage/StartupReconciler 离线自愈。
   */
  async reconcileOnStartup(): Promise<{
    cleanedTombstones: number
    resetModules: string[]
    resetDownloads: string[]
  }> {
    return mrReconcileReconcileOnStartup(this)
  }

  /**
   * 轻量异步磁盘逆向自愈：同 userData 跨区域切换（CN <-> INTL）或欢迎向导门禁早于对账时，
   * 根据本地物理已落盘资产自动补齐当前区域库的模块安装态与初始 Epoch 1。
   */
  public async healInstalledModulesFromDisk(): Promise<string[]> {
    return mrReconcileHealInstalledModulesFromDisk(this)
  }

  /**
   * 冷启动纯异步快路径门禁 Barrier (Spec §2.3.4, §2.6)
   * - 严禁 `fs.*Sync` 阻塞事件循环，并发上限 4，Promise.race 预算默认 200ms
   * - 产出 `ready_fast` / `legacy_heal` / `pending_repair` / `pending_validation` 四态快照
   * - `pending_validation` 与 `pending_repair` 严禁进入挂载清单
   */
  public async runFastReadyBarrier(timeoutMs = 200): Promise<FastReadyBarrierResult> {
    return mrBarrierRunFastReadyBarrier(this, timeoutMs)
  }

  /**
   * 后台全量验证与 `.ready.json` 平滑升级调度器：
   * - 校验 BOM 文件 SHA-256 或生成完整目录内容摘要写入正式 `.ready.json`
   * - 发现损坏则隔离为 `pending_repair`
   * - 从 `pending_validation` 转正或状态改变后，自动通过协调器尾沿合并触发 Omni 热刷新
   */
  public scheduleBackgroundFullVerification(resourceIds: string[], delayMs = 50): Promise<void> {
    return mrBarrierScheduleBackgroundFullVerification(this, resourceIds, delayMs)
  }

  public cleanupForTesting(): void {
    if (this.bgVerificationTimer) {
      clearTimeout(this.bgVerificationTimer)
      this.bgVerificationTimer = null
    }
    if (this.stagingDb) {
      try {
        this.stagingDb.close()
      } catch {}
      this.stagingDb = null
    }
  }

  private async processBackgroundVerification(resourceIds: string[]): Promise<void> {
    return mrBarrierProcessBackgroundVerification(this, resourceIds)
  }

  /**
   * 查询指定资源最近一次快路径校验诊断状态
   */
  public getFastReadyStatus(resourceId: string): ResourceValidationEntry | undefined {
    return this.fastReadySnapshot.get(resourceId)
  }

  /**
   * 返回当前可进入 active-mounts-*.json 的已就绪域 B 资源快照
   * （仅允许处于 active 模块且状态为 ready_fast 或 legacy_heal 的非修复资源）
   */
  public getMountableResourcesSnapshot(): Array<
    ResourceValidationEntry & {
      catalogMeta?: (typeof BUILTIN_PLUGIN_CATALOG_META)[BuiltinSharedResourceId]
    }
  > {
    return mrBarrierGetMountableResourcesSnapshot(this)
  }

  public isRootUnavailable(): boolean {
    return this.rootUnavailable
  }

  public getSchemaIndexDriftDetected(): boolean {
    return this.schemaIndexDriftDetected
  }

  /**
   * 运行时插件拓扑变更统一通知入口（经过 RuntimeTopologyCoordinator 尾沿去重并发往 Omni/VoiceCache）
   */
  public async notifyRuntimePluginTopologyChanged(
    reasonOrOpts?: string | TopologyChangeNotificationOptions
  ): Promise<void> {
    return mrBarrierNotifyRuntimePluginTopologyChanged(this, reasonOrOpts)
  }

  /**
   * 同步执行目录元数据更新（内部复用）
   */
  private syncCatalogSync(entries: CatalogModuleEntry[]): {
    updated: number
    skippedRegression: number
    /** 行级失败明细（存量库表级 CHECK 固化旧白名单等约束拒绝），显式上报严禁静默丢弃 */
    failedRows: Array<{ id: string; error: string }>
  } {
    return mrCatalogSyncCatalogSync(this, entries)
  }

  /**
   * 增量同步插件目录元数据（满足 IN-04：remote.catalog_version < local.catalog_version 时忽略并告警；离线静默兜底）
   */
  async syncCatalog(entries: CatalogModuleEntry[]): Promise<{
    updated: number
    skippedRegression: number
    failedRows: Array<{ id: string; error: string }>
  }> {
    return mrQuerySyncCatalog(this, entries)
  }

  /**
   * 将数据库记录与关联资源组装为前端可直接消费的 BuiltinModuleView
   */
  private buildModuleView(record: BuiltinModuleRecord): BuiltinModuleView {
    return mrCatalogBuildModuleView(this, record)
  }

  /**
   * 获取模块完整视图列表（支持 scope: 'market' | 'installed' 过滤）
   */
  listModules(filter?: {
    scope?: 'market' | 'installed'
    category?: string
    includeDraft?: boolean
  }): BuiltinModuleView[] {
    return mrQueryListModules(this, filter)
  }

  /**
   * 解析模块所需的物理资源定义列表
   */
  private resolveModuleResourceSpecs(record: BuiltinModuleRecord): CatalogResourceSpec[] {
    return mrCatalogResolveModuleResourceSpecs(this, record)
  }

  /**
   * 幂等下载并安装模块（引用计数复用 -> Range 206 -> SHA-256 -> Zip Slip 解压 -> 原子 rename）
   */
  async installModule(
    moduleId: string,
    onProgress?: (event: ModuleDownloadProgressEvent) => void,
    options?: { skipLocalPreset?: boolean }
  ): Promise<BuiltinModuleView> {
    return mrInstallerInstallModule(this, moduleId, onProgress, options)
  }

  /**
   * 将选配模块加入后台静默安装队列（单实例串行 Singleflight，支持跨上下文接管）
   */
  async enqueueBackgroundInstalls(moduleIds: string[]): Promise<string[]> {
    return mrInstallerEnqueueBackgroundInstalls(this, moduleIds)
  }

  /**
   * 注册后台安装进度全局广播回调
   */
  public setProgressBroadcaster(broadcaster: (event: ModuleDownloadProgressEvent) => void): void {
    this.backgroundProgressBroadcaster = broadcaster
  }

  /**
   * 顺序处理后台安装队列
   */
  private async processBackgroundInstallQueue(): Promise<void> {
    return mrInstallerProcessBackgroundInstallQueue(this)
  }

  /**
   * 执行单个物理资源的下载、流式 SHA-256 校验、安全解压与状态落库
   */
  protected async downloadAndInstallSingleResource(
    moduleId: string,
    task: ResourceDownloadRecord,
    spec: CatalogResourceSpec,
    onProgress?: (event: ModuleDownloadProgressEvent) => void
  ): Promise<void> {
    return mrInstallerDownloadAndInstallSingleResource(this, moduleId, task, spec, onProgress)
  }

  /**
   * 卸载模块并通知安全停机释放文件句柄
   */
  private async stopOmniProcessForUninstall(): Promise<boolean> {
    return mrInstallerStopOmniProcessForUninstall(this)
  }

  /**
   * 激活门禁核验：确认模块绑定物理资产已完整落盘（允许 engine_classic_light 在可选伴随资源 mobile-clip 未到位时保活）
   */
  private async assertModuleResourcesReadyForActivation(
    moduleId: string,
    record: BuiltinModuleRecord
  ): Promise<void> {
    return mrInstallerAssertModuleResourcesReadyForActivation(this, moduleId, record)
  }

  /**
   * 检索指定必选底座同槽位下所有处于健康可服役状态的备选模块 (Ready Backup)
   *
   * @doc-anchor: docs/specs/plugin-center-slots-exclusivity-and-lifecycle-spec.md#25-插件全生命周期管控停用与两阶段卸载回收-lifecycle-management
   */
  private findReadyBackupModulesSync(record: BuiltinModuleRecord): BuiltinModuleRecord[] {
    return mrInstallerFindReadyBackupModulesSync(this, record)
  }

  /**
   * 卸载模块（Windows 两阶段停机解锁 + Tombstone 单步隔离删除协议）：
   * 阶段一（前置防空拦截与事务内接替/解绑）：必选底座无就绪备选时坚决拦截；存在备选时同一事务内原子提升备选并解绑旧项；
   * 阶段二（停机释放句柄 + 原子隔离删除）：先停用关联进程与 Omni 引擎解除 ORT mmap 句柄，再单步重命名为 .deleting-* 并异步回收；
   * 阶段三（重启对齐拓扑）：刷新挂载清单与音色缓存，或拉起接替备选底座。
   */
  public cancelDecisionInFlightTasks(): number {
    return getDecisionLifecycleHostHooks().cancelDecisionInFlightTasks()
  }

  public requestDecisionUnload(signal?: AbortSignal): Promise<boolean> {
    return getDecisionLifecycleHostHooks().requestDecisionUnload(signal)
  }

  public clearDecisionLruCache(): void {
    getDecisionLifecycleHostHooks().clearDecisionLruCache()
  }

  public revalidateDecisionCalibration(nextResourceId?: string): Promise<void> {
    return getDecisionLifecycleHostHooks().revalidateDecisionCalibration(nextResourceId)
  }

  async uninstallModule(moduleId: string): Promise<BuiltinModuleView> {
    return mrInstallerUninstallModule(this, moduleId)
  }

  /**
   * 切换模块激活状态或更新 user_config / selected_variant / user_consent
   */
  async updateModuleState(
    moduleId: string,
    patch: {
      active?: boolean
      userConfig?: Record<string, unknown> | string | null
      selectedVariant?: string
      userConsent?: boolean
    }
  ): Promise<BuiltinModuleView> {
    this.assertWriteGateAllowed()
    this.ensureDefaultSeeds()
    // 能力槽位激活/停用是 contextEpoch 的核心触发源：100ms 合并由上下文服务统一处理
    emitRuntimeContextChange('module_state_changed')
    const dao = this.getDao()
    const existing = dao.modules.findByIdSync(moduleId)
    if (!existing) {
      throw new Error(`未找到模块定义: ${moduleId}`)
    }

    const slot = existing.capability_slot ?? 'general'
    const policy = existing.slot_policy ?? 'multi_active'
    const isExclusive = policy === 'exclusive_required' || policy === 'exclusive_optional'

    if (patch.active !== undefined) {
      if (isExclusive) {
        return this.withSlotMutex(slot, () =>
          this.executeUpdateModuleState(moduleId, patch, existing)
        )
      }
      return this.topologyCoordinator.execute(() =>
        this.executeUpdateModuleState(moduleId, patch, existing)
      )
    }
    return this.executeUpdateModuleState(moduleId, patch, existing)
  }

  private async executeUpdateModuleState(
    moduleId: string,
    patch: {
      active?: boolean
      userConfig?: Record<string, unknown> | string | null
      selectedVariant?: string
      userConsent?: boolean
    },
    existing: BuiltinModuleRecord
  ): Promise<BuiltinModuleView> {
    const view = await mrStateExecuteUpdateModuleState(this, moduleId, patch, existing)
    this.persistOnboardingStateIfStaging()
    return view
  }

  /**
   * 激活指定模块（针对排他槽位自动停用同槽位其他模块）
   */
  async activateModule(moduleId: string): Promise<BuiltinModuleView> {
    return mrQueryActivateModule(this, moduleId)
  }

  /**
   * 停用指定模块（若处于 exclusive_required 且激活状态则拒绝并抛出 SLOT_REQUIRED_EMPTY）
   */
  async deactivateModule(moduleId: string): Promise<BuiltinModuleView> {
    return mrQueryDeactivateModule(this, moduleId)
  }

  /**
   * 按能力槽位查询当前激活的模块（若无激活返回 null）
   */
  getActiveModuleBySlot(slot: PluginCapabilitySlot): BuiltinModuleView | null {
    return mrQueryGetActiveModuleBySlot(this, slot)
  }

  getModule(moduleId: string): BuiltinModuleView | null {
    return mrQueryGetModule(this, moduleId)
  }

  getPendingTombstones(): PendingDeletionItem[] {
    return mrOfflineGetPendingTombstones(this)
  }

  hasPendingTombstones(): boolean {
    return mrOfflineHasPendingTombstones(this)
  }

  requestRestart(): void {
    mrOfflineRequestRestart(this)
  }

  async exportOfflinePackage(
    moduleId: string,
    targetFilePath: string,
    options?: { signerPrivateKey?: string }
  ): Promise<string> {
    return mrOfflineExportOfflinePackage(this, moduleId, targetFilePath, options)
  }

  /**
   * 导出全量离线插件总包 (.ffbundle)
   * 对接 OfflineBundleExporter（官方公钥强校验 + 流式 SHA-256 + 原子刷盘）。
   *
   * ⚠️ 设计边界（详见 docs/specs/plugin-center-offline-package-and-environment-visibility-spec.md §2.1.1）：
   * 本方法是「构建期/开发者模式(isDev)专用」能力，生产环境 UI 已物理隐藏导出入口。
   * 仅通过「离线包导入」落地的官方签名模块可被导出；「插件中心在线装」模块因 CDN 散装下载
   * 不携带官方 manifest.sig，会在 getExportableModules 的签名铁律处被跳过，从而返回 EMPTY_SOURCE
   * （提示文案「请先在插件中心下载所需插件」在在线装场景下具误导性，属已知现象，非缺陷）。
   * 客户端永不持有官方私钥，无法为在线装资源补签——在线导出不作为面向终端用户的功能提供。
   */
  async exportOfflineBundle(
    targetFilePath: string,
    options?: { rootPublicKey?: string; producerAppVersion?: string }
  ): Promise<string> {
    return mrOfflineExportOfflineBundle(this, targetFilePath, options)
  }

  /**
   * 同步活跃底座画像状态到 ConfigOrchestrator（保证 base_embedding 与 AI_EMBEDDING_PROFILE / EMBEDDING_MRL_DIMENSION 唯一事实源全域统一）
   */
  public async syncEmbeddingProfileToConfig(): Promise<void> {
    return mrStateSyncEmbeddingProfileToConfig(this)
  }

  /**
   * 同步 CPU 引擎激活/停用状态到 ConfigOrchestrator、LlmGatewayService 与 EngineBridgeService
   * 实现插件中心与全局设置页面的双向互斥对齐 (TASK-04 / Invariant)
   */
  public async syncCpuEngineStateToConfig(active: boolean): Promise<void> {
    return mrStateSyncCpuEngineStateToConfig(this, active)
  }

  /**
   * 消费运行期 /api/v1/engine/status 遥测并分级写回兼容状态（v1.9 §2.3 & §3.4）
   */
  public async applyEngineStatusCompatWriteback(
    telemetry: EngineStatusCompatTelemetry
  ): Promise<void> {
    const self = this as any
    if (!self.compatVerdicts) self.compatVerdicts = {}
    if (!self.checkFailedResources) self.checkFailedResources = new Set<string>()
    const snapshotPath = path.join(this.getBaseDir(), DESKTOP_COMPAT_SNAPSHOT_FILENAME)
    const buildId = self.compatPreflightBuildId || 'runtime'
    const res = await applyRuntimeEngineStatusWriteback({
      telemetry,
      snapshotPath,
      preflightBuildId: buildId,
      resolveResourceDir: (resourceId: string) => {
        try {
          const rec = this.getDao().resources.findByIdSync(resourceId)
          return rec?.target_local_path ? this.resolvePhysicalPath(rec.target_local_path) : null
        } catch {
          return null
        }
      },
      checkFailedResources: self.checkFailedResources
    })
    if (res.persistedUpgradeRequired.length > 0) {
      const updatedSnap = readDesktopCompatSnapshot(snapshotPath)
      if (updatedSnap?.verdicts) {
        self.compatVerdicts = updatedSnap.verdicts
      }
    }
  }

  /**
   * 消费启动期未挂载的 upgrade_required 资源受限自动升级队列（v1.9 §2.3 & AC-12d）
   */
  public async triggerStartupAutoUpgradeIfNeeded(): Promise<AutoUpgradeResourceOutcome[]> {
    const self = this as any
    const upgradeIds: string[] = Array.from(self.startupUpgradeRequiredResources ?? [])
    if (upgradeIds.length === 0) {
      return []
    }
    if (!self.checkFailedResources) self.checkFailedResources = new Set<string>()
    if (!self.pendingReloadModules) self.pendingReloadModules = new Set<string>()
    if (!self.blockedUpgradeResources) self.blockedUpgradeResources = new Set<string>()
    if (!self.autoUpgradeStates) self.autoUpgradeStates = new Map<string, string>()

    const downloadToStagingFn =
      typeof self.autoUpgradeDownloadToStagingFn === 'function'
        ? self.autoUpgradeDownloadToStagingFn
        : (resourceId: string) => mrInstallerDownloadResourceToStaging(this, resourceId)

    let exePath: string | undefined
    try {
      const { omniService } = await import('./omni-service')
      exePath = omniService?.resolveOmniExecutable?.() ?? undefined
    } catch {
      // ignore if omniService unavailable in isolated unit tests
    }

    const snapshotPath = path.join(this.getBaseDir(), DESKTOP_COMPAT_SNAPSHOT_FILENAME)
    const outcomes = await runStartupAutoUpgradeQueue({
      startupUpgradeRequiredResourceIds: upgradeIds,
      snapshotPath,
      preflightBuildId: self.compatPreflightBuildId || 'runtime',
      checkFailedResources: self.checkFailedResources,
      pendingReloadModules: self.pendingReloadModules,
      blockedResources: self.blockedUpgradeResources,
      exePath,
      downloadToStagingFn,
      preflightFn: self.compatPreflightFn,
      commitDbFn: info => {
        try {
          const dao = this.getDao()
          const rec = dao.resources.findByIdSync(info.resourceId)
          if (rec) {
            dao.resources.markVerifiedSync(info.resourceId, true)
          }
        } catch (dbErr) {
          throw new Error(
            `自动升级 DB 事务提交失败 (${info.resourceId}): ${
              dbErr instanceof Error ? dbErr.message : String(dbErr)
            }`
          )
        }
      },
      reloadRuntimeFn: async resourceId => {
        await this.notifyRuntimePluginTopologyChanged(`auto-upgrade:${resourceId}`)
      },
      onStateChange: (resId, state) => {
        self.autoUpgradeStates.set(resId, state)
      }
    })

    const updatedSnap = readDesktopCompatSnapshot(snapshotPath)
    if (updatedSnap?.verdicts) {
      self.compatVerdicts = updatedSnap.verdicts
    }
    for (const o of outcomes) {
      if (
        o.status === 'upgraded' ||
        o.status === 'pending_reload' ||
        o.status === 'deferred_apply'
      ) {
        self.startupUpgradeRequiredResources?.delete(o.resourceId)
      }
    }
    return outcomes
  }

  async importOfflinePackage(
    archivePath: string,
    options?: {
      rootPublicKey?: string
      preferredEngineId?: string
      autoActivateModuleIds?: string[]
      onProgress?: (event: {
        stage: 'verifying' | 'extracting' | 'committing' | 'completed'
        fileName: string
        percentage: number
      }) => void
    }
  ): Promise<BuiltinModuleView> {
    this.ensureDefaultSeeds()
    const self = this as any
    const result = await this.offlinePackageService.importOfflinePackage(archivePath, {
      ...options,
      preflightBuildId: self.compatPreflightBuildId,
      getModuleCompatStatus: (modId: string) => {
        const dao = this.getDao()
        const reqIds = dao.resources
          .findResourcesByModuleSync(modId)
          .filter(r => r.download_state !== 'pending_delete')
          .map(r => r.resource_id)
        return computeModuleRuntimeCompatStatus({
          moduleId: modId,
          requiredResourceIds: reqIds,
          verdicts: self.compatVerdicts ?? {},
          checkFailedResources: self.checkFailedResources ?? new Set<string>(),
          pendingReloadModules: self.pendingReloadModules ?? new Set<string>()
        })
      },
      onResourceCommitted: (resId: string) => {
        if (self.compatVerdicts) {
          delete self.compatVerdicts[resId]
        }
        self.checkFailedResources?.delete(resId)
        self.startupUpgradeRequiredResources?.delete(resId)
      }
    })
    this.persistOnboardingStateIfStaging()
    return result
  }
}

export const modularResourceService = ModularResourceService.getInstance()
