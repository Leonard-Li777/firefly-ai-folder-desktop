import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import {
  AppConfig,
  SettingsCategory,
  ISettingsCategoryInfo,
  IIgnoreRule,
  ISettingsValidationResult
} from '@firefly/types'
import {
  debounce as sharedDebounce,
  SUPPORTED_LANGUAGES_KEY,
  CONFIG_KEY_TO_RENDERER_FIELD_MAP
} from '@firefly/shared'
import type { ConfigKey } from '@firefly/types/config-types'
import { t } from '@app/languages'
import { captureEvent } from '../lib/posthog'

// 单例防抖保存器
const debouncedUpdate = sharedDebounce(async (newConfig: AppConfig) => {
  try {
    if (window.electronAPI?.updateConfig) {
      await window.electronAPI.updateConfig(newConfig)
      console.log('✅ [Config] 配置已保存到后端')
    }
  } catch (error) {
    console.warn('防抖保存配置失败:', error)
  }
}, 500)

const debouncedIgnoreRulesSave = sharedDebounce(async (rules: IIgnoreRule[]) => {
  try {
    if (window.electronAPI?.database?.saveAnalysisIgnoreRules) {
      await window.electronAPI.database.saveAnalysisIgnoreRules(rules as any)
      console.log('✅ [IgnoreRules] 规则已同步到后端:', rules.length)
    }
  } catch (error) {
    console.error('防抖同步忽略规则失败:', error)
  }
}, 500)

/**
 * ConfigKey 到 AppConfig 字段的映射 (使用共享包中的统一定义)
 */
const configKeyToRendererFieldMap = CONFIG_KEY_TO_RENDERER_FIELD_MAP as Record<
  ConfigKey,
  keyof AppConfig | null
>

/**
 * 设置管理状态接口
 */
interface ISettingsState {
  isOpen: boolean
  isSystemSettingsOpen: boolean
  isWorkspaceSettingsOpen: boolean
  currentCategory: SettingsCategory
  isLoading: boolean
  error: string | null
  config: AppConfig
  lastConfigUpdate?: number
  hasUnsavedChanges: boolean
  originalConfig: AppConfig | null
  ignoreRules: IIgnoreRule[]
  validationResult: ISettingsValidationResult | null
  targetWorkspaceId: number | null
  setTargetWorkspaceId: (workspaceId: number | null) => void
  targetWorkspaceTab: string | null
  setTargetWorkspaceTab: (tab: string | null) => void
  openSettings: (
    category?: SettingsCategory,
    options?: { workspaceId?: number; targetTab?: string }
  ) => Promise<void>
  closeSettings: () => void
  openSystemSettings: (category?: SettingsCategory) => Promise<void>
  closeSystemSettings: () => Promise<void>
  openWorkspaceSettings: (options?: { workspaceId?: number; targetTab?: string }) => Promise<void>
  closeWorkspaceSettings: () => Promise<void>
  setCurrentCategory: (category: SettingsCategory) => void
  updateConfig: (updates: Partial<AppConfig>, options?: { internal?: boolean }) => void
  saveSettings: () => Promise<void>
  cancelSettings: () => void
  addIgnoreRule: (rule: Omit<IIgnoreRule, 'id'>) => void
  updateIgnoreRule: (id: string, updates: Partial<IIgnoreRule>) => void
  removeIgnoreRule: (id: string) => void
  loadIgnoreRules: () => Promise<void>
  saveIgnoreRules: () => Promise<void>
  updateModelList: () => Promise<void>
  // PRD-0044（S5）：isMigrating / migrationProgress / setMigrating 随「内置模型迁移链」清退删除
  deleteWorkspaceDirectory: (workspaceId: number) => Promise<void>
  resetWorkspaceDirectory: (workspaceId: number) => Promise<void>
  validateSettings: () => ISettingsValidationResult
  getConfigValue: <T = unknown>(key: ConfigKey) => T | undefined
  updateConfigValue: (
    key: ConfigKey,
    value: unknown,
    options?: { preventAutoReload?: boolean }
  ) => Promise<void>
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void
}

/**
 * 系统设置专有分类列表 (严格限定为界面/显示、高级AI引擎、离线TTS、系统忽略规则 4 项)
 */
export const systemSettingsCategories = (): ISettingsCategoryInfo[] => [
  {
    id: SettingsCategory.INTERFACE,
    name: t('界面与显示偏好'),
    icon: 'palette',
    description: t('外观、语言、主题及文件列表展示')
  },
  {
    id: SettingsCategory.AI_ENGINE_CONFIG,
    name: t('生成式引擎'),
    icon: 'settings_suggest',
    description: t('生效底座选择、云端配置与思考模式')
  },
  {
    id: SettingsCategory.TTS,
    name: t('语音合成 (TTS)'),
    icon: 'record_voice_over',
    description: t('离线多发音人音色库、默认语速与收藏管理')
  },
  {
    id: SettingsCategory.ANALYSIS_IGNORE_RULES,
    name: t('全局排除文件规则'),
    icon: 'filter',
    description: t(
      '配置真实目录不显示的文件，以便不进入AI分析提高分析效率并支持批量查重清理保护这些排除的文件'
    )
  },
  {
    id: SettingsCategory.UNIT_RECOGNITION,
    name: t('最小单元识别'),
    icon: 'git_fork',
    description: t('全局默认最小单元识别开关与提示词（可在工作目录设置中单独覆盖）')
  },
  {
    id: SettingsCategory.EXTERNAL_API,
    name: t('对外开放给 AI 助手'),
    icon: 'share',
    description: t('把本地查文件、读文字、转台词等能力共享给外部 AI 助手')
  },
  {
    id: SettingsCategory.STORAGE_ENERGY,
    name: t('存储与节能'),
    icon: 'hard_drive',
    description: t('插件与模型目录、缓存目录与休眠节能')
  }
]

/**
 * 获取设置分类列表 (向后兼容)
 */
export const settingsCategories = (): ISettingsCategoryInfo[] => [
  {
    id: SettingsCategory.WORKSPACE_CONFIG,
    name: t('工作区'),
    icon: 'folder_open',
    description: t('工作区配置、分析深度与目录管理')
  },
  {
    id: SettingsCategory.BASIC_AI_ENGINE_CONFIG,
    name: t('检索式引擎配置'),
    icon: 'tune',
    description: t('视觉语义搜索、多模态索引维护与工作区策略总览')
  },
  // PRD-0044：模型管理（AI_MODEL）分类清退，与 AI引擎配置 合并为唯一「生成式引擎」tab
  {
    id: SettingsCategory.AI_ENGINE_CONFIG,
    name: t('生成式引擎'),
    icon: 'settings_suggest',
    description: t('生效引擎选择、云端配置与思考模式')
  },
  {
    id: SettingsCategory.CONTENT_EXTRACTION,
    name: t('内容萃取设置'),
    icon: 'boxes',
    description: t('文本与文档提取、OCR精度和音频截取')
  },
  {
    id: SettingsCategory.UNIT_RECOGNITION,
    name: t('最小单元识别'),
    icon: 'git_fork',
    description: t('目录最小单元判定与单元识别提示词')
  },
  {
    id: SettingsCategory.ADVANCED_AI_PROMPTS,
    name: t('生成式提示词'),
    icon: 'sparkles',
    description: t('质量评分与标签智能生成提示词')
  },
  {
    id: SettingsCategory.TTS,
    name: t('语音合成 (TTS)'),
    icon: 'record_voice_over',
    description: t('离线多发音人音色库、默认语速与收藏管理')
  },
  {
    id: SettingsCategory.ANALYSIS_IGNORE_RULES,
    name: t('全局排除文件规则'),
    icon: 'filter',
    description: t(
      '配置真实目录不显示的文件，以便不进入AI分析提高分析效率并支持批量查重清理保护这些排除的文件'
    )
  },
  {
    id: SettingsCategory.INTERFACE,
    name: t('风格和语言'),
    icon: 'palette',
    description: t('外观、语言和主题')
  },
  {
    id: SettingsCategory.FILE_DISPLAY,
    name: t('列表设置'),
    icon: 'view_list',
    description: t('文件列表显示项')
  }
]

/**
 * 设置管理状态store
 */
export const useSettingsStore = create<ISettingsState>()(
  subscribeWithSelector((set, get) => {
    return {
      isOpen: false,
      isSystemSettingsOpen: false,
      isWorkspaceSettingsOpen: false,
      currentCategory: SettingsCategory.INTERFACE,
      targetWorkspaceId: null,
      setTargetWorkspaceId: (targetWorkspaceId: number | null) => set({ targetWorkspaceId }),
      targetWorkspaceTab: null,
      setTargetWorkspaceTab: (targetWorkspaceTab: string | null) => set({ targetWorkspaceTab }),
      isLoading: false,
      error: null,
      config: {} as AppConfig,
      hasUnsavedChanges: false,
      originalConfig: null,
      ignoreRules: [],
      validationResult: null,

      // --- 系统设置弹窗独立操作 ---
      openSystemSettings: async (category = SettingsCategory.INTERFACE) => {
        // 1. 立即同步打开弹窗，确保 UI 零延迟响应用户点击
        set({
          isSystemSettingsOpen: true,
          isOpen: true,
          currentCategory: category,
          error: null
        })

        // 2. 暂停 AI Service 引擎配置重载（非阻塞 fire-and-forget，避免 IPC 阻塞 UI 弹窗）
        if (window.electronAPI?.aiService?.setConfigReloadSuspended) {
          window.electronAPI.aiService.setConfigReloadSuspended(true).catch(err => {
            console.warn('[settings-store] 暂停配置重载失败:', err)
          })
        }

        // 3. 配置加载与静默校验：若已有内存缓存，后台异步对比，消除无意义的二次全量重渲染
        try {
          if (window.electronAPI?.getConfig) {
            const currentConfig = get().config
            const hasExistingConfig = Boolean(
              currentConfig && Object.keys(currentConfig).length > 0
            )

            if (!hasExistingConfig) {
              const latestConfig = await window.electronAPI.getConfig()
              set({
                config: latestConfig,
                originalConfig: { ...latestConfig },
                hasUnsavedChanges: false
              })
            } else {
              // 后台静默校验：仅当关键内容不一致时才做增量更新，避免弹窗弹出瞬间遭遇 Long Task 掉帧
              void window.electronAPI
                .getConfig()
                .then(latestConfig => {
                  const current = get().config
                  if (latestConfig && JSON.stringify(latestConfig) !== JSON.stringify(current)) {
                    set({
                      config: latestConfig,
                      originalConfig: { ...latestConfig },
                      hasUnsavedChanges: false
                    })
                  }
                })
                .catch(err => {
                  console.warn('[settings-store] 后台静默校验配置失败:', err)
                })
            }
          }
        } catch (error) {
          console.error('加载系统配置失败:', error)
        }
      },

      closeSystemSettings: async () => {
        set({
          isSystemSettingsOpen: false,
          isOpen: get().isWorkspaceSettingsOpen,
          error: null,
          validationResult: null
        })

        if (
          !get().isWorkspaceSettingsOpen &&
          window.electronAPI?.aiService?.setConfigReloadSuspended
        ) {
          try {
            await window.electronAPI.aiService.setConfigReloadSuspended(false)
          } catch (error) {
            console.error('恢复配置重载失败:', error)
          }
        }
      },

      // --- 工作目录设置弹窗独立操作 ---
      openWorkspaceSettings: async (options?: { workspaceId?: number; targetTab?: string }) => {
        set({
          isWorkspaceSettingsOpen: true,
          isOpen: true,
          targetWorkspaceId: options?.workspaceId ?? null,
          targetWorkspaceTab: options?.targetTab ?? null,
          error: null
        })

        try {
          if (window.electronAPI?.aiService?.setConfigReloadSuspended) {
            await window.electronAPI.aiService.setConfigReloadSuspended(true)
          }
        } catch (error) {
          console.error('挂起配置重载失败:', error)
        }
      },

      closeWorkspaceSettings: async () => {
        set({
          isWorkspaceSettingsOpen: false,
          isOpen: get().isSystemSettingsOpen,
          targetWorkspaceId: null,
          targetWorkspaceTab: null,
          error: null
        })

        if (
          !get().isSystemSettingsOpen &&
          window.electronAPI?.aiService?.setConfigReloadSuspended
        ) {
          try {
            await window.electronAPI.aiService.setConfigReloadSuspended(false)
          } catch (error) {
            console.error('恢复配置重载失败:', error)
          }
        }
      },

      // 向后兼容路由：根据分类或 workspaceId 自动分流到独立弹窗
      openSettings: async (
        category = SettingsCategory.INTERFACE,
        options?: { workspaceId?: number; targetTab?: string }
      ) => {
        if (category === SettingsCategory.ADVANCED_AI_PROMPTS) {
          return get().openWorkspaceSettings({
            ...options,
            targetTab: options?.targetTab ?? 'advanced_ai_prompts'
          })
        }
        if (
          category === SettingsCategory.WORKSPACE_CONFIG ||
          category === SettingsCategory.BASIC_AI_ENGINE_CONFIG ||
          options?.workspaceId != null
        ) {
          return get().openWorkspaceSettings(options)
        }
        return get().openSystemSettings(category)
      },

      closeSettings: async () => {
        await Promise.all([get().closeSystemSettings(), get().closeWorkspaceSettings()])
      },

      setCurrentCategory: category => {
        if (category === SettingsCategory.ADVANCED_AI_PROMPTS) {
          void get().openWorkspaceSettings({ targetTab: 'advanced_ai_prompts' })
          return
        }
        let targetCategory =
          category === SettingsCategory.ANALYSIS ? SettingsCategory.CONTENT_EXTRACTION : category
        set({
          currentCategory: targetCategory,
          error: null
        })
      },

      updateConfig: (updates, options) => {
        const state = get()
        const newConfig = { ...state.config, ...updates }
        const hasChanges = state.originalConfig
          ? JSON.stringify(newConfig) !== JSON.stringify(state.originalConfig)
          : true

        set({
          config: newConfig,
          hasUnsavedChanges: hasChanges
        })

        const validation = state.validateSettings()
        set({ validationResult: validation })

        if (!options?.internal) {
          debouncedUpdate(newConfig)
        }
      },

      saveSettings: async () => {
        const state = get()
        try {
          set({ isLoading: true, error: null })
          if (window.electronAPI?.updateConfig) {
            await window.electronAPI.updateConfig(state.config)
            set({
              hasUnsavedChanges: false,
              originalConfig: { ...state.config }
            })
          }
        } catch (error) {
          set({ error: error instanceof Error ? error.message : t('保存设置失败') })
        } finally {
          set({ isLoading: false })
        }
      },

      cancelSettings: () => {
        const state = get()
        if (state.originalConfig) {
          set({
            config: { ...state.originalConfig },
            hasUnsavedChanges: false,
            error: null,
            validationResult: null
          })
        }
      },

      addIgnoreRule: rule => {
        const state = get()
        const newRule: IIgnoreRule = {
          ...rule,
          id: Date.now().toString(),
          isSystem: false
        }

        const newRules = [...state.ignoreRules, newRule]
        set({ ignoreRules: newRules })
        debouncedIgnoreRulesSave(newRules)
      },

      updateIgnoreRule: (id, updates) => {
        const state = get()
        const target = state.ignoreRules.find(r => r.id === id)
        if (target?.isSystem) return

        const newRules = state.ignoreRules.map(rule =>
          rule.id === id ? { ...rule, ...updates, isSystem: false } : rule
        )

        set({ ignoreRules: newRules })
        debouncedIgnoreRulesSave(newRules)
      },

      removeIgnoreRule: id => {
        const state = get()
        const rule = state.ignoreRules.find(r => r.id === id)
        if (rule?.isSystem) return

        const newRules = state.ignoreRules.filter(rule => rule.id !== id)
        set({ ignoreRules: newRules })
        debouncedIgnoreRulesSave(newRules)
      },

      loadIgnoreRules: async () => {
        try {
          set({ isLoading: true })
          if (window.electronAPI?.database?.getAnalysisIgnoreRules) {
            const rules =
              (await window.electronAPI.database.getAnalysisIgnoreRules()) as unknown as IIgnoreRule[]
            set({ ignoreRules: Array.isArray(rules) ? rules : [] })
            return
          }
          set({ ignoreRules: [] })
        } catch (error) {
          console.error('加载忽略规则失败:', error)
          set({ ignoreRules: [] })
        } finally {
          set({ isLoading: false })
        }
      },

      saveIgnoreRules: async () => {
        const state = get()
        if (window.electronAPI?.database?.saveAnalysisIgnoreRules) {
          await window.electronAPI.database.saveAnalysisIgnoreRules(state.ignoreRules as any)
        }
      },

      updateModelList: async () => {
        try {
          set({ isLoading: true })
          const state = get()
          state.updateConfig({ lastModelConfigUrlUpdate: new Date() })
        } finally {
          set({ isLoading: false })
        }
      },

      deleteWorkspaceDirectory: async workspaceId => {
        set({ isLoading: true })
        try {
          if (window.confirm(t('确认删除此工作目录？'))) {
            captureEvent('workspace_directory_deleted', { workspaceId })
          }
        } finally {
          set({ isLoading: false })
        }
      },

      resetWorkspaceDirectory: async workspaceId => {
        set({ isLoading: true })
        try {
          if (window.confirm(t('确认重置此工作目录？'))) {
            captureEvent('workspace_directory_reset', { workspaceId })
          }
        } finally {
          set({ isLoading: false })
        }
      },

      validateSettings: () => {
        const state = get()
        const errors: Array<{ field: string; message: string }> = []
        if (state.config.language && !SUPPORTED_LANGUAGES_KEY.includes(state.config.language)) {
          errors.push({ field: 'language', message: t('不支持的语言设置') })
        }
        return { isValid: errors.length === 0, errors, warnings: [] }
      },

      getConfigValue: key => {
        const state = get()
        const rendererField = configKeyToRendererFieldMap[key]

        // 优先从映射的渲染进程字段取值
        if (rendererField && (state.config as any)[rendererField] !== undefined) {
          return (state.config as any)[rendererField]
        }

        // 如果没有映射或字段不存在，尝试从原始 ConfigKey 取值
        return (state.config as any)[key]
      },

      updateConfigValue: async (key, value, options) => {
        const state = get()
        const rendererField = configKeyToRendererFieldMap[key]
        const updates: any = { [key]: value }
        if (rendererField) {
          updates[rendererField] = value
        }
        state.updateConfig(updates as Partial<AppConfig>, { internal: true })

        // 防御性同步：若 useConfigStore 已初始化，同步更新其本地内存快照，杜绝跨 Store 状态分叉
        try {
          const { useConfigStore } = require('./config-store')
          const configState = useConfigStore.getState()
          if (configState && configState.config) {
            useConfigStore.setState({
              config: {
                ...configState.config,
                ...updates
              }
            })
          }
        } catch {}

        if (typeof window.electronAPI?.updateConfigValue === 'function') {
          await window.electronAPI.updateConfigValue(key, value, options)
        }
      },

      setLoading: loading => set({ isLoading: loading }),
      setError: error => set({ error })
    }
  })
)

/**
 * 订阅配置对象（settings 面板「改完不回显」的通用解药）
 *
 * 背景与根因：设置面板普遍用 `getConfigValue(key)` 在 render 阶段读配置，而该函数引用
 * 在 store 创建后恒定不变 —— zustand 选择器 `s => s.getConfigValue` 的结果永远相等，
 * 因此 config 被 `updateConfig` / `updateConfigValue` 替换成新对象时，组件**不会重渲染**，
 * 界面停留在此次渲染时的旧快照上：开关拨了没反应、卡片选中态不切换，只有重开设置对话框
 * （组件卸载重挂）才回显。
 *
 * 因此：凡在 render 阶段调用 `getConfigValue()` 的组件，必须在组件顶层调用本 Hook 订阅
 * config，让配置对象替换时能够触发重渲染。
 */
export const useSettingsConfig = (): AppConfig => useSettingsStore(s => s.config)

/**
 * 读取单个 ConfigKey 并订阅其变化（新代码优先使用本 Hook，语义等价于
 * 「订阅 config + getConfigValue」，但天然带重渲染能力）
 */
export const useConfigValue = <T = unknown>(key: ConfigKey): T | undefined => {
  const config = useSettingsStore(s => s.config)
  const rendererField = configKeyToRendererFieldMap[key]

  // 与 getConfigValue 保持同一取值优先级：先映射的渲染进程字段，再原始 ConfigKey
  if (rendererField && (config as any)?.[rendererField] !== undefined) {
    return (config as any)[rendererField] as T
  }
  return (config as any)?.[key] as T | undefined
}

if (typeof window !== 'undefined' && window.electronAPI) {
  window.electronAPI
    .getConfig()
    .then(config => useSettingsStore.getState().updateConfig(config, { internal: true }))
  // 移除这里的冗余监听器，已经在 config-sync.ts 中统一处理
  useSettingsStore.getState().loadIgnoreRules()
}
