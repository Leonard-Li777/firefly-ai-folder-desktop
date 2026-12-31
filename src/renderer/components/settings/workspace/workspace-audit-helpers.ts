/**
 * 工作目录「配置审计」与 Footer 动态状态栏共享辅助模块
 *
 * 单一事实源：统一维护参数展示名、值大白话格式化、全局插件状态文案、
 * 降级/级联简短徽标，以及跨 Tab 跳转后的目标配置项自动滚动与脉冲高亮 Hook。
 *
 * 【i18n 铁律】所有面向用户的文案一律使用静态字面量 `t('...')`，严禁传入变量。
 */
import { useEffect, useRef } from 'react'
import type { BaseAIConfig, TechnicalEngineParameters } from '@firefly/types'
import { t } from '@app/languages'
import { getOcrModelSizeLabel } from './TriStateFieldFeedback'
import type {
  DegradationReasonCode,
  InactiveReasonCode
} from '../../../lib/workspace-policy/workspace-ai-client'

export type AuditTargetTab =
  | 'basic_ai_engine'
  | 'content_extraction'
  | 'advanced_ai_prompts'
  | 'unit_recognition'
  | 'workspace_plugins'
  | 'ignore_rules'

/** 配置审计分组（含不可跨 Tab 跳转的目录分析规则组） */
export type AuditGroup = AuditTargetTab | 'directory_policy'

export type AuditFilterMode = 'all' | 'custom' | 'degraded'

/** 检索式引擎 Tab 纳入审计的参数键（reuseBasicAnalysisData 去重归属「文件内容萃取」） */
export const AUDIT_BASIC_AI_KEYS: readonly (keyof BaseAIConfig)[] = [
  'analysisMode',
  'videoCutSensitivity',
  'videoSoftTokenBudget',
  'videoQuotaMax',
  'videoAnalyzeDurationSec',
  'videoAsrDurationSec',
  'audioAnalysisDurationSec',
  'clipTextEnabled'
]

/** 文件内容萃取 Tab 纳入审计的参数键 */
export const AUDIT_CONTENT_EXTRACTION_KEYS: readonly (keyof TechnicalEngineParameters)[] = [
  'maxContentSizeKb',
  'extractPages',
  'maxDocumentOcrItems',
  'enableOfficeCover',
  'reuseBasicAnalysisData',
  'enableImageOcr',
  'ocrModelSize'
]

/** 生成式提示词 Tab 纳入审计的参数键 */
export const AUDIT_CUSTOM_PROMPTS_KEYS: readonly (keyof BaseAIConfig)[] = [
  'qualityScorePrompt',
  'tagGenerationPrompt'
]

/** 最小单元识别 Tab 纳入审计的参数键 */
export const AUDIT_UNIT_RECOGNITION_KEYS: readonly (keyof BaseAIConfig)[] = [
  'enableUnitRecognition',
  'unitRecognitionPrompt'
]

/** 目录分析规则摘要行键（仅生成式引擎开启后生效） */
export const AUDIT_DIRECTORY_NAMING_PATTERN_KEY = 'directory_naming_pattern'
export const AUDIT_DIRECTORY_ANALYSIS_STRATEGY_KEY = 'directory_analysis_strategy'

/** 准入规则摘要行键 */
export const AUDIT_ADMISSION_INCLUDE_KEY = 'admission_include_rules'
export const AUDIT_ADMISSION_EXCLUDE_KEY = 'admission_exclude_rules'

/** 统一获取配置项展示名（渲染期动态调用 t() 支持语言切换） */
export function getAuditFieldLabel(key: string): string {
  switch (key) {
    // 检索式引擎
    case 'analysisMode':
      return t('选择分析模式')
    case 'videoQuotaMax':
      return t('单视频最大抓图数量')
    case 'videoCutSensitivity':
      return t('镜头切换捕捉敏锐度')
    case 'videoSoftTokenBudget':
      return t('画面识别精细度')
    case 'videoAnalyzeDurationSec':
      return t('每个视频分析时长上限')
    case 'videoAsrDurationSec':
      return t('视频伴音台词识别上限')
    case 'audioAnalysisDurationSec':
      return t('纯音频听写时长上限')
    case 'clipTextEnabled':
      return t('文字直接找图')
    // 文件内容萃取
    case 'maxContentSizeKb':
      return t('正文提取大小上限')
    case 'extractPages':
      return t('PDF 文档正文提取页数')
    case 'maxDocumentOcrItems':
      return t('文档内嵌图片文字识别数量上限')
    case 'enableOfficeCover':
      return t('开启办公文档封面缩略图')
    case 'reuseBasicAnalysisData':
      return t('重新分析时复用数据')
    case 'enableImageOcr':
      return t('开启图片文字识别')
    case 'ocrModelSize':
      return t('文字识别清晰度')
    // 生成式提示词
    case 'qualityScorePrompt':
      return t('质量评分提示词')
    case 'tagGenerationPrompt':
      return t('标签与智能文件名生成提示词')
    // 最小单元识别
    case 'enableUnitRecognition':
      return t('启用最小单元识别')
    case 'unitRecognitionPrompt':
      return t('最小单元识别提示词')
    // 目录分析规则
    case AUDIT_DIRECTORY_NAMING_PATTERN_KEY:
      return t('智能文件名格式')
    case AUDIT_DIRECTORY_ANALYSIS_STRATEGY_KEY:
      return t('分析重点')
    // 准入规则
    case AUDIT_ADMISSION_INCLUDE_KEY:
      return t('文件包含规则')
    case AUDIT_ADMISSION_EXCLUDE_KEY:
      return t('专属排除规则')
    default:
      return getAuditPluginLabel(key)
  }
}

/** 获取目录插件展示名（与插件中心正名严格对齐） */
export function getAuditPluginLabel(pluginId: string): string {
  switch (pluginId) {
    case 'asr_sensevoice_onnx':
      return t('语音听写')
    case 'perception_nsfw':
      return t('内容安全识别')
    default:
      return pluginId
  }
}

/** 统一格式化四态表格单元格值（大白话 + 单位） */
export function formatAuditCellValue(key: string, v: unknown): string {
  if (typeof v === 'boolean') return v ? t('开启') : t('关闭')
  switch (key) {
    case 'analysisMode':
      return v === 'simple'
        ? t('标准分析')
        : v === 'quick_name'
          ? t('增强分析')
          : v === 'full'
            ? t('全面分析')
            : String(v ?? '')
    case 'videoCutSensitivity':
      return v === 'low'
        ? t('常规')
        : v === 'medium'
          ? t('灵敏 (推荐)')
          : v === 'high'
            ? t('极高 (防吞噬)')
            : String(v ?? '')
    case 'videoSoftTokenBudget': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return n <= 48 ? t('流畅极速') : t('高清精细')
    }
    case 'videoQuotaMax': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return `${n} ${t('张')}`
    }
    case 'videoAnalyzeDurationSec': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return `${Math.round(n / 60)} ${t('分钟')}`
    }
    case 'videoAsrDurationSec':
    case 'audioAnalysisDurationSec': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return `${n} ${t('秒')}`
    }
    case 'ocrModelSize':
      return getOcrModelSizeLabel(v === 'small' ? 'small' : 'tiny')
    case 'maxContentSizeKb': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return n <= 0 ? t('不限') : `${n} KB`
    }
    case 'extractPages': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      return n === -1 ? t('全本不限') : `${n} ${t('页')}`
    }
    case 'maxDocumentOcrItems': {
      const n = Number(v)
      if (!Number.isFinite(n)) return String(v ?? '')
      if (n === -1) return t('不限')
      if (n === 0) return t('关闭')
      return `${n} ${t('张')}`
    }
    case 'qualityScorePrompt':
    case 'tagGenerationPrompt':
    case 'unitRecognitionPrompt': {
      const text = typeof v === 'string' ? v.trim() : ''
      if (!text) return t('默认模板')
      return text.length > 24 ? `${text.slice(0, 24)}…` : text
    }
    default:
      return String(v ?? '')
  }
}

/** 格式化目录插件在全局插件中心的当前设置状态 */
export function formatGlobalPluginStateLabel(state?: {
  installed?: boolean
  active?: boolean
  error?: string | null
}): string {
  if (!state) return t('未安装')
  if (state.error) return t('组件异常')
  if (state.installed && state.active) return t('已启用')
  if (state.installed) return t('已安装未启用')
  return t('未安装')
}

/** 降级根因简短徽标文案（用于配置审计表「最终结算值」列） */
export function getShortDegradationBadge(reason?: DegradationReasonCode): string {
  switch (reason) {
    case 'free_tier_video_limit':
      return t('方案限制')
    case 'cpu_hardware_clamp':
      return t('硬件限制')
    case 'generative_ai_disabled':
      return t('生成式引擎未开')
    case 'gemma_unified_not_active':
      return t('需全模态引擎')
    case 'global_plugin_not_installed':
      return t('全局未安装')
    case 'global_plugin_inactive':
      return t('全局未启用')
    case 'global_plugin_error':
      return t('组件异常')
    case 'libreoffice_missing':
      return t('缺少办公套件')
    case 'ocr_disabled_cascade':
      return t('识别已关闭')
    default:
      return t('环境受限')
  }
}

/** 非激活/级联关闭简短徽标文案 */
export function getShortInactiveBadge(reason?: InactiveReasonCode): string {
  switch (reason) {
    case 'parent_plugin_off_by_user':
      return t('插件已关')
    case 'parent_plugin_unavailable':
      return t('插件未就绪')
    case 'ocr_disabled_cascade':
      return t('随上级关闭')
    case 'analysis_mode_cascade':
      return t('当前模式未启用')
    case 'unit_recognition_disabled_cascade':
      return t('最小单元已关')
    case 'plugin_downloading':
      return t('下载中')
    default:
      return t('已停用')
  }
}

const HIGHLIGHT_TRANSITION_CLASSES = ['transition-all', 'duration-500']
const HIGHLIGHT_RING_CLASSES = [
  'ring-2',
  'ring-primary/70',
  'ring-offset-2',
  'ring-offset-background'
]

/**
 * 跨 Tab 跳转或子路由锚点定位后的目标配置项自动滚动与高亮聚焦淡去 Hook
 * 目标控件容器需挂载 `data-audit-field="<fieldKey>"` 属性。
 */
export function useAuditFieldHighlight(
  containerRef: React.RefObject<HTMLElement | null>,
  highlightedFieldKey?: string | null,
  highlightSeq?: number,
  isActive = true,
  onComplete?: () => void
): void {
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  useEffect(() => {
    if (!isActive || !highlightedFieldKey || !containerRef.current) return
    const selector = `[data-audit-field="${highlightedFieldKey}"]`
    const el = containerRef.current.querySelector<HTMLElement>(selector)
    if (!el) return

    const existingClasses = Array.from(el.classList)
    const hasDestructiveBg = existingClasses.some(cls => cls.includes('bg-destructive'))
    const hasRounded = existingClasses.some(cls => /^rounded(-|$)/.test(cls))

    // 临时替换冲突的 transition-* / duration-* 类，淡出结束后原样恢复，避免污染非高亮态悬停动画
    const replacedTransitionClasses = existingClasses.filter(
      cls =>
        (/^transition(-|$)/.test(cls) && cls !== 'transition-all') ||
        (/^duration-/.test(cls) && cls !== 'duration-500')
    )
    const addedTransitionClasses = HIGHLIGHT_TRANSITION_CLASSES.filter(
      cls => !el.classList.contains(cls)
    )
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    const flashClass = hasDestructiveBg
      ? 'focus-highlight-flash-destructive'
      : 'focus-highlight-flash'

    const targetVisualClasses = [...HIGHLIGHT_RING_CLASSES, ...(hasRounded ? [] : ['rounded-xl'])]
    const addedVisualClasses = targetVisualClasses.filter(cls => !el.classList.contains(cls))

    let fadeTimer: number | undefined
    let cleanupTimer: number | undefined

    // 下一帧滚动确保 Tab 从 hidden 恢复可见后再计算位置，并在高亮生效后再开始 1.8s 计时
    const rafId = requestAnimationFrame(() => {
      el.scrollIntoView?.({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'center'
      })
      if (replacedTransitionClasses.length > 0) {
        el.classList.remove(...replacedTransitionClasses)
      }
      // 强制触发回流确保连续触发时闪烁动画从第 0 帧重新播放，且始终显式重新挂载 flashClass
      el.classList.remove(flashClass)
      void el.offsetWidth
      el.classList.add(...addedTransitionClasses, ...addedVisualClasses, flashClass)

      // 先移除高亮视觉类（保留过渡类实现 500ms 平滑淡去），过渡结束后再回收过渡类并通知完成
      fadeTimer = window.setTimeout(() => {
        el.classList.remove(...addedVisualClasses, flashClass)
        cleanupTimer = window.setTimeout(() => {
          el.classList.remove(...addedTransitionClasses)
          if (replacedTransitionClasses.length > 0) {
            el.classList.add(...replacedTransitionClasses)
          }
          onCompleteRef.current?.()
        }, 500)
      }, 1800)
    })

    return () => {
      cancelAnimationFrame(rafId)
      if (fadeTimer !== undefined) {
        window.clearTimeout(fadeTimer)
      }
      if (cleanupTimer !== undefined) {
        window.clearTimeout(cleanupTimer)
      }
      el.classList.remove(...addedVisualClasses, flashClass, ...addedTransitionClasses)
      if (replacedTransitionClasses.length > 0) {
        el.classList.add(...replacedTransitionClasses)
      }
    }
  }, [containerRef, highlightedFieldKey, highlightSeq, isActive])
}
