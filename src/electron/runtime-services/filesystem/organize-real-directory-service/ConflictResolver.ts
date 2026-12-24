import path from 'node:path'
import { promises as fsp } from 'node:fs'
import {
  FileOperation,
  FileConflict,
  ConflictResolutionOptions
} from '@firefly/types/organize-types'
import { LogCategory, logger } from '@firefly/shared'
import { getPlatform } from '@firefly/shared/utils/path'
import { statOrNull } from '../../../infra/fs'

export function normalizeConflictPathKey(filePath: string): string {
  const resolved = path.resolve(filePath)
  const platform = getPlatform()
  return platform === 'win32' || platform === 'darwin' ? resolved.toLowerCase() : resolved
}

async function statBigIntOrNull(filePath: string) {
  try {
    return await fsp.stat(filePath, { bigint: true })
  } catch {
    return null
  }
}

/**
 * 基于 fs.stat({ bigint: true }) 的物理文件身份幂等判定：
 * 仅当 dev 与 ino 均一致且 ino !== 0n 时认定为同一物理文件（允许重跑 EEXIST 幂等跳过）；
 * 严禁按 size 跳过，ino === 0n 或身份不一致一律按冲突处理。
 */
export async function isSamePhysicalFileBigInt(pathA: string, pathB: string): Promise<boolean> {
  const [statA, statB] = await Promise.all([statBigIntOrNull(pathA), statBigIntOrNull(pathB)])
  if (!statA || !statB) return false
  if (statA.ino === 0n || statB.ino === 0n) return false
  return statA.dev === statB.dev && statA.ino === statB.ino
}

export class ConflictResolver {
  async detectConflicts(fileOperations: FileOperation[]): Promise<FileConflict[]> {
    const conflicts: FileConflict[] = []
    const seenTargetKeys = new Map<string, FileOperation>()

    for (const op of fileOperations) {
      const targetKey = normalizeConflictPathKey(op.newPath)

      // 1. 批内同名 / 大小写碰撞（O(1) 平台归一化 Map 查找）
      const priorOp = seenTargetKeys.get(targetKey)
      if (priorOp) {
        const [priorStats, curStats] = await Promise.all([
          statBigIntOrNull(priorOp.oldPath),
          statBigIntOrNull(op.oldPath)
        ])
        conflicts.push({
          targetPath: op.newPath,
          existingFile: {
            path: priorOp.newPath,
            size: priorStats ? Number(priorStats.size) : 0,
            modifiedAt: priorStats ? priorStats.mtime : new Date(0)
          },
          newFile: {
            path: op.oldPath,
            size: curStats ? Number(curStats.size) : 0,
            modifiedAt: curStats ? curStats.mtime : new Date(0)
          },
          conflictType: 'name'
        })
        continue
      }
      seenTargetKeys.set(targetKey, op)

      // 2. 磁盘已存在目标文件检测：采用 bigint dev+ino 且要求 ino !== 0n 才幂等跳过
      const existingStats = await statBigIntOrNull(op.newPath)
      if (existingStats) {
        try {
          const newStats = await statBigIntOrNull(op.oldPath)
          if (!newStats) {
            continue
          }

          if (
            existingStats.ino !== 0n &&
            newStats.ino !== 0n &&
            existingStats.ino === newStats.ino &&
            existingStats.dev === newStats.dev
          ) {
            continue
          }

          conflicts.push({
            targetPath: op.newPath,
            existingFile: {
              path: op.newPath,
              size: Number(existingStats.size),
              modifiedAt: existingStats.mtime
            },
            newFile: {
              path: op.oldPath,
              size: Number(newStats.size),
              modifiedAt: newStats.mtime
            },
            conflictType: 'name'
          })
        } catch (error: any) {
          logger.error(LogCategory.FILE_ORGANIZATION, '检测冲突时出错', {
            operation: op,
            error: error.message
          })
        }
      }
    }

    return conflicts
  }

  async generateNewPath(
    originalPath: string,
    pattern: 'number' | 'timestamp' | 'source',
    reservedKeys?: Set<string>
  ): Promise<string> {
    const dir = path.dirname(originalPath)
    const ext = path.extname(originalPath)
    const basename = path.basename(originalPath, ext)

    const isTaken = async (candidate: string): Promise<boolean> => {
      const key = normalizeConflictPathKey(candidate)
      if (reservedKeys?.has(key)) return true
      return Boolean(await statOrNull(candidate))
    }

    switch (pattern) {
      case 'number': {
        let counter = 1
        let newPath = originalPath
        while (await isTaken(newPath)) {
          newPath = path.join(dir, `${basename} (${counter})${ext}`)
          counter++
        }
        reservedKeys?.add(normalizeConflictPathKey(newPath))
        return newPath
      }
      case 'timestamp': {
        const timestamp =
          new Date().toISOString().replace(/[:.]/g, '-').split('T')[0] +
          '_' +
          new Date().toISOString().split('T')[1].split('.')[0].replace(/:/g, '')
        const candidate = path.join(dir, `${basename}_${timestamp}${ext}`)
        reservedKeys?.add(normalizeConflictPathKey(candidate))
        return candidate
      }
      case 'source': {
        const sourceDir = path.basename(path.dirname(originalPath))
        const candidate = path.join(dir, `${basename}_${sourceDir}${ext}`)
        reservedKeys?.add(normalizeConflictPathKey(candidate))
        return candidate
      }
      default:
        return originalPath
    }
  }

  async resolveConflicts(
    fileOperations: FileOperation[],
    conflicts: FileConflict[],
    resolution: ConflictResolutionOptions,
    createBackup: (path: string) => Promise<string>
  ): Promise<FileOperation[]> {
    try {
      logger.info(LogCategory.FILE_ORGANIZATION, '应用冲突解决方案', {
        conflictCount: conflicts.length,
        action: resolution.action,
        applyToAll: resolution.applyToAll
      })

      const resolvedOperations = [...fileOperations]

      if (resolution.applyToAll && conflicts.length > 0) {
        // O(N) 平台归一化 Map<string, FileOperation[]> 索引 + Set 跳过，消除 O(N^2) find/indexOf/splice
        const opsByTargetKey = new Map<string, FileOperation[]>()
        const reservedKeys = new Set<string>()
        for (const op of resolvedOperations) {
          const key = normalizeConflictPathKey(op.newPath)
          reservedKeys.add(key)
          let list = opsByTargetKey.get(key)
          if (!list) {
            list = []
            opsByTargetKey.set(key, list)
          }
          list.push(op)
        }

        const skippedOps = new Set<FileOperation>()

        for (const conflict of conflicts) {
          const key = normalizeConflictPathKey(conflict.targetPath)
          const candidates = opsByTargetKey.get(key)
          if (!candidates || candidates.length === 0) continue

          // 优先匹配同源路径操作，否则取队尾（确保批内碰撞时保留首条、处理后入条）
          const matchedIdx = candidates.findIndex(op => op.oldPath === conflict.newFile.path)
          const operation =
            matchedIdx >= 0 ? candidates.splice(matchedIdx, 1)[0] : candidates.pop()!

          switch (resolution.action) {
            case 'rename':
              operation.newPath = await this.generateNewPath(
                operation.newPath,
                resolution.renamePattern || 'number',
                reservedKeys
              )
              break
            case 'skip':
              skippedOps.add(operation)
              break
            case 'overwrite': {
              await createBackup(conflict.existingFile.path)
              break
            }
          }
        }

        if (skippedOps.size > 0) {
          return resolvedOperations.filter(op => !skippedOps.has(op))
        }
      }
      return resolvedOperations
    } catch (error: any) {
      logger.error(LogCategory.FILE_ORGANIZATION, '应用冲突解决方案失败', {
        error: error.message
      })
      throw error
    }
  }
}
