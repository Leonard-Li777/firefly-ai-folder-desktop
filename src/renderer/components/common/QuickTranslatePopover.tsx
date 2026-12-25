/**
 * 公用快速离线翻译图标按钮与浮窗（配套 TTSActionGroup 使用）
 * apps/desktop/src/renderer/components/common/QuickTranslatePopover.tsx
 *
 * 行为约定：
 * - 位于公用 TTS 按钮组控件前，点击弹出轻量化翻译小窗；
 * - 未安装/未启用「通用离线翻译」插件（video_ai_bilingual_subtitle）时，在小窗内提示并提供跳转插件中心按钮；
 * - 已安装时单次仅传入当前模型支持的最大字符数（2000 字），暂不支持更多翻译与增量翻译；
 * - 翻译完成后点亮小窗底部的 TTS 按钮组控件，支持直接朗读译文。
 */

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { MaterialIcon, cn } from '../../lib/utils'
import { useVoerkaI18n } from '@voerkai18n/react'
import i18nScope from '@app/languages'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { useSettingsStore } from '../../stores/settings-store'
import { getEditionPolicy } from '../../../shared/edition/index'

/** 与主进程 HY-MT3-1.8B (--ctx-size 8192) 单次翻译安全最大输入字符数保持一致 */
export const QUICK_TRANSLATE_MAX_CHARS = 2000

const TRANSLATION_PLUGIN_MODULE_ID = 'video_ai_bilingual_subtitle'

const FLOATING_WIDTH = 400
const FLOATING_ESTIMATED_HEIGHT = 280
const VIEWPORT_MARGIN = 12
const ANCHOR_GAP = 10

const TARGET_LANG_OPTIONS = [
  { code: 'zh-CN', label: '简体中文' }, // i18n-ignore
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' }, // i18n-ignore
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'es', label: 'Español' },
  { code: 'pt', label: 'Português' },
  { code: 'ru', label: 'Русский' },
  { code: 'ar', label: 'العربية' }
] as const

/** 将软件界面语言代码（如 zh-CN / en-US / ja-JP）映射为翻译目标语言选项 */
export function resolveUiTargetLang(uiLanguage?: string | null): string {
  const normalized = (uiLanguage || '').trim().toLowerCase()
  if (!normalized) return 'zh-CN'
  if (normalized.startsWith('zh')) return 'zh-CN'
  if (normalized.startsWith('en')) return 'en'
  if (normalized.startsWith('ja')) return 'ja'
  if (normalized.startsWith('ko')) return 'ko'
  if (normalized.startsWith('fr')) return 'fr'
  if (normalized.startsWith('de')) return 'de'
  if (normalized.startsWith('es')) return 'es'
  if (normalized.startsWith('pt')) return 'pt'
  if (normalized.startsWith('ru')) return 'ru'
  if (normalized.startsWith('ar')) return 'ar'
  return 'zh-CN'
}

/** 计算翻译浮窗初始锚点位置：优先停靠在翻译按钮左侧或右侧，默认避免遮挡下方原文 */
function computeAnchorPosition(triggerEl: HTMLElement | null): { x: number; y: number } {
  if (typeof window === 'undefined') return { x: 24, y: 24 }
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 800
  const panelWidth = Math.min(FLOATING_WIDTH, Math.max(260, vw - VIEWPORT_MARGIN * 2))
  const clampX = (x: number) =>
    Math.round(Math.max(VIEWPORT_MARGIN, Math.min(x, vw - panelWidth - VIEWPORT_MARGIN)))
  const clampY = (y: number) =>
    Math.round(
      Math.max(VIEWPORT_MARGIN, Math.min(y, vh - FLOATING_ESTIMATED_HEIGHT - VIEWPORT_MARGIN))
    )

  if (!triggerEl) {
    return { x: clampX(vw - panelWidth - 24), y: clampY(72) }
  }

  const rect = triggerEl.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0 && rect.left === 0 && rect.top === 0) {
    return { x: 24, y: 24 }
  }

  const spaceRight = vw - rect.right - VIEWPORT_MARGIN
  const spaceLeft = rect.left - VIEWPORT_MARGIN

  // 优先放在按钮右侧或左侧（空间充足的一侧），避免盖住按钮正下方的原文内容
  if (spaceRight >= panelWidth + ANCHOR_GAP) {
    return {
      x: clampX(rect.right + ANCHOR_GAP),
      y: clampY(rect.top - 8)
    }
  }
  if (spaceLeft >= panelWidth + ANCHOR_GAP) {
    return {
      x: clampX(rect.left - panelWidth - ANCHOR_GAP),
      y: clampY(rect.top - 8)
    }
  }

  // 左右空间均不足时，优先放在按钮上方，其次放在按钮下方
  if (rect.top - VIEWPORT_MARGIN >= FLOATING_ESTIMATED_HEIGHT + ANCHOR_GAP) {
    return {
      x: clampX(rect.right - panelWidth),
      y: Math.max(VIEWPORT_MARGIN, Math.round(rect.top - FLOATING_ESTIMATED_HEIGHT - ANCHOR_GAP))
    }
  }

  return {
    x: clampX(rect.right - panelWidth),
    y: clampY(rect.bottom + ANCHOR_GAP)
  }
}

export interface QuickTranslateButtonProps {
  /** 待翻译原文 */
  text: string
  /** 是否紧凑模式 */
  compact?: boolean
  /** 在翻译小窗底部渲染 TTS 按钮组（由调用方注入，避免循环依赖） */
  renderTtsControls: (translatedText: string, targetLang: string) => React.ReactNode
}

export const QuickTranslateButton: React.FC<QuickTranslateButtonProps> = ({
  text,
  compact = false,
  renderTtsControls
}) => {
  const { t, activeLanguage } = useVoerkaI18n(i18nScope)
  const configuredLanguage = useSettingsStore(s => s.config?.language)
  const modules = usePluginCenterStore(s => s.modules)
  const openPluginCenter = usePluginCenterStore(s => s.openOverlay)

  const defaultUiTargetLang = useMemo(
    () => resolveUiTargetLang(configuredLanguage || activeLanguage),
    [configuredLanguage, activeLanguage]
  )

  const hasActiveTranslationPlugin = useMemo(() => {
    return (modules || []).some(
      m => m.id === TRANSLATION_PLUGIN_MODULE_ID && m.install_state === 'active'
    )
  }, [modules])

  const trimmedText = useMemo(() => (text || '').trim(), [text])
  const isTruncated = trimmedText.length > QUICK_TRANSLATE_MAX_CHARS
  const clippedText = useMemo(
    () => (isTruncated ? trimmedText.slice(0, QUICK_TRANSLATE_MAX_CHARS) : trimmedText),
    [trimmedText, isTruncated]
  )

  const [isOpen, setIsOpen] = useState(false)
  const [targetLang, setTargetLang] = useState<string>(defaultUiTargetLang)
  const [isCheckingPlugin, setIsCheckingPlugin] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [translatedText, setTranslatedText] = useState('')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [backendPluginMissing, setBackendPluginMissing] = useState(false)
  const [copied, setCopied] = useState(false)
  const [position, setPosition] = useState<{ x: number; y: number }>({ x: 24, y: 24 })
  const [isDragging, setIsDragging] = useState(false)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const dragStateRef = useRef<{
    startMouseX: number
    startMouseY: number
    startX: number
    startY: number
  } | null>(null)
  const requestSeqRef = useRef(0)

  const runTranslate = useCallback(
    async (lang: string) => {
      if (!clippedText) return
      const seq = ++requestSeqRef.current
      setIsLoading(true)
      setErrorMsg(null)
      setBackendPluginMissing(false)
      setTranslatedText('')

      try {
        const api = window.electronAPI?.translation
        if (!api?.translateText) {
          if (seq !== requestSeqRef.current) return
          setErrorMsg(t('当前环境暂不支持离线翻译接口'))
          return
        }
        const res = await api.translateText({
          text: clippedText,
          targetLang: lang
        })
        if (seq !== requestSeqRef.current) return

        if (res.success && res.translatedText) {
          setTranslatedText(res.translatedText)
        } else if (res.errorCode === 'PLUGIN_NOT_INSTALLED') {
          setBackendPluginMissing(true)
        } else {
          setErrorMsg(res.error || t('翻译失败，请确认本地 AI 引擎已启动后重试'))
        }
      } catch (err) {
        if (seq !== requestSeqRef.current) return
        setErrorMsg(err instanceof Error ? err.message : t('翻译失败，请稍后重试'))
      } finally {
        if (seq === requestSeqRef.current) {
          setIsLoading(false)
        }
      }
    },
    [clippedText, t]
  )

  // 打开小窗时以当前界面语言作为默认目标语，定位到翻译按钮旁并触发翻译
  const handleOpen = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!trimmedText) return
    if (isOpen) {
      handleClose()
      return
    }
    const nextLang = defaultUiTargetLang
    setPosition(computeAnchorPosition(triggerRef.current))
    setTargetLang(nextLang)
    setTranslatedText('')
    setErrorMsg(null)
    setBackendPluginMissing(false)
    setCopied(false)
    setIsOpen(true)

    if (hasActiveTranslationPlugin) {
      setIsCheckingPlugin(false)
      void runTranslate(nextLang)
      return
    }

    if (typeof window !== 'undefined' && window.electronAPI) {
      const seq = ++requestSeqRef.current
      setIsCheckingPlugin(true)
      try {
        await usePluginCenterStore.getState().loadModules()
        if (seq !== requestSeqRef.current) return
        const refreshed = usePluginCenterStore.getState().modules || []
        const nowActive = refreshed.some(
          m => m.id === TRANSLATION_PLUGIN_MODULE_ID && m.install_state === 'active'
        )
        setIsCheckingPlugin(false)
        if (nowActive) {
          void runTranslate(nextLang)
        }
      } catch {
        if (seq === requestSeqRef.current) {
          setIsCheckingPlugin(false)
        }
      }
    }
  }

  const handleClose = useCallback(() => {
    requestSeqRef.current += 1
    dragStateRef.current = null
    setIsDragging(false)
    setIsOpen(false)
    setIsCheckingPlugin(false)
    setIsLoading(false)
  }, [])

  // 顶部栏拖动浮窗
  const handleDragStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      const target = e.target as HTMLElement | null
      if (target?.closest('button, select, option, input, a')) return
      e.preventDefault()
      e.stopPropagation()
      dragStateRef.current = {
        startMouseX: e.clientX,
        startMouseY: e.clientY,
        startX: position.x,
        startY: position.y
      }
      setIsDragging(true)
    },
    [position.x, position.y]
  )

  useEffect(() => {
    if (!isDragging) return
    const onMouseMove = (e: MouseEvent) => {
      const drag = dragStateRef.current
      if (!drag) return
      const vw = window.innerWidth || 1280
      const vh = window.innerHeight || 800
      const dialogWidth = dialogRef.current?.offsetWidth || FLOATING_WIDTH
      const nextX = Math.round(
        Math.max(
          VIEWPORT_MARGIN,
          Math.min(drag.startX + (e.clientX - drag.startMouseX), vw - dialogWidth - VIEWPORT_MARGIN)
        )
      )
      const nextY = Math.round(
        Math.max(
          VIEWPORT_MARGIN,
          Math.min(drag.startY + (e.clientY - drag.startMouseY), vh - 48 - VIEWPORT_MARGIN)
        )
      )
      setPosition({ x: nextX, y: nextY })
    }
    const onMouseUp = () => {
      dragStateRef.current = null
      setIsDragging(false)
    }
    window.addEventListener('mousemove', onMouseMove)
    window.addEventListener('mouseup', onMouseUp)
    return () => {
      window.removeEventListener('mousemove', onMouseMove)
      window.removeEventListener('mouseup', onMouseUp)
    }
  }, [isDragging])

  // Esc 关闭小窗
  useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        handleClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [isOpen, handleClose])

  const handleLangChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const nextLang = e.target.value
    setTargetLang(nextLang)
    if (hasActiveTranslationPlugin && !backendPluginMissing) {
      void runTranslate(nextLang)
    }
  }

  const handleGoPluginCenter = (e: React.MouseEvent) => {
    e.stopPropagation()
    handleClose()
    void openPluginCenter({ focusSlot: 'general' })
  }

  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!translatedText) return
    try {
      await navigator.clipboard?.writeText(translatedText)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // ignore clipboard errors
    }
  }

  const showInstallGuide =
    !isCheckingPlugin && (!hasActiveTranslationPlugin || backendPluginMissing)
  const isTranslationReady =
    !isCheckingPlugin && !showInstallGuide && !isLoading && Boolean(translatedText.trim())

  // 萤核千寻（search_free）不承载离线翻译插件，全局隐藏翻译按钮与浮窗
  if (!getEditionPolicy().hasCapability('subtitle_translation')) {
    return null
  }

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid="tts-quick-translate-btn"
        onClick={handleOpen}
        disabled={!trimmedText}
        title={t('翻译当前文本')}
        aria-label={t('翻译当前文本')}
        className={cn(
          'inline-flex items-center justify-center rounded-md border border-border/80 bg-background/90 shadow-2xs backdrop-blur-xs text-muted-foreground hover:text-foreground hover:bg-muted/60 hover:border-border transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer',
          isOpen && 'border-primary/60 text-primary bg-primary/10',
          compact ? 'px-1.5 py-1' : 'px-1.5 py-1'
        )}
      >
        <MaterialIcon icon="translate" className="text-[14px]" />
      </button>

      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="false"
            aria-label={t('文本翻译')}
            data-testid="quick-translate-dialog"
            onClick={e => e.stopPropagation()}
            style={{ left: position.x, top: position.y }}
            className={cn(
              'fixed z-[75] w-[400px] max-w-[calc(100vw-24px)] rounded-xl border border-border bg-popover/95 backdrop-blur-md text-popover-foreground shadow-2xl flex flex-col overflow-hidden',
              isDragging && 'select-none shadow-primary/15'
            )}
          >
            {/* 顶部栏（支持按住拖动） */}
            <div
              data-testid="quick-translate-drag-handle"
              onMouseDown={handleDragStart}
              className="flex items-center justify-between gap-2 px-3.5 py-2 border-b border-border/60 bg-muted/30 cursor-move select-none"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <MaterialIcon
                  icon="drag_indicator"
                  className="text-[14px] text-muted-foreground/70 shrink-0"
                />
                <MaterialIcon icon="translate" className="text-[15px] text-primary shrink-0" />
                <span className="text-xs font-semibold truncate">{t('文本翻译')}</span>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {!showInstallGuide && (
                  <select
                    data-testid="quick-translate-lang-select"
                    value={targetLang}
                    onChange={handleLangChange}
                    disabled={isLoading}
                    aria-label={t('目标语言')}
                    className="h-6 rounded border border-border bg-background px-1.5 text-[11px] text-foreground focus:outline-none focus:ring-1 focus:ring-primary disabled:opacity-50 cursor-pointer"
                  >
                    {TARGET_LANG_OPTIONS.map(opt => (
                      <option key={opt.code} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  data-testid="quick-translate-close-btn"
                  onClick={handleClose}
                  title={t('关闭')}
                  className="inline-flex items-center justify-center rounded-md p-1 text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors cursor-pointer"
                >
                  <MaterialIcon icon="close" className="text-[15px]" />
                </button>
              </div>
            </div>

            {/* 主内容区 */}
            <div className="p-4 space-y-3 max-h-[55vh] overflow-y-auto">
              {showInstallGuide ? (
                <div
                  data-testid="quick-translate-plugin-missing"
                  className="flex flex-col items-center justify-center text-center py-6 px-3 space-y-3"
                >
                  <div className="w-10 h-10 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                    <MaterialIcon icon="translate" className="text-[20px]" />
                  </div>
                  <p className="text-xs text-muted-foreground leading-relaxed max-w-sm">
                    {t('尚未安装「通用离线翻译」插件，安装后即可在本地离线翻译文本与字幕。')}
                  </p>
                  <button
                    type="button"
                    data-testid="quick-translate-open-plugin-center-btn"
                    onClick={handleGoPluginCenter}
                    className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
                  >
                    <MaterialIcon icon="extension" className="text-[14px]" />
                    <span>{t('前往插件中心安装')}</span>
                  </button>
                </div>
              ) : (
                <>
                  {isTruncated && (
                    <div
                      data-testid="quick-translate-truncated-notice"
                      className="flex items-start gap-1.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
                    >
                      <MaterialIcon icon="info" className="text-[14px] shrink-0 mt-0.5" />
                      <span>
                        {t(
                          '文本超出当前模型单次最大支持长度（{max} 字），仅翻译前 {max} 字，暂不支持更多翻译与增量翻译。',
                          { max: QUICK_TRANSLATE_MAX_CHARS }
                        )}
                      </span>
                    </div>
                  )}

                  {isCheckingPlugin || isLoading ? (
                    <div
                      data-testid="quick-translate-loading"
                      className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground"
                    >
                      <MaterialIcon
                        icon="refresh"
                        className="text-[16px] animate-spin text-primary"
                      />
                      <span>{t('正在调用本地翻译模型...')}</span>
                    </div>
                  ) : errorMsg ? (
                    <div
                      data-testid="quick-translate-error"
                      className="flex flex-col items-center justify-center py-6 space-y-2.5 text-center"
                    >
                      <p className="text-xs text-destructive leading-relaxed">{errorMsg}</p>
                      <button
                        type="button"
                        onClick={() => void runTranslate(targetLang)}
                        className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs hover:bg-muted/60 transition-colors cursor-pointer"
                      >
                        <MaterialIcon icon="refresh" className="text-[13px]" />
                        <span>{t('重试')}</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      data-testid="quick-translate-result"
                      className="text-xs leading-relaxed text-foreground whitespace-pre-wrap break-words select-text"
                    >
                      {translatedText}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* 底部工具栏：翻译完成后点亮 TTS 按钮组 */}
            <div className="flex items-center justify-between gap-2 px-4 py-2.5 border-t border-border/60 bg-muted/15">
              <button
                type="button"
                data-testid="quick-translate-copy-btn"
                onClick={handleCopy}
                disabled={!isTranslationReady}
                className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-background px-2 py-1 text-[11px] text-muted-foreground hover:text-foreground hover:bg-muted/60 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <MaterialIcon icon={copied ? 'check' : 'content_copy'} className="text-[13px]" />
                <span>{copied ? t('已复制') : t('复制译文')}</span>
              </button>

              <div
                data-testid="quick-translate-tts-wrapper"
                data-tts-ready={isTranslationReady ? 'true' : 'false'}
                aria-disabled={!isTranslationReady}
                className={cn(
                  'transition-opacity duration-200',
                  isTranslationReady ? 'opacity-100' : 'opacity-40 pointer-events-none select-none'
                )}
              >
                {renderTtsControls(isTranslationReady ? translatedText : '', targetLang)}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  )
}
