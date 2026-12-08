/**
 * 模块休眠节能胶囊与 Hover 透视卡片组件 (EnergyTransparencyBadge)
 * 遵循 L3 规格书: docs/specs/unified-module-hibernation-and-energy-transparency-spec.md §3.5
 *
 * 关键特性：
 * 1. 响应式布局：宽屏 (>= 1200px) 展示胶囊药丸，窄屏 (< 1200px) 自动收缩为纯图标；
 * 2. 状态驱动：节能中 (isEnergySaving) 采用清新浅绿，全常驻采用常规中性；
 * 3. 悬浮/点击展开大白话浮层：展示可用物理内存、运行中模块、已休眠模块、未决状态提示与异常模块重试入口；
 * 4. 底部提供「一键释放可休眠内存」单按钮，点击排空并弹 Toast。
 */

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { Leaf, Zap, RefreshCw, X, Loader2, Info, AlertTriangle } from 'lucide-react'
import { useHibernationStore, selectHibernationGauges } from '../../stores/hibernation-store'
import { toast } from './Toast'
import { t } from '../../../languages'
import { cn } from '../../lib/utils'

/**
 * 格式化字节大小为大白话字符串 (如 "380 MB", "1.8 GB")
 */
function formatMemoryBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`
  }
  return `${Math.round(mb)} MB`
}

/**
 * 获取模块大白话中文展示名
 */
function getModuleDisplayName(m: { id: string; i18nNameKey?: string }): string {
  if (m.i18nNameKey) {
    switch (m.i18nNameKey) {
      case '轻量CPU引擎':
        return t('轻量CPU引擎')
      case '本地大模型引擎':
      case '萤核AI引擎':
        return t('萤核AI引擎')
      case '语音识别与字幕提取':
        return t('语音识别与字幕提取')
      case '语音合成与朗读':
      case '极速语音朗读':
        return t('极速语音朗读')
      case '个性化声音克隆':
        return t('个性化声音克隆')
      default:
        return m.i18nNameKey
    }
  }
  switch (m.id) {
    case 'pocket-cpu-int8-onnx':
      return t('轻量CPU引擎')
    case 'firefly-ai-engine':
      return t('萤核AI引擎')
    case 'asr-sensevoice-onnx':
      return t('语音识别与字幕提取')
    case 'tts-m5-onnx':
      return t('极速语音朗读')
    case 'tts-moss-onnx':
      return t('个性化声音克隆')
    default:
      return m.id
  }
}

/**
 * 获取模块的内存占用字节数（优先实测与释放快照，兜底按规格元数据估算）
 */
function getModuleMemoryBytes(m: {
  id: string
  residentBytes?: number
  residentSample?: { bytes: number }
  lastReleased?: { bytes: number }
  lastReleasedBytes?: number
  estimatedMemoryBytes?: number
}): number {
  if (m.residentSample && m.residentSample.bytes > 0) return m.residentSample.bytes
  if (m.residentBytes && m.residentBytes > 0) return m.residentBytes
  if (m.lastReleased && m.lastReleased.bytes > 0) return m.lastReleased.bytes
  if (m.lastReleasedBytes && m.lastReleasedBytes > 0) return m.lastReleasedBytes
  if (m.estimatedMemoryBytes && m.estimatedMemoryBytes > 0) return m.estimatedMemoryBytes

  switch (m.id) {
    case 'firefly-ai-engine':
      return 1800 * 1024 * 1024
    case 'tts-m5-onnx':
      return 315 * 1024 * 1024
    case 'asr-sensevoice-onnx':
      return 250 * 1024 * 1024
    case 'tts-moss-onnx':
      return 450 * 1024 * 1024
    case 'pocket-cpu-int8-onnx':
      return 380 * 1024 * 1024
    default:
      return 0
  }
}

/**
 * 判断模块是否处于 draft 状态（draft 状态模块不显示在能耗透视弹层中）
 */
function isModuleDraft(m: { id: string; availability?: string }): boolean {
  if (m.availability === 'draft') return true
  if (m.id === 'pocket-cpu-int8-onnx') return true
  return false
}

export const EnergyTransparencyBadge: React.FC<{ className?: string }> = ({ className }) => {
  const [isOpen, setIsOpen] = useState(false)
  const [retryingTarget, setRetryingTarget] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState<{ bottom: number; right: number; maxHeight: number }>({
    bottom: 48,
    right: 16,
    maxHeight: 480
  })

  // R-20：整店订阅改稳定细粒度 selector，无关休眠 store 字段更新不再触发本徽章重渲染
  const snapshot = useHibernationStore(s => s.snapshot)
  const isReclaiming = useHibernationStore(s => s.isReclaiming)
  const reclaimAll = useHibernationStore(s => s.reclaimAll)
  const retryModule = useHibernationStore(s => s.retryModule)
  const subscribe = useHibernationStore(s => s.subscribe)

  // 挂载时订阅主进程广播
  useEffect(() => {
    const unsubscribe = subscribe()
    return () => {
      unsubscribe()
    }
  }, [subscribe])

  // 计算浮层坐标（始终悬浮在 Footer 触发按钮正上方，按动态 rem 尺寸防窄屏/矮屏溢出与遮挡）
  const updateCoords = useCallback(() => {
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect()
      const rootFontSize =
        typeof window !== 'undefined'
          ? parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
          : 16
      const margin = rootFontSize
      const popoverWidth = Math.min(26 * rootFontSize, Math.max(0, window.innerWidth - 2 * margin))
      const desiredRight = window.innerWidth - rect.right
      const maxRight = Math.max(margin, window.innerWidth - popoverWidth - margin)
      const availableAbove = rect.top - margin * 1.5
      setCoords({
        bottom: Math.max(margin, window.innerHeight - rect.top + 8),
        right: Math.max(margin, Math.min(desiredRight, maxRight)),
        maxHeight: Math.max(120, Math.min(540, availableAbove))
      })
    }
  }, [])

  useEffect(() => {
    if (isOpen) {
      updateCoords()
    }
  }, [isOpen, updateCoords])

  // 点击外部自动收起卡片，并在视口尺寸或滚动变化时实时重算坐标
  useEffect(() => {
    if (!isOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        buttonRef.current &&
        !buttonRef.current.contains(target) &&
        popoverRef.current &&
        !popoverRef.current.contains(target)
      ) {
        setIsOpen(false)
      }
    }
    const handleResizeOrScroll = () => {
      updateCoords()
    }

    document.addEventListener('mousedown', handleClickOutside)
    window.addEventListener('resize', handleResizeOrScroll)
    window.addEventListener('scroll', handleResizeOrScroll, true)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      window.removeEventListener('resize', handleResizeOrScroll)
      window.removeEventListener('scroll', handleResizeOrScroll, true)
    }
  }, [isOpen, updateCoords])

  // 纯函数派生仪表盘数据
  const gauges = useMemo(() => selectHibernationGauges(snapshot), [snapshot])

  // 过滤掉 draft 状态的模块（如处于草稿态的轻量CPU引擎，严禁在弹层中显示）
  const visibleModules = useMemo(
    () => (snapshot?.modules ?? []).filter(m => !isModuleDraft(m)),
    [snapshot?.modules]
  )

  const residentModules = useMemo(
    () =>
      visibleModules.filter(
        m => m.state === 'resident' || m.state === 'loading' || m.state === 'draining'
      ),
    [visibleModules]
  )
  const hibernatedModules = useMemo(
    () => visibleModules.filter(m => m.state === 'hibernated'),
    [visibleModules]
  )
  const errorModules = useMemo(
    () => visibleModules.filter(m => m.state === 'error'),
    [visibleModules]
  )

  const hibernatedCount = hibernatedModules.length
  // 汇总可见模块的实测/释放/估算内存占用
  const totalResidentBytes = useMemo(
    () => residentModules.reduce((sum, m) => sum + getModuleMemoryBytes(m), 0),
    [residentModules]
  )
  const totalSavedBytes = useMemo(
    () => hibernatedModules.reduce((sum, m) => sum + getModuleMemoryBytes(m), 0),
    [hibernatedModules]
  )

  // 一键释放全量空闲内存
  const handleReclaimAll = async () => {
    try {
      const res = await reclaimAll()
      if (res.success && res.releasedBytes > 0) {
        toast.success(t('已释放约 {size} 内存', { size: formatMemoryBytes(res.releasedBytes) }))
      } else {
        toast.info(t('所有可休眠模块均已处于节能状态'))
      }
    } catch {
      toast.error(t('释放模块内存失败'))
    }
  }

  // 重试异常模块
  const handleRetry = async (targetId: string) => {
    setRetryingTarget(targetId)
    try {
      const success = await retryModule(targetId)
      if (success) {
        toast.success(t('重试成功'))
      } else {
        toast.error(t('重试失败'))
      }
    } catch {
      toast.error(t('重试失败'))
    } finally {
      setRetryingTarget(null)
    }
  }

  return (
    <div className={cn('relative inline-flex items-center', className)} ref={containerRef}>
      {/* 底部 Footer 节能胶囊按钮 */}
      <button
        ref={buttonRef}
        type="button"
        data-testid="energy-badge-trigger"
        onClick={() => {
          updateCoords()
          setIsOpen(prev => !prev)
        }}
        className={cn(
          'flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium transition-all duration-200 cursor-pointer select-none',
          gauges.isEnergySaving
            ? 'bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25 shadow-sm'
            : 'bg-muted/40 hover:bg-muted/70 text-muted-foreground border border-border/40'
        )}
        title={
          gauges.isEnergySaving
            ? t('点击查看系统能耗管理看板（已休眠 {count} 个模块）', { count: hibernatedCount })
            : t('点击查看系统能耗管理看板（运行中）')
        }
      >
        {/* 始终展示能耗状态文字，避免小屏下隐藏成空白胶囊 */}
        <span className="inline whitespace-nowrap tracking-tight">
          {gauges.isEnergySaving
            ? t('🌿 节能中 · {count}个模块已休眠', { count: hibernatedCount })
            : t('⚡ 运行中')}
        </span>
      </button>

      {/* Hover / Click 浮动透视看板：通过 createPortal 挂载到 body，彻底消除父容器 overflow-hidden 截断与层叠上下文遮挡 */}
      {isOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            data-testid="energy-popover"
            role="dialog"
            aria-labelledby="energy-popover-title"
            style={{
              position: 'fixed',
              bottom: `${coords.bottom}px`,
              right: `${coords.right}px`,
              maxHeight: `${coords.maxHeight}px`,
              zIndex: 9999
            }}
            className="w-[min(26rem,calc(100vw-2rem))] rounded-xl border border-border/60 bg-popover/95 backdrop-blur-md text-popover-foreground shadow-2xl p-4 flex flex-col overflow-y-auto animate-in fade-in zoom-in-95 duration-150 select-none"
          >
            {/* 标题栏 */}
            <div className="flex items-start justify-between gap-2 pb-2.5 mb-3 border-b border-border/40 shrink-0">
              <div className="flex items-start gap-2 min-w-0 flex-1">
                <Leaf
                  className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <h4
                  id="energy-popover-title"
                  className="text-sm font-semibold text-foreground leading-snug i18n-wrap-text"
                >
                  {t('系统内存与能耗管理')}
                </h4>
              </div>
              <button
                type="button"
                aria-label={t('关闭')}
                onClick={() => setIsOpen(false)}
                className="shrink-0 p-1 -mr-1 -mt-0.5 rounded-md text-muted-foreground/60 hover:text-foreground hover:bg-muted/50 transition-colors cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            {/* 电脑当前可用内存透视：多语言下允许状态徽章自然换行，长句型译文可在胶囊内优雅折行 */}
            <div className="mb-3 px-3 py-2 rounded-lg bg-muted/40 border border-border/30 text-xs flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 shrink-0">
              <span className="text-foreground/85 font-medium leading-snug i18n-wrap-text tabular-nums">
                {t('电脑当前可用内存: {mem}', {
                  mem: formatMemoryBytes(snapshot?.availableMemoryBytes)
                })}
              </span>
              {snapshot?.isMemoryPressured ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-lg max-w-full bg-amber-500/10 text-amber-600 dark:text-amber-400 text-[11px] font-medium leading-snug i18n-wrap-text">
                  {t('(已触发低内存保护)')}
                </span>
              ) : hibernatedModules.length > 0 ? (
                <span className="inline-flex items-center px-2 py-0.5 rounded-lg max-w-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[11px] font-medium leading-snug i18n-wrap-text">
                  {t('(处于闲置节能)')}
                </span>
              ) : null}
            </div>

            {/* 模块列表分区：保底最小高度避免矮视口塌缩为 0px，同时常规视口保持内部独立滚动 */}
            <div className="space-y-3 min-h-[7.5rem] flex-1 overflow-y-auto pr-0.5 text-xs">
              {/* 🟢 正在内存运行 */}
              {residentModules.length > 0 && (
                <div>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-1.5">
                    <span className="flex items-center gap-1.5 min-w-0 font-medium text-foreground">
                      <span
                        className="w-2 h-2 rounded-full bg-emerald-500 inline-block shrink-0"
                        aria-hidden="true"
                      />
                      <span className="leading-snug i18n-wrap-text">{t('正在内存运行')}</span>
                    </span>
                    <span className="text-[11px] text-muted-foreground/85 font-normal max-w-full i18n-wrap-text tabular-nums">
                      {t('合计占用: 约 {size}', { size: formatMemoryBytes(totalResidentBytes) })}
                    </span>
                  </div>
                  <ul className="space-y-1.5">
                    {residentModules.map(m => {
                      const kindLabel =
                        (m.effectiveMemoryKind ?? m.defaultMemoryKind) === 'vram'
                          ? t('显存')
                          : t('内存')
                      const bytes = getModuleMemoryBytes(m)
                      return (
                        <li
                          key={m.id}
                          data-testid="energy-module-item"
                          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg bg-muted/25 px-2.5 py-1.5 border border-border/30"
                        >
                          <span className="flex items-start gap-1.5 min-w-0 flex-1 basis-32 text-foreground/85 leading-snug">
                            <span
                              className="mt-1.5 w-1.5 h-1.5 rounded-full bg-blue-500/70 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="i18n-wrap-text">{getModuleDisplayName(m)}</span>
                          </span>
                          <span
                            data-testid="energy-module-meta"
                            className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1 max-w-full tabular-nums"
                          >
                            <span className="text-[11px] text-muted-foreground max-w-full i18n-wrap-text text-right">
                              {t('约 {size} {kind}', {
                                size: formatMemoryBytes(bytes),
                                kind: kindLabel
                              })}
                            </span>
                            <span className="text-[10px] leading-none px-1.5 py-1 rounded-md bg-blue-500/10 text-blue-600 dark:text-sky-400 font-medium border border-blue-500/20 i18n-expand-fit">
                              {t('运行中')}
                            </span>
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              {/* 💤 已休眠节能 */}
              {hibernatedModules.length > 0 && (
                <div>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 mb-1.5">
                    <span className="flex items-center gap-1.5 min-w-0 font-medium text-muted-foreground">
                      <span className="shrink-0" aria-hidden="true">
                        💤
                      </span>
                      <span className="leading-snug i18n-wrap-text">{t('已休眠节能')}</span>
                    </span>
                    <span className="text-[11px] text-emerald-600 dark:text-emerald-400 font-medium max-w-full i18n-wrap-text tabular-nums">
                      {t('合计释放: 约 {size}', { size: formatMemoryBytes(totalSavedBytes) })}
                    </span>
                  </div>
                  <ul className="space-y-1.5">
                    {hibernatedModules.map(m => {
                      const kindLabel =
                        (m.effectiveMemoryKind ?? m.defaultMemoryKind) === 'vram'
                          ? t('显存')
                          : t('内存')
                      const bytes = getModuleMemoryBytes(m)
                      return (
                        <li
                          key={m.id}
                          data-testid="energy-module-item"
                          className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg bg-muted/25 px-2.5 py-1.5 border border-border/30"
                        >
                          <span className="flex items-start gap-1.5 min-w-0 flex-1 basis-32 text-foreground/85 leading-snug">
                            <span
                              className="mt-1.5 w-1.5 h-1.5 rounded-full bg-emerald-500/60 shrink-0"
                              aria-hidden="true"
                            />
                            <span className="i18n-wrap-text">{getModuleDisplayName(m)}</span>
                          </span>
                          <span
                            data-testid="energy-module-meta"
                            className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1 max-w-full tabular-nums"
                          >
                            <span className="text-[11px] text-emerald-600/90 dark:text-emerald-400/90 font-medium max-w-full i18n-wrap-text text-right">
                              {t('约 {size} {kind}', {
                                size: formatMemoryBytes(bytes),
                                kind: kindLabel
                              })}
                            </span>
                            <span className="text-[10px] leading-none px-1.5 py-1 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 font-medium border border-emerald-500/20 i18n-expand-fit">
                              {t('已释放')}
                            </span>
                          </span>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )}

              {/* ⚠️ 运行异常 */}
              {errorModules.length > 0 && (
                <div className="pt-2 border-t border-border/30">
                  <div className="font-medium text-amber-600 dark:text-amber-400 flex items-center gap-1.5 mb-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className="leading-snug i18n-wrap-text">
                      {t('运行异常 (点击可重试)')}
                    </span>
                  </div>
                  <ul className="space-y-1.5">
                    {errorModules.map(m => (
                      <li
                        key={m.id}
                        data-testid="energy-error-module-item"
                        className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 rounded-lg bg-amber-500/5 border border-amber-500/20 px-2.5 py-1.5"
                      >
                        <span className="flex items-start gap-1.5 min-w-0 flex-1 basis-32 text-foreground/85 leading-snug">
                          <span
                            className="mt-1.5 w-1.5 h-1.5 rounded-full bg-amber-500/80 shrink-0"
                            aria-hidden="true"
                          />
                          <span className="i18n-wrap-text">{getModuleDisplayName(m)}</span>
                        </span>
                        <button
                          type="button"
                          disabled={retryingTarget === m.id}
                          onClick={() => handleRetry(m.id)}
                          className="ml-auto max-w-full px-2 py-0.5 rounded-md bg-amber-500/10 hover:bg-amber-500/20 text-amber-600 dark:text-amber-400 font-medium text-xs transition-colors flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed disabled:opacity-60 i18n-expand-fit"
                        >
                          {retryingTarget === m.id && (
                            <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                          )}
                          <span>{t('重试')}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* 未决异常提示 */}
            {gauges.hasUncertainMemoryModules && (
              <div className="mt-2.5 px-2.5 py-1.5 rounded-lg bg-amber-500/10 text-amber-600 dark:text-amber-400 text-xs flex items-start gap-1.5 shrink-0">
                <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug i18n-wrap-text">{t('部分内存占用正在确认中')}</span>
              </div>
            )}

            {/* 底部大白话提示 */}
            <div className="mt-3 pt-2.5 border-t border-border/40 text-[11px] text-muted-foreground/80 leading-relaxed flex items-start gap-1.5 shrink-0">
              <Info className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span className="i18n-wrap-text">
                {t('闲置时自动休眠，首次使用短暂加载，后续无需等待。')}
              </span>
            </div>

            {/* 一键释放单按钮 */}
            <div className="mt-3 shrink-0">
              <button
                type="button"
                disabled={isReclaiming}
                onClick={handleReclaimAll}
                className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-medium text-xs leading-snug transition-colors shadow-sm disabled:opacity-50 cursor-pointer"
              >
                {isReclaiming ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                    <span className="i18n-wrap-text text-center">{t('正在释放...')}</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" />
                    <span className="i18n-wrap-text text-center">{t('一键释放可休眠内存')}</span>
                  </>
                )}
              </button>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
}
