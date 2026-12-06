import {
  LogCategory,
  logger,
  getSharedSchemaName,
  isTestEnvironment
} from '@firefly/shared'
import { WORKSPACE_CONSTANTS } from '@firefly/server'
import { createSupabaseClient } from '../system/supabase-client-factory'
import { SystemIdentityService } from '../system/system-identity-service'
import { databaseService } from '../database/database-service'
import { omniClient } from '../../services/omni-client'
import { userTierService } from '../user-tier/user-tier-service'
import type { ConfigDbCloudSyncHost } from './config-db-host'

/**
 * 异步从云端同步配置（启动时仅同步一次，非阻塞）
 * 【云端 SSOT 下行，非客户端配置变更写库】调用方 = 云端权威返回（cloud → local 单向），
 * 客户端不本地写库再"要求云端迎合"；本方法严格遵从"先云端 RPC 成功、后采纳返回更新本地缓存"原则。
 */
export async function syncFromCloud(
  host: ConfigDbCloudSyncHost,
  options?: { forceFull?: boolean }
): Promise<void> {
  // 集成测试环境下禁止远程配置同步，避免干扰测试结果
  if (isTestEnvironment()) {
    logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 检测到测试环境，跳过同步')
    return
  }

  // 企业版禁止远程配置同步（通过 can_offline 门控判断）
  try {
    const tierData = userTierService.getCachedData()
    if (tierData?.computed_limits?.can_offline === true) {
      logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 检测到企业版离线授权，跳过云端配置同步')
      return
    }
  } catch (tierErr) {
    // userTierService 尚未就绪，继续执行同步
    logger.debug(
      LogCategory.CONFIG,
      'ConfigDbManager: userTierService 尚未就绪，继续执行云端同步:',
      tierErr
    )
  }

  const machineId = SystemIdentityService.getInstance().getMachineId()
  const signature = SystemIdentityService.getInstance().getSignature()

  if (!machineId || !signature) {
    logger.warn(LogCategory.CONFIG, 'ConfigDbManager: 机器身份未就绪，跳过云端配置同步')
    return
  }

  const currentLanguage = host.getCurrentLanguage()
  const supabase = createSupabaseClient(
    WORKSPACE_CONSTANTS.SUPABASE_URL,
    WORKSPACE_CONSTANTS.SUPABASE_ANON_KEY,
    machineId,
    signature,
    currentLanguage
  )

  const db = databaseService.db
  if (!db) return

  // V4 创世架构：云端统一收口为 app_configs(namespace, key, locale, value, config_version, is_deleted)
  // 本地 SQLite 严格保留 app_config / system_config / file_constants 三表与 D1-D4 离线首启种子不变
  const sharedSchema = getSharedSchemaName()
  const syncVersionKey = `_CLOUD_APP_CONFIGS_SYNC_VERSION_${currentLanguage}`

  let lastSyncVersion = 0
  if (!options?.forceFull) {
    try {
      const verRow = db
        .prepare('SELECT value FROM system_config WHERE key = ?')
        .get(syncVersionKey) as { value: string } | undefined
      if (verRow?.value !== undefined) {
        const parsed = Number(JSON.parse(verRow.value))
        if (Number.isFinite(parsed) && parsed > 0) lastSyncVersion = parsed
      }
    } catch (verErr) {
      logger.debug(
        LogCategory.CONFIG,
        'ConfigDbManager: 读取本地云端同步水位异常，回退全量同步:',
        verErr
      )
      lastSyncVersion = 0
    }
  }

  logger.debug(
    LogCategory.CONFIG,
    `ConfigDbManager: 开始按 locale=${currentLanguage} + config_version>${lastSyncVersion} 增量拉取云端 app_configs...`
  )

  // ── Schema 再生对账（防增量水位线永久失效）─────────────────────────────
  // full_reset 等脚本执行 DROP SCHEMA CASCADE 后会连带删除序列
  // seq_app_configs_revision，重建后 config_version 从 1 重新递增。
  // 若客户端 SQLite 持久化了高于重建后 max(version) 的旧水位，
  // 下方 .gt('config_version', lastSyncVersion) 会永久过滤掉重建后的全部行，
  // 表现为「云端明明有 TIER_CONSTANTS / OPERATION_PRICES，客户端却读到 undefined」。
  // 这里做一次轻量对账：云端 max(config_version) 低于本地水位 ⇒ 判定 schema 已再生，
  // 重置水位为 0 强制本轮全量重拉（幂等，INSERT OR REPLACE 不会重复写入副作用）。
  try {
    const probe = await supabase
      .schema(sharedSchema)
      .from('app_configs')
      .select('config_version')
      .order('config_version', { ascending: false })
      .limit(1)
    if (!probe.error && Array.isArray(probe.data) && probe.data.length > 0) {
      const cloudMaxVersion = Number(probe.data[0]?.config_version)
      if (
        Number.isFinite(cloudMaxVersion) &&
        cloudMaxVersion > 0 &&
        lastSyncVersion > cloudMaxVersion
      ) {
        logger.warn(
          LogCategory.CONFIG,
          `[ConfigDbManager] 检测到云端 schema 已再生（云端 max(config_version)=${cloudMaxVersion} < ` +
            `本地水位=${lastSyncVersion}），重置增量水位为 0 强制全量重拉，避免配置永久丢失`
        )
        lastSyncVersion = 0
      }
    } else if (!probe.error && Array.isArray(probe.data) && probe.data.length === 0) {
      // 云端 app_configs 完全为空：首次建库或全量重置后尚未同步。
      // 保留 lastSyncVersion 原值——空表本身无可拉取内容，等脚本回灌后再拉。
      logger.debug(
        LogCategory.CONFIG,
        'ConfigDbManager: 云端 app_configs 为空（首次建库或重置后未回灌）'
      )
    }
  } catch (probeErr) {
    // 对账探针失败不阻断主流程：保留原水位，由主查询兜底
    const probeErrMsg =
      probeErr instanceof Error ? probeErr.message : String(probeErr ?? 'unknown')
    logger.debug(
      LogCategory.CONFIG,
      'ConfigDbManager: schema 再生对账探针失败（非致命）:',
      probeErrMsg
    )
  }

  const maxRetries = 3
  let lastError: any = null

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      let query = supabase
        .schema(sharedSchema)
        .from('app_configs')
        .select('namespace, key, locale, value, config_version, is_deleted')
        .in('namespace', ['app', 'system', 'file_constants'])
        .in('locale', ['*', currentLanguage])
        .order('config_version', { ascending: true })

      if (lastSyncVersion > 0) {
        query = query.gt('config_version', lastSyncVersion)
      }

      const { data: rows, error: fetchError } = await query
      if (fetchError) {
        throw new Error(fetchError.message || '拉取云端 app_configs 失败')
      }

      const deltaRows = (rows || []) as Array<{
        namespace: string
        key: string
        locale: string
        value: any
        config_version: number
        is_deleted: boolean
      }>

      if (deltaRows.length === 0) {
        logger.debug(LogCategory.CONFIG, 'ConfigDbManager: 云端 app_configs 无增量变更')
        return
      }

      // 同一 (namespace, key) 语言特化行优先于 '*' 通配行
      const sortedRows = [...deltaRows].sort((a, b) => {
        const prioA = a.locale === '*' ? 0 : 1
        const prioB = b.locale === '*' ? 0 : 1
        if (prioA !== prioB) return prioA - prioB
        return Number(a.config_version || 0) - Number(b.config_version || 0)
      })

      let maxVersion = lastSyncVersion
      for (const r of deltaRows) {
        const v = Number(r.config_version || 0)
        if (Number.isFinite(v) && v > maxVersion) maxVersion = v
      }

      // 在单个本地事务中按 namespace 分发落地并传播 is_deleted 软删墓碑 + 持久化最新水位
      db.transaction(() => {
        const now = new Date().toISOString()
        const appInsert = db.prepare(
          `INSERT OR REPLACE INTO app_config (key, value, updated_at) VALUES (?, ?, ?)`
        )
        const appDelete = db.prepare(`DELETE FROM app_config WHERE key = ?`)
        const systemInsert = db.prepare(
          `INSERT OR REPLACE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)`
        )
        const systemDelete = db.prepare(`DELETE FROM system_config WHERE key = ?`)
        const constantsInsert = db.prepare(
          `INSERT OR REPLACE INTO file_constants (key, value, updated_at) VALUES (?, ?, ?)`
        )
        const constantsDelete = db.prepare(`DELETE FROM file_constants WHERE key = ?`)

        for (const row of sortedRows) {
          if (!row.key) continue
          const normalizedKey = row.key.toUpperCase()
          if (row.namespace === 'app') {
            if (row.is_deleted) {
              appDelete.run(normalizedKey)
            } else {
              appInsert.run(normalizedKey, JSON.stringify(row.value), now)
            }
          } else if (row.namespace === 'system') {
            if (row.is_deleted) {
              systemDelete.run(normalizedKey)
            } else {
              let finalValue = row.value
              if (
                normalizedKey === 'NEXT_VERSION' &&
                finalValue &&
                typeof finalValue === 'object'
              ) {
                finalValue = { ...finalValue, language: currentLanguage }
              }
              systemInsert.run(normalizedKey, JSON.stringify(finalValue), now)
            }
          } else if (row.namespace === 'file_constants') {
            if (row.is_deleted) {
              constantsDelete.run(normalizedKey)
            } else {
              constantsInsert.run(normalizedKey, JSON.stringify(row.value), now)
            }
          }
        }

        if (maxVersion > lastSyncVersion) {
          systemInsert.run(syncVersionKey, JSON.stringify(maxVersion), now)
        }
      })()

      // 重新加载至内存并广播
      host.loadAllConfigsFromDb(db)
      logger.info(
        LogCategory.CONFIG,
        `ConfigDbManager: 云端 app_configs 增量同步成功 (${deltaRows.length} 条, version=${maxVersion})`
      )
      host.broadcastConfigUpdate()

      // 触发 Omni 维度执行策略热重载 (DEC-04)
      void omniClient.reloadDimensionPolicies().catch(err => {
        logger.debug(
          LogCategory.CONFIG,
          'ConfigDbManager: 触发 Omni 策略热重载失败(非致命):',
          err
        )
      })
      return
    } catch (error: any) {
      lastError = error
      logger.warn(
        LogCategory.CONFIG,
        `ConfigDbManager: 云端同步失败 (尝试 ${attempt}/${maxRetries}): ${error.message}`
      )
      if (attempt < maxRetries) {
        await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
      }
    }
  }

  logger.error(LogCategory.CONFIG, 'ConfigDbManager: 云端同步最终失败:', lastError)
}
