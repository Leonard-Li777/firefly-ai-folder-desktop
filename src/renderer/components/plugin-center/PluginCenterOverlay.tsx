import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react'
import {
  Search,
  Sliders,
  ChevronLeft,
  Puzzle,
  Sparkles,
  Code,
  X,
  AlertTriangle,
  RefreshCw,
  Download,
  Share2
} from 'lucide-react'
import { Input } from '../ui/input'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import { Switch } from '../ui/switch'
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
import { cn } from '../../lib/utils'
import i18nScope from '@app/languages'
import { useVoerkaI18n } from '@voerkai18n/react'
import {
  usePluginCenterStore,
  formatPluginErrorMessage,
  type PluginModuleItem
} from '../../stores/plugin-center-store'
import { useAuthGateRuntime } from '../../lib/region-startup-gate'
import { resolveLocalizedPluginDisplay } from '../../stores/plugin-center-store.support'
import { normalizeCapabilitySlot } from '@firefly/shared'
import { useSettingsStore } from '../../stores/settings-store'
import { SettingsCategory } from '@firefly/types'
import { PluginListItem } from './PluginListItem'
import { shouldRenderOfflineExportButton } from './plugin-center-helpers'
import { AIEngineConfigSettings } from '../settings/ai-engine-config-settings'
import { TTSSettings } from '../settings/tts-settings'
import { M5TTSSettings } from '../settings/m5-tts-settings'
import { toast } from '../common/Toast'
import { useAvEnhanceSetup } from '../../hooks/useAvEnhanceSetup'

function resolveAvEnhanceSetupId(moduleId: string): 'av_embed' | 'av_video' | null {
  if (moduleId === 'wemm-stage2-omni-0.9b') return 'av_embed'
  if (moduleId === 'wemm-stage3-video-2b') return 'av_video'
  return null
}

const AV_ENHANCE_ACTIVE_SETUP_PHASES = new Set([
  'waking_engine',
  'preflight',
  'downloading_runtime',
  'downloading_model',
  'committing'
])

export interface PluginCenterOverlayProps {
  className?: string
}

export interface SlotDefinition {
  key: string
  name: string
  policy: 'exclusive_required' | 'exclusive_optional' | 'multi_active'
  icon: string
  badgeText: string
  description: string
  order: number
}

function getSlotDefinition(
  slotKey: string,
  sampleMod: any,
  t: (s: string) => string
): SlotDefinition {
  switch (slotKey) {
    case 'base_embedding':
      return {
        key: 'base_embedding',
        name: t('基础语义检索引擎'),
        policy: 'exclusive_required',
        icon: '🔒',
        badgeText: t('必选单例 · 二选一互斥'),
        description: t(
          '整个软件的核心搜索大脑（二选一）。换引擎会自动重新建立全部文件的搜索索引。'
        ),
        order: 10
      }
    case 'ai_engine_cpu':
      return {
        key: 'ai_engine_cpu',
        name: t('轻量CPU引擎'),
        policy: 'exclusive_optional',
        icon: '⚡',
        badgeText: t('轻量极速 · 纯CPU运行'),
        description: t('办公轻薄本标配，内存仅占约400MB，0门槛秒级响应，完全离线私密。'),
        order: 15
      }
    case 'voice_asr':
    case 'asr':
      return {
        key: 'voice_asr',
        name: t('语音识别与字幕提取'),
        policy: 'exclusive_optional',
        icon: '🎙️',
        badgeText: t('选配单选 · 互斥生效'),
        description: t('听懂音视频里的说话内容并转成文字字幕，可直接按对白搜索文件。'),
        order: 20
      }
    case 'voice_tts':
    case 'tts':
      return {
        key: 'voice_tts',
        name: t('离线语音合成与朗读'),
        policy: 'exclusive_optional',
        icon: '🔊',
        badgeText: t('选配单选 · 互斥生效'),
        description: t('用好听的真人声音把文档读给你听，支持戴耳机离线听书看材料。'),
        order: 30
      }
    case 'perception_nsfw':
      return {
        key: 'perception_nsfw',
        name: t('内容感知与合规分级识别'),
        policy: 'exclusive_optional',
        icon: '🛡️',
        badgeText: t('选配感知 · 原生插槽'),
        description: t('自动识别私密照片和敏感内容并打标，防止当众投屏或查看时尴尬。'),
        order: 40
      }
    case 'av_enhance':
    case 'av_embed':
    case 'av_video':
      return {
        key: 'av_enhance',
        name: t('影音深度增强'),
        policy: 'exclusive_optional',
        icon: '🎬',
        badgeText: t('选配扩展 · 专注模式'),
        description: t(
          '深度理解视频画面、声音与剧情重点，按需独立拉起并在工作区「影音深度增强」中一键管理。'
        ),
        order: 48
      }
    case 'parser':
      return {
        key: 'parser',
        name: t('专用格式解析切槽'),
        policy: 'multi_active',
        icon: '📐',
        badgeText: t('多选并发 · 自由扩展'),
        description: t('不用解压就能透视压缩包等特殊文件内容，直接搜索内部资料。'),
        order: 50
      }
    case 'perception_face':
      return {
        key: 'perception_face',
        name: t('人像与画面场景识别'),
        policy: 'exclusive_optional',
        icon: '🙂',
        badgeText: t('选配单选 · 互斥生效'),
        description: t('智能识别照片里的人物画面特征，方便按人物回忆查找相册。'),
        order: 45
      }
    case 'advanced_ai_engine':
      return {
        key: 'advanced_ai_engine',
        name: t('高级视觉生成引擎'),
        policy: 'exclusive_optional',
        icon: '🎨',
        badgeText: t('选配单选 · 独显推荐'),
        description: t('在电脑本地画图与修复图片的高性能扩展引擎（需独立显卡）。'),
        order: 55
      }
    default:
      return {
        key: 'general',
        name: t('智能工具与扩展技能'),
        policy: sampleMod?.slot_policy || 'multi_active',
        icon: '🧩',
        badgeText: t('多选并发 · 独立运行'),
        description: t('丰富的智能扩展小工具，可自由开启多款，辅助日常整理与分析。'),
        order: 60
      }
  }
}

/**
 * 插件中心主内容区域全局覆盖层 (Plugin Center Overlay)
 *
 * 遵循能力插槽分组、零阻断原子单选切换与极简导出生命周期模型：
 * 1. 结构形态：主内容视口全屏覆盖层；
 * 2. 导出收敛：彻底移除行内及顶部单插件导出，唯一保留开发模式下的全量离线总包导出；
 * 3. 导入常驻：顶部【导入离线包】全场景常驻开放；
 * 4. 零阻断切换：彻底清理二次确认弹窗，互斥单选原子无缝接替；
 * 5. 卸载确认：友好展示即将释放的模型磁盘体积。
 */
export const PluginCenterOverlay: React.FC<PluginCenterOverlayProps> = ({ className }) => {
  const { t } = useVoerkaI18n(i18nScope)
  const overlayContainerRef = useRef<HTMLDivElement>(null)

  const isOverlayOpen = usePluginCenterStore(s => s.isOverlayOpen)
  const closeOverlay = usePluginCenterStore(s => s.closeOverlay)
  const focusSlot = usePluginCenterStore(s => s.focusSlot)
  const clearFocusSlot = usePluginCenterStore(s => s.clearFocusSlot)
  const [highlightedSlot, setHighlightedSlot] = useState<string | null>(null)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const configuringModuleId = usePluginCenterStore(s => s.configuringModuleId)
  const setConfiguringModuleId = usePluginCenterStore(s => s.setConfiguringModuleId)
  const searchKeyword = usePluginCenterStore(s => s.searchKeyword)
  const setSearchKeyword = usePluginCenterStore(s => s.setSearchKeyword)
  const selectedCategory = usePluginCenterStore(s => s.selectedCategory)
  const setSelectedCategory = usePluginCenterStore(s => s.setSelectedCategory)
  const modules = usePluginCenterStore(s => s.modules)
  const loadModules = usePluginCenterStore(s => s.loadModules)
  const subscribeProgress = usePluginCenterStore(s => s.subscribeProgress)
  const installPlugin = usePluginCenterStore(s => s.installPlugin)
  const uninstallPlugin = usePluginCenterStore(s => s.uninstallPlugin)
  const { isGuestPreviewAllowed, openOptionalAuth } = useAuthGateRuntime()
  const togglePluginActive = usePluginCenterStore(s => s.togglePluginActive)
  const updateUserConfig = usePluginCenterStore(s => s.updateUserConfig)
  const hasPendingTombstones = usePluginCenterStore(s => s.hasPendingTombstones)
  const checkPendingTombstones = usePluginCenterStore(s => s.checkPendingTombstones)
  const restartApp = usePluginCenterStore(s => s.restartApp)
  const restartPlugin = usePluginCenterStore(s => s.restartPlugin)
  const exportOfflineBundle = usePluginCenterStore(s => s.exportOfflineBundle)
  const importOfflinePackage = usePluginCenterStore(s => s.importOfflinePackage)
  const isDeveloperMode = usePluginCenterStore(s => s.isDeveloperMode)
  const setDeveloperMode = usePluginCenterStore(s => s.setDeveloperMode)
  const environmentVisibility = usePluginCenterStore(s => s.environmentVisibility)
  const loadEnvironmentVisibility = usePluginCenterStore(s => s.loadEnvironmentVisibility)
  const subscribeEnvironmentVisibility = usePluginCenterStore(s => s.subscribeEnvironmentVisibility)
  const isExportingBundle = usePluginCenterStore(s => s.isExportingBundle)
  const isImportingBundle = usePluginCenterStore(s => s.isImportingBundle)
  const isTogglingSlot = usePluginCenterStore(s => s.isTogglingSlot)
  const scope = usePluginCenterStore(s => s.scope)
  const setScope = usePluginCenterStore(s => s.setScope)
  const pickAndImportLocalPlugin = usePluginCenterStore(s => s.pickAndImportLocalPlugin)
  const dirPhase = usePluginCenterStore(s => s.dirPhase)
  const loadDirInfo = usePluginCenterStore(s => s.loadDirInfo)
  const avEnhanceSetup = useAvEnhanceSetup(isOverlayOpen)

  // 将主进程 AvEnhanceSetupService 的实时安装进度/终态叠加到对应影音深度增强卡片
  const displayModules = useMemo(() => {
    return modules.map(m => {
      const setupId = resolveAvEnhanceSetupId(m.id)
      if (!setupId) return m
      const live = avEnhanceSetup.states[setupId]
      if (!live) return m
      if (AV_ENHANCE_ACTIVE_SETUP_PHASES.has(live.phase)) {
        return {
          ...m,
          install_state: 'downloading' as const,
          error_message: null,
          download_progress: {
            percentage: Math.max(0, Math.min(100, Math.round(live.progress ?? 0))),
            speed_bytes_per_sec: Math.max(0, Math.round(live.speedBytesPerSec ?? 0)),
            is_resumed: false
          }
        }
      }
      if (live.hasPendingDelete) {
        return {
          ...m,
          install_state: 'not_installed' as const,
          can_install: false,
          error_message: t('旧版文件清理等待重启应用，重启后可重新安装'),
          download_progress: undefined
        }
      }
      if (live.phase === 'completed' || live.installState === 'active') {
        return {
          ...m,
          install_state:
            m.install_state === 'installed_inactive'
              ? ('installed_inactive' as const)
              : ('active' as const),
          error_message: null,
          download_progress: undefined
        }
      }
      if (live.phase === 'error' || live.installState === 'error') {
        return {
          ...m,
          install_state: 'error' as const,
          error_message: avEnhanceSetup.resolveErrorHint(live.errorCode),
          download_progress: undefined
        }
      }
      return {
        ...m,
        install_state: live.installState ?? m.install_state,
        download_progress: undefined
      }
    })
  }, [modules, avEnhanceSetup.states, avEnhanceSetup.resolveErrorHint, t])

  // 订阅后端实时下载进度与环境可见性变更，支持双挂载安全清理
  useEffect(() => {
    const unsubProgress = subscribeProgress()
    const unsubVisibility = subscribeEnvironmentVisibility()
    return () => {
      unsubProgress()
      unsubVisibility()
    }
  }, [subscribeProgress, subscribeEnvironmentVisibility])

  // 当通过外部接口设置页指定 focusSlot 打开插件中心时，等待目标槽位挂载后平滑滚动并脉冲高亮 2 秒
  useEffect(() => {
    if (!isOverlayOpen || !focusSlot) return
    const container = overlayContainerRef.current
    if (!container) return
    const target = container.querySelector<HTMLElement>(`[data-testid="slot-group-${focusSlot}"]`)
    if (!target) return

    const slotToHighlight = focusSlot
    target.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    setHighlightedSlot(slotToHighlight)
    clearFocusSlot()

    if (highlightTimerRef.current) {
      clearTimeout(highlightTimerRef.current)
    }
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null
      setHighlightedSlot(prev => (prev === slotToHighlight ? null : prev))
    }, 2000)
  }, [isOverlayOpen, focusSlot, modules.length, clearFocusSlot])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) {
        clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (isOverlayOpen) {
      void loadEnvironmentVisibility()
      void loadModules()
      void checkPendingTombstones()
      void loadDirInfo()
    }
  }, [isOverlayOpen, loadEnvironmentVisibility, loadModules, checkPendingTombstones, loadDirInfo])

  // 环境通道与离线可见性派生决策 (未就绪时默认 Fail-Closed，严禁越权暴露开发态入口)
  const vis = environmentVisibility?.visibility
  const allowDeveloperMode = vis ? vis.allowDeveloperMode : false
  const allowOfflineExport = vis ? vis.allowOfflineExport : false
  const allowLocalPluginImport = vis ? vis.allowLocalPluginImport : false

  // Esc 键盘多级退出监听
  useEffect(() => {
    if (!isOverlayOpen) return

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (configuringModuleId) {
          setConfiguringModuleId(null)
        } else {
          closeOverlay()
        }
      }
    }

    window.addEventListener('keydown', handleKeyDown, true)
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true)
    }
  }, [isOverlayOpen, configuringModuleId, setConfiguringModuleId, closeOverlay])

  // 自定义配置草稿 (用于 config_schema / user_config 插槽)
  const [userConfigDraft, setUserConfigDraft] = useState<string>('')
  const [configError, setConfigError] = useState<string | null>(null)

  // 待二次确认切换的基础语义检索引擎
  const [pendingSwitchEngineModule, setPendingSwitchEngineModule] =
    useState<PluginModuleItem | null>(null)

  // 当前正在配置的插件实例
  const configuringModule = useMemo(() => {
    if (!configuringModuleId) return null
    return modules.find(m => m.id === configuringModuleId) || null
  }, [configuringModuleId, modules])

  // 仅在打开或切换配置模块 ID 时同步重置草稿与历史错误，保存失败回滚时保留用户编辑内容与报错
  useEffect(() => {
    if (!configuringModuleId) {
      setUserConfigDraft('')
      setConfigError(null)
      return
    }
    const target = usePluginCenterStore.getState().modules.find(m => m.id === configuringModuleId)
    setUserConfigDraft(target?.user_config ?? '')
    setConfigError(null)
  }, [configuringModuleId])

  // 分类过滤器
  const categories = useMemo(
    () => [
      { id: 'all', label: t('全部插件') },
      { id: 'ai-engine', label: t('AI 引擎') },
      { id: 'perception', label: t('感知分析') },
      { id: 'media', label: t('多媒体') },
      { id: 'media_enhance', label: t('图片视频AI精修') },
      { id: 'parser', label: t('格式解析') }
    ],
    [t]
  )

  // 过滤后的插件列表（兼顾源码原名、多语言展示名与插件 ID）
  const filteredModules = useMemo(() => {
    return displayModules.filter(m => {
      // 范围筛选：若为已安装视图，排除未安装模块
      if (scope === 'installed' && m.install_state === 'not_installed') {
        return false
      }
      // 开发者模式保护：非开发者模式下过滤 draft 草稿模块
      if (!isDeveloperMode && m.availability === 'draft') {
        return false
      }
      // 分类筛选
      if (selectedCategory !== 'all' && m.category !== selectedCategory) {
        return false
      }
      // 关键字搜索
      if (searchKeyword.trim()) {
        const kw = searchKeyword.trim().toLowerCase()
        const localized = resolveLocalizedPluginDisplay(m)
        const nameMatch = m.name.toLowerCase().includes(kw)
        const translatedNameMatch = localized.name.toLowerCase().includes(kw)
        const descMatch = m.description.toLowerCase().includes(kw)
        const translatedDescMatch = localized.description.toLowerCase().includes(kw)
        const idMatch = m.id.toLowerCase().includes(kw)
        if (!nameMatch && !translatedNameMatch && !descMatch && !translatedDescMatch && !idMatch) {
          return false
        }
      }
      return true
    })
  }, [displayModules, scope, isDeveloperMode, selectedCategory, searchKeyword, t])

  // 槽位聚类分组 (Slot Grouping)
  const slotGroups = useMemo(() => {
    const slotMap = new Map<
      string,
      { definition: SlotDefinition; modules: typeof filteredModules }
    >()

    filteredModules.forEach(mod => {
      const normalizedSlot = normalizeCapabilitySlot(mod.capability_slot)
      const slotKey =
        normalizedSlot === 'tool'
          ? 'general'
          : normalizedSlot === 'av_embed' || normalizedSlot === 'av_video'
            ? 'av_enhance'
            : normalizedSlot

      if (!slotMap.has(slotKey)) {
        const def = getSlotDefinition(slotKey, mod, t)
        slotMap.set(slotKey, { definition: def, modules: [] })
      }
      slotMap.get(slotKey)!.modules.push(mod)
    })

    return Array.from(slotMap.values()).sort((a, b) => a.definition.order - b.definition.order)
  }, [filteredModules, t])

  // 执行插件状态切换的底层调用
  const executeTogglePluginActive = useCallback(
    async (target: PluginModuleItem, active: boolean, hadSiblingActive: boolean) => {
      try {
        await togglePluginActive(target.id, active)
        const localizedName = resolveLocalizedPluginDisplay(target).name
        if (active) {
          toast.success(
            hadSiblingActive
              ? t('已切换为 {name}，原同分类插件已自动停用', { name: localizedName })
              : t('已启用 {name}', { name: localizedName })
          )
        } else {
          toast.success(
            t('已停用 {name}', {
              name: localizedName
            })
          )
        }
      } catch (err: unknown) {
        toast.error(formatPluginErrorMessage(err))
      }
    },
    [togglePluginActive, t]
  )

  // 切换插件激活状态：基础语义检索引擎需要二次确认，其余插槽零阻断原子接替与必选底座强防护
  const handleTogglePluginActive = useCallback(
    async (id: string, active: boolean) => {
      const target = modules.find(m => m.id === id)
      if (!target) return

      // 若尝试关闭处于 exclusive_required 策略下的激活项，阻断并弹出告警
      if (target.slot_policy === 'exclusive_required' && !active) {
        toast.warning(t('基础 AI 引擎为系统核心底座，必须保持激活，请直接切换另一款引擎'))
        return
      }

      const targetSlot = normalizeCapabilitySlot(target.capability_slot)
      const hadSiblingActive =
        active &&
        (target.slot_policy === 'exclusive_required' ||
          target.slot_policy === 'exclusive_optional') &&
        modules.some(
          m =>
            normalizeCapabilitySlot(m.capability_slot) === targetSlot &&
            m.id !== id &&
            m.install_state === 'active'
        )

      // 基础语义检索引擎切换二次确认：切换引擎需要重建文件索引，花费较多时间，是否切换？
      if (
        active &&
        (targetSlot === 'base_embedding' || target.slot_policy === 'exclusive_required') &&
        hadSiblingActive
      ) {
        setPendingSwitchEngineModule(target)
        return
      }

      await executeTogglePluginActive(target, active, hadSiblingActive)
    },
    [modules, executeTogglePluginActive, t]
  )

  // 确认切换基础语义检索引擎
  const handleConfirmSwitchEngine = useCallback(async () => {
    if (!pendingSwitchEngineModule) return
    const target = pendingSwitchEngineModule
    setPendingSwitchEngineModule(null)
    await executeTogglePluginActive(target, true, true)
  }, [pendingSwitchEngineModule, executeTogglePluginActive])

  const handleInstallPlugin = useCallback(
    async (id: string) => {
      if (isGuestPreviewAllowed) {
        openOptionalAuth({ kind: 'login' })
        return
      }
      const avSetupId = resolveAvEnhanceSetupId(id)
      if (avSetupId) {
        const res = await avEnhanceSetup.install(avSetupId)
        await loadModules().catch(() => undefined)
        if (!res.ok) {
          toast.error(avEnhanceSetup.resolveErrorHint(res.errorCode))
        } else {
          toast.success(t('影音深度增强组件已安装就绪'))
        }
        return
      }
      await installPlugin(id)
    },
    [installPlugin, isGuestPreviewAllowed, openOptionalAuth, avEnhanceSetup, loadModules, t]
  )

  const handleUninstallPlugin = useCallback(
    async (id: string) => {
      if (isGuestPreviewAllowed) {
        openOptionalAuth({ kind: 'login' })
        return
      }
      const avSetupId = resolveAvEnhanceSetupId(id)
      if (avSetupId) {
        const res = await avEnhanceSetup.uninstall(avSetupId)
        await loadModules().catch(() => undefined)
        if (!res.ok) {
          toast.error(avEnhanceSetup.resolveErrorHint(res.errorCode))
        } else if (res.state?.hasPendingDelete) {
          toast.info(t('已清理主要文件，剩余占用文件将在重启应用后自动释放'))
        } else {
          toast.success(t('插件卸载成功'))
        }
        return
      }
      try {
        await uninstallPlugin(id)
        toast.success(t('插件卸载成功'))
      } catch (err: any) {
        toast.error(formatPluginErrorMessage(err))
      }
    },
    [isGuestPreviewAllowed, openOptionalAuth, uninstallPlugin, avEnhanceSetup, loadModules, t]
  )

  // 卡片配置一键直达系统设置对应 Tab
  const handleOpenConfig = (id: string) => {
    const mod = modules.find(m => m.id === id)
    closeOverlay()

    const contrib = mod?.contributes?.settings
    if (contrib) {
      if (contrib.scope === 'workspace') {
        useSettingsStore.getState().openWorkspaceSettings({ targetTab: contrib.componentId })
        return
      } else if (contrib.scope === 'global') {
        const catMap: Record<string, SettingsCategory> = {
          tts: SettingsCategory.TTS,
          ai_engine_config: SettingsCategory.AI_ENGINE_CONFIG,
          interface: SettingsCategory.INTERFACE,
          analysis_ignore_rules: SettingsCategory.ANALYSIS_IGNORE_RULES
        }
        const targetCategory = catMap[contrib.componentId] || SettingsCategory.INTERFACE
        useSettingsStore.getState().openSystemSettings(targetCategory)
        return
      }
    }

    // 默认兜底映射
    if (mod?.capability_slot === 'voice_tts' || id === 'tts_moss_onnx' || id === 'tts_m5_onnx') {
      useSettingsStore.getState().openSystemSettings(SettingsCategory.TTS)
    } else if (mod?.capability_slot === 'base_embedding' || id.startsWith('engine_')) {
      useSettingsStore.getState().openWorkspaceSettings({ targetTab: 'basic_ai_engine' })
    } else if (mod?.capability_slot === 'perception_nsfw' || id === 'perception_nsfw') {
      useSettingsStore.getState().openWorkspaceSettings({ targetTab: 'content_extraction' })
    } else {
      useSettingsStore.getState().openSystemSettings(SettingsCategory.INTERFACE)
    }
  }

  // 保存自定义配置
  const handleSaveConfig = async () => {
    const trimmed = userConfigDraft.trim()
    if (trimmed) {
      try {
        JSON.parse(trimmed)
      } catch {
        setConfigError(t('配置内容格式有误，请检查大括号、引号与逗号是否成对匹配'))
        return
      }
    }
    if (configuringModuleId) {
      try {
        await updateUserConfig(configuringModuleId, trimmed ? userConfigDraft : null)
      } catch (err) {
        setConfigError(formatPluginErrorMessage(err))
        return
      }
    }
    setConfigError(null)
    setConfiguringModuleId(null)
  }

  if (!isOverlayOpen) {
    return null
  }

  return (
    <div
      ref={overlayContainerRef}
      data-testid="plugin-center-overlay"
      className={cn(
        'absolute inset-x-0 bottom-0 z-30 bg-background flex flex-col overflow-hidden select-text',
        'animate-in fade-in duration-200',
        className
      )}
      style={{ top: 'var(--app-header-height, 53px)' }}
    >
      {/* 待重启黄色横幅 */}
      {dirPhase === 'PENDING_RESTART' && (
        <div
          data-testid="plugin-center-restart-banner"
          className="px-6 py-2.5 bg-amber-500/15 border-b border-amber-500/30 flex items-center justify-between text-amber-800 dark:text-amber-200 text-xs shrink-0"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
            <span className="font-medium">
              {t(
                '插件存储目录已成功迁移，需重启软件以加载新目录资源。当前插件中心所有写操作已临时安全锁定。'
              )}
            </span>
          </div>
          <Button
            size="sm"
            onClick={() => void restartApp()}
            className="h-7 px-3 bg-amber-600 hover:bg-amber-700 text-white text-xs shrink-0 cursor-pointer"
          >
            {t('立即重启')}
          </Button>
        </div>
      )}

      {/* 顶部主工具栏 */}
      <div className="px-6 py-3 border-b border-border/70 flex-shrink-0 flex items-center justify-between bg-card min-h-[52px] gap-4">
        <div className="flex items-center gap-3 min-w-0">
          {configuringModule && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setConfiguringModuleId(null)}
              className="h-8 px-2 text-xs flex items-center gap-1 hover:bg-accent -ml-2 cursor-pointer shrink-0"
              title={t('返回插件列表')}
            >
              <ChevronLeft className="w-4 h-4" />
              <span>{t('返回')}</span>
            </Button>
          )}
          <div className="min-w-0">
            <div className="text-base font-bold flex items-center gap-2 text-foreground">
              <span className="text-lg shrink-0">🧩</span>
              <span>{t('插件中心')}</span>
              {configuringModule && (
                <>
                  <span className="text-muted-foreground font-normal">/</span>
                  <span className="text-primary text-sm font-semibold truncate max-w-[200px] sm:max-w-[320px]">
                    {resolveLocalizedPluginDisplay(configuringModule).name}
                  </span>
                </>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5 truncate">
              {configuringModule
                ? t('配置插件运行时参数与专有模型通道')
                : t('管理本地 AI 引擎、离线多媒体工具与格式解析扩展能力')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {/* 开发者模式开关：严格受控于环境可见性准入 */}
          {allowDeveloperMode && (
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-muted/60 border border-border/50">
              <Switch
                id="dev-mode-switch"
                data-testid="dev-mode-switch"
                checked={isDeveloperMode}
                onCheckedChange={setDeveloperMode}
                aria-label={t('开发者模式')}
              />
              <label
                htmlFor="dev-mode-switch"
                className="text-xs font-medium text-muted-foreground cursor-pointer select-none"
              >
                {t('开发者模式')}
              </label>
            </div>
          )}

          {/* 开发者模式下展示：导入本地开发插件 */}
          {allowLocalPluginImport && isDeveloperMode && (
            <Button
              size="sm"
              variant="outline"
              data-testid="pick-local-plugin-btn"
              onClick={async () => {
                try {
                  const success = await pickAndImportLocalPlugin()
                  if (success) {
                    toast.success(t('本地开发插件导入成功'))
                  }
                } catch (err: unknown) {
                  toast.error(formatPluginErrorMessage(err))
                }
              }}
              className="h-8 px-2.5 text-xs flex items-center gap-1.5 border-dashed border-amber-500/60 hover:border-amber-500 text-amber-700 dark:text-amber-400 hover:text-foreground shrink-0 cursor-pointer"
              title={t('选择本地开发目录并导入')}
            >
              <span>📁</span>
              <span>{t('导入本地插件')}</span>
            </Button>
          )}

          {/* 导出能力：极致收敛至仅在开启开发者模式下暴露唯一的「导出离线总包」 */}
          {shouldRenderOfflineExportButton(isDeveloperMode, allowOfflineExport) && (
            <Button
              size="sm"
              variant="outline"
              data-testid="export-offline-bundle-btn"
              disabled={isExportingBundle}
              onClick={async () => {
                try {
                  const dest = await exportOfflineBundle()
                  if (dest) {
                    toast.success(t('离线插件总包导出成功'))
                  }
                } catch (err: unknown) {
                  toast.error(formatPluginErrorMessage(err))
                }
              }}
              className="h-8 px-2.5 text-xs flex items-center gap-1.5 border-dashed border-indigo-500/60 hover:border-indigo-500 text-indigo-700 dark:text-indigo-400 hover:text-foreground shrink-0 cursor-pointer"
              title={t('导出包含所有已安装插件及共享资产的离线总包 (.ffbundle)')}
            >
              {isExportingBundle ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>{t('正在导出总包...')}</span>
                </>
              ) : (
                <>
                  <Share2 className="w-3.5 h-3.5" />
                  <span>{t('导出离线总包')}</span>
                </>
              )}
            </Button>
          )}

          {/* 导入能力：恒常放行，全场景全局常驻显示 */}
          <Button
            size="sm"
            variant="outline"
            data-testid="import-offline-plugin-btn"
            disabled={isImportingBundle}
            onClick={async () => {
              try {
                const res = await importOfflinePackage()
                if (res) {
                  if (res.deferredApply) {
                    toast.info(t('已导入新版组件，重启后生效'))
                  } else if (res.compatState === 'compatible_outdated') {
                    const outdatedNames =
                      res.outdatedResources
                        ?.map(r => r.displayName)
                        .filter(Boolean)
                        .join('、') ?? ''
                    const baseMsg = t('已导入兼容旧版功能组件，可正常使用；联网后可更新最新资源')
                    toast.info(outdatedNames ? `${baseMsg}（${outdatedNames}）` : baseMsg)
                  } else {
                    toast.success(t('离线插件包导入成功'))
                  }
                }
              } catch (err: unknown) {
                toast.error(formatPluginErrorMessage(err))
              }
            }}
            className="h-8 px-2.5 text-xs flex items-center gap-1.5 border-dashed border-border/80 hover:border-primary/50 text-muted-foreground hover:text-foreground shrink-0 cursor-pointer"
            title={t('导入离线插件包 (.ffp / .zip)')}
          >
            {isImportingBundle ? (
              <>
                <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                <span>{t('正在导入...')}</span>
              </>
            ) : (
              <>
                <Download className="w-3.5 h-3.5" />
                <span>{t('导入离线包')}</span>
              </>
            )}
          </Button>

          {/* 右上角关闭按钮 */}
          <Button
            size="sm"
            variant="ghost"
            onClick={closeOverlay}
            className="h-8 w-8 p-0 rounded-full hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer shrink-0"
            title={t('关闭插件中心 (Esc)')}
            aria-label={t('关闭插件中心')}
          >
            <X className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* 主体内容区 */}
      {configuringModule ? (
        /* ==================== 插件配置子视图 ==================== */
        <div className="flex-1 overflow-y-auto p-6">
          <div className="max-w-5xl mx-auto w-full space-y-6">
            {configuringModule.id === 'advanced_ai_engine' ||
            configuringModule.id === 'engine_classic_light' ||
            configuringModule.id === 'engine_gemma_unified' ||
            configuringModule.contributes?.settings?.componentId === 'basic_ai_engine' ? (
              /* 高级 AI 引擎专属配置面板 */
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-border/60">
                  <div className="flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-primary" />
                    <span className="text-sm font-semibold">{t('生成式引擎配置')}</span>
                  </div>
                  <Badge variant="outline" className="text-xs font-mono">
                    v{configuringModule.version}
                  </Badge>
                </div>
                <AIEngineConfigSettings />
              </div>
            ) : configuringModule.id === 'tts_m5_onnx' ? (
              /* M5-TTS 极速语音合成专属配置面板 */
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-border/60">
                  <div className="flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-primary" />
                    <span className="text-sm font-semibold">{t('极速语音合成配置')}</span>
                  </div>
                  <Badge variant="outline" className="text-xs font-mono">
                    v{configuringModule.version}
                  </Badge>
                </div>
                <M5TTSSettings />
              </div>
            ) : configuringModule.id === 'offline_tts' ||
              configuringModule.id === 'tts_moss_onnx' ||
              configuringModule.contributes?.settings?.componentId === 'tts' ? (
              /* 离线语音合成 TTS 专属配置面板 */
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-border/60">
                  <div className="flex items-center gap-2">
                    <Sliders className="w-4 h-4 text-primary" />
                    <span className="text-sm font-semibold">{t('离线语音合成与发音人管理')}</span>
                  </div>
                  <Badge variant="outline" className="text-xs font-mono">
                    v{configuringModule.version}
                  </Badge>
                </div>
                <TTSSettings />
              </div>
            ) : (
              /* 通用插件个性参数配置插槽 */
              <div className="space-y-4 max-w-2xl mx-auto py-4">
                <div className="p-5 rounded-xl border border-border/70 bg-muted/20 space-y-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <Code className="w-4 h-4 text-primary" />
                    <span>{t('插件个性化配置项')}</span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t('通过下方设置项可自定义该插件的运行偏好，保存后将立即生效并持久化保存。')}
                  </p>
                  <textarea
                    rows={12}
                    value={userConfigDraft}
                    onChange={e => {
                      setUserConfigDraft(e.target.value)
                      if (configError) setConfigError(null)
                    }}
                    className={cn(
                      'w-full p-3 text-xs font-mono rounded-lg border bg-background text-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 transition-all resize-y',
                      configError ? 'border-destructive' : 'border-border/80 focus:border-primary'
                    )}
                    placeholder={t('请输入插件参数配置内容（如 {"key": "value"}）')}
                  />
                  {configError && (
                    <div className="text-xs text-destructive font-medium flex items-center gap-1">
                      <span>⚠️</span>
                      <span>{configError}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2 pt-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setConfiguringModuleId(null)}
                      className="text-xs"
                    >
                      {t('取消')}
                    </Button>
                    <Button size="sm" onClick={handleSaveConfig} className="text-xs">
                      {t('保存配置')}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      ) : (
        /* ==================== 插件市场 List 列表视图 ==================== */
        <div className="flex-1 flex flex-col min-h-0">
          {/* 二级控制条：双视图 Tab、分类 Tab 与 关键词搜索输入框 */}
          <div className="px-6 py-3 border-b border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-muted/15 flex-shrink-0">
            <div className="flex items-center gap-3 overflow-x-auto no-scrollbar py-0.5">
              {/* 范围双视图切换器 */}
              <div className="flex items-center p-0.5 rounded-lg bg-muted/80 border border-border/50 shrink-0">
                <button
                  type="button"
                  data-testid="scope-market-tab"
                  onClick={() => setScope('market')}
                  className={cn(
                    'px-3 py-1 rounded-md text-xs font-medium transition-all cursor-pointer whitespace-nowrap',
                    scope === 'market'
                      ? 'bg-background text-foreground shadow-2xs font-semibold'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {t('全部市场')}
                </button>
                <button
                  type="button"
                  data-testid="scope-installed-tab"
                  onClick={() => setScope('installed')}
                  className={cn(
                    'px-3 py-1 rounded-md text-xs font-medium transition-all cursor-pointer whitespace-nowrap',
                    scope === 'installed'
                      ? 'bg-background text-foreground shadow-2xs font-semibold'
                      : 'text-muted-foreground hover:text-foreground'
                  )}
                >
                  {t('已安装')}
                </button>
              </div>

              {/* 分类切换按钮组 */}
              <div className="flex items-center gap-1.5 shrink-0">
                {categories.map(c => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => setSelectedCategory(c.id)}
                    className={cn(
                      'px-3 py-1 rounded-full text-xs font-medium transition-all duration-150 cursor-pointer whitespace-nowrap select-none',
                      selectedCategory === c.id
                        ? 'bg-primary text-primary-foreground shadow-2xs font-semibold'
                        : 'bg-muted/70 hover:bg-muted text-muted-foreground hover:text-foreground'
                    )}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            {/* 关键词检索输入框 */}
            <div className="relative w-full sm:w-64 flex-shrink-0">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-muted-foreground/70" />
              <Input
                value={searchKeyword}
                onChange={e => setSearchKeyword(e.target.value)}
                placeholder={t('搜索插件名称或描述...')}
                className="h-8 pl-8 pr-3 text-xs rounded-full bg-background border-border/80 focus:ring-2 focus:ring-primary/20"
              />
            </div>
          </div>

          {/* 插件条目 List 列表 */}
          <div className="flex-1 overflow-y-auto p-6">
            <div className="max-w-6xl mx-auto w-full">
              {hasPendingTombstones && (
                <div
                  data-testid="tombstone-pending-banner"
                  className="mb-4 flex items-center justify-between rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-xs text-amber-700 dark:text-amber-300 shadow-sm"
                >
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
                    <span className="font-medium">{t('新版本已就绪，旧模型清理被系统占用')}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="restart-app-btn"
                    onClick={() => restartApp()}
                    className="h-7 text-xs border-amber-500/40 hover:bg-amber-500/20 gap-1.5 font-semibold text-amber-700 dark:text-amber-300 cursor-pointer"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t('🔄 立即重启应用以释放磁盘')}
                  </Button>
                </div>
              )}
              {filteredModules.length === 0 ? (
                <div className="h-64 flex flex-col items-center justify-center text-center p-6 text-muted-foreground">
                  <Puzzle className="w-10 h-10 mb-2 opacity-40" />
                  <p className="text-sm font-medium">{t('未找到匹配的插件模块')}</p>
                  <p className="text-xs mt-1 opacity-70">
                    {t('请尝试切换分类或使用更简短的关键词搜索')}
                  </p>
                </div>
              ) : (
                <div className="space-y-4">
                  {slotGroups.map(group => (
                    <div
                      key={group.definition.key}
                      data-testid={`slot-group-${group.definition.key}`}
                      className={cn(
                        'bg-card/75 dark:bg-card/40 border border-border/70 rounded-2xl p-4 shadow-2xs space-y-3 backdrop-blur-xs transition-all duration-300',
                        highlightedSlot === group.definition.key &&
                          'ring-2 ring-primary ring-offset-2 border-primary/70 animate-pulse'
                      )}
                    >
                      {/* 槽位组头部：名称、图标、策略 Badge、描述 */}
                      <div className="flex items-center justify-between pb-2.5 border-b border-border/50 flex-wrap gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-base">{group.definition.icon}</span>
                          <span className="font-bold text-sm text-foreground tracking-tight">
                            {group.definition.name}
                          </span>
                          <Badge
                            variant="outline"
                            className={cn(
                              'text-[10px] px-2 py-0.2 font-semibold rounded-full border',
                              group.definition.policy === 'exclusive_required' &&
                                'bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border-indigo-500/20',
                              group.definition.policy === 'exclusive_optional' &&
                                'bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20',
                              group.definition.policy === 'multi_active' &&
                                'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20'
                            )}
                          >
                            {group.definition.badgeText}
                          </Badge>
                        </div>
                        <span className="text-xs text-muted-foreground/80 hidden sm:inline">
                          {group.definition.description}
                        </span>
                      </div>

                      {/* 槽位内的插件条目列表 */}
                      <div className="space-y-2.5">
                        {group.modules.map(item => (
                          <PluginListItem
                            key={item.id}
                            module={item}
                            slotPolicy={group.definition.policy}
                            isSlotToggling={isTogglingSlot}
                            slotOwnershipLabel={
                              scope === 'installed'
                                ? `${t('所属槽位')}: ${group.definition.name} (${group.definition.badgeText})`
                                : undefined
                            }
                            onInstall={handleInstallPlugin}
                            onUninstall={handleUninstallPlugin}
                            onToggleActive={handleTogglePluginActive}
                            onConfigure={handleOpenConfig}
                            onRestart={restartPlugin}
                            onRetryOnlineUpdate={handleInstallPlugin}
                            onRetryCompatCheck={async () => {
                              try {
                                await (window as any)?.electronAPI?.modularResource?.reconcile?.()
                              } catch {
                                // 降级继续刷新列表
                              }
                              await loadModules()
                            }}
                            onImportOfflinePackage={async () => {
                              try {
                                const res = await importOfflinePackage()
                                if (res) {
                                  if (res.deferredApply) {
                                    toast.info(t('已导入新版组件，重启后生效'))
                                  } else if (res.compatState === 'compatible_outdated') {
                                    const outdatedNames = (res.outdatedResources ?? [])
                                      .map(r => r.displayName)
                                      .filter(Boolean)
                                      .join('、')
                                    toast.info(
                                      outdatedNames
                                        ? t(
                                            '已导入兼容旧版功能组件（{names}），可正常使用；联网后可更新最新资源',
                                            { names: outdatedNames }
                                          )
                                        : t(
                                            '已导入兼容旧版功能组件，可正常使用；联网后可更新最新资源'
                                          )
                                    )
                                  } else {
                                    toast.success(t('离线插件包导入成功'))
                                  }
                                }
                              } catch (err: unknown) {
                                toast.error(formatPluginErrorMessage(err))
                              }
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* 底部统计栏 */}
          <div className="px-6 py-2.5 border-t border-border/60 bg-muted/20 flex items-center justify-between text-[11px] text-muted-foreground flex-shrink-0">
            <span className="flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-primary/80" />
              <span>{t('已加载 {total} 个内置与扩展模块', { total: modules.length })}</span>
            </span>
            <span>{t('纯本地离线推理 · 零隐私数据回传')}</span>
          </div>
        </div>
      )}

      {/* 切换基础语义检索引擎二次确认弹窗 */}
      <AlertDialog
        open={!!pendingSwitchEngineModule}
        onOpenChange={open => {
          if (!open) setPendingSwitchEngineModule(null)
        }}
      >
        <AlertDialogContent
          data-testid="switch-engine-confirm-dialog"
          data-dialog-type="switch-engine"
        >
          <AlertDialogHeader>
            <AlertDialogTitle data-testid="switch-engine-confirm-dialog-title">
              {t('切换基础语义检索引擎')}
            </AlertDialogTitle>
            <AlertDialogDescription
              data-testid="switch-engine-confirm-dialog-desc"
              className="text-sm text-muted-foreground"
            >
              {t('切换引擎需要重建文件索引，花费较多时间，是否切换？')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              data-testid="cancel-switch-engine-btn"
              onClick={() => setPendingSwitchEngineModule(null)}
            >
              {t('取消')}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="confirm-switch-engine-btn"
              onClick={handleConfirmSwitchEngine}
              className="bg-primary hover:bg-primary/90 text-primary-foreground font-medium"
            >
              {t('确认切换')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
