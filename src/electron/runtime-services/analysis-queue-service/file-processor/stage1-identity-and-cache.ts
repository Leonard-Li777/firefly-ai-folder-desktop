import fs from 'node:fs'
import path from 'node:path'
import { AnalysisQueueItem, MagikaFileCategory as MagikaCategory } from '@firefly/types'
import {
  LogCategory,
  logger,
  PerformanceTimer,
  FileCategory,
  isCategory,
  BROWSER_NATIVE_IMAGE_EXTS,
  shouldSkipAIServiceInTest,
  calculateFileFingerprint,
  normalizeFileExtension
} from '@firefly/shared'
import { t } from '@app/languages'
import { ConfigOrchestrator } from '../../../config/config-orchestrator'
import { lockWorkspaceAnalysisContext } from '../../system/workspace-analysis-context'
import { moduleHibernationCoordinator } from '../../hibernation/module-hibernation-coordinator'
import { isAiStageEnabled, type AnalysisMode } from '../../../config/analysis-mode'
import { databaseService } from '../../database/database-service'
import { quotaChecker } from '../../user-tier/quota-checker-proxy'
import { cloudAnalysisService } from '@firefly/server'
import { createTimeoutError } from './analysis-error-classifier'
import {
  getFileStageFromDB,
  checkBasicDataCompleteness,
  getPersistedAnalysisStatsFromDB
} from './db-analysis-state'
import {
  type CpuPhaseOutcome,
  type FileProcessorHost,
  type Stage1Artifact,
  type Stage1GpuEntryContext,
  getHasInstalledAiEngine,
  getEffectiveAnalysisMode,
  throwIfAborted,
  getEnhancedFileInfo
} from './stage-shared'
import { getExistingBasicData, writeStage1FingerprintTx } from './stage-persistence-helpers'

export type { Stage1Artifact, Stage1GpuEntryContext }

export type Stage1Outcome =
  | { readonly kind: 'terminal'; readonly cpuOutcome?: CpuPhaseOutcome }
  | { readonly kind: 'gpu_phase'; readonly ctx: Stage1GpuEntryContext }
  | { readonly kind: 'continue'; readonly artifact: Stage1Artifact }

export async function runStage1IdentityAndCache(params: {
  item: AnalysisQueueItem
  signal?: AbortSignal
  phase: 'cpu' | 'gpu' | 'all'
  cpuSkipped: boolean
  host: FileProcessorHost
  initStatements: (db: any) => void
  onResolvedTarget: (info: {
    filePath: string | null
    currentWorkspaceId: number | null | undefined
    analysisMode: AnalysisMode
  }) => void
}): Promise<Stage1Outcome> {
  const { item, signal, phase, cpuSkipped, host, initStatements, onResolvedTarget } = params
  let filePath: string | null = null
  let currentWorkspaceId: number | null | undefined = null
  let analysisMode = getEffectiveAnalysisMode()

  throwIfAborted(signal)

  try {
    moduleHibernationCoordinator.notifyModuleResident('firefly-ai-engine')
    moduleHibernationCoordinator.cancelIdleHibernation('analysis_suite')
  } catch (hibErr) {
    logger.warn(LogCategory.ANALYSIS_QUEUE, '[分析队列] 通知休眠协调器置位失败:', hibErr)
  }

  // V2.2 架构：优先从 item.path 获取，如果存在则通过 item_id 查询数据库
  filePath = (item as any).file_path || item.path
  const itemId = (item as any).item_id
  const itemType = (item as any).item_type || 'file'

  // 如果没有 filePath 但有 item_id，根据类型从对应表查询真实路径
  if (!filePath && itemId) {
    const db = databaseService.db
    if (db) {
      let wf: any = null
      if (itemType === 'directory') {
        wf = db.prepare(`SELECT path FROM workspace_directories WHERE id = ?`).get(itemId) as any
      } else {
        wf = db.prepare(`SELECT path FROM workspace_files WHERE id = ?`).get(itemId) as any
      }
      if (wf && wf.path) {
        filePath = wf.path
      }
    }
  }

  // 如果仍然没有 filePath，报错
  if (!filePath) {
    logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法获取文件路径: ${item.id}`)
    host.updateItemStatus(item.id, 'failed', 0, '文件路径丢失')
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
    }
  }

  // 1. 获取工作空间归属：优先使用 item 携带的 ID，否则进行路径搜索
  currentWorkspaceId = item.workspaceId
  if (!currentWorkspaceId) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 队列项未携带 workspaceId，尝试通过路径回捞: ${filePath}`
    )
    const rootDir = await databaseService.findRootWorkspaceDirectory(filePath)
    currentWorkspaceId = rootDir?.id
  }

  if (!currentWorkspaceId) {
    logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法确定文件所属工作空间: ${filePath}`)
    host.updateItemStatus(item.id, 'failed', 0, '工作空间归属不明')
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
    }
  }

  // [OBS-02] 单文件快照锁定：消费 WorkspaceDao.getById 已刷新的配置（由 resolveWorkspaceEffectiveConfig
  // 经 databaseService.getWorkspaceConfig 读取），全程贯穿 Stage 1~4 与长视频 0~k 切片，杜绝途中漂移串扰。
  const workspaceCtx = await lockWorkspaceAnalysisContext(
    currentWorkspaceId,
    getHasInstalledAiEngine()
  )
  const effectiveParams = workspaceCtx.effectiveConfig.effectiveParams
  const capabilities = workspaceCtx.effectiveConfig.capabilities
  analysisMode = effectiveParams.analysisMode

  // ========== 测试模式拦截器 ==========
  // 检查特定的 Mock JSON 文件是否存在作为测试环境的唯一标识
  if (
    (!(typeof __IS_PROD__ !== 'undefined' && __IS_PROD__) && process.env.NODE_ENV === 'test') ||
    (typeof __FF_E2E__ !== 'undefined' && __FF_E2E__)
  ) {
    const mockJsonPath = process.env.TEST_MOCK_JSON_PATH?.trim()
    const hasMockJson = mockJsonPath
      ? await fs.promises
          .access(mockJsonPath)
          .then(() => true)
          .catch(() => false)
      : false
    if (hasMockJson) {
      const handled = await host.applyMockResult(item.id, filePath, currentWorkspaceId)
      if (handled) {
        logger.debug(LogCategory.ANALYSIS_QUEUE, `[测试模式] 拦截器已处理完成: ${item.name}`)
        return {
          kind: 'terminal',
          cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }
      }
      logger.warn(LogCategory.ANALYSIS_QUEUE, `[测试模式] 拦截器未能从模拟库找到结果: ${item.name}`)
      // 普通集成测试模式下未命中 mock 也直接标记为完成，避免因缺少真实 AI 服务导致队列卡死；E2E 测试模式正常走真实 AI
      const isTest = shouldSkipAIServiceInTest()
      if (isTest) {
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[测试模式] 文件不在 mock 库中，标记为已跳过: ${item.name}`
        )
        host.updateItemStatus(item.id, 'completed', 100)
        return {
          kind: 'terminal',
          cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'skipped' } : undefined
        }
      }
    }
  }

  const timer = new PerformanceTimer(filePath)
  const db = databaseService.db
  if (!db) {
    logger.error(LogCategory.ANALYSIS_QUEUE, '[分析队列] 数据库连接不可用')
    host.updateItemStatus(item.id, 'failed', 0, '数据库未初始化')
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
    }
  }
  initStatements(db)

  const reuseBasicAnalysisData = effectiveParams.reuseBasicAnalysisData
  const initialStage = db ? getFileStageFromDB(db, currentWorkspaceId, filePath) : 0

  // [OBS-02] analysisMode 已在入口由锁定快照赋值，严禁再次从全局 ConfigOrchestrator 覆写

  if (phase === 'all' || phase === 'cpu') {
    // 串行拆分（phase === 'cpu'）与整流程（phase === 'all'）均复核 Stage >= 2 基础数据完整性，
    // 避免已提取完基础数据的文件重复执行 CPU 提取
    let alreadyAnalyzed = false
    let existingFp: string | undefined
    try {
      const wfRow = db
        .prepare(
          `SELECT is_analyzed, file_fingerprint FROM workspace_files WHERE workspace_id = ? AND path = ?`
        )
        .get(currentWorkspaceId, filePath) as
        | { is_analyzed?: number; file_fingerprint?: string }
        | undefined
      alreadyAnalyzed = wfRow?.is_analyzed === 1
      existingFp = wfRow?.file_fingerprint
    } catch {
      // 忽略查询异常，视为未完成过分析
    }

    let forcedReextract = false
    if (item.forceReanalyze === true || alreadyAnalyzed) {
      // 重新分析（用户主动触发或已分析文件再次入队）：必须进入 Stage 2 执行标签提取，
      // 严禁整体跳过 Stage 2；reuseBasicAnalysisData 仅控制 Stage 2 内部跳过文件内容萃取。
      forcedReextract = true
    } else if (!reuseBasicAnalysisData) {
      // 未完成分析的续跑场景（非 forceReanalyze 且 !alreadyAnalyzed）沿用 Stage 2 成果
      forcedReextract = false
    } else {
      // 用户配置开启复用：严格检查核心数据（向量、OCR、LRC、内容摘要、切片等）是否齐全
      const completeness = await checkBasicDataCompleteness(
        db,
        currentWorkspaceId,
        filePath,
        workspaceCtx.effectiveConfig,
        existingFp
      )
      if (!completeness.isComplete) {
        // 数据有残缺（如向量未落盘、缺少 OCR 等），即使用户开启复用，也必须进入 CPU 提取补全
        forcedReextract = true
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[串行队列] 文件基础数据不完整 (${completeness.missingReasons.join(', ')})，触发 CPU 阶段重新提取: ${item.name}`
        )
      } else {
        // 数据健全存在（向量在、切片在、OCR在、摘要在）：复用并跳过 CPU 提取
        forcedReextract = false
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[串行队列] 文件基础数据健全存在（向量、OCR/LRC/摘要均完备），执行复用并跳过 CPU 提取: ${item.name}`
        )
      }
    }

    if (initialStage >= 2 && !forcedReextract) {
      if (isAiStageEnabled(analysisMode)) {
        // quick_name / full 模式：跳过 CPU 提取，直接进入 GPU AI 阶段（stage3/4）。
        // 注意：AI 阶段入口会自行校验并撤销「以当前模式衡量尚未达标」的残留 is_analyzed 标记。
        logger.debug(
          LogCategory.ANALYSIS_QUEUE,
          `[串行队列] 文件已处于 Stage ${initialStage} >= 2，跳过 CPU 提取，直接进入 GPU AI 阶段: ${item.name}`
        )
        if (phase === 'cpu') {
          return {
            kind: 'terminal',
            cpuOutcome: { outcome: 'proceed', fingerprint: existingFp ?? '', cpuSkipped: true }
          }
        }
        await host.processFileRecursive(item, signal, 'gpu', true)
        return { kind: 'terminal' }
      }
      // 简单模式（simple）不执行 AI 阶段，其完成标志即 stage 2（CPU 内容提取完成）。
      // 此时 stage 已 >= 2 必然满足完成条件，因此可直接补写完成标记并结束，
      // 无需再重复跑一遍 CPU 提取。此前的实现在 alreadyAnalyzed 为 true 时会继续重跑 CPU，
      // 既浪费算力，也无法修正「stage 达标但 is_analyzed 错误为 0」的状态。
      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[串行队列] 文件已处于 Stage ${initialStage}，简单模式（${analysisMode}）下已满足完成条件，确保完成标记后就绪: ${item.name}`
      )
      if (!alreadyAnalyzed) {
        await databaseService.markFileAnalyzed(currentWorkspaceId, filePath)
      }
      const persistedStats = getPersistedAnalysisStatsFromDB(
        databaseService.db,
        existingFp,
        item.analysisStats,
        `stage1_simple_skip: ${item.name}`
      )
      host.updateItemStatus(item.id, 'completed', 100, undefined, {
        analysisStage: initialStage,
        ...(persistedStats ? { analysisStats: persistedStats } : {})
      })
      return {
        kind: 'terminal',
        cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'simple' } : undefined
      }
    }
  }

  let currentStats: fs.Stats | null = null
  try {
    currentStats = await fs.promises.stat(filePath)
  } catch (e) {
    logger.error(LogCategory.ANALYSIS_QUEUE, `[分析队列] 无法读取文件状态: ${filePath}`, e)
    host.updateItemStatus(item.id, 'failed', 0, '文件不可读或已移除')
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
    }
  }

  const rootWorkspaceDir = await databaseService.getWorkspaceDirectoryById(currentWorkspaceId)
  if (!rootWorkspaceDir) {
    throw new Error(`工作区目录未找到: id=${currentWorkspaceId}`)
  }
  const isPrivate = rootWorkspaceDir.type === 'PRIVATE'
  const isSpeedy = rootWorkspaceDir?.type === 'SPEEDY'

  logger.debug(
    LogCategory.ANALYSIS_QUEUE,
    `[配额调试] 文件: ${filePath}, workspaceId: ${currentWorkspaceId}, 目录类型: ${rootWorkspaceDir?.type || 'unknown'}, isPrivate: ${isPrivate}`
  )

  if (isPrivate) {
    try {
      const result = await quotaChecker.check('analyze_file', 1)
      if (!result.allowed) {
        throw new Error(
          t(
            '配额已用尽：已分析 {count} 个私有目录文件，当前配额为 {quota} 个文件。可以通过邀请好友解锁更多额度。',
            { count: result.current, quota: result.limit }
          )
        )
      }
    } catch (error: any) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, `[配额限制] 文件无法分析：${filePath}`, error.message)
      host.updateItemStatus(item.id, 'failed', 0, error.message)
      host.pause() // 配额超限，立即暂停队列
      return {
        kind: 'terminal',
        cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'failed' } : undefined
      }
    }
  }

  const actualSize = currentStats.size
  if (actualSize === 0) {
    const fileName = item.name || path.basename(filePath) || '未知文件'
    logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 发现空文件，跳过AI分析: ${fileName}`)
    await host.handleEmptyFile(item, currentWorkspaceId)
    host.updateItemStatus(item.id, 'completed', 100)
    return {
      kind: 'terminal',
      cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'empty' } : undefined
    }
  }

  const language = ConfigOrchestrator.getInstance().getValue<string>('DEFAULT_LANGUAGE') || 'zh-CN'

  onResolvedTarget({ filePath, currentWorkspaceId, analysisMode })

  if (phase === 'gpu') {
    return {
      kind: 'gpu_phase',
      ctx: {
        item,
        cpuSkipped,
        signal,
        filePath,
        currentWorkspaceId,
        workspaceCtx,
        analysisMode,
        db,
        timer,
        initialStage,
        currentStats,
        rootWorkspaceDir,
        isSpeedy,
        language
      }
    }
  }

  // 获取现有物理文件记录 (V2.2 架构：通过 workspace_id + path 查询)
  const existingWorkspaceFile = host.selectWorkspaceFile(currentWorkspaceId, filePath) as any

  let fileFingerprint = existingWorkspaceFile?.file_fingerprint || '0'.repeat(32)
  const isLocallyAnalyzed = existingWorkspaceFile?.is_analyzed === 1

  logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 文件状态检查: ${item.name}`, {
    isLocallyAnalyzed,
    forceReanalyze: item.forceReanalyze,
    fileFingerprint: fileFingerprint.substring(0, 8) + '...'
  })

  const dbMtime = existingWorkspaceFile ? new Date(existingWorkspaceFile.modified_at).getTime() : 0
  const currentMtime = currentStats.mtime.getTime()
  const dbSize = existingWorkspaceFile?.size || 0
  const currentSize = currentStats.size

  const isTempHash = fileFingerprint.startsWith('temp_') || fileFingerprint === '0'.repeat(32)
  const metadataMismatched = dbMtime !== currentMtime || dbSize !== currentSize
  const needsNewHash = isTempHash || metadataMismatched || !existingWorkspaceFile
  let magikaCategory: MagikaCategory | null = null

  // ========== 第一阶段：文件指纹与复用判定 ==========
  host.updateItemStatus(item.id, 'analyzing', 2, undefined, { analysisStage: 1 })
  timer.start('hashAndTypeIdentification')
  const tStage1Start = Date.now()

  let initialMetadata: any = {}
  let stage1FingerprintMs = 0
  let stage1LocalReuseMs = 0
  let stage1CloudReuseMs = 0

  if (needsNewHash) {
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 准备计算真实文件指纹: ${item.name}${isTempHash ? ' (替换临时ID)' : ''}${metadataMismatched ? ' (元数据已变动)' : ''}`
    )

    // 1. 哈希计算：文件标识基石，3s 超时防护
    const tFpStart = Date.now()
    try {
      fileFingerprint = await Promise.race([
        calculateFileFingerprint(filePath),
        new Promise<string>((_, reject) =>
          setTimeout(
            () => reject(createTimeoutError('文件哈希计算超时(3s)，文件可能损坏或被占用')),
            3000
          )
        )
      ])
      stage1FingerprintMs = Date.now() - tFpStart
    } catch (err) {
      stage1FingerprintMs = Date.now() - tFpStart
      throw err
    }

    const { fileType: initialFileType, smartName: initialSmartName } = getEnhancedFileInfo(
      path.basename(filePath),
      item.type,
      filePath,
      null
    )

    // 更新数据库中文件的真实哈希（单事务原子落库 + 限定 workspace_id 防跨工作区误写）
    try {
      writeStage1FingerprintTx({
        db,
        fileFingerprint,
        initialSmartName,
        initialFileType,
        currentStats,
        currentWorkspaceId,
        filePath
      })

      logger.debug(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 阶段1完成，已更新指纹与基础信息: ${item.name} (${fileFingerprint.substring(0, 8)}...), 耗时: ${stage1FingerprintMs}ms`
      )
    } catch (updateError) {
      logger.warn(LogCategory.ANALYSIS_QUEUE, `[分析队列] 更新哈希失败: ${updateError}`)
    }
  } else {
    // 复用已有指纹判定
    stage1LocalReuseMs = Math.max(Date.now() - tStage1Start, 1)
    logger.debug(
      LogCategory.ANALYSIS_QUEUE,
      `[分析队列] 阶段1完成，复用已有指纹与基础信息: ${item.name} (${fileFingerprint.substring(0, 8)}...), 耗时: ${stage1LocalReuseMs}ms`
    )
  }

  // ========== 阶段 1 复用判定（本地 SQLite 查询与云端缓存查询） ==========
  let cloudCachedData: any = null
  let isCloudCache = false

  if (!isPrivate) {
    host.updateItemStatus(item.id, 'analyzing', 5)

    // 缓存直出规则：
    // 1. 仅「未分析过」且「非重新分析」的文件允许走缓存直出；
    // 2. 文件已分析（isLocallyAnalyzed === true）或用户触发重新分析（forceReanalyze === true）时，
    //    严禁从服务器/本地内容缓存直出，必须进入 Stage 2/3 重新分析。
    // 3. 服务器云端缓存仅对极速目录（isSpeedy）开放。
    const canUseCache = !isLocallyAnalyzed && item.forceReanalyze !== true
    const shouldSkipCache = item.forceReanalyze === true || analysisMode !== 'full'

    if (!shouldSkipCache && canUseCache) {
      if (
        fileFingerprint &&
        !fileFingerprint.startsWith('temp_') &&
        fileFingerprint !== '0'.repeat(32)
      ) {
        // 本地缓存查询
        const tLocalStart = Date.now()
        try {
          const localCachedFile =
            await databaseService.getAnalyzedFileByContentHash(fileFingerprint)
          stage1LocalReuseMs = Date.now() - tLocalStart
          if (localCachedFile) {
            logger.debug(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 命中本地内容缓存: ${item.name}, 查询耗时: ${stage1LocalReuseMs}ms`
            )
            const tags = await databaseService.getFileTagsByFileId(fileFingerprint)
            cloudCachedData = { ...localCachedFile, tags }
          }
        } catch (localError) {
          stage1LocalReuseMs = Date.now() - tLocalStart
          logger.error(
            LogCategory.ANALYSIS_QUEUE,
            `[分析队列] 本地缓存检查失败: ${item.name}`,
            localError
          )
        }

        // 云端缓存查询 (仅限极速目录且文件未分析)
        if (!cloudCachedData && isSpeedy) {
          const tCloudStart = Date.now()
          try {
            cloudCachedData = await cloudAnalysisService.checkCloudCache(fileFingerprint, language)
            if (cloudCachedData) {
              logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 命中云端缓存: ${item.name}`)
              isCloudCache = true
            }
          } catch (cloudError) {
            logger.error(
              LogCategory.ANALYSIS_QUEUE,
              `[分析队列] 云端缓存检查失败: ${item.name}`,
              cloudError
            )
          }
        }
      }
    }
  }

  if (cloudCachedData) {
    logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 应用缓存数据: ${item.name}`)
    host.updateItemStatus(item.id, 'analyzing', 50)

    try {
      await host.saveCloudResultToDB(
        item,
        fileFingerprint,
        cloudCachedData,
        isCloudCache,
        currentWorkspaceId
      )
      host.updateItemStatus(item.id, 'completed', 100, undefined, { fromCache: true })
      logger.debug(LogCategory.ANALYSIS_QUEUE, `[分析队列] 项目分析完成 (缓存命中): ${item.name}`)
      timer.end('应用缓存数据')
      return {
        kind: 'terminal',
        cpuOutcome: phase === 'cpu' ? { outcome: 'terminal', terminalKind: 'cache_hit' } : undefined
      }
    } catch (saveError) {
      logger.error(
        LogCategory.ANALYSIS_QUEUE,
        `[分析队列] 保存缓存数据失败，降级为正常分析: ${item.name}`,
        saveError
      )
      cloudCachedData = null
    }
  }

  // 获取现有基础数据
  const existingBasicData = reuseBasicAnalysisData
    ? getExistingBasicData(db, fileFingerprint, currentWorkspaceId, filePath)
    : {}

  // 如果不是新哈希，且没有 magikaCategory，尝试从数据库中捞取（或复用）
  if (!magikaCategory) {
    if (existingBasicData.category) {
      magikaCategory = existingBasicData.category
      logger.debug(LogCategory.ANALYSIS_QUEUE, `[复用数据] 已复用文件类型 (Magika): ${item.name}`)
    } else if (existingWorkspaceFile) {
      const row = db
        .prepare('SELECT file_group FROM files WHERE file_fingerprint = ?')
        .get(fileFingerprint) as { file_group?: string }
      if (row?.file_group) {
        try {
          magikaCategory = JSON.parse(row.file_group)
        } catch (e) {
          logger.warn(LogCategory.FILE_ANALYSIS, '[文件处理器] 解析 Magika 分类 JSON 失败:', e)
        }
      }
    }
  }

  timer.end('hashAndTypeIdentification')

  const { fileType: enhancedFileType, smartName: enhancedSmartName } = getEnhancedFileInfo(
    item.name,
    item.type,
    filePath,
    magikaCategory
  )

  // 核心原则：无后缀文件必须优先通过 Magika 分析后确定推导后缀，全流程统一依据推导后缀处理
  let effectiveExt = path.extname(filePath).toLowerCase()
  if (!effectiveExt && magikaCategory) {
    try {
      const catObj =
        typeof magikaCategory === 'string' ? JSON.parse(magikaCategory) : magikaCategory
      const magikaExt = catObj?.extensions?.[0] || catObj?.label || catObj?.group
      if (magikaExt && magikaExt !== 'empty' && magikaExt !== 'undefined') {
        effectiveExt = magikaExt.startsWith('.')
          ? magikaExt.toLowerCase()
          : `.${magikaExt.toLowerCase()}`
      }
    } catch {
      // 容错
    }
  }
  const effectiveVirtualPath =
    effectiveExt && !filePath.toLowerCase().endsWith(effectiveExt)
      ? `${filePath}${effectiveExt}`
      : filePath

  const isImage = isCategory(effectiveVirtualPath, FileCategory.IMAGE)
  const isNativeImage = isImage && BROWSER_NATIVE_IMAGE_EXTS.includes(effectiveExt)

  const artifact: Stage1Artifact = Object.freeze({
    item,
    phase,
    cpuSkipped,
    signal,
    filePath,
    currentWorkspaceId,
    workspaceCtx,
    analysisMode,
    db,
    timer,
    initialStage,
    currentStats,
    rootWorkspaceDir,
    isPrivate,
    isSpeedy,
    language,
    existingWorkspaceFile,
    fileFingerprint,
    isLocallyAnalyzed,
    existingBasicData,
    magikaCategory,
    enhancedFileType,
    enhancedSmartName,
    effectiveExt,
    effectiveVirtualPath,
    isImage,
    isNativeImage,
    stage1FingerprintMs,
    stage1LocalReuseMs,
    stage1CloudReuseMs
  })

  return { kind: 'continue', artifact }
}
