import fs from 'fs-extra'
import path from 'node:path'
import { logger, LogCategory, resolveWorkspaceSwapFileNameDisplay } from '@firefly/shared'
import { databaseService } from '../../runtime-services/database/database-service'
import { generateSemanticVector } from '@firefly/core-engine'
import type { PhysicalExportResult } from '@firefly/types'

/**
 * 待整理批次的聚合语义向量（`files.canonical_text` -> 确定性语义投影 -> 逐文件平均 -> L2 归一化）。
 *
 * 为什么用 `canonical_text`：这是分析阶段已经把「智能名 + 元数据轴 + 内容标签 + 描述」拼好的
 * 匹配串（见 canonical-text-service），是系统里唯一为「匹配向量计算」预拼的字段；再从
 * `file_tag_relations` 重新拼标签既重复又更稀疏。
 *
 * 投影必须与烘焙脚本 `bake-preset-organize-assets.py::generate_semantic_vector` 逐元素一致
 * （由 parity 测试门禁），否则与 `structures_*.bin` 不在同一空间，余弦无意义。
 */
export function yieldToEventLoop(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

export async function buildAggregateCanonicalVector(
  fileIds: number[],
  dim: number
): Promise<number[] | undefined> {
  const db = databaseService.db
  if (!db || !fileIds || fileIds.length === 0) return undefined

  try {
    const chunkSize = 500
    const agg = new Array<number>(dim).fill(0)
    let used = 0

    for (let i = 0; i < fileIds.length; i += chunkSize) {
      const chunk = fileIds.slice(i, i + chunkSize)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `
          SELECT f.canonical_text AS canonical_text
          FROM workspace_files wf
          INNER JOIN files f ON f.file_fingerprint = wf.file_fingerprint
          WHERE wf.id IN (${placeholders})
        `
        )
        .all(...chunk) as Array<{ canonical_text: string | null }>

      let lastYieldAt = Date.now()
      for (let idx = 0; idx < rows.length; idx++) {
        const text = rows[idx].canonical_text
        if (!text || !text.trim()) continue
        // 领域基底与模板侧保持一致（模板向量以 domain_template 烘焙），否则向量不在同一空间
        const v = generateSemanticVector({
          text,
          domainId: 'domain_template',
          taskTags: [],
          dim
        })
        for (let d = 0; d < dim; d++) agg[d] += v[d]
        used++
        if ((idx & 15) === 15 && Date.now() - lastYieldAt >= 16) {
          await yieldToEventLoop()
          lastYieldAt = Date.now()
        }
      }
      if (i + chunkSize < fileIds.length) {
        await yieldToEventLoop()
      }
    }

    if (used === 0) return undefined

    let normSq = 0
    for (let d = 0; d < dim; d++) normSq += agg[d] * agg[d]
    const norm = Math.sqrt(normSq)
    if (norm < 1e-12) return undefined
    for (let d = 0; d < dim; d++) agg[d] /= norm
    return agg
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      '[IPC] 聚合 canonical_text 语义向量失败，降级为不使用该通道:',
      err
    )
    return undefined
  }
}

/**
 * 待整理批次的扩展名计数（`文件原名末段扩展名` -> 文件数）。
 *
 * 供「媒体类型占比」通道使用：运行期只负责统计扩展名分布，扩展名到受控媒体类型码的映射
 * 完全由烧录期物化（`structures.meta.json::media_type_code_by_extension`），此处禁止硬编码。
 */
export async function buildExtensionCounts(
  fileIds: number[]
): Promise<Record<string, number> | undefined> {
  const db = databaseService.db
  if (!db || !fileIds || fileIds.length === 0) return undefined

  try {
    const chunkSize = 500
    const counts: Record<string, number> = {}
    let total = 0

    for (let i = 0; i < fileIds.length; i += chunkSize) {
      const chunk = fileIds.slice(i, i + chunkSize)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = db
        .prepare(
          `
          SELECT f.extension AS ext
          FROM workspace_files wf
          INNER JOIN files f ON f.file_fingerprint = wf.file_fingerprint
          WHERE wf.id IN (${placeholders})
        `
        )
        .all(...chunk) as Array<{ ext: string | null }>

      for (const row of rows) {
        // `files.extension` 已是归一化后的带点扩展名（如 `.avi`），直接去点小写即可
        const ext = (row.ext || '').trim().replace(/^\./, '').toLowerCase()
        if (!ext) continue
        counts[ext] = (counts[ext] || 0) + 1
        total++
      }
      if (i + chunkSize < fileIds.length) {
        await yieldToEventLoop()
      }
    }

    return total > 0 ? counts : undefined
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      '[IPC] 统计批次扩展名分布失败，降级为不使用媒体类型通道:',
      err
    )
    return undefined
  }
}

async function resolveSwapForTargetDir(targetDir: string, workspaceId?: number): Promise<boolean> {
  try {
    if (typeof workspaceId === 'number' && workspaceId > 0) {
      const cfg = await databaseService.getWorkspaceConfig(workspaceId)
      return resolveWorkspaceSwapFileNameDisplay(cfg)
    }
    const directWs = await databaseService.getWorkspaceDirectoryByPath(targetDir)
    if (directWs?.id) {
      const cfg = await databaseService.getWorkspaceConfig(directWs.id)
      return resolveWorkspaceSwapFileNameDisplay(cfg)
    }
    // 虚拟目录导出目标形如 <workspace.path>/<VIRTUAL_DIRECTORY_ROOT>/<vd.name>
    const parentTwo = path.dirname(path.dirname(targetDir))
    if (parentTwo && parentTwo !== targetDir) {
      const parentWs = await databaseService.getWorkspaceDirectoryByPath(parentTwo)
      if (parentWs?.id) {
        const cfg = await databaseService.getWorkspaceConfig(parentWs.id)
        return resolveWorkspaceSwapFileNameDisplay(cfg)
      }
    }
  } catch (err) {
    logger.warn(
      LogCategory.FILE_ORGANIZATION,
      '[exportHelpers] 解析工作区 swapFileNameDisplay 失败，回退默认 false:',
      err
    )
  }
  return false
}

export async function exportTreeToDirectory(
  tree: any[],
  targetDir: string,
  workspaceId?: number
): Promise<PhysicalExportResult> {
  const swap = await resolveSwapForTargetDir(targetDir, workspaceId)
  let exportedCount = 0
  let failedCount = 0
  const failedFiles: string[] = []
  const failedFileSet = new Set<string>()
  const failedOperations: Array<{ source: string; target: string }> = []

  const recordFailedFile = (filePath: string) => {
    failedCount++
    if (!failedFileSet.has(filePath)) {
      failedFileSet.add(filePath)
      failedFiles.push(filePath)
    }
  }

  const walk = async (nodes: any[], currentPath: string) => {
    for (const node of nodes) {
      const dirPath = path.join(currentPath, node.name)
      try {
        await fs.ensureDir(dirPath)
      } catch {
        failedCount++
        continue
      }
      for (const f of node.files || []) {
        const sourcePath = f.originalPath || f.path
        if (!sourcePath || !(await fs.pathExists(sourcePath))) {
          // 物理源文件已不存在（被移动/删除），仅计入失败清单，不加入拷贝重试列表
          recordFailedFile(sourcePath || 'Unknown')
          continue
        }
        // 最高优先级：优先直接获取物理磁盘文件绝对路径的真实文件名
        const realDiskName = sourcePath ? path.basename(sourcePath) : ''
        const rawName = realDiskName || f._rawName || f.name || ''
        const rawSmartName = f._rawSmartName || f.smartName || rawName
        const targetFileName = swap ? rawName || rawSmartName : rawSmartName || rawName
        const targetPath = path.join(dirPath, targetFileName)

        logger.debug(LogCategory.FILE_ORGANIZATION, '[exportTreeToDirectory] 导出文件', {
          sourcePath,
          swap,
          realDiskName,
          rawName,
          rawSmartName,
          targetFileName,
          targetPath
        })
        try {
          if (await fs.pathExists(targetPath)) {
            exportedCount++
            continue
          }
          await fs.link(sourcePath, targetPath).catch(() => fs.symlink(sourcePath, targetPath))
          exportedCount++
        } catch {
          recordFailedFile(sourcePath)
          failedOperations.push({ source: sourcePath, target: targetPath })
        }
      }
      if (node.subdirectories?.length > 0) {
        await walk(node.subdirectories, dirPath)
      }
    }
  }

  await walk(tree, targetDir)
  return {
    success: failedCount === 0,
    exportedCount,
    failedCount,
    failedFiles,
    failedOperations,
    exportPath: targetDir
  }
}

/**
 * 移动文件到真实目录（适用于「导出真实目录」功能）
 * 与 exportTreeToDirectory 不同，此函数使用 fs.rename 移动文件而非创建链接
 */
export async function moveTreeToDirectory(
  tree: any[],
  targetDir: string,
  workspaceId?: number
): Promise<PhysicalExportResult> {
  const swap = await resolveSwapForTargetDir(targetDir, workspaceId)
  let exportedCount = 0
  let failedCount = 0
  const failedFiles: string[] = []
  const movedSourcePaths = new Set<string>()

  const walk = async (nodes: any[], currentPath: string) => {
    for (const node of nodes) {
      const dirPath = path.join(currentPath, node.name)
      try {
        await fs.ensureDir(dirPath)
      } catch {
        failedCount++
        continue
      }
      for (const f of node.files || []) {
        const sourcePath = f.originalPath || f.path
        if (!sourcePath) {
          failedCount++
          failedFiles.push('Unknown')
          continue
        }

        // 物理整理落盘多归属保护：同一物理文件仅对 Top-1 路径执行物理移动，跳过后续多归属路径移动
        if (movedSourcePaths.has(sourcePath)) {
          logger.debug(
            LogCategory.FILE_ORGANIZATION,
            '[moveTreeToDirectory] 多归属文件已在首选路径移动，跳过重复物理移动',
            {
              sourcePath,
              targetDir: dirPath
            }
          )
          continue
        }

        if (!(await fs.pathExists(sourcePath))) {
          failedCount++
          failedFiles.push(sourcePath)
          continue
        }
        // 最高优先级：优先直接获取物理磁盘文件绝对路径的真实文件名
        const realDiskName = sourcePath ? path.basename(sourcePath) : ''
        const rawName = realDiskName || f._rawName || f.name || ''
        const rawSmartName = f._rawSmartName || f.smartName || rawName
        const targetFileName = swap ? rawName || rawSmartName : rawSmartName || rawName
        const targetPath = path.join(dirPath, targetFileName)

        logger.debug(LogCategory.FILE_ORGANIZATION, '[moveTreeToDirectory] 移动文件导出真实目录', {
          sourcePath,
          swap,
          realDiskName,
          rawName,
          rawSmartName,
          targetFileName,
          targetPath
        })
        try {
          if (await fs.pathExists(targetPath)) {
            exportedCount++
            continue
          }
          await fs.move(sourcePath, targetPath, { overwrite: false })
          exportedCount++
        } catch (e: any) {
          failedCount++
          failedFiles.push(sourcePath)
          logger.error(LogCategory.FILE_ORGANIZATION, '[导出真实目录] 移动文件失败', {
            sourcePath,
            targetPath,
            error: e.message
          })
        }
      }
      if (node.subdirectories?.length > 0) {
        await walk(node.subdirectories, dirPath)
      }
    }
  }

  await walk(tree, targetDir)
  return {
    success: failedCount === 0,
    exportedCount,
    failedCount,
    failedFiles,
    exportPath: targetDir
  }
}
