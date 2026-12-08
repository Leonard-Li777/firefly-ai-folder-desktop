/**
 * 主进程启动运行时辅助阶段（词表自愈 / CLIP 复位 / 硬件探测 / Llama 服务探活）
 * 大文件模块化拆分：从 initialization.ts 原样迁出
 */

import * as os from 'os'
import {
logger,
LogCategory
} from '@firefly/shared'
import { cloudAnalysisService } from '@firefly/server'
import {
llamaServerService
} from '@firefly/electron-llamaIndex-service'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { hardwareDetectionService } from '../../runtime-services/system/hardware-detection-service'
import { LicenseService } from '../../runtime-services/system/license-service'
import { omniService } from '../../runtime-services/system/omni-service'
import { omniClient } from '../../services/omni-client'
import { invalidateClipTextWarmState } from '../../runtime-services/filesystem/virtual-directory-service/HybridSearchArbiter'
import { ConfigDbManager } from '../../runtime-services/config/config-db-manager'
import { mark,getMarks } from '@pro/perf/startup-timeline'

/** CLIP 文本陈旧状态复位监听是否已注册（幂等保护：重复初始化/热重载都不得重复注册） */
let clipTextRuntimeResetRegistered = false

/** ConfigDbManager 词表自愈监听是否已延迟绑定（幂等保护） */
let configDbTaxonomySelfHealRegistered = false

/**
 * 延迟绑定 ConfigDbManager 词表空表自愈（Spec §3.3 / Ticket 04）：
 * - Push：订阅 `omniService.onInstanceChanged`（不受 Coordinator 的 `observedGeneration` 过滤影响），
 *   实例就绪或重启切换时清空负缓存并触发空表补灌与有界退避重试；
 * - Pull：订阅后立即 `await omniService.ensureRunning()` 确认当前是否已就绪，消除错失早期事件导致的空表死锁；
 * - 受控码补译：两条通路都在补灌之后放行 `onOmniAliasHydrationReady()`，把「启动期必失败的批次回源」
 *   收敛为「Omni 就绪后一次差集回源 + 落本地 tag_aliases」，后续启动差集归零、零请求。
 */
export async function registerConfigDbTaxonomySelfHeal(): Promise<void> {
  if (!configDbTaxonomySelfHealRegistered) {
    configDbTaxonomySelfHealRegistered = true
    omniService.onInstanceChanged(() => {
      const manager = ConfigDbManager.getInstance()
      manager.clearUnresolvableCodeCache()
      void (async () => {
        await manager.triggerEmptyTableSelfHeal()
        await manager.onOmniAliasHydrationReady()
      })().catch(err => {
        logger.warn(
          LogCategory.CONFIG,
          '[ConfigDbManager] onInstanceChanged 触发词表自愈异常:',
          err
        )
      })
    })
  }

  const ready = await omniService.ensureRunning().catch(() => false)
  if (ready) {
    const manager = ConfigDbManager.getInstance()
    await manager.triggerEmptyTableSelfHeal().catch(err => {
      logger.warn(LogCategory.CONFIG, '[ConfigDbManager] ensureRunning pull 触发词表自愈异常:', err)
    })
    await manager.onOmniAliasHydrationReady().catch(err => {
      logger.warn(
        LogCategory.CONFIG,
        '[ConfigDbManager] ensureRunning pull 触发受控码补译异常:',
        err
      )
    })
  }
}

/**
 * 注册「Omni 就绪 ⇒ CLIP 文本第 5 路陈旧状态复位」。
 *
 * 必要性：`firefly-omni` 进程（重）启动后，`/health.clipText` 缓存（5 分钟）与 3 个
 * `HybridSearchArbiter` 实例热态时间戳都会停留在一个已经消失的进程上 —— 于是用 800ms
 * 热态预算去打一次真实 1045~1195ms 的冷加载，超时失败后还会计入本路熔断。
 *
 * 挂点选 `omniService.onReady`：它是**事件**（复用已运行实例 / 端口顺延复用 / 新进程探活就绪
 * 三条路径），不是轮询，因此稳态检索不会反复触发复位；且不放进任何懒单例的构造函数，
 * 避免「单例没被用到就永远不注册」。
 */
export function registerClipTextRuntimeReset(): void {
  if (clipTextRuntimeResetRegistered) return
  clipTextRuntimeResetRegistered = true
  omniService.onReady(() => {
    omniClient.clearClipTextHealthCache()
    invalidateClipTextWarmState()
    logger.info(LogCategory.MAIN, '[CLIP] Omni 已就绪，已复位文本塔探活缓存与热态纪元')
    // 延迟 3s 后台静默预热 70 套官方工作流向量缓存，避免用户首次打开工作目录向导时现场编码 70 套触发超时降级
    setTimeout(() => {
      import('../../runtime-services/workflow/workflow-semantic-matcher-service')
        .then(({ WorkflowSemanticMatcherService }) =>
          WorkflowSemanticMatcherService.getInstance().tryPrewarm()
        )
        .catch(() => {})
    }, 3000)
  })
}

/** 判定当前 AI 运行模式是否禁用或无需启动外置 Tier 2 引擎（与 engine-bridge.shouldEngineRun 同源） */
export function isExternalEngineDisabledMode(mode?: unknown): boolean {
  return mode === 'cloud' || mode === 'disabled' || mode === 'cpu'
}

/** 仅当尚未记录 engine:ready / engine:failed 时打点 engine:skipped，防止串联初始化覆盖既定状态 */
export function markEngineSkippedIfUnset(): void {
  const existing = getMarks().marks
  if (existing.some(m => m.name === 'engine:ready' || m.name === 'engine:failed')) {
    return
  }
  mark('engine:skipped')
}

/**
 * 初始化硬件检测并更新统一配置
 */
export async function initializeHardwareDetection(wait = false): Promise<void> {
  try {
    logger.debug(LogCategory.STARTUP, `正在${wait ? '同步' : '异步'}检测系统硬件资源...`)

    const config = ConfigOrchestrator.getInstance()
    const oldInfo = {
      cpu: config.getValue('HARDWARE_CPU_INFO'),
      memory: config.getValue('HARDWARE_MEMORY_INFO'),
      gpu: config.getValue('HARDWARE_GPU_INFO'),
      storage: config.getValue('HARDWARE_STORAGE_INFO')
    }

    const runDetection = async () => {
      const resources = await hardwareDetectionService.detectSystemResources(true)
      logger.debug(LogCategory.STARTUP, '硬件资源检测完成，正在对比变更...', {
        cpu: resources.cpu.model,
        memory: resources.memory.total,
        gpus: resources.gpus.length
      })

      const newInfo = {
        cpu: resources.cpu,
        memory: resources.memory,
        gpu: resources.gpus,
        storage: resources.storage
      }

      const hasChanged = JSON.stringify(oldInfo) !== JSON.stringify(newInfo)

      if (hasChanged) {
        logger.info(LogCategory.STARTUP, '检测到硬件信息变更，更新本地配置并同步云端')

        config.updateValues(
          {
            HARDWARE_CPU_INFO: resources.cpu,
            HARDWARE_MEMORY_INFO: resources.memory,
            HARDWARE_GPU_INFO: resources.gpus,
            HARDWARE_STORAGE_INFO: resources.storage
          },
          { source: 'runtime' }
        )
      }

      // 若未显式设置嵌入画像档位（首次运行），按硬件能力自适应推荐并持久化 (Spec §3.4.1 & AC 4.2)
      if (!config.hasUserConfig('AI_EMBEDDING_PROFILE')) {
        const memRaw = resources?.memory?.total || 0
        const totalMemGB = memRaw > 1024 * 1024 ? memRaw / (1024 * 1024 * 1024) : memRaw / 1024
        const cpuCores = resources?.cpu?.cores || os.cpus().length

        const settings = hardwareDetectionService.getRecommendedEmbeddingSettings?.({
          totalMemGB,
          cpu: { cores: cpuCores }
        }) || {
          profile: totalMemGB >= 7.5 && cpuCores > 4 ? 'gemma_unified' : 'classic_light',
          mrlDimension: totalMemGB >= 15.5 ? 768 : totalMemGB >= 7.5 ? 512 : 256,
          videoSoftTokenBudget: totalMemGB < 7.5 || cpuCores <= 4 ? 70 : 140
        }
        config.updateValue('AI_EMBEDDING_PROFILE', settings.profile)
        config.updateValue('EMBEDDING_MRL_DIMENSION', settings.mrlDimension)
        // 抽帧间隔已改由引擎按 120s 单文件预算自决，不再持久化（避免与引擎求解值冲突）
        config.updateValue('VIDEO_SOFT_TOKEN_BUDGET', settings.videoSoftTokenBudget)
        logger.debug(
          LogCategory.STARTUP,
          `[Profile] 首次启动自适应推荐嵌入画像: profile=${settings.profile}, mrl=${settings.mrlDimension}, videoTokens=${settings.videoSoftTokenBudget} (内存: ${totalMemGB.toFixed(1)}GB, CPU: ${cpuCores}核)`
        )
      }

      if (hasChanged || wait) {
        try {
          await cloudAnalysisService.syncFeatures()
          if (cloudAnalysisService.isDeviceRegistered()) {
            LicenseService.getInstance().setOnlineAuthorized(true)
          }
        } catch (syncError) {
          logger.warn(LogCategory.STARTUP, '同步硬件特征到云端失败:', syncError)
        }
      }
      mark('hw:detected')
    }

    if (wait) {
      await runDetection()
    } else {
      runDetection().catch(err => {
        logger.error(LogCategory.STARTUP, '硬件资源检测异步执行失败:', err)
      })
    }
  } catch (error) {
    logger.error(LogCategory.STARTUP, '发起硬件检测失败:', error)
  }
}

/**
 * 初始化 llama-server 服务
 */
export async function initializeLlamaServer(): Promise<void> {
  try {
    logger.log(LogCategory.STARTUP, '正在初始化 llama-server 服务...')

    const health = await llamaServerService.checkHealth()
    logger.log(LogCategory.STARTUP, '健康检查结果:', health)

    if (health.healthy) {
      logger.log(LogCategory.STARTUP, '✅ llama-server 服务已就绪')
    } else {
      logger.log(LogCategory.STARTUP, '⚠️ llama-server 服务未启动，将在需要时启动')
    }
  } catch (error) {
    logger.error(LogCategory.STARTUP, 'llama-server 初始化失败:', error)
  }
}

