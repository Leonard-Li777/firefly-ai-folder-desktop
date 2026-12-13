/**
 * 通用文件下载与资源解压服务 — SHA-256 流式校验、原子目录切换、意图自愈、磁盘空间与 Tombstone 清理
 */

import { app as electronApp } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import * as crypto from 'crypto'
import { logger, LogCategory } from '@firefly/shared'
import type { DirSwitchIntent, DiskSpaceCheckResult } from './types'

/**
 * 通用单向流式异步哈希校验辅助函数
 * 避免大文件全量读入内存造成 I/O 尖刺，通过流式计算哈希摘要
 */
async function streamVerifyHash(
  filePath: string,
  algorithm: 'sha256' | 'sha512',
  encoding: 'hex' | 'base64',
  expected?: string,
  caseInsensitive: boolean = false
): Promise<{ valid: boolean; actual: string }> {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(filePath)) {
      return reject(new Error(`文件不存在，无法校验 ${algorithm.toUpperCase()} 哈希: ${filePath}`))
    }

    const hash = crypto.createHash(algorithm)
    const stream = fs.createReadStream(filePath)

    stream.on('data', chunk => hash.update(chunk))
    stream.on('error', err => reject(err))
    stream.on('end', () => {
      const rawActual = hash.digest(encoding)
      const actual = caseInsensitive ? rawActual.toLowerCase() : rawActual
      if (!expected) {
        return resolve({ valid: true, actual })
      }
      const trimmed = expected.trim()
      const valid = caseInsensitive ? actual === trimmed.toLowerCase() : actual === trimmed
      resolve({ valid, actual })
    })
  })
}

/**
 * 落地后统一单向流式异步 SHA-256 校验
 */
export async function streamVerifySha256(
  filePath: string,
  expectedSha256?: string
): Promise<{ valid: boolean; actualSha256: string }> {
  const res = await streamVerifyHash(filePath, 'sha256', 'hex', expectedSha256, true)
  return { valid: res.valid, actualSha256: res.actual }
}

/**
 * 落地后统一单向流式异步 SHA-512 校验（默认 Base64，自动兼容 128 位 Hex，与 electron-updater 摘要格式一致）
 */
export async function streamVerifySha512(
  filePath: string,
  expectedSha512?: string
): Promise<{ valid: boolean; actualSha512: string }> {
  const trimmed = expectedSha512?.trim() || ''
  const isHex = trimmed.length === 128 && /^[0-9a-f]{128}$/i.test(trimmed)
  const res = await streamVerifyHash(
    filePath,
    'sha512',
    isHex ? 'hex' : 'base64',
    trimmed || undefined,
    isHex
  )
  return { valid: res.valid, actualSha512: res.actual }
}

/**
 * Windows 强化重命名操作（遭遇 EBUSY / EPERM / EACCES / ENOTEMPTY 时指数退避重试，最大预算 8 秒）
 */
export async function renameWithRetry(
  oldPath: string,
  newPath: string,
  maxWaitMs: number = 8000
): Promise<void> {
  const startTime = Date.now()
  let delay = 50
  while (true) {
    try {
      await fs.promises.rename(oldPath, newPath)
      return
    } catch (err: any) {
      const isLockError = ['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(err?.code)
      const elapsed = Date.now() - startTime
      if (!isLockError || elapsed + delay >= maxWaitMs) {
        throw err
      }
      await new Promise(r => setTimeout(r, delay))
      delay = Math.min(1000, delay * 2)
    }
  }
}

function resolveDefaultIntentsDir(targetDir: string): string {
  try {
    if (typeof (electronApp as any)?.getPath === 'function') {
      const userData = (electronApp as any).getPath('userData')
      if (userData) return path.join(userData, 'intents')
    }
  } catch {}
  return path.join(path.dirname(targetDir), '.intents')
}

export async function writeDirSwitchIntent(
  intentFile: string,
  intent: DirSwitchIntent
): Promise<void> {
  const dir = path.dirname(intentFile)
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }
  const tmpFile = `${intentFile}.tmp-${Date.now()}`
  await fs.promises.writeFile(tmpFile, JSON.stringify(intent, null, 2), 'utf-8')
  await fs.promises.rename(tmpFile, intentFile)
}

export async function atomicDirectorySwitch(
  stagingDir: string,
  targetDir: string,
  intentsDir?: string
): Promise<void> {
  const resolvedIntentsDir = intentsDir || resolveDefaultIntentsDir(targetDir)
  const targetHash = crypto.createHash('sha256').update(targetDir).digest('hex').slice(0, 16)
  const intentFile = path.join(resolvedIntentsDir, `dir-switch-${targetHash}.json`)
  const trashDir = `${targetDir}.trash-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`

  let intent: DirSwitchIntent = {
    state: 'prepared',
    targetDir,
    trashDir,
    stagingDir,
    updatedAt: Date.now()
  }
  await writeDirSwitchIntent(intentFile, intent)

  // 步骤 1：若目标目录已存在，重命名为 trashDir
  if (fs.existsSync(targetDir)) {
    await renameWithRetry(targetDir, trashDir)
    intent = { ...intent, state: 'old-moved', updatedAt: Date.now() }
    await writeDirSwitchIntent(intentFile, intent)
  }

  // 步骤 2：将 stagingDir 重命名为 targetDir
  await renameWithRetry(stagingDir, targetDir)
  intent = { ...intent, state: 'new-moved', updatedAt: Date.now() }
  await writeDirSwitchIntent(intentFile, intent)

  // 步骤 3：异步清理 trashDir，并删除意图日志
  if (fs.existsSync(trashDir)) {
    try {
      await fs.promises.rm(trashDir, { recursive: true, force: true })
    } catch {
      // 忽略清理异常，后续由启动期自愈或后台 GC 处理
    }
  }
  try {
    if (fs.existsSync(intentFile)) {
      await fs.promises.unlink(intentFile)
    }
  } catch {}
}

export async function reconcileDirSwitchIntents(intentsDir: string): Promise<number> {
  if (!fs.existsSync(intentsDir)) return 0
  let reconciled = 0
  try {
    const files = fs
      .readdirSync(intentsDir)
      .filter(f => f.startsWith('dir-switch-') && f.endsWith('.json'))
    for (const f of files) {
      const intentPath = path.join(intentsDir, f)
      try {
        const raw = fs.readFileSync(intentPath, 'utf-8')
        const intent: DirSwitchIntent = JSON.parse(raw)
        const targetExists = fs.existsSync(intent.targetDir)
        const trashExists = fs.existsSync(intent.trashDir)
        const stagingExists = fs.existsSync(intent.stagingDir)

        if (targetExists) {
          // targetDir 健全：静默清理残余 trashDir / stagingDir
          if (trashExists) {
            try {
              fs.rmSync(intent.trashDir, { recursive: true, force: true })
            } catch {}
          }
          if (stagingExists) {
            try {
              fs.rmSync(intent.stagingDir, { recursive: true, force: true })
            } catch {}
          }
        } else {
          // targetDir 缺失
          if (trashExists && stagingExists) {
            // 补完切换：将 stagingDir 重命名为 targetDir
            await renameWithRetry(intent.stagingDir, intent.targetDir)
            try {
              fs.rmSync(intent.trashDir, { recursive: true, force: true })
            } catch {}
          } else if (trashExists && !stagingExists) {
            // 崩溃回滚：将 trashDir 重命名回 targetDir
            await renameWithRetry(intent.trashDir, intent.targetDir)
          } else if (!trashExists && stagingExists) {
            // 仅 staging 存在：补完
            await renameWithRetry(intent.stagingDir, intent.targetDir)
          }
        }
        try {
          fs.unlinkSync(intentPath)
        } catch {}
        reconciled++
      } catch (err) {
        logger.warn(LogCategory.SYSTEM, `[IntentReconcile] 处理意图日志异常: ${intentPath}`, err)
      }
    }
  } catch (scanErr) {
    logger.warn(LogCategory.SYSTEM, `[IntentReconcile] 扫描意图目录异常: ${intentsDir}`, scanErr)
  }
  return reconciled
}

/**
 * 启动期 `_shared/*` 事务日志 (`.txn.json`) 崩溃恢复（Ticket 06 / Spec §3.1.5）：
 * 必须在启动或重载 Omni 之前串行执行，清理中断写入产生的半成品临时文件，
 * 并在存在完整备份时自动回滚，最后清除 `.txn.json` 恢复正常态。
 */
export function recoverSharedVisualVocabTxns(sharedDir: string): number {
  if (!sharedDir || !fs.existsSync(sharedDir)) return 0
  let recovered = 0
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(sharedDir, { withFileTypes: true })
  } catch {
    return 0
  }

  for (const ent of entries) {
    if (!ent.isDirectory()) continue
    const subDir = path.join(sharedDir, ent.name)
    const txnPath = path.join(subDir, '.txn.json')
    if (!fs.existsSync(txnPath)) continue

    try {
      const raw = fs.readFileSync(txnPath, 'utf-8')
      const txn = JSON.parse(raw) as {
        committed?: boolean
        tempFiles?: string[]
        backupFiles?: Array<{ backup: string; target: string }>
      }
      if (Array.isArray(txn.tempFiles)) {
        for (const relTmp of txn.tempFiles) {
          const absTmp = path.isAbsolute(relTmp) ? relTmp : path.join(subDir, relTmp)
          if (fs.existsSync(absTmp)) {
            fs.rmSync(absTmp, { recursive: true, force: true })
          }
        }
      }
      if (!txn.committed && Array.isArray(txn.backupFiles)) {
        for (const pair of txn.backupFiles) {
          const bkp = path.isAbsolute(pair.backup) ? pair.backup : path.join(subDir, pair.backup)
          const dst = path.isAbsolute(pair.target) ? pair.target : path.join(subDir, pair.target)
          if (fs.existsSync(bkp)) {
            fs.renameSync(bkp, dst)
          }
        }
      }
      fs.unlinkSync(txnPath)
      recovered++
      logger.info(LogCategory.SYSTEM, `[TxnRecovery] 已自愈 _shared/${ent.name} 中断事务`)
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, `[TxnRecovery] 恢复事务失败 (${txnPath})，清理残余标记`, err)
      try {
        fs.unlinkSync(txnPath)
      } catch {}
    }
  }
  return recovered
}

export function checkDiskSpace(
  targetPath: string,
  options: {
    archiveBytes: number
    existingPartDiskBytes?: number
    maxUncompressedBytes: number
    extraBufferBytes?: number
    isLocalPreset?: boolean
  }
): DiskSpaceCheckResult {
  const existingPart = options.existingPartDiskBytes ?? 0
  const archiveCost = options.isLocalPreset ? 0 : Math.max(0, options.archiveBytes - existingPart)
  const extraBuffer = options.extraBufferBytes ?? 50 * 1024 * 1024 // 50MB
  const requiredBytes = archiveCost + options.maxUncompressedBytes + extraBuffer

  let checkDir = targetPath
  while (!fs.existsSync(checkDir)) {
    const parent = path.dirname(checkDir)
    if (parent === checkDir) break
    checkDir = parent
  }

  let availableBytes = Number.MAX_SAFE_INTEGER
  try {
    if (typeof (fs as any).statfsSync === 'function') {
      const stats = (fs as any).statfsSync(checkDir)
      availableBytes = stats.bavail * stats.bsize
    }
  } catch {}

  return {
    sufficient: availableBytes >= requiredBytes,
    requiredBytes,
    availableBytes
  }
}

export async function cleanOldTrashAndOrphanParts(
  baseDir: string,
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000
): Promise<number> {
  if (!fs.existsSync(baseDir)) return 0
  let cleaned = 0
  const now = Date.now()

  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(baseDir, entry.name)
      if (entry.isDirectory()) {
        if (
          entry.name.includes('.trash-') ||
          entry.name.includes('.deleting-') ||
          entry.name.startsWith('.tombstone-')
        ) {
          if (entry.name.startsWith('.tombstone-')) {
            logger.warn(
              LogCategory.SYSTEM,
              `[GC] 检测到历史遗留 .tombstone- 目录并兼容清理: ${fullPath}`
            )
          }
          try {
            const st = fs.statSync(fullPath)
            if (now - st.mtimeMs > maxAgeMs) {
              fs.rmSync(fullPath, { recursive: true, force: true })
              cleaned++
            }
          } catch {}
        }
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.part') || entry.name.endsWith('.meta.json')) {
          try {
            const st = fs.statSync(fullPath)
            if (now - st.mtimeMs > maxAgeMs) {
              fs.unlinkSync(fullPath)
              cleaned++
            }
          } catch {}
        }
      }
    }
  } catch {}
  return cleaned
}

/**
 * 安全物理删除目录（支持 Windows Tombstone 两阶段删除与 EBUSY/EPERM 退避重试）
 */
export async function safeDeleteDirectory(dirPath: string): Promise<boolean> {
  if (!fs.existsSync(dirPath)) {
    return true
  }

  const parentDir = path.dirname(dirPath)
  const tombstonePath = path.join(
    parentDir,
    `${path.basename(dirPath)}.deleting-${Date.now()}-${Math.random().toString(36).substring(7)}`
  )

  // 阶段一：尝试原子重命名探测文件锁与句柄占用
  try {
    fs.renameSync(dirPath, tombstonePath)
  } catch (renameErr: any) {
    if (renameErr.code === 'EBUSY' || renameErr.code === 'EPERM') {
      logger.warn(
        LogCategory.SYSTEM,
        `[Delete] 目录被进程句柄占用，重命名失败: ${dirPath}`,
        renameErr
      )
      return false
    }
    throw renameErr
  }

  // 阶段二：递归物理删除，遇到 EBUSY / EPERM 指数退避重试 3 次 (200ms / 400ms / 800ms)
  const backoffDelays = [200, 400, 800]
  for (let attempt = 0; attempt <= backoffDelays.length; attempt++) {
    try {
      fs.rmSync(tombstonePath, { recursive: true, force: true })
      return true
    } catch (rmErr: any) {
      const isLocked = rmErr.code === 'EBUSY' || rmErr.code === 'EPERM'
      if (isLocked && attempt < backoffDelays.length) {
        await new Promise(r => setTimeout(r, backoffDelays[attempt]))
        continue
      }
      if (isLocked) {
        logger.warn(
          LogCategory.SYSTEM,
          `[Delete] 目录物理删除退避耗尽，保留 Tombstone 等待下次启动清理: ${tombstonePath}`
        )
        return false
      }
      throw rmErr
    }
  }

  return false
}

/**
 * 启动期扫描并清理残留的孤儿过渡目录与 Tombstone 目录
 */
export async function cleanOrphanTombstones(baseDir: string): Promise<number> {
  if (!fs.existsSync(baseDir)) return 0
  let cleanedCount = 0

  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const name = entry.name
        if (
          name.includes('.tmp-') ||
          name.includes('.deleting-') ||
          name.includes('.deleting_') ||
          name.startsWith('.tombstone-')
        ) {
          const fullPath = path.join(baseDir, name)
          if (name.startsWith('.tombstone-')) {
            logger.warn(
              LogCategory.SYSTEM,
              `[GC] 检测到历史遗留 .tombstone- 目录并兼容清理: ${fullPath}`
            )
          }
          try {
            fs.rmSync(fullPath, { recursive: true, force: true })
            cleanedCount++
            logger.info(LogCategory.SYSTEM, `[GC] 成功清理孤儿临时目录: ${fullPath}`)
          } catch (e) {
            logger.warn(LogCategory.SYSTEM, `[GC] 清理孤儿目录失败（可能仍在占用）: ${fullPath}`)
          }
        }
      }
    }
  } catch (err) {
    logger.warn(LogCategory.SYSTEM, `[GC] 扫描孤儿目录异常: ${baseDir}`, err)
  }

  return cleanedCount
}
