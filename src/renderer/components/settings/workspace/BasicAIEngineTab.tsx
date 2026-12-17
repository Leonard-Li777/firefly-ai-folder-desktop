/**
 * R-27（W6）超大文件物理拆分后的容器文件：展示前置区已迁至 `BasicAIEngineTab.parts.tsx`。
 * 容器只保留主组件与编排逻辑，既有实现与注释零改动。
 */
import {
  Check,
  Gauge,
  HelpCircle,
  Layers,
  Mic,
  Lock,
  RefreshCw,
  Sparkles,
  ChevronDown,
  ChevronRight,
  Sliders,
  Loader2,
  CheckCircle2,
  RotateCcw
} from 'lucide-react'
import React, { useEffect, useState, useMemo, useRef, useCallback } from 'react'
import { Button } from '../../ui/button'
import { Card } from '../../ui/card'
import { Switch } from '../../ui/switch'
import { Label } from '../../ui/label'
import { TriStateFieldFeedback } from './TriStateFieldFeedback'
import { useAuditFieldHighlight } from './workspace-audit-helpers'
import {
  BaseAIConfig,
  WorkspaceDirectory,
  WorkspaceConfig,
  TechnicalEngineParameters,
  parseWorkspaceConfig,
  HardwareInfo,
  DEFAULT_UNBOUND_AI_CONFIG
} from '@firefly/types'
import {
  FileCategory,
  getFileCategory,
  LogCategory,
  logger,
  VideoAnalysisProfile,
  VideoCutSensitivity,
  VIDEO_ANALYSIS_PRESETS,
  deriveVideoProfileByQuota,
  resolveVideoAnalysisProfile,
  hasVideoProfileConflict,
  type VideoProfileInput,
  estimateVideoAnalysisDurationSec,
  isAppleSiliconPlatform,
  isDedicatedGpu,
  mapIntentToParameters
} from '@firefly/shared'
import { captureEvent } from '../../../lib/posthog'
import { useSettingsStore } from '../../../stores/settings-store'
import { usePluginCenterStore } from '../../../stores/plugin-center-store'
import { resolveLocalizedPluginDisplay } from '../../../stores/plugin-center-store.support'
import { toast } from '../../common/Toast'
import { t } from '@app/languages'
import {
  ScaleTickItem,
  ScaleTicksBar,
  PolicySliderRow,
  PolicySliderTick,
  useSmoothSlider,
  VIDEO_COVERAGE_GRADIENT
} from './policy-slider-kit'
import { useWorkspacePolicyPatchChannel } from './use-workspace-policy-patch-channel'
import { getIntentDisplayName } from './workspace-intent-labels'
import { cn } from '../../../lib/utils'
import {
  BasicAIEngineTabProps,
  getBasicAiFieldLabel,
  formatTriStateCellValue,
  BASIC_AI_KEYS,
  HelpTooltip,
  AsrDurationCapSlider,
  VideoAnalysisEstimateCard
} from './BasicAIEngineTab.parts'

/**
 * #125：单一判定源——复用 @firefly/shared 纯函数检测白名单与自定义包含规则是否命中音视频扩展名
 * （结合 asr_sensevoice_onnx 工作流默认态）。仅当工作流显式限定了非音视频扩展名且未默认启用语音听写时返回 true。
 */
export function detectNonAudioVideoWorkflow(
  workspace: Pick<WorkspaceDirectory, 'whitelist_patterns'>,
  parsedConfig: WorkspaceConfig
): boolean {
  const wfPluginDefaults =
    parsedConfig.status === 'ready' ? parsedConfig.workflowPluginDefaults : undefined
  if (wfPluginDefaults?.includes('asr_sensevoice_onnx')) {
    return false
  }

  const candidates: string[] = []
  let rawWhitelist: unknown = workspace.whitelist_patterns
  if (typeof rawWhitelist === 'string') {
    try {
      rawWhitelist = JSON.parse(rawWhitelist)
    } catch (err) {
      logger.warn(
        LogCategory.RENDERER,
        '[BasicAIEngineTab] 解析 whitelist_patterns JSON 失败，回退空列表:',
        err
      )
      rawWhitelist = []
    }
  }
  if (Array.isArray(rawWhitelist)) {
    for (const item of rawWhitelist) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push(item.trim())
      }
    }
  }
  if (parsedConfig.status === 'ready' && Array.isArray(parsedConfig.customIncludeRules)) {
    for (const rule of parsedConfig.customIncludeRules) {
      if (rule && rule.isActive !== false && typeof rule.value === 'string' && rule.value.trim()) {
        candidates.push(rule.value.trim())
      }
    }
  }

  if (candidates.length === 0) {
    return false
  }

  const hasAudioOrVideo = candidates.some(pattern => {
    const normalized = pattern.replace(/^\*+/, '').trim()
    const category = getFileCategory(normalized)
    return category === FileCategory.VIDEO || category === FileCategory.AUDIO
  })
  return !hasAudioOrVideo
}

export const BasicAIEngineTab: React.FC<BasicAIEngineTabProps> = ({
  workspace,
  hardwareInfo,
  isActive = true,
  onConfigSaved,
  resolvedFields,
  hasBoundWorkflow = false,
  isGenerativeAiEnabled,
  onFixAction,
  onNavigateTab,
  highlightedFieldKey,
  highlightSeq
}) => {
  const containerRef = useRef<HTMLDivElement>(null)
  const config = useSettingsStore(s => s.config)
  const getConfigValue = useSettingsStore(s => s.getConfigValue)
  const isDev = Boolean(
    (import.meta as any)?.env?.DEV ??
    (typeof window !== 'undefined' && window.electronAPI?.isPackaged === false)
  )

  // 解析当前工作区配置
  const parsedConfig = useMemo<WorkspaceConfig>(() => {
    return parseWorkspaceConfig(workspace.workspace_config)
  }, [workspace.workspace_config])

  const isReady = parsedConfig.status === 'ready'
  const currentIntent = isReady && parsedConfig.intent ? parsedConfig.intent : 'fast_archive'

  // 基线快照与工作目录 overrides
  const baseDerived: BaseAIConfig = useMemo(() => {
    if (isReady && parsedConfig.baseAIConfig) {
      return parsedConfig.baseAIConfig
    }
    return mapIntentToParameters(currentIntent, hardwareInfo) as BaseAIConfig
  }, [isReady, parsedConfig, currentIntent, hardwareInfo])

  const {
    overrides,
    effectiveParams,
    isSaving,
    handleParamChange,
    flushPending,
    restoreField,
    resetKeys
  } = useWorkspacePolicyPatchChannel({
    workspaceId: workspace.id,
    workspaceConfig: workspace.workspace_config,
    baseDerived,
    isActive: Boolean(isActive),
    onConfigSaved,
    logTag: 'BasicAIEngineTab'
  })

  const handleVideoDurationChange = useCallback(
    (val: number) => {
      handleParamChange('videoAnalyzeDurationSec', val)
    },
    [handleParamChange]
  )
  const handleVideoAsrDurationChange = useCallback(
    (val: number) => {
      handleParamChange('videoAsrDurationSec', val)
    },
    [handleParamChange]
  )
  const handleAudioAnalysisDurationChange = useCallback(
    (val: number) => {
      handleParamChange('audioAnalysisDurationSec', val)
    },
    [handleParamChange]
  )

  // 检查当前 Tab 是否存在个性化覆盖项
  const hasBasicAiOverrides = useMemo(() => {
    return BASIC_AI_KEYS.some(k => overrides[k] !== undefined)
  }, [overrides])

  // 恢复默认：仅对本 Tab 管辖且已覆盖的键发送 restoreOverrideFields（严禁传 null）
  const handleResetToPreset = () => {
    resetKeys(BASIC_AI_KEYS)
    toast.success(t('已恢复当前场景的基础引擎推荐参数'))
  }

  // 高级AI引擎是否开启（优先对齐主进程运行态快照与三态仲裁结果，避免未配置生成式引擎时仍误选全面分析、违背最终结算值）
  const isAdvancedAiEnabled =
    isGenerativeAiEnabled ??
    (resolvedFields?.analysisMode?.degradationReason !== 'generative_ai_disabled' &&
      (config?.aiServiceMode ?? 'local') !== 'disabled')
  const analysisMode = isAdvancedAiEnabled ? effectiveParams.analysisMode : 'simple'

  // 全局插件中心底座模块与活跃状态（SSOT：优先从插件中心读取当前激活的 base_embedding 模块）
  const pluginModules = usePluginCenterStore(s => s.modules)
  const activeBaseEmbeddingModule = useMemo(() => {
    return (
      pluginModules.find(
        m => m.capability_slot === 'base_embedding' && m.install_state === 'active'
      ) || null
    )
  }, [pluginModules])

  // 当前生效的基础语义检索引擎展示名（每次渲染按当前语言实时解析，避免 useMemo 缓存旧语种文案）
  const currentEngineDisplayName = activeBaseEmbeddingModule
    ? resolveLocalizedPluginDisplay(activeBaseEmbeddingModule).name
    : getConfigValue<string>('AI_EMBEDDING_PROFILE') === 'gemma_unified'
      ? t('高精度全能语义搜索')
      : t('经典轻量语义搜索')

  // 跳转到插件中心底座分类
  const handleJumpToPlugins = useCallback(() => {
    void useSettingsStore.getState().closeWorkspaceSettings()
    void usePluginCenterStore.getState().openOverlay()
    usePluginCenterStore.getState().setSelectedCategory('ai-engine')
  }, [])

  // 全局向量检索底座（已按 D1 从工作区 BaseAIConfig 彻底剥离，仅只读消费全局槽位）
  const globalProfile = getConfigValue<'classic_light' | 'gemma_unified'>('AI_EMBEDDING_PROFILE')
  const embeddingProfile =
    (activeBaseEmbeddingModule?.id === 'engine_gemma_unified'
      ? 'gemma_unified'
      : activeBaseEmbeddingModule?.id === 'engine_classic_light'
        ? 'classic_light'
        : globalProfile) ?? 'classic_light'

  // 视频分析参数状态
  // 档位判定收敛到 SSOT 纯函数：4 参数整组匹配（基线优先 → 预设次之 → custom 兜底）。
  // effectiveParams / baseDerived 均为完整 BaseAIConfig，4 字段必然存在，严禁 ?? 兜底掩盖类型断裂。
  const [videoProfile, setVideoProfile] = useState<VideoAnalysisProfile>(() =>
    resolveVideoAnalysisProfile(
      {
        videoQuotaMax: effectiveParams.videoQuotaMax,
        videoCutSensitivity: effectiveParams.videoCutSensitivity,
        videoSoftTokenBudget: effectiveParams.videoSoftTokenBudget,
        videoAsrDurationSec: effectiveParams.videoAsrDurationSec
      },
      {
        videoQuotaMax: baseDerived.videoQuotaMax,
        videoCutSensitivity: baseDerived.videoCutSensitivity,
        videoSoftTokenBudget: baseDerived.videoSoftTokenBudget,
        videoAsrDurationSec: baseDerived.videoAsrDurationSec
      }
    )
  )
  const [isProPanelOpen, setIsProPanelOpen] = useState(false)

  // 当外部配置（如向导更新）改变时，自动同步校准 videoProfile 档位。
  // 4 参数任一偏离基线/预设即落 custom，消除「单改敏锐度后重进回弹均衡搜索」缺陷。
  // 参数对象在 effect 内联构造，依赖数组保持字段级，避免 recreated-object 触发 exhaustive-deps。
  useEffect(() => {
    const current: VideoProfileInput = {
      videoQuotaMax: effectiveParams.videoQuotaMax,
      videoCutSensitivity: effectiveParams.videoCutSensitivity,
      videoSoftTokenBudget: effectiveParams.videoSoftTokenBudget,
      videoAsrDurationSec: effectiveParams.videoAsrDurationSec
    }
    const baseline: VideoProfileInput = {
      videoQuotaMax: baseDerived.videoQuotaMax,
      videoCutSensitivity: baseDerived.videoCutSensitivity,
      videoSoftTokenBudget: baseDerived.videoSoftTokenBudget,
      videoAsrDurationSec: baseDerived.videoAsrDurationSec
    }
    setVideoProfile(resolveVideoAnalysisProfile(current, baseline))
  }, [
    effectiveParams.videoQuotaMax,
    effectiveParams.videoCutSensitivity,
    effectiveParams.videoSoftTokenBudget,
    effectiveParams.videoAsrDurationSec,
    baseDerived
  ])

  const videoQuotaMax = effectiveParams.videoQuotaMax ?? 32
  const videoCutSensitivity = effectiveParams.videoCutSensitivity ?? 'medium'
  const localVideoSoftTokenBudget = effectiveParams.videoSoftTokenBudget ?? 48
  const analyzeField = resolvedFields?.['videoAnalyzeDurationSec']
  const desiredAnalyzeSec = Number(
    analyzeField?.desiredValue ?? effectiveParams.videoAnalyzeDurationSec ?? 300
  )
  const videoAnalyzeDurationSec = Math.min(
    10800,
    Math.max(300, Math.round(desiredAnalyzeSec / 300) * 300)
  )
  const videoAsrCap = effectiveParams.videoAsrDurationSec ?? 30
  const audioAnalysisCap = effectiveParams.audioAnalysisDurationSec ?? 60
  // 耗时预估口径硬件分档：与 workspace-config-policy.ts footage_studio 的 hasGpuPower 判定同源
  // （真实独显或 Apple Silicon），探测缺失或纯核显时保守按纯 CPU 口径估算；
  // 注意 GPU 帧成本常数仅在 Windows DML + RTX 3060 标定，mac CoreML 口径未标定属外推
  const hasGpuPower = useMemo(
    () =>
      Boolean(
        hardwareInfo && (isDedicatedGpu(hardwareInfo) || isAppleSiliconPlatform(hardwareInfo))
      ),
    [hardwareInfo]
  )
  // 语音听写组件是否就绪：同时校验全局插件状态与目录插件开关
  const asrPluginReady = pluginModules.some(
    m => m.id === 'asr_sensevoice_onnx' && m.install_state === 'active'
  )
  const dirPluginOverrides =
    parsedConfig.status === 'ready' ? parsedConfig.pluginOverrides : undefined
  const wfPluginDefaults =
    parsedConfig.status === 'ready' ? parsedConfig.workflowPluginDefaults : undefined
  const isAsrEnabledForDir =
    dirPluginOverrides?.asr_sensevoice_onnx !== undefined
      ? dirPluginOverrides.asr_sensevoice_onnx
      : Boolean(wfPluginDefaults?.includes('asr_sensevoice_onnx'))
  const isAsrCascadedOff = !asrPluginReady || !isAsrEnabledForDir
  const isNonAudioVideoWorkflow = useMemo(
    () => detectNonAudioVideoWorkflow(workspace, parsedConfig),
    [workspace, parsedConfig]
  )

  // 工作流基线所属档位（与 videoProfile 推导同区间逻辑，但以纯基线 baseDerived 为准、不含用户覆盖）。
  // 三档全局预设 (VIDEO_ANALYSIS_PRESETS) 与工作流个性化基线可能不一致（如基线 quotaMax=16 落在
  // 9~79 区间被推导为「均衡搜索」，但 balanced 预设 quotaMax=40），切回基线档必须恢复工作流基线
  // 而非写入全局预设值，否则会残留「用户自定义」覆盖键（等值回退语义）。
  const baselineVideoProfile = useMemo<VideoAnalysisProfile>(
    () => deriveVideoProfileByQuota(baseDerived.videoQuotaMax),
    [baseDerived]
  )

  const handleSelectVideoProfile = (profile: VideoAnalysisProfile) => {
    if (profile === 'custom') {
      setVideoProfile('custom')
      return
    }
    setVideoProfile(profile)
    const baselineHasConflict = hasVideoProfileConflict({
      videoQuotaMax: baseDerived.videoQuotaMax,
      videoCutSensitivity: baseDerived.videoCutSensitivity,
      videoSoftTokenBudget: baseDerived.videoSoftTokenBudget,
      videoAsrDurationSec: baseDerived.videoAsrDurationSec
    })
    // 只有「档位一致 + 基线本身无冲突」才走整组恢复；存量工作区的冲突基线
    // （如升维 B 前持久化的 60/high/48/60）若仍恢复基线，点「均衡搜索」会写回 high。
    if (profile === baselineVideoProfile && !baselineHasConflict) {
      // 切回工作流基线所属档位：整组恢复工作流基线值（经等值回退通道自动精确删键归默认态），
      // 严禁写入全局预设值造成「用户自定义」残留
      // baseDerived 已是完整 BaseAIConfig（4 参数 + 2 时长键必填），无需 Partial 强转
      handleParamChange('videoQuotaMax', baseDerived.videoQuotaMax)
      handleParamChange('videoCutSensitivity', baseDerived.videoCutSensitivity)
      handleParamChange('videoSoftTokenBudget', baseDerived.videoSoftTokenBudget)
      handleParamChange('videoAnalyzeDurationSec', baseDerived.videoAnalyzeDurationSec)
      handleParamChange('videoAsrDurationSec', baseDerived.videoAsrDurationSec)
      captureEvent('切换视频分析预设档位', { profile, restoredBaseline: true })
      return
    }
    const preset = VIDEO_ANALYSIS_PRESETS[profile]
    handleParamChange('videoQuotaMax', preset.quotaMax)
    handleParamChange('videoCutSensitivity', preset.cutSensitivity)
    handleParamChange('videoSoftTokenBudget', preset.softTokenBudget as 48 | 140)
    handleParamChange('videoAsrDurationSec', preset.asrDurationSec)
    captureEvent('切换视频分析预设档位', { profile })
  }

  const handleCustomParamChange = (params: {
    quotaMax?: number
    cutSensitivity?: VideoCutSensitivity
    softTokenBudget?: 48 | 140
    asrCap?: number
  }) => {
    setVideoProfile('custom')
    if (params.quotaMax !== undefined) handleParamChange('videoQuotaMax', params.quotaMax)
    if (params.cutSensitivity !== undefined)
      handleParamChange('videoCutSensitivity', params.cutSensitivity)
    if (params.softTokenBudget !== undefined)
      handleParamChange('videoSoftTokenBudget', params.softTokenBudget)
    if (params.asrCap !== undefined) handleParamChange('videoAsrDurationSec', params.asrCap)
    captureEvent('自定义视频分析高级参数', params)
  }

  // 视觉语义搜索与索引重建看板
  const clipTextEnabled =
    effectiveParams.clipTextEnabled ??
    getConfigValue<boolean>('AI_CLIP_TEXT_SEARCH_ENABLED') ??
    true
  const [rebuildCounts, setRebuildCounts] = useState<{
    pending: number
    ready: number
    visualOnly: number
    skipped: number
    failed: number
    uncomputed: number
    lastMaintenance: { reason: string; at: number; invalidated: number; requeued: number } | null
  } | null>(null)
  const [rebuildError, setRebuildError] = useState<string | null>(null)
  const [isRebuilding, setIsRebuilding] = useState(false)
  const rebuildLoadedRef = useRef(false)

  useEffect(() => {
    if (rebuildLoadedRef.current) return
    rebuildLoadedRef.current = true
    let cancelled = false
    window.electronAPI
      ?.getCanonicalRebuildCounts?.()
      .then(counts => {
        if (cancelled) return
        if (counts) {
          setRebuildCounts(counts)
          setRebuildError(null)
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setRebuildError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [])

  // 硬件自适应推荐状态
  const [recommendedSettings, setRecommendedSettings] = useState<{
    profile: 'classic_light' | 'gemma_unified'
    mrlDimension: 256 | 512 | 768
    videoFrameIntervalSeconds: number
    videoSoftTokenBudget: number
  } | null>(null)
  const recommendationCheckedRef = useRef(false)

  useEffect(() => {
    if (recommendationCheckedRef.current) return
    recommendationCheckedRef.current = true

    window.electronAPI
      ?.getRecommendedEmbeddingSettings?.()
      .then((rec: any) => {
        if (rec) {
          setRecommendedSettings(rec)
        }
      })
      .catch(err => {
        console.warn('[BasicAIEngineTab] 获取推荐底座设置失败:', err)
      })
  }, [])

  const handleRestoreSingleField = useCallback(
    (fieldKey: keyof BaseAIConfig) => {
      restoreField(fieldKey as keyof TechnicalEngineParameters)
    },
    [restoreField]
  )

  // 配置审计跳转到高级视频参数时，自动展开高级面板确保目标控件挂载后再滚动高亮
  useEffect(() => {
    if (!isActive || !highlightedFieldKey) return
    const PRO_PANEL_KEYS = new Set([
      'videoQuotaMax',
      'videoCutSensitivity',
      'videoSoftTokenBudget',
      'videoAsrDurationSec',
      'audioAnalysisDurationSec'
    ])
    if (PRO_PANEL_KEYS.has(highlightedFieldKey)) {
      setIsProPanelOpen(true)
    }
  }, [isActive, highlightedFieldKey, highlightSeq])

  useAuditFieldHighlight(containerRef, highlightedFieldKey, highlightSeq, isActive)

  return (
    <div ref={containerRef} className="w-full p-6 space-y-6 overflow-y-auto max-h-full">
      {/* 头部标题与场景概览 */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-border/60">
        <div>
          <h3 className="text-lg font-bold flex items-center gap-2">
            <Sliders className="w-5 h-5 text-primary" />
            <span>{t('检索式引擎')}</span>
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {t('当前配置：{name}。配置分析模式、视频取帧与语音听写参数。', {
              name:
                parsedConfig.status === 'ready' && parsedConfig.workflowId
                  ? (parsedConfig as unknown as { workflowName?: string }).workflowName ||
                    getIntentDisplayName(currentIntent)
                  : t('默认配置')
            })}
          </p>
        </div>

        <div className="flex items-center gap-3">
          {/* 自动保存状态指示 */}
          {isSaving ? (
            <span className="text-xs text-muted-foreground flex items-center gap-1.5 animate-pulse">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary" />
              <span>{t('正在自动保存...')}</span>
            </span>
          ) : (
            <span className="text-xs text-muted-foreground/80 flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 text-green-500" />
              <span>{t('已自动保存')}</span>
            </span>
          )}

          {/* 恢复默认按钮 (仅在存在本Tab微调项时展示) */}
          {hasBasicAiOverrides && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleResetToPreset}
              className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1.5 h-8"
              title={t('清除所有微调项，恢复为默认值')}
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>
                {parsedConfig.status === 'ready' && parsedConfig.workflowId
                  ? t('恢复工作流默认')
                  : t('跟随全局设置')}
              </span>
            </Button>
          )}
        </div>
      </div>

      {/* SLICE-08：本 Tab 专管 AI 参数的降级态异常提醒（四态总览表已统一收归至「配置审计」Tab） */}
      {resolvedFields && (
        <div className="space-y-1.5">
          {BASIC_AI_KEYS.map(fieldKey => {
            const field = resolvedFields[fieldKey]
            if (!field || !field.visible) return null
            // 默认正常态零冗余；user_custom && active 已收归上方设置值四态表格；
            // cascaded_off / pending 属具体控件位置语义（如 ASR 双时长同因级联），
            // 由「语音听写与音视频台词提取」卡片内渲染一次，严禁在顶部逐字段重复罗列
            if (field.applicability !== 'degraded') return null
            return (
              <TriStateFieldFeedback
                key={fieldKey}
                field={field}
                effectiveText={formatTriStateCellValue(fieldKey, field.effectiveValue)}
                desiredText={formatTriStateCellValue(fieldKey, field.desiredValue)}
                baselineText={formatTriStateCellValue(fieldKey, baseDerived[fieldKey])}
                hasBoundWorkflow={hasBoundWorkflow}
                onRestore={() => void handleRestoreSingleField(fieldKey)}
                onFixAction={onFixAction}
              />
            )
          })}
        </div>
      )}

      {/* 1. 选择分析模式 */}
      <Card className="p-5" data-audit-field="analysisMode">
        <div className="space-y-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
              <Gauge className="h-4 w-4" />
            </div>
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              <Label className="text-base font-semibold leading-none">{t('选择分析模式')}</Label>
              <HelpTooltip
                content={t(
                  '根据需求选择不同模式，全面分析耗时最长但精度最高；标准分析最快。增强分析与全面分析需开启生成式引擎。'
                )}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* 标准分析 */}
            <div
              onClick={() => {
                if (!isAdvancedAiEnabled && analysisMode === 'simple') return
                handleParamChange('analysisMode', 'simple')
              }}
              className={cn(
                'relative overflow-hidden flex flex-col p-4 rounded-xl border-2 transition-all',
                !isAdvancedAiEnabled && analysisMode === 'simple'
                  ? 'cursor-default'
                  : 'cursor-pointer',
                analysisMode === 'simple'
                  ? 'border-primary bg-primary/10 shadow-xs ring-1 ring-primary/20'
                  : 'border-border bg-card hover:border-primary/40 hover:bg-muted/30'
              )}
            >
              <div className="absolute top-0 right-0 text-[11px] font-semibold bg-muted text-muted-foreground px-2.5 py-0.5 rounded-bl-md">
                {t('极速')}
              </div>
              {analysisMode === 'simple' && (
                <div className="absolute bottom-2.5 right-2.5 w-5 h-5 rounded-full bg-primary flex items-center justify-center shadow-xs">
                  <Check className="h-3 w-3 text-primary-foreground stroke-[2.5]" />
                </div>
              )}
              <div className="flex items-center justify-between pr-8">
                <span
                  className={cn(
                    'font-semibold text-sm',
                    analysisMode === 'simple' && 'text-primary'
                  )}
                >
                  {t('标准分析')}
                </span>
              </div>
              <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
                {t('基于检索式引擎高速获取文件标签、智能文件名和摘要')}
              </p>
            </div>

            {/* 增强分析 */}
            <div
              onClick={() => {
                if (!isAdvancedAiEnabled) return
                handleParamChange('analysisMode', 'quick_name')
              }}
              className={cn(
                'relative overflow-hidden flex flex-col p-4 rounded-xl border-2 transition-all',
                !isAdvancedAiEnabled
                  ? 'border-border bg-muted/20 opacity-60 cursor-not-allowed'
                  : analysisMode === 'quick_name'
                    ? 'border-primary bg-primary/10 shadow-xs ring-1 ring-primary/20 cursor-pointer'
                    : 'border-border bg-card hover:border-primary/40 hover:bg-muted/30 cursor-pointer'
              )}
            >
              <div className="absolute top-0 right-0 text-[11px] font-semibold bg-muted text-muted-foreground px-2.5 py-0.5 rounded-bl-md">
                {t('平衡')}
              </div>
              {isAdvancedAiEnabled && analysisMode === 'quick_name' && (
                <div className="absolute bottom-2.5 right-2.5 w-5 h-5 rounded-full bg-primary flex items-center justify-center shadow-xs">
                  <Check className="h-3 w-3 text-primary-foreground stroke-[2.5]" />
                </div>
              )}
              <div className="flex items-center justify-between pr-8">
                <span
                  className={cn(
                    'font-semibold text-sm',
                    isAdvancedAiEnabled && analysisMode === 'quick_name' && 'text-primary'
                  )}
                >
                  {t('增强分析')}
                </span>
                {!isAdvancedAiEnabled && (
                  <Lock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
                {t('【标准分析】+ 生成式引擎润色智能文件名和描述以及补充标签')}
              </p>
              {!isAdvancedAiEnabled && (
                <div className="flex items-center gap-1.5 mt-2.5 text-xs text-amber-600 dark:text-amber-400">
                  <Lock className="h-3 w-3 shrink-0" />
                  <span className="font-medium">{t('需在系统设置开启生成式引擎')}</span>
                </div>
              )}
            </div>

            {/* 全面分析 */}
            <div
              onClick={() => {
                if (!isAdvancedAiEnabled) return
                handleParamChange('analysisMode', 'full')
              }}
              className={cn(
                'relative overflow-hidden flex flex-col p-4 rounded-xl border-2 transition-all',
                !isAdvancedAiEnabled
                  ? 'border-border bg-muted/20 opacity-60 cursor-not-allowed'
                  : analysisMode === 'full'
                    ? 'border-primary bg-primary/10 shadow-xs ring-1 ring-primary/20 cursor-pointer'
                    : 'border-border bg-card hover:border-primary/40 hover:bg-muted/30 cursor-pointer'
              )}
            >
              <div className="absolute top-0 right-0 text-[11px] font-semibold bg-green-500 text-white px-2.5 py-0.5 rounded-bl-md shadow-xs dark:bg-green-600">
                {t('推荐')}
              </div>
              {isAdvancedAiEnabled && analysisMode === 'full' && (
                <div className="absolute bottom-2.5 right-2.5 w-5 h-5 rounded-full bg-primary flex items-center justify-center shadow-xs">
                  <Check className="h-3 w-3 text-primary-foreground stroke-[2.5]" />
                </div>
              )}
              <div className="flex items-center justify-between pr-8">
                <span
                  className={cn(
                    'font-semibold text-sm',
                    isAdvancedAiEnabled && analysisMode === 'full' && 'text-primary'
                  )}
                >
                  {t('全面分析')}
                </span>
                {!isAdvancedAiEnabled && (
                  <Lock className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-2 leading-relaxed">
                {t('【增强分析】+ 全面AI分析，包含质量评分与详细图片、音频内容描述等以及更多标签')}
              </p>
              {!isAdvancedAiEnabled && (
                <div className="flex items-center gap-1.5 mt-2.5 text-xs text-amber-600 dark:text-amber-400">
                  <Lock className="h-3 w-3 shrink-0" />
                  <span className="font-medium">{t('需在系统设置开启生成式引擎')}</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </Card>

      {/* 2. 基础语义检索引擎 */}
      <Card className="p-5 border-border/80 bg-card shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
              <Layers className="h-5 w-5" />
            </div>
            <div className="space-y-0.5 min-w-0">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-foreground">
                  {t('当前基础语义检索引擎')}：
                </span>
                <span className="text-sm font-bold text-primary truncate">
                  {currentEngineDisplayName}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('语义索引由全系统统一底座驱动，可在插件中心自由安装或切换其他官方及社区底座。')}
              </p>
            </div>
          </div>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleJumpToPlugins}
            className="shrink-0 flex items-center gap-1.5 self-start sm:self-auto"
          >
            <span>{t('切换')}</span>
            <ChevronRight className="w-3.5 h-3.5" />
          </Button>
        </div>
      </Card>

      {/* 3. 视频画面分析与检索模式 (仅在 gemma_unified 全模态模式展示，classic_light 极速轻量档隐藏) */}
      {embeddingProfile === 'gemma_unified' && (
        <Card className="p-5">
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5">
                <Label className="text-sm font-semibold text-foreground">
                  {t('视频画面分析与检索模式')}
                </Label>
                <HelpTooltip
                  content={t(
                    '决定文件首次导入整理时的分析速度，以及在搜索栏中能否精确搜到视频中间“一闪而过”的具体画面。搜索响应永远是毫秒级瞬时完成。'
                  )}
                />
              </div>
              {videoProfile === 'custom' && (
                <span className="text-[11px] font-semibold bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 px-2 py-0.5 rounded-full">
                  {t('已自定义')}
                </span>
              )}
            </div>

            {/* 价值标尺行 */}
            <div className="p-3 rounded-xl border border-primary/20 bg-primary/5 flex items-center justify-between gap-3 text-xs">
              <div className="flex items-center gap-2.5">
                <span className="text-base">⏱️</span>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">
                      {t('画面深度分析覆盖范围')}
                    </span>
                    <span className="px-2 py-0.2 rounded-full font-medium bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20 text-[10px]">
                      {t('全版本通用 · 最长 3 小时')}
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    {t(
                      '基础视频画面分析时长上限对所有版本统一开放，可在下方自由调节最长至 3 小时；如需整片音画联合检索与原生视频深度理解，可在「待补分析文件」开启影音深度增强。'
                    )}
                  </p>
                </div>
              </div>
            </div>

            {/* 三档大白话场景卡片 */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {/* 档位 1: 极速归档 */}
              <div
                onClick={() => handleSelectVideoProfile('fast_archive')}
                className={cn(
                  'relative overflow-hidden flex flex-col justify-between p-3.5 rounded-xl border-2 cursor-pointer transition-all',
                  videoProfile === 'fast_archive'
                    ? 'border-primary bg-primary/10 shadow-xs ring-1 ring-primary/20'
                    : 'border-border bg-card hover:border-primary/40 hover:bg-muted/30'
                )}
              >
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-sm text-foreground flex items-center gap-1.5 i18n-wrap-text">
                      ⚡ {t('极速归档')}
                    </span>
                    <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-600 i18n-expand-fit">
                      {t('分析 3~5 秒/片')}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t('仅提取智能文件名与分类标签，仅抓 8 张定格画面，不占算力。')}
                  </p>
                </div>
              </div>

              {/* 档位 2: 均衡搜索 */}
              <div
                onClick={() => handleSelectVideoProfile('balanced_search')}
                className={cn(
                  'relative overflow-hidden flex flex-col justify-between p-3.5 rounded-xl border-2 cursor-pointer transition-all',
                  videoProfile === 'balanced_search'
                    ? 'border-primary bg-primary/10 shadow-xs ring-1 ring-primary/20'
                    : 'border-border bg-card hover:border-primary/40 hover:bg-muted/30'
                )}
              >
                <div className="absolute top-0 right-0 text-[10px] font-semibold bg-primary text-primary-foreground px-2 py-0.5 rounded-bl-md shadow-xs i18n-expand-fit">
                  {t('日常推荐')}
                </div>
                <div className="space-y-2.5 pt-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-sm text-foreground flex items-center gap-1.5 i18n-wrap-text">
                      ⚖️ {t('均衡搜索')}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t('可搜常规画面，均匀抓取关键帧并提取台词，分析约 15~25 秒/片。')}
                  </p>
                </div>
              </div>

              {/* 档位 3: 深度寻帧 */}
              <div
                onClick={() => handleSelectVideoProfile('deep_footage')}
                className={cn(
                  'relative overflow-hidden flex flex-col justify-between p-3.5 rounded-xl border-2 cursor-pointer transition-all',
                  videoProfile === 'deep_footage'
                    ? 'border-amber-500 bg-amber-500/10 shadow-xs ring-1 ring-amber-500/20'
                    : 'border-border bg-card hover:border-amber-400 hover:bg-muted/30'
                )}
              >
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-sm text-foreground flex items-center gap-1.5 i18n-wrap-text">
                      🔍 {t('深度寻帧')}
                    </span>
                    <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-amber-500/10 text-amber-600 dark:text-amber-400 i18n-expand-fit">
                      {t('分析 40~60 秒/片')}
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {t('转场防漏检保护，逐镜头高清扫描与特写捕捉，专业剪辑素材必备。')}
                  </p>
                </div>
              </div>
            </div>

            {/* 折叠的高级微调面板 */}
            <div
              className={cn(
                'border rounded-xl overflow-hidden bg-card transition-all duration-200',
                isProPanelOpen
                  ? 'border-primary/40 shadow-xs ring-1 ring-primary/10'
                  : 'border-border/80 hover:border-primary/50 hover:bg-muted/10'
              )}
            >
              <div
                onClick={() => setIsProPanelOpen(!isProPanelOpen)}
                className="group flex items-center justify-between p-4 cursor-pointer select-none transition-colors"
              >
                {/* 左侧：醒目图标 + 标题 + 当前关键值摘要 */}
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={cn(
                      'w-8 h-8 rounded-lg flex items-center justify-center shrink-0 transition-colors',
                      isProPanelOpen
                        ? 'bg-primary text-primary-foreground shadow-xs'
                        : 'bg-primary/10 text-primary group-hover:bg-primary/20'
                    )}
                  >
                    <Sliders className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-bold text-foreground group-hover:text-primary transition-colors">
                        {t('高级参数微调')}
                      </span>
                      {videoProfile === 'custom' ? (
                        <span className="text-[10px] bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 font-semibold px-2 py-0.5 rounded-full">
                          {t('已自定义')}
                        </span>
                      ) : (
                        <span className="text-[10px] bg-muted text-muted-foreground border border-border/60 font-medium px-2 py-0.5 rounded-full">
                          {t('跟随档位推荐')}
                        </span>
                      )}
                    </div>
                    {/* 收起时显示当前参数摘要，展开时显示指引说明 */}
                    <div className="text-xs text-muted-foreground mt-0.5 flex items-center gap-2 flex-wrap">
                      <span>
                        {t('抓图 {quota} 张 · {sens} · 台词 {asr}s', {
                          quota: videoQuotaMax,
                          sens:
                            videoCutSensitivity === 'low'
                              ? t('常规')
                              : videoCutSensitivity === 'medium'
                                ? t('灵敏')
                                : t('极高'),
                          asr: videoAsrCap
                        })}
                      </span>
                      <span className="text-muted-foreground/40 hidden sm:inline">|</span>
                      <span className="text-[11px] text-muted-foreground/80 hidden sm:inline">
                        {t('点击展开自由调优')}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 右侧：操作区与清晰醒目的展开/收起药丸胶囊 */}
                <div className="flex items-center gap-3 shrink-0">
                  {videoProfile === 'custom' && (
                    <button
                      type="button"
                      onClick={e => {
                        e.stopPropagation()
                        // 「恢复默认」= 切回工作流基线所属档位（整组恢复基线值归默认态），
                        // 严禁硬编码 balanced_search 造成基线为其它档位的工作流残留覆盖
                        handleSelectVideoProfile(baselineVideoProfile)
                      }}
                      className="text-xs text-muted-foreground hover:text-primary hover:underline flex items-center gap-1 cursor-pointer transition-colors"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{hasBoundWorkflow ? t('恢复工作流默认') : t('跟随全局设置')}</span>
                    </button>
                  )}
                  {/* 显眼的展开/收起药丸胶囊 */}
                  <div
                    className={cn(
                      'flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-all shadow-2xs',
                      isProPanelOpen
                        ? 'bg-muted/80 text-foreground border-border'
                        : 'bg-primary/10 text-primary border-primary/20 group-hover:bg-primary group-hover:text-primary-foreground'
                    )}
                  >
                    <span>{isProPanelOpen ? t('收起微调') : t('展开微调')}</span>
                    {isProPanelOpen ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </div>
                </div>
              </div>

              {isProPanelOpen && (
                <div className="p-4 space-y-4 border-t border-border/40">
                  {/* 单视频最大抓图数量 */}
                  <div className="space-y-1.5" data-audit-field="videoQuotaMax">
                    <div className="flex items-center justify-between text-xs">
                      <Label className="font-semibold text-foreground">
                        {t('单视频最大抓图数量')}
                      </Label>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-bold bg-muted px-2 py-0.5 rounded text-primary">
                          {videoQuotaMax} {t('张')}
                        </span>
                        <span className="text-[11px] text-muted-foreground">
                          {t('(日常推荐 24~40 张，精细找素材可调至 120~240 张)')}
                        </span>
                      </div>
                    </div>
                    <input
                      type="range"
                      min={8}
                      max={240}
                      value={videoQuotaMax}
                      onChange={e =>
                        handleCustomParamChange({ quotaMax: parseInt(e.target.value, 10) })
                      }
                      className="w-full accent-primary cursor-pointer"
                    />
                    <p className="text-[11px] text-muted-foreground">
                      {t(
                        '单个视频最多提取多少张关键画面送入 AI 理解。抓图越多，长视频里的细碎镜头越不容易漏，但首次整理分析耗时会相应增加。'
                      )}
                    </p>
                  </div>

                  {/* 镜头切换敏锐度 */}
                  <div
                    className="space-y-1.5 pt-2 border-t border-border/30"
                    data-audit-field="videoCutSensitivity"
                  >
                    <div className="flex items-center justify-between">
                      <Label className="text-xs font-semibold text-foreground">
                        {t('镜头切换捕捉敏锐度')}
                      </Label>
                      <span className="text-xs font-semibold text-primary">
                        {videoCutSensitivity === 'low' && t('常规')}
                        {videoCutSensitivity === 'medium' && t('灵敏 (推荐)')}
                        {videoCutSensitivity === 'high' && t('极高 (防吞噬)')}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      {(['low', 'medium', 'high'] as const).map(sens => (
                        <button
                          key={sens}
                          type="button"
                          onClick={() => handleCustomParamChange({ cutSensitivity: sens })}
                          className={cn(
                            'p-2 rounded-lg border text-xs font-medium text-left transition-all cursor-pointer',
                            videoCutSensitivity === sens
                              ? 'border-primary bg-primary/10'
                              : 'border-border hover:border-primary/40'
                          )}
                        >
                          <div className="font-bold">
                            {sens === 'low'
                              ? t('常规')
                              : sens === 'medium'
                                ? t('灵敏 (推荐)')
                                : t('极高 (防吞噬)')}
                          </div>
                          <div className="text-[10px] text-muted-foreground mt-0.5">
                            {sens === 'low'
                              ? t('仅抓取全片核心大场景')
                              : sens === 'medium'
                                ? t('标准分段挑选代表画面')
                                : t('救回 1.6 秒瞬态跑车特写')}
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* 画面识别精细度 */}
                  <div
                    className="space-y-1.5 pt-2 border-t border-border/30"
                    data-audit-field="videoSoftTokenBudget"
                  >
                    <div className="flex items-center justify-between">
                      <Label className="text-xs font-semibold text-foreground">
                        {t('画面识别精细度')}
                      </Label>
                      <span className="text-xs font-semibold text-primary">
                        {localVideoSoftTokenBudget <= 48 ? t('流畅极速') : t('高清精细')}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => handleCustomParamChange({ softTokenBudget: 48 })}
                        className={cn(
                          'p-2.5 rounded-lg border text-xs font-medium text-left transition-all cursor-pointer',
                          localVideoSoftTokenBudget <= 48
                            ? 'border-primary bg-primary/10'
                            : 'border-border hover:border-primary/40'
                        )}
                      >
                        <div className="font-bold text-primary">{t('流畅极速')}</div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">
                          {t('整理分析速度翻倍，适合批量整理与轻薄本')}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCustomParamChange({ softTokenBudget: 140 })}
                        className={cn(
                          'p-2.5 rounded-lg border text-xs font-medium text-left transition-all cursor-pointer',
                          localVideoSoftTokenBudget > 48
                            ? 'border-primary bg-primary/10'
                            : 'border-border hover:border-primary/40'
                        )}
                      >
                        <div className="font-bold">{t('高清精细')}</div>
                        <div className="text-[10px] text-muted-foreground mt-0.5">
                          {t('主体与微小细节识别更准，建议独立显卡开启')}
                        </div>
                      </button>
                    </div>
                  </div>

                  {/* 语音听写与音视频台词提取（仅受语音组件联动，与引擎档位无关） */}
                  <div className="pt-2 border-t border-border/30 space-y-4">
                    <div className="flex items-center gap-2">
                      <Mic className="h-4 w-4 text-primary shrink-0" />
                      <Label className="text-sm font-medium text-foreground">
                        {t('语音听写与音视频台词提取')}
                      </Label>
                    </div>
                    {(() => {
                      const asrField = resolvedFields?.['videoAsrDurationSec']
                      if (
                        !asrField ||
                        asrField.visible === false ||
                        (asrField.applicability !== 'cascaded_off' &&
                          asrField.applicability !== 'pending')
                      ) {
                        return null
                      }
                      return (
                        <TriStateFieldFeedback
                          field={asrField}
                          effectiveText={formatTriStateCellValue(
                            'videoAsrDurationSec',
                            asrField.effectiveValue
                          )}
                          desiredText={formatTriStateCellValue(
                            'videoAsrDurationSec',
                            asrField.desiredValue
                          )}
                          hasBoundWorkflow={hasBoundWorkflow}
                          onFixAction={onFixAction}
                        />
                      )
                    })()}
                    {isNonAudioVideoWorkflow && (
                      <div
                        data-testid="non-av-workflow-asr-hint"
                        className="rounded-md border border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                      >
                        {t('当前工作流暂不包含音视频文件，以下语音听写设置不会生效')}
                      </div>
                    )}
                    <div
                      data-testid="asr-sliders-container"
                      className={cn(
                        'space-y-4',
                        (isAsrCascadedOff || isNonAudioVideoWorkflow) && 'opacity-50'
                      )}
                    >
                      <div data-audit-field="videoAsrDurationSec">
                        <AsrDurationCapSlider
                          testIdPrefix="video-asr-cap"
                          mode="video_asr"
                          title={t('视频伴音台词识别上限')}
                          value={videoAsrCap}
                          zeroHintText={t('不提取台词')}
                          onChange={handleVideoAsrDurationChange}
                        />
                      </div>
                      <div data-audit-field="audioAnalysisDurationSec">
                        <AsrDurationCapSlider
                          testIdPrefix="audio-analysis-cap"
                          mode="audio_asr"
                          title={t('纯音频听写时长上限')}
                          value={audioAnalysisCap}
                          zeroHintText={t('不听写')}
                          onChange={handleAudioAnalysisDurationChange}
                          className="pt-3 border-t border-border/30"
                        />
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* 实时整理分析耗时预估图形化卡片与每个视频分析时长上限（独立隔离子组件，拖拽 60fps 丝滑且防抖提交） */}
            <div data-audit-field="videoAnalyzeDurationSec">
              <VideoAnalysisEstimateCard
                videoQuotaMax={videoQuotaMax}
                localVideoSoftTokenBudget={localVideoSoftTokenBudget}
                videoAsrCap={videoAsrCap}
                hasGpuPower={hasGpuPower}
                videoAnalyzeDurationSec={videoAnalyzeDurationSec}
                onDurationChange={handleVideoDurationChange}
                onNavigateTab={onNavigateTab}
              />
            </div>
          </div>
        </Card>
      )}

      {/* 4. 视觉语义搜索 (CLIP 跨模态通道，仅在双塔 classic_light 模式生效) */}
      {embeddingProfile === 'classic_light' && (
        <Card className="p-5" data-audit-field="clipTextEnabled">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-violet-500 shrink-0" />
                <Label className="text-sm font-medium text-foreground">
                  {t('文字直接找图')}
                  <HelpTooltip
                    content={t(
                      '在轻量模式下，用文字描述画面（如「红色的跑车」「左边的沙发」）直接找图片。低配设备关闭可节省内存。'
                    )}
                  />
                </Label>
              </div>
              <p className="text-[11px] text-muted-foreground mt-1.5 leading-snug">
                {t(
                  '开启后可用自然语言画面描述直接检索图片。注意：此通道仅检索纯图片画面，不影响文档、音视频台词与视频切片。'
                )}
              </p>
            </div>
            <Switch
              checked={clipTextEnabled}
              onCheckedChange={checked => handleParamChange('clipTextEnabled', checked)}
              aria-label={t('文字直接找图')}
            />
          </div>
        </Card>
      )}

      {/* 5. 语义索引状态看板与底层维护 (全局常驻) */}
      <Card className="p-5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <RefreshCw className="h-4 w-4 text-primary shrink-0" />
              <Label className="text-sm font-medium text-foreground">
                {t('语义索引状态与维护')}
              </Label>
            </div>
            <p className="text-[11px] text-muted-foreground mt-1.5 leading-snug">
              {rebuildError
                ? t('索引状态读取失败，可稍后重试或手动重建。')
                : rebuildCounts
                  ? t('待重建 {pending} 项 · 已就绪 {ready} 项 · 失败 {failed} 项', {
                      pending: rebuildCounts.pending + rebuildCounts.uncomputed,
                      ready: rebuildCounts.ready,
                      failed: rebuildCounts.failed
                    })
                  : t('正在读取索引状态…')}
            </p>
            <p className="text-[11px] text-muted-foreground mt-1 leading-snug">
              {t('当切换搜索引擎档位，或发现搜索结果不准确时，可手动触发全库索引重建。')}
            </p>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={isRebuilding}
            onClick={async () => {
              setIsRebuilding(true)
              try {
                await window.electronAPI?.runCanonicalMaintenance?.('settings_manual')
                const counts = await window.electronAPI?.getCanonicalRebuildCounts?.()
                if (counts) {
                  setRebuildCounts(counts)
                  setRebuildError(null)
                }
              } catch (err) {
                setRebuildError(err instanceof Error ? err.message : String(err))
              } finally {
                setIsRebuilding(false)
              }
            }}
          >
            <RefreshCw className={cn('h-3.5 w-3.5 mr-1.5', isRebuilding && 'animate-spin')} />
            {isRebuilding ? t('重建中…') : t('重建语义索引')}
          </Button>
        </div>
      </Card>
    </div>
  )
}

/** 兼容出口：属性类型仍从本模块统一导入（历史调用点零改动） */
export type { BasicAIEngineTabProps } from './BasicAIEngineTab.parts'
