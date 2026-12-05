/**
 * Footer 动态配置状态轮播栏 (`FooterConfigTicker`)
 *
 * 取代原有静态单一「分析模式」徽标，按 4 秒节奏纵向轮播当前工作目录的关键生效参数：
 * 1. 分析模式（标准分析 / 增强分析 / 全面分析）
 * 2. 视频分析档位（仅全模态底座生效时参与：极速归档 / 均衡搜索 / 深度寻帧 / 自定义）
 * 3. OCR 精度（极速识别 / 高清精识 / 已关闭）
 * 4. 复用数据（开启 / 关闭）
 * 5. 动态插播：自定义 N 项 / 受限降级 N 项（>0 时参与轮播）
 *
 * 交互：
 * - 鼠标悬停或键盘聚焦时暂停轮播，并在 Tooltip 一次性展示全部关键参数快照；
 * - 点击直达工作目录设置的「配置审计」Tab（若当前展示自定义或降级项，自动带入对应筛选视角）；
 * - 存在受限降级项时在右侧显示琥珀色惊叹号警示图标。
 *
 * 【i18n 铁律】所有 UI 文案均为静态字面量 `t('...')`，严禁传入变量。
 */
import React, { useEffect, useMemo, useState } from 'react'
import { AlertTriangle } from 'lucide-react'
import {
  BaseAIConfig,
  DEFAULT_UNBOUND_AI_CONFIG,
  parseWorkspaceConfig,
  WorkspaceDirectory
} from '@firefly/types'
import { mapIntentToParameters, resolveVideoAnalysisProfile } from '@firefly/shared'
import { t } from '@app/languages'
import { cn } from '../../lib/utils'
import {
  computeLocalEffectiveConfig,
  type WorkspaceRuntimeContextSnapshot
} from '../../lib/workspace-policy/workspace-ai-client'
import { getOcrModelSizeLabel } from '../settings/workspace/TriStateFieldFeedback'
import { prefetchWorkspaceSettingsDialog } from '../../lib/workspace-settings-prefetch'

export type FooterAuditTargetTab = 'config_audit' | 'config_audit:custom' | 'config_audit:degraded'

export interface FooterConfigTickerProps {
  currentWorkspace: WorkspaceDirectory | null
  runtimeSnapshot: WorkspaceRuntimeContextSnapshot | null
  fallbackAnalysisMode?: string
  onOpenConfigAudit: (targetTab: FooterAuditTargetTab) => void
}

interface TickerItem {
  id: string
  label: string
  value: string
  toneClass: string
  targetTab: FooterAuditTargetTab
}

const TICKER_INTERVAL_MS = 4000

function getVideoProfileLabel(profile: string): string {
  switch (profile) {
    case 'fast_archive':
      return t('极速归档')
    case 'balanced':
      return t('均衡搜索')
    case 'deep_footage':
      return t('深度寻帧')
    default:
      return t('自定义')
  }
}

export const FooterConfigTicker: React.FC<FooterConfigTickerProps> = ({
  currentWorkspace,
  runtimeSnapshot,
  fallbackAnalysisMode,
  onOpenConfigAudit
}) => {
  const [activeIndex, setActiveIndex] = useState(0)
  const [isPaused, setIsPaused] = useState(false)

  const parsedConfig = useMemo(() => {
    if (!currentWorkspace) return null
    return parseWorkspaceConfig(currentWorkspace.workspace_config)
  }, [currentWorkspace?.workspace_config])

  const resolved = useMemo(() => {
    if (!parsedConfig || parsedConfig.status !== 'ready') return null
    return computeLocalEffectiveConfig({
      parsedConfig,
      runtimeSnapshot
    })
  }, [parsedConfig, runtimeSnapshot])

  const { items, degradedCount } = useMemo<{ items: TickerItem[]; degradedCount: number }>(() => {
    if (!currentWorkspace || !parsedConfig || parsedConfig.status !== 'ready' || !resolved) {
      return { items: [], degradedCount: 0 }
    }

    const effective = resolved.effectiveParams
    const list: TickerItem[] = []

    // 1. 分析模式
    const mode = effective.analysisMode ?? fallbackAnalysisMode ?? 'quick_name'
    const modeText =
      mode === 'simple' ? t('标准分析') : mode === 'quick_name' ? t('增强分析') : t('全面分析')
    const modeTone =
      mode === 'simple'
        ? 'text-orange-600 bg-orange-500/10 dark:text-orange-400'
        : mode === 'quick_name'
          ? 'text-blue-600 bg-blue-500/10 dark:text-blue-400'
          : 'text-green-600 bg-green-500/10 dark:text-green-400'
    list.push({
      id: 'analysis_mode',
      label: t('分析'),
      value: modeText,
      toneClass: modeTone,
      targetTab: 'config_audit'
    })

    // 2. 视频分析三档模式（仅全模态底座生效时参与轮播）
    if (runtimeSnapshot?.globalEmbeddingProfile === 'gemma_unified') {
      const baseDerived: BaseAIConfig = parsedConfig.baseAIConfig
        ? { ...DEFAULT_UNBOUND_AI_CONFIG, ...parsedConfig.baseAIConfig }
        : parsedConfig.intent
          ? { ...DEFAULT_UNBOUND_AI_CONFIG, ...mapIntentToParameters(parsedConfig.intent) }
          : DEFAULT_UNBOUND_AI_CONFIG
      const videoProfile = resolveVideoAnalysisProfile(
        {
          videoQuotaMax: effective.videoQuotaMax,
          videoCutSensitivity: effective.videoCutSensitivity,
          videoSoftTokenBudget: effective.videoSoftTokenBudget,
          videoAsrDurationSec: effective.videoAsrDurationSec
        },
        {
          videoQuotaMax: baseDerived.videoQuotaMax,
          videoCutSensitivity: baseDerived.videoCutSensitivity,
          videoSoftTokenBudget: baseDerived.videoSoftTokenBudget,
          videoAsrDurationSec: baseDerived.videoAsrDurationSec
        }
      )
      list.push({
        id: 'video_profile',
        label: t('视频'),
        value: getVideoProfileLabel(videoProfile),
        toneClass: 'text-indigo-600 bg-indigo-500/10 dark:text-indigo-400',
        targetTab: 'config_audit'
      })
    }

    // 3. OCR 精度（沿用用户确认的「OCR」共识命名）
    const imageOcrEnabled = effective.enableImageOcr !== false
    const ocrValue = imageOcrEnabled
      ? getOcrModelSizeLabel(effective.ocrModelSize === 'small' ? 'small' : 'tiny')
      : t('已关闭')
    list.push({
      id: 'ocr',
      label: t('OCR'),
      value: ocrValue,
      toneClass: imageOcrEnabled
        ? 'text-cyan-700 bg-cyan-500/10 dark:text-cyan-400'
        : 'text-muted-foreground bg-muted/60',
      targetTab: 'config_audit'
    })

    // 4. 是否复用数据
    const reuseEnabled = effective.reuseBasicAnalysisData !== false
    list.push({
      id: 'reuse_data',
      label: t('复用数据'),
      value: reuseEnabled ? t('开启') : t('关闭'),
      toneClass: reuseEnabled
        ? 'text-emerald-700 bg-emerald-500/10 dark:text-emerald-400'
        : 'text-muted-foreground bg-muted/60',
      targetTab: 'config_audit'
    })

    // 5. 动态插播：自定义项 / 受限降级项
    const customCount = resolved.summary.userCustomCount
    if (customCount > 0) {
      list.push({
        id: 'custom_count',
        label: t('自定义'),
        value: t('{count} 项', { count: customCount }),
        toneClass: 'text-purple-700 bg-purple-500/10 dark:text-purple-300',
        targetTab: 'config_audit:custom'
      })
    }

    const degCount = resolved.summary.degradedCount
    if (degCount > 0) {
      list.push({
        id: 'degraded_count',
        label: t('受限降级'),
        value: t('{count} 项', { count: degCount }),
        toneClass: 'text-amber-700 bg-amber-500/15 dark:text-amber-300',
        targetTab: 'config_audit:degraded'
      })
    }

    return { items: list, degradedCount: degCount }
  }, [currentWorkspace, parsedConfig, resolved, runtimeSnapshot, fallbackAnalysisMode])

  // 项数变化时安全钳制索引
  useEffect(() => {
    setActiveIndex(prev => (items.length === 0 ? 0 : prev % items.length))
  }, [items.length])

  // 4 秒周期轮播，悬停/聚焦时暂停
  useEffect(() => {
    if (isPaused || items.length <= 1) return
    const timer = window.setInterval(() => {
      setActiveIndex(prev => (prev + 1) % items.length)
    }, TICKER_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [isPaused, items.length])

  // 无活动工作目录或未就绪时：静态入口
  if (items.length === 0) {
    return (
      <button
        type="button"
        data-testid="footer-config-ticker"
        onMouseEnter={prefetchWorkspaceSettingsDialog}
        onFocus={prefetchWorkspaceSettingsDialog}
        onClick={() => onOpenConfigAudit('config_audit')}
        className="text-xs text-muted-foreground opacity-70 hover:opacity-100 cursor-pointer transition-opacity"
        title={t('点击打开工作目录配置审计')}
      >
        <span className="font-semibold px-1.5 py-0.5 rounded bg-muted/60 text-muted-foreground">
          {t('配置审计')}
        </span>
      </button>
    )
  }

  const currentItem = items[activeIndex % items.length]
  const tooltipText = [
    currentWorkspace
      ? t('当前工作目录：{name}', { name: currentWorkspace.name })
      : t('当前工作目录配置'),
    ...items.map(it => `${it.label}：${it.value}`),
    t('点击直达配置审计')
  ].join('\n')

  return (
    <button
      type="button"
      data-testid="footer-config-ticker"
      onMouseEnter={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onMouseLeave={() => setIsPaused(false)}
      onFocus={() => {
        setIsPaused(true)
        prefetchWorkspaceSettingsDialog()
      }}
      onBlur={() => setIsPaused(false)}
      onClick={() => onOpenConfigAudit(currentItem.targetTab)}
      title={tooltipText}
      className="group inline-flex items-center gap-1.5 text-xs opacity-85 hover:opacity-100 cursor-pointer transition-opacity min-w-0 max-w-[260px] overflow-hidden"
    >
      <span
        key={currentItem.id}
        className={cn(
          'inline-flex flex-1 min-w-0 items-center gap-1 font-semibold px-2 py-0.5 rounded overflow-hidden justify-center whitespace-nowrap transition-all duration-300 animate-in fade-in slide-in-from-bottom-1',
          currentItem.toneClass
        )}
      >
        <span className="opacity-75 font-medium shrink-0 max-w-[110px] truncate">
          {currentItem.label}
        </span>
        <span className="opacity-45 shrink-0">·</span>
        <span className="min-w-0 truncate">{currentItem.value}</span>
      </span>
      {degradedCount > 0 && (
        <span
          data-testid="footer-config-degraded-dot"
          className="inline-flex items-center text-amber-500 shrink-0"
          aria-hidden="true"
        >
          <AlertTriangle className="h-3.5 w-3.5" />
        </span>
      )}
    </button>
  )
}

export default FooterConfigTicker
