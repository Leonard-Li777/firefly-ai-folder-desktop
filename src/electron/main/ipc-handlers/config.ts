import { ipcMain } from 'electron'
import { ConfigOrchestrator } from '../../config/config-orchestrator'
import { engineBridgeService } from '../../runtime-services/engine-bridge'
import { logger, LogCategory, isTestEnvironment } from '@firefly/shared'
import { initializeFullServices } from '../initialization'
import { registerSafeIpcHandler } from './safe-ipc-handler'
import { AIServiceStatus, StartupPhase } from '@firefly/types'
import { globalLlamaIndexService } from '../state'
import { getDevRegionSimulationConfig } from '../worktree-env'
import { getEditionPolicy } from '../../../shared/edition'
import type { AppConfig, ConfigKey } from '@firefly/types'
import {
  registerCloudModelConfigIPCHandlers,
  // PRD-0044（S5）：registerLocalModelConfigIPCHandlers 随模型迁移 IPC 清退删除
  registerSettingsIPCHandlers,
  registerLlmGatewayIPCHandlers
} from '../../runtime-services/ipc'

export function registerConfigIPCHandlers() {
  ipcMain.handle('get-config', async () => {
    return ConfigOrchestrator.getInstance().getConfig()
  })

  ipcMain.handle('update-config', async (event, updates: Partial<AppConfig>) => {
    await ConfigOrchestrator.getInstance().updateConfig(updates)
  })

  ipcMain.handle('startup/get-flags', async () => {
    const cliForceConfigStage =
      process.argv.includes('--force-config-stage') ||
      process.env.FORCE_CONFIG_STAGE === '1' ||
      process.env.FORCE_CONFIG_STAGE?.toLowerCase() === 'true'

    if (!getEditionPolicy().hasCapability('ai_generative_llm')) {
      return { forceConfigStage: cliForceConfigStage }
    }

    // Tier 2 引擎（firefly-ai-engine）为独立应用：启动早期 snapshot.connected 依赖 lastRawStatus，
    // 此时尚未轮询，必须先做一次端口探活，再叠加「本地已部署（可执行文件存在）」判断；
    // 否则引擎已在 38400 运行但 exe 路径解析失败时会误判未部署并强制进入配置阶段。
    if (engineBridgeService.getSnapshot().circuitState !== 'open') {
      await engineBridgeService.healthCheck().catch(() => null)
    }
    const snapshot = engineBridgeService.getSnapshot()
    const isEngineReady = snapshot.connected || snapshot.available
    const orchestrator = ConfigOrchestrator.getInstance()
    // 残留 AI_ENGINE=ollama 配置强制回落本地 Tier 2（PRD-0042 清退内置 Ollama 推理）
    const configuredEngine = orchestrator.getValue<string>('AI_ENGINE')
    if (configuredEngine === 'ollama') {
      await orchestrator
        .updateValue('AI_ENGINE', 'llama.cpp', { preventAutoReload: true })
        .catch(() => undefined)
      logger.warn(
        LogCategory.MAIN,
        '检测到残留 AI_ENGINE=ollama，已回落为 llama.cpp（Tier 2 桥接）'
      )
    }
    const aiServiceMode = orchestrator.getValue<string>('AI_SERVICE_MODE')
    const devSimSkipPluginGate = Boolean(getDevRegionSimulationConfig()?.skipPluginGate)
    const needsEngineForce = !devSimSkipPluginGate && aiServiceMode === 'local' && !isEngineReady

    if (devSimSkipPluginGate) {
      logger.info(
        LogCategory.MAIN,
        '[DevRegionSim] 已启用 skipPluginGate，跳过未部署引擎强制配置门禁'
      )
    } else if (needsEngineForce) {
      logger.info(LogCategory.MAIN, '检测到 Tier 2 AI 引擎未部署，强制进入配置阶段')
    }

    if (isTestEnvironment()) {
      return { forceConfigStage: false }
    }

    return {
      forceConfigStage: cliForceConfigStage || needsEngineForce,
      ...(devSimSkipPluginGate ? { skipPluginGate: true } : {})
    }
  })

  registerSafeIpcHandler('startup/initialize-phase', async () => {
    await initializeFullServices()
  })

  ipcMain.handle(
    'config/update-value',
    async (_event, key: ConfigKey, value: unknown, options?: any) => {
      await ConfigOrchestrator.getInstance().updateValue(key, value, options)

      if (
        key === 'IS_FIRST_RUN' &&
        value === false &&
        globalLlamaIndexService &&
        getEditionPolicy().hasCapability('ai_generative_llm')
      ) {
        const currentPhase = globalLlamaIndexService.getCurrentPhaseState()
        if (currentPhase.currentPhase === StartupPhase.CONFIGURATION) {
          if (!currentPhase.isCompleted) {
            logger.info(LogCategory.MAIN, '检测到首次运行结束，标记 AI 服务配置阶段为已完成')
            globalLlamaIndexService.completeCurrentPhase()
          }
          // 首次运行结束后立即推进状态机至 RUNTIME，避免后续 reorganize/找补在 waitForReady(60000) 死等超时
          const status = globalLlamaIndexService.getServiceStatus()
          if (status === AIServiceStatus.IDLE || status === AIServiceStatus.PROCESSING) {
            void globalLlamaIndexService.waitForReady(5000).catch(err => {
              logger.warn(LogCategory.MAIN, '首次运行结束后推进 AI 服务至 RUNTIME 阶段失败:', err)
            })
          } else if (
            status !== AIServiceStatus.INITIALIZING &&
            status !== AIServiceStatus.LOADING
          ) {
            void globalLlamaIndexService.initialize().catch(err => {
              logger.warn(LogCategory.MAIN, '首次运行结束后初始化 AI 服务失败:', err)
            })
          }
        }
      }
    }
  )

  ipcMain.handle('config/get-value', async (_event, key: ConfigKey) => {
    return ConfigOrchestrator.getInstance().getValue(key)
  })

  registerSettingsIPCHandlers()
  registerCloudModelConfigIPCHandlers()
  registerLlmGatewayIPCHandlers()
}
