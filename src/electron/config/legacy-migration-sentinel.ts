import * as path from 'node:path'

export const LEGACY_MIGRATION_SENTINEL_FILE = '.legacy-migration-v4.done'

export interface LegacyMigrationFsOps {
  exists: (p: string) => boolean
  readdir: (p: string) => string[]
  mkdir: (p: string, options: { recursive: true }) => unknown
  stat: (p: string) => { isFile: () => boolean; size: number }
  copyFile: (src: string, dest: string) => void
  readFile: (p: string, encoding: 'utf-8') => string
  writeFile: (p: string, content: string, encoding: 'utf-8') => void
  writeSentinelAtomic: (
    sentinelPath: string,
    content: string,
    options?: { encoding: 'utf8' }
  ) => void
}

export interface LegacyMigrationLogger {
  info: (msg: string) => void
  error: (msg: string, err?: unknown) => void
}

export interface LegacyMigrationOptions {
  oldDir: string
  newDir: string
  currentVersion: string
  fsOps: LegacyMigrationFsOps
  log: LegacyMigrationLogger
}

export type LegacyMigrationOutcome =
  | 'sentinel-hit'
  | 'migrated'
  | 'skipped-no-old-db'
  | 'skipped-has-new-db'
  | 'partial-failure'
  | 'error'

/**
 * 执行旧版用户数据目录迁移（yonuc-ai-folder -> firefly-ai-folder）并维护原子哨兵。
 *
 * 约定：
 * 1. 目标 `newDir` 存在 `.legacy-migration-v4.done` 哨兵时，`O(1)` 立即返回，0 次 `readdir`；
 * 2. 仅在确认无旧库、已有新库或全部候选文件拷贝且校验目标文件大小一致后，
 *    才经原子写盘（`.tmp` + `rename`）落盘哨兵；
 * 3. 任意文件拷贝/校验失败时绝不写入哨兵，确保下次启动可重试。
 */
export function runLegacyUserDataMigration(
  options: LegacyMigrationOptions
): LegacyMigrationOutcome {
  const { oldDir, newDir, currentVersion, fsOps, log } = options
  const sentinelPath = path.join(newDir, LEGACY_MIGRATION_SENTINEL_FILE)

  try {
    if (fsOps.exists(sentinelPath)) {
      return 'sentinel-hit'
    }

    const oldDirExists = fsOps.exists(oldDir)
    const oldFiles = oldDirExists ? fsOps.readdir(oldDir) : []
    const hasOldDb = oldFiles.some(
      f => f.endsWith('.db') && !f.includes('-shm') && !f.includes('-wal')
    )

    const newDirExists = fsOps.exists(newDir)
    const hasNewDb =
      newDirExists &&
      fsOps
        .readdir(newDir)
        .some(f => f.endsWith('.db') && !f.includes('-shm') && !f.includes('-wal'))

    log.info(`[Migration] 旧数据库存在: ${hasOldDb}, 新数据库存在: ${hasNewDb}`)

    if (hasOldDb && !hasNewDb) {
      log.info('[Migration] 开始执行迁移...')
      if (!newDirExists) {
        fsOps.mkdir(newDir, { recursive: true })
      }

      log.info(`[Migration] 旧目录文件列表: ${oldFiles.join(', ')}`)
      let hasCopyFailure = false

      for (const file of oldFiles) {
        const isConfigFile =
          file === 'yonuc-ai-folder-config.json' || file === 'yonuc-unified-config.json'
        const isDatabaseFile = file.includes('.db')
        if (!isConfigFile && !isDatabaseFile) continue

        const oldFilePath = path.join(oldDir, file)
        const newFileName = file.replace(/yonuc/g, 'firefly')
        const newFilePath = path.join(newDir, newFileName)

        try {
          const srcStat = fsOps.stat(oldFilePath)
          if (!srcStat.isFile()) continue

          fsOps.copyFile(oldFilePath, newFilePath)
          const dstStat = fsOps.stat(newFilePath)
          if (dstStat.size !== srcStat.size) {
            hasCopyFailure = true
            log.error(
              `[Migration] 复制文件大小校验失败: ${file} (src=${srcStat.size}, dst=${dstStat.size})`
            )
            continue
          }

          log.info(`[Migration] 成功复制并更名: ${file} -> ${newFileName}`)

          if (newFileName === 'firefly-unified-config.json') {
            try {
              const content = fsOps.readFile(newFilePath, 'utf-8')
              const configObj = JSON.parse(content)
              if (configObj && configObj.app) {
                configObj.app.VERSION = currentVersion
                fsOps.writeFile(newFilePath, JSON.stringify(configObj, null, 2), 'utf-8')
                log.info(
                  `[Migration] 已成功将 firefly-unified-config.json 中的 VERSION 更新为 ${currentVersion}`
                )
              }
            } catch (innerErr) {
              log.error('[Migration] 修改版本号失败:', innerErr)
            }
          }
        } catch (e) {
          hasCopyFailure = true
          log.error(`[Migration] 复制文件 ${file} 失败:`, e)
        }
      }

      if (hasCopyFailure) {
        log.error('[Migration] 迁移存在部分文件失败，不写入完成哨兵以便下次启动重试')
        return 'partial-failure'
      }

      log.info('[Migration] 双应用数据隔离与继承迁移完成')
      writeSentinel(fsOps, newDir, sentinelPath, 'migrated', currentVersion)
      return 'migrated'
    }

    log.info('[Migration] 跳过迁移: 旧数据库不存在或新数据库已存在')
    const outcome: LegacyMigrationOutcome = hasNewDb ? 'skipped-has-new-db' : 'skipped-no-old-db'
    writeSentinel(fsOps, newDir, sentinelPath, outcome, currentVersion)
    return outcome
  } catch (err) {
    log.error('[Migration] 初始化新版数据目录失败:', err)
    return 'error'
  }
}

function writeSentinel(
  fsOps: LegacyMigrationFsOps,
  newDir: string,
  sentinelPath: string,
  outcome: string,
  currentVersion: string
): void {
  if (!fsOps.exists(newDir)) {
    fsOps.mkdir(newDir, { recursive: true })
  }
  const payload = JSON.stringify({
    version: 4,
    outcome,
    appVersion: currentVersion,
    completedAt: new Date().toISOString()
  })
  fsOps.writeSentinelAtomic(sentinelPath, payload, { encoding: 'utf8' })
}
