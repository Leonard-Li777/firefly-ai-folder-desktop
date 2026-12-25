import React, { Suspense, useState, memo } from 'react'
import { AlertCircle, X } from 'lucide-react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '../ui/alert-dialog'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'
import { Button } from '../ui/button'
import { useSettingsStore, systemSettingsCategories } from '../../stores/settings-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { SettingsCategory, type PluginSettingsContribution } from '@firefly/types'
import { logger, LogCategory } from '@firefly/shared'
import { t } from '@app/languages'
import { cn } from '../../lib/utils'
import { SETTINGS_COMPONENT_MAP } from './settings-component-map'

export interface DynamicPluginSettingsTab {
  readonly id: string
  readonly pluginId: string
  readonly componentId: string
  readonly tabTitle: string
  readonly priority: number
  readonly fields?: PluginSettingsContribution['fields']
}

/**
 * 动态派生全局插件设置 Tab（Ticket 07）：
 * - 仅合并已激活插件 contributes.settings 中 scope 为 'global' | 'both' 的项；
 * - 严格查静态白名单 SETTINGS_COMPONENT_MAP，未命中则安全跳过并记录 warn（严禁动态加载外部组件）。
 */
export function resolveDynamicPluginSettingsTabs(
  modules: ReadonlyArray<{
    id: string
    install_state?: string
    contributes?: {
      settings?: PluginSettingsContribution | ReadonlyArray<PluginSettingsContribution>
    }
  }>
): DynamicPluginSettingsTab[] {
  const result: DynamicPluginSettingsTab[] = []
  for (const mod of modules || []) {
    if (mod.install_state !== 'active') continue
    const rawSettings = mod.contributes?.settings
    if (!rawSettings) continue
    const list = Array.isArray(rawSettings) ? rawSettings : [rawSettings]
    for (const item of list) {
      if (item.scope !== 'global' && item.scope !== 'both') continue
      if (item.componentId === 'tts') continue // 内置 TTS Tab 已由互斥容器托管
      if (!Object.prototype.hasOwnProperty.call(SETTINGS_COMPONENT_MAP, item.componentId)) {
        logger.warn(
          LogCategory.RENDERER,
          `[SystemSettingsDialog] 跳过未命中静态白名单 SETTINGS_COMPONENT_MAP 的插件设置组件: plugin=${mod.id}, componentId=${item.componentId}`
        )
        continue
      }
      result.push({
        id: `plugin:${mod.id}:${item.componentId}`,
        pluginId: mod.id,
        componentId: item.componentId,
        tabTitle: item.tabTitle,
        priority: item.priority ?? 100,
        fields: item.fields
      })
    }
  }
  return result.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
}

import { isGlobalSettingAllowedInEdition } from '@shared/edition-capabilities'
import { getEditionPolicy } from '@shared/edition'

const SYSTEM_CATEGORY_COMPONENTS: Array<{
  category: SettingsCategory
  Component: React.ComponentType<{ isActive?: boolean }>
}> = [
  { category: SettingsCategory.INTERFACE, Component: SETTINGS_COMPONENT_MAP.interface },
  {
    category: SettingsCategory.AI_ENGINE_CONFIG,
    Component: SETTINGS_COMPONENT_MAP.ai_engine_config
  },
  { category: SettingsCategory.TTS, Component: SETTINGS_COMPONENT_MAP.tts },
  {
    category: SettingsCategory.ANALYSIS_IGNORE_RULES,
    Component: SETTINGS_COMPONENT_MAP.analysis_ignore_rules
  },
  {
    category: SettingsCategory.UNIT_RECOGNITION,
    Component: SETTINGS_COMPONENT_MAP.unit_recognition
  },
  {
    category: SettingsCategory.EXTERNAL_API,
    Component: SETTINGS_COMPONENT_MAP.external_api
  },
  {
    category: SettingsCategory.STORAGE_ENERGY,
    Component: SETTINGS_COMPONENT_MAP.storage_energy
  }
].filter(item => isGlobalSettingAllowedInEdition(String(item.category)))

const ICON_MAP: Record<string, string> = {
  palette: '🎨',
  settings_suggest: '✨',
  record_voice_over: '🎙️',
  filter: '🛡️',
  git_fork: '🔀',
  share: '🔌',
  hard_drive: '💾'
}

const SystemSettingsTabSkeleton: React.FC = () => (
  <div className="p-6 space-y-4 animate-pulse" aria-busy="true">
    <div className="h-5 w-36 rounded bg-muted/70" />
    <div className="h-24 w-full rounded-xl bg-muted/50" />
    <div className="h-24 w-full rounded-xl bg-muted/40" />
  </div>
)

/**
 * 系统设置独立对话框 (SystemSettingsDialog)
 * 严格限定为界面/显示、开启高级AI引擎、离线TTS、系统忽略规则 4 项
 */
export const SystemSettingsDialog: React.FC = () => {
  const isOpen = useSettingsStore(s => s.isSystemSettingsOpen)
  const currentCategory = useSettingsStore(s => s.currentCategory)
  const setCurrentCategory = useSettingsStore(s => s.setCurrentCategory)
  const closeSettings = useSettingsStore(s => s.closeSystemSettings)
  const error = useSettingsStore(s => s.error)
  const setError = useSettingsStore(s => s.setError)
  const validationResult = useSettingsStore(s => s.validationResult)

  const [showLanguageChangeDialog, setShowLanguageChangeDialog] = useState(false)
  const [visitedCategories, setVisitedCategories] = useState<Set<SettingsCategory>>(
    () => new Set([currentCategory || SettingsCategory.INTERFACE])
  )

  // 记录访问过的分类以 Keep-Alive 保活
  React.useEffect(() => {
    if (currentCategory) {
      setVisitedCategories(prev => {
        if (prev.has(currentCategory)) return prev
        const next = new Set(prev)
        next.add(currentCategory)
        return next
      })
    }
  }, [currentCategory])

  const modules = usePluginCenterStore(s => s.modules)

  // 动态根据已安装且激活的插件挂载或隐藏对应 Tab (Spec §5.2)
  const validCategories = React.useMemo(() => {
    const all = systemSettingsCategories()
    const activeModules = (modules || []).filter(m => m.install_state === 'active')
    const activeTtsModule = activeModules.find(
      m =>
        m.capability_slot === 'voice_tts' ||
        m.id === 'tts_moss_onnx' ||
        m.id === 'tts_m5_onnx' ||
        m.contributes?.settings?.componentId === 'tts'
    )

    return all
      .filter(category => {
        if (!isGlobalSettingAllowedInEdition(String(category.id))) {
          return false
        }
        // 基础界面、生成式引擎、全系统忽略规则与对外接口为内置常驻项
        if (
          category.id === SettingsCategory.INTERFACE ||
          category.id === SettingsCategory.AI_ENGINE_CONFIG ||
          category.id === SettingsCategory.ANALYSIS_IGNORE_RULES ||
          category.id === SettingsCategory.UNIT_RECOGNITION ||
          category.id === SettingsCategory.EXTERNAL_API
        ) {
          return true
        }
        // 语音合成 (TTS)：仅在对应插件已激活时呈现，未安装或未激活一律安全隐藏
        if (category.id === SettingsCategory.TTS) {
          return Boolean(activeTtsModule)
        }
        return true
      })
      .map(category => {
        // 动态互斥呈现：依据当前激活的 TTS 插件定制 Tab 标题与说明
        if (category.id === SettingsCategory.TTS && activeTtsModule) {
          const isM5 = activeTtsModule.id === 'tts_m5_onnx'
          return {
            ...category,
            name: isM5 ? t('极速语音合成与朗读') : t('个性化声音克隆与朗读'),
            description: isM5
              ? t('51款预置音色、默认语速与发音人收藏管理')
              : t('离线多发音人音色库、音色克隆与收藏管理')
          }
        }
        return category
      })
  }, [modules])

  // 提前返回必须置于所有 Hook 之后：弹窗由「关」切到「开」时若在此之前返回，
  // 会少调用 usePluginCenterStore / useMemo，导致两次渲染的 Hook 数量不一致，
  // 触发 React "Rendered more hooks than during the previous render." 崩溃。
  if (!isOpen) return null

  // 兜底校验：如果当前分类不在可用项中，重置为第一个有效分类
  const activeCategory = validCategories.some(c => c.id === currentCategory)
    ? currentCategory
    : (validCategories[0]?.id as SettingsCategory) || SettingsCategory.INTERFACE

  return (
    <Dialog open={isOpen} onOpenChange={open => !open && closeSettings()}>
      <DialogContent
        data-testid="system-settings-dialog"
        className="max-w-5xl w-[88vw] h-[82vh] flex flex-col gap-0 p-0 bg-card text-foreground border-4 border-border rounded-2xl surface-elev-3 transform-gpu [contain:content]"
      >
        <DialogHeader className="px-6 py-4 border-b flex-shrink-0 flex flex-row items-center justify-between">
          <div>
            <DialogTitle
              data-testid="settings-title"
              data-i18n-key="系统全局设置" // i18n-disable-line
              className="text-xl font-bold flex items-center gap-2"
            >
              <span>⚙️</span>
              <span>{t('系统全局设置')}</span>
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground mt-0.5">
              {!getEditionPolicy().hasCapability('basic_ai_engine_settings')
                ? t('界面风格、全局排除规则、最小单元识别与存储节能')
                : t('通用环境、界面风格、高级 AI 引擎与全局忽略规则')}
            </DialogDescription>
          </div>
        </DialogHeader>

        <div className="flex flex-1 overflow-hidden">
          {/* 左侧系统设置导航 */}
          <div className="min-w-56 w-[max(14rem,calc(14*var(--i18n-mid-ch)))] border-r flex flex-col flex-shrink-0 bg-muted/40">
            <nav className="p-3 space-y-1.5 overflow-y-auto">
              {validCategories.map(category => {
                const isActive = activeCategory === category.id
                return (
                  <Button
                    key={category.id}
                    data-testid={`settings-nav-${category.id}`}
                    variant={isActive ? 'default' : 'ghost'}
                    className={cn(
                      'w-full justify-start text-left h-auto p-2.5 whitespace-break-spaces transition-all duration-200',
                      isActive && 'bg-primary text-primary-foreground shadow-sm scale-[1.01]',
                      !isActive && 'hover:bg-muted/60 text-muted-foreground hover:text-foreground'
                    )}
                    onClick={() => setCurrentCategory(category.id as SettingsCategory)}
                  >
                    <div className="flex items-start gap-2.5">
                      <span className="text-base shrink-0 mt-0.5">
                        {ICON_MAP[category.icon] || '⚙️'}
                      </span>
                      <div className="flex-1 min-w-0">
                        <div
                          className="font-semibold text-xs leading-snug i18n-wrap-text"
                          data-i18n-key={category.id}
                        >
                          {category.name}
                        </div>
                        <div
                          className={cn(
                            'text-[11px] mt-0.5 line-clamp-2 opacity-80 i18n-wrap-text',
                            isActive ? 'text-primary-foreground' : 'text-muted-foreground'
                          )}
                        >
                          {category.description}
                        </div>
                      </div>
                    </div>
                  </Button>
                )
              })}
            </nav>
          </div>

          {/* 右侧内容区 */}
          <div className="flex-1 flex flex-col overflow-hidden bg-background">
            {error && (
              <div className="mx-6 mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-md flex items-center justify-between gap-2 text-destructive">
                <div className="flex items-center gap-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="text-sm">{error}</span>
                </div>
                <button
                  onClick={() => setError(null)}
                  className="hover:bg-destructive/20 p-1 rounded-full transition-colors"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {validationResult && !validationResult.isValid && (
              <div className="mx-6 mt-4 p-3 bg-destructive/10 border border-destructive/20 rounded-md">
                <div className="flex items-center gap-2 text-destructive mb-2">
                  <AlertCircle className="h-4 w-4 shrink-0" />
                  <span className="text-sm font-medium">{t('设置验证失败')}</span>
                </div>
                <ul className="text-sm text-destructive/80 space-y-1">
                  {validationResult.errors.map((err, index) => (
                    <li key={index}>• {err.message}</li>
                  ))}
                </ul>
              </div>
            )}

            {/* 设置内容挂载区 */}
            <div className="flex-1 relative overflow-hidden [contain:paint]">
              {SYSTEM_CATEGORY_COMPONENTS.map(({ category, Component }) => {
                const isVisited = visitedCategories.has(category)
                if (!isVisited) return null
                const isActive = activeCategory === category
                return (
                  <div
                    key={category}
                    className={`h-full w-full overflow-y-auto ${isActive ? 'block' : 'hidden'}`}
                  >
                    <Suspense fallback={<SystemSettingsTabSkeleton />}>
                      <Component isActive={isActive} />
                    </Suspense>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
