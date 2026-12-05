import { i18nScope } from '@app/languages'
import { LogCategory, logger } from '@firefly/shared'
import { useConfigStore, useWelcomeStore } from './config-store'
import { useSettingsStore } from './settings-store'
import { applyLangFamilyAttribute } from '../lib/lang-family'

declare global {
  interface Window {
    __fireflyConfigSyncRegistered?: boolean
  }
}

export function registerRendererConfigSync(): void {
  if (typeof window === 'undefined') {
    return
  }

  if (window.__fireflyConfigSyncRegistered) {
    return
  }

  if (!window.electronAPI?.onConfigChange) {
    return
  }

  window.__fireflyConfigSyncRegistered = true
  window.electronAPI.onConfigChange(async newConfig => {
    useConfigStore.getState().setConfig(newConfig)
    useSettingsStore.setState({ config: newConfig })

    if (typeof newConfig.isFirstRun === 'boolean') {
      useWelcomeStore.setState({ isFirstRun: newConfig.isFirstRun })
    }

    if (newConfig.language) {
      try {
        await i18nScope.change(newConfig.language)
        if (typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.lang = newConfig.language
          applyLangFamilyAttribute(newConfig.language)
        }
      } catch (err) {
        logger.warn(LogCategory.RENDERER, '[config-sync] 同步语言设置失败:', err)
      }
    }

    // PRD-0044：SELECTED_MODEL_ID 配置键删除，原「selectedModelId → ModelStore.modelName」同步链已摘除；
    // 本地模型身份唯一真相 = 萤核AI引擎桥接快照，展示名经 ai-status 事件（model-store）刷新
  })
}

registerRendererConfigSync()
