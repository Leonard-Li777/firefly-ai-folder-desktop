import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { cn } from '../../../lib/utils'
import { PersistentTooltip } from '../PersistentTooltip'
import { observeElementResize } from '../SplitPane/resize-state'

export interface Step {
  key: string
  label: string
  path: string
  /** Material Icon 名称字符串 */
  icon: string
  /** 可选：Step 右上角的徽章数量（>0 时显示橙色脉冲徽章） */
  badgeCount?: number
  /** 可选：持久性提示的 ID（用于 localStorage 持久化关闭） */
  tooltipId?: string
  /** 可选：持久性提示的内容文本 */
  tooltipContent?: string
  /** 可选：手动控制提示的显示隐藏 */
  tooltipVisible?: boolean
  /** 可选：指示气泡的位置，支持 top / bottom / left / right，默认 bottom */
  tooltipPosition?: 'top' | 'bottom' | 'left' | 'right'
  /** 可选：点击步骤胶囊本身时是否同步持久化关闭提示 */
  tooltipDismissOnTriggerClick?: boolean
  /** 可选：短促高亮脉冲（用于首次自动跳转后的导航锚定） */
  highlighted?: boolean
}

export type StepperDisplayMode = 'full' | 'no-badge' | 'text-only'

export interface StepperDisplayModeInput {
  availableWidth: number
  fullWidth: number
  noBadgeWidth: number
  currentMode: StepperDisplayMode
  hysteresisPx?: number
}

/** 单个步骤显示编号圆标带来的额外水平宽度（w-[20px] + 图标 ml-2 = 28px） */
const STEP_BADGE_EXTRA_PX = 28
/** 单个步骤显示图标带来的额外水平宽度（text-[16px] + 文字 ml-1 = 20px） */
const STEP_ICON_EXTRA_PX = 20
/** 胶囊默认水平内边距（px-2 = 16px） */
const DEFAULT_CAPSULE_PAD_X_PX = 16
/** 步骤间箭头宽度（18px）与容器 gap（5px） */
const CHEVRON_WIDTH_PX = 18
const STEPPER_GAP_PX = 5
/** 升档迟滞缓冲（px），防止临界宽度附近闪烁抖动 */
const DISPLAY_MODE_HYSTERESIS_PX = 8

/**
 * 依据可用宽度与自然内容宽度决定步骤条展示档位：
 * - full: 编号 + 图标 + 文字
 * - no-badge: 隐藏编号，保留图标 + 文字
 * - text-only: 隐藏编号与图标，仅保留文字（文字优先完整展示）
 */
export function resolveStepperDisplayMode({
  availableWidth,
  fullWidth,
  noBadgeWidth,
  currentMode,
  hysteresisPx = DISPLAY_MODE_HYSTERESIS_PX
}: StepperDisplayModeInput): StepperDisplayMode {
  // 仅负值或内容宽度未测量时兜底 full；availableWidth === 0 表示极窄剩余空间为 0，应正常降级为 text-only
  if (availableWidth < 0 || fullWidth <= 0 || noBadgeWidth <= 0) {
    return 'full'
  }

  // 空间不足时立即降级，确保步骤文字不被提前挤压截断
  if (availableWidth < noBadgeWidth) {
    return 'text-only'
  }
  if (availableWidth < fullWidth) {
    if (currentMode === 'text-only' && availableWidth < noBadgeWidth + hysteresisPx) {
      return 'text-only'
    }
    return 'no-badge'
  }

  // 空间恢复充裕时跨过迟滞缓冲再升档，避免临界值振荡
  if (currentMode !== 'full' && availableWidth < fullWidth + hysteresisPx) {
    return availableWidth >= noBadgeWidth + hysteresisPx ? 'no-badge' : 'text-only'
  }
  return 'full'
}

export interface StepperProps {
  steps: Step[]
  currentPath: string
  onStepClick?: (path: string) => void
  /**
   * 可选：由外部父容器（如 DirectoryHeader Hub 行）注入的真实可用宽度（px）。
   * 传入时直接按该宽度判定降级/恢复，避免 flex-shrink 反馈环导致宽屏恢复时无法回弹；
   * 未传入时自动回退监听 Stepper 自身容器宽度。
   */
  availableWidth?: number
}

/**
 * Stepper 步骤条组件 - Unified View Control Hub 核心导航
 *
 * 响应式压缩策略（空间不足时优先级）：
 *  Priority 1: 数字编号  → 空间不足以完整展示时最先隐藏（no-badge）
 *  Priority 2: 步骤图标  → 隐藏编号后空间仍不足时隐藏图标（text-only），优先保住完整文字
 *  Priority 3: 标签文字  → 仅在纯文字态仍不足时才 overflow-hidden text-ellipsis 截断
 *  Priority 4: (›) 箭头  → flex-shrink-0，始终可见，保证流程顺序感知
 *
 * 明暗主题：全部使用 Tailwind 语义 CSS 变量，自动适配
 */
export const Stepper: React.FC<StepperProps> = ({
  steps,
  currentPath,
  onStepClick,
  availableWidth
}) => {
  const currentIndex = steps.findIndex(step => step.path === currentPath)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const [displayMode, setDisplayMode] = useState<StepperDisplayMode>('full')

  const stepsLabelSignature = useMemo(() => steps.map(step => step.label).join('\0'), [steps])

  const recalculateDisplayMode = useCallback(() => {
    const containerEl = containerRef.current
    if (!containerEl || steps.length === 0) return

    const effectiveAvailableWidth =
      availableWidth !== undefined ? availableWidth : containerEl.clientWidth
    // 外部显式传入 0 表示剩余空间已归零，需降级为 text-only；仅未传入且自身未排版(<=0)或负值时跳过
    if (availableWidth === undefined ? effectiveAvailableWidth <= 0 : effectiveAvailableWidth < 0) {
      return
    }

    const labelEls = containerEl.querySelectorAll<HTMLElement>('[data-stepper-label]')
    if (labelEls.length !== steps.length) return

    let totalLabelWidth = 0
    let totalCapsulePadX = 0
    for (const labelEl of Array.from(labelEls)) {
      // scrollWidth 在 whitespace-nowrap 下始终反映未截断的自然文字宽度
      const naturalLabelWidth = Math.ceil(Math.max(labelEl.scrollWidth, labelEl.offsetWidth))
      totalLabelWidth += naturalLabelWidth

      const capsuleEl = labelEl.parentElement
      if (capsuleEl) {
        const style = window.getComputedStyle(capsuleEl)
        const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
        totalCapsulePadX += padX > 0 ? padX : DEFAULT_CAPSULE_PAD_X_PX
      } else {
        totalCapsulePadX += DEFAULT_CAPSULE_PAD_X_PX
      }
    }

    // JSDOM 等无真实排版引擎环境下 scrollWidth/offsetWidth 为 0，保持 full 避免误隐藏
    if (totalLabelWidth <= 0) return

    const chevronCount = Math.max(0, steps.length - 1)
    const gapCount = Math.max(0, steps.length * 2 - 2)
    const textOnlyWidth =
      totalLabelWidth +
      totalCapsulePadX +
      chevronCount * CHEVRON_WIDTH_PX +
      gapCount * STEPPER_GAP_PX
    const noBadgeWidth = textOnlyWidth + steps.length * STEP_ICON_EXTRA_PX
    const fullWidth = noBadgeWidth + steps.length * STEP_BADGE_EXTRA_PX

    setDisplayMode(prev =>
      resolveStepperDisplayMode({
        availableWidth: effectiveAvailableWidth,
        fullWidth,
        noBadgeWidth,
        currentMode: prev
      })
    )
  }, [availableWidth, steps.length])

  useLayoutEffect(() => {
    recalculateDisplayMode()
  }, [recalculateDisplayMode, stepsLabelSignature])

  useLayoutEffect(() => {
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    if (!fonts?.ready) return
    let alive = true
    fonts.ready.then(() => {
      if (alive) recalculateDisplayMode()
    })
    return () => {
      alive = false
    }
  }, [recalculateDisplayMode])

  useLayoutEffect(() => {
    // 仅当外部未传入 availableWidth 时，监听自身容器尺寸变化
    if (availableWidth !== undefined) return
    const containerEl = containerRef.current
    if (!containerEl) return
    return observeElementResize(containerEl, recalculateDisplayMode)
  }, [availableWidth, recalculateDisplayMode])

  const showStepNumber = displayMode === 'full'
  const showStepIcon = displayMode !== 'text-only'

  const renderCapsule = (step: Step, index: number) => {
    const isActive = index === currentIndex
    const isCompleted = index < currentIndex
    const isPending = index > currentIndex
    const showBadge = step.badgeCount !== undefined && step.badgeCount > 0

    return (
      <div
        role="button"
        tabIndex={0}
        aria-current={isActive ? 'step' : undefined}
        title={step.label}
        onClick={() => onStepClick?.(step.path)}
        onKeyDown={e => e.key === 'Enter' && onStepClick?.(step.path)}
        className={cn(
          // 布局 & 形态：全圆角胶囊
          // 注意：不使用 overflow-hidden，以便绝对定位的 Badge 可以越出胶囊边界
          'relative flex items-center rounded-full',
          'cursor-pointer select-none',
          'transition-all duration-200 ease-out',
          // 垂直方向更高，让短内容接近圆形
          'px-2 py-1.5',
          // 自适应缩放：步骤项本身可 shrink，空间不足时优先隐藏编号与图标后再截断文字
          'shrink min-w-0',
          // ── 三种视觉状态 ──
          isActive && [
            // 激活：主色渐变胶囊 + 阴影光晕
            'bg-primary text-primary-foreground',
            'shadow-[0_2px_8px_-2px_hsl(var(--primary)/0.5)]',
            'ring-1 ring-primary/30'
          ],
          isCompleted && [
            // 已完成：主色淡底 + 主色文字
            'bg-primary/12 dark:bg-primary/18 text-primary',
            'hover:bg-primary/20 dark:hover:bg-primary/26'
          ],
          isPending && [
            // 待进行：透明底 + 灰色文字，hover 时轻亮
            'text-muted-foreground',
            'hover:bg-accent/70 hover:text-accent-foreground'
          ],
          step.highlighted && [
            'ring-2 ring-primary/70 ring-offset-1 ring-offset-background animate-pulse'
          ]
        )}
        data-highlighted={step.highlighted ? 'true' : undefined}
      >
        {/* ─── 橙色计数 Badge（右上角绝对定位） ─── */}
        {showBadge && (
          <div
            className={cn(
              'absolute -top-1.5 -right-1.5 z-10',
              'min-w-[1.25rem] h-5 px-1.5 py-0.5',
              'flex items-center justify-center',
              'bg-orange-500 hover:bg-orange-600',
              'text-white text-[10px] font-bold leading-none',
              'rounded-full',
              'border-none',
              'shadow-[0_0_10px_rgba(249,115,22,0.6)]',
              'animate-pulse',
              'cursor-pointer'
            )}
            onClick={e => {
              e.stopPropagation()
              onStepClick?.(step.path)
            }}
          >
            {step.badgeCount! > 99 ? '99+' : step.badgeCount}
          </div>
        )}

        {/* ① 数字编号：空间不足时最先隐藏（no-badge / text-only） */}
        {showStepNumber && (
          <div
            data-testid={`stepper-step-number-${step.key}`}
            className={cn(
              'flex items-center justify-center rounded-full leading-none flex-shrink-0',
              'text-[10px] font-bold',
              'transition-all duration-150',
              'w-[20px] h-[20px]',
              // 激活态：自适应主题背景
              // - 亮色模式下步骤胶囊是深色 bg-primary，故徽章使用白色圆圈 + 深色文字 (bg-white text-zinc-950)
              // - 暗色模式下步骤胶囊是浅色 bg-primary，故徽章使用深色圆圈 + 浅色文字 (dark:bg-zinc-900 dark:text-zinc-50)
              isActive
                ? 'bg-white text-zinc-950 dark:bg-zinc-900 dark:text-zinc-50 border border-zinc-200 dark:border-zinc-700/30'
                : // 已完成态：主色背景 + 白色文字
                  isCompleted
                  ? 'bg-primary text-primary-foreground'
                  : // 待进入态：半透明背景 + 灰色文字 + 边框
                    'bg-muted text-muted-foreground border border-muted-foreground/25'
            )}
          >
            <span>{index + 1}</span>
          </div>
        )}

        {/* ② 图标区域：隐藏编号后若空间仍不足则隐藏（text-only），优先保住步骤文字完整显示 */}
        {showStepIcon && (
          <div
            data-testid={`stepper-step-icon-${step.key}`}
            className={cn(
              'relative flex-shrink-0 flex items-center justify-center',
              showStepNumber && 'ml-2'
            )}
          >
            {/* 已完成时：图标用勾替换 */}
            {isCompleted ? (
              <span className="material-icons text-[16px] leading-none text-primary">
                check_circle
              </span>
            ) : (
              <span
                className={cn(
                  'material-icons text-[16px] leading-none',
                  isActive ? 'text-primary-foreground' : 'text-muted-foreground'
                )}
              >
                {step.icon}
              </span>
            )}
          </div>
        )}

        {/* ③ 标签文字：优先完整展示；仅当隐藏编号与图标后仍不足时才截断 */}
        <span
          data-stepper-label
          className={cn(
            (showStepIcon || showStepNumber) && 'ml-1',
            'text-[11px] font-semibold',
            'overflow-hidden text-ellipsis whitespace-nowrap',
            'min-w-0',
            isActive
              ? 'text-primary-foreground'
              : isCompleted
                ? 'text-primary'
                : 'text-muted-foreground'
          )}
          style={{ flexShrink: 2 }}
        >
          {step.label}
        </span>
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      data-testid="directory-stepper"
      data-display-mode={displayMode}
      className="flex items-center min-w-0 flex-1"
      style={{ gap: `${STEPPER_GAP_PX}px` }}
    >
      {steps.map((step, index) => {
        return (
          <React.Fragment key={step.key}>
            {step.tooltipContent && step.tooltipId ? (
              <PersistentTooltip
                id={step.tooltipId}
                content={step.tooltipContent}
                visible={
                  step.tooltipVisible !== undefined
                    ? step.tooltipVisible
                    : step.badgeCount !== undefined && step.badgeCount > 0
                }
                position={step.tooltipPosition || 'bottom'}
                delay={1000}
                duration={Infinity}
                dismissOnTriggerClick={step.tooltipDismissOnTriggerClick}
              >
                {renderCapsule(step, index)}
              </PersistentTooltip>
            ) : (
              renderCapsule(step, index)
            )}

            {/* ─── 箭头分隔符：flex-shrink-0，永远可见 ─── */}
            {index < steps.length - 1 && (
              <div
                className="flex items-center justify-center flex-shrink-0"
                style={{ width: '18px' }}
              >
                <span
                  className={cn(
                    'material-icons leading-none text-[16px]',
                    // 已经过的箭头：淡主色；未到达的箭头：更暗淡
                    index < currentIndex
                      ? 'text-primary/40 dark:text-primary/30'
                      : 'text-muted-foreground/35 dark:text-muted-foreground/25'
                  )}
                >
                  chevron_right
                </span>
              </div>
            )}
          </React.Fragment>
        )
      })}
    </div>
  )
}
