import React, {
  useState,
  useEffect,
  useRef,
  useCallback,
  useContext,
  useId,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import { UNSAFE_LocationContext } from 'react-router-dom'
import { cn } from '../../lib/utils'
import { useViewVisible } from '../../lib/view-visibility'
import { useSearchStore } from '../../stores/search-store'
import { usePluginCenterStore } from '../../stores/plugin-center-store'
import { t } from '@app/languages'
import {
  registerActiveBadge,
  unregisterActiveBadge,
  subscribeBadgeBounce,
  getBadgeBounceSnapshot
} from './badge-bounce-scheduler'

const tooltipDismissListeners = new Map<string, Set<() => void>>()
/** 受限存储环境（localStorage 禁用/超配额）时的内存兜底集合 */
const memoryDismissedIds = new Set<string>()

function readStorageDismissed(id: string): boolean {
  try {
    return localStorage.getItem(`tooltip_dismissed_${id}`) === 'true'
  } catch {
    return false
  }
}

function emitTooltipDismissChange(id: string): void {
  const listeners = tooltipDismissListeners.get(id)
  if (listeners) {
    listeners.forEach(fn => fn())
  }
}

/** 判断指定 ID 的持久提示是否已持久化关闭 */
export function isTooltipDismissed(id: string): boolean {
  return memoryDismissedIds.has(id) || readStorageDismissed(id)
}

/** 安全读取当前路由路径（在非 Router 上下文如独立单测中返回空字符串而不抛错） */
export function useSafePathname(): string {
  const locationContext = useContext(UNSAFE_LocationContext)
  return locationContext?.location?.pathname ?? ''
}

/** 持久化关闭指定 ID 的提示，并同步通知同窗口内所有已挂载的同 ID 实例 */
export function dismissTooltipPermanently(id: string): void {
  try {
    localStorage.setItem(`tooltip_dismissed_${id}`, 'true')
    memoryDismissedIds.delete(id)
  } catch {
    // 存储异常时自动降级到内存集合，保障同会话零崩溃且不反复弹出
    memoryDismissedIds.add(id)
  }
  emitTooltipDismissChange(id)
}

/** 重置指定 ID 的持久化已读状态，并通知同窗口内所有订阅实例重绘 */
export function resetTooltipDismissed(id: string): void {
  memoryDismissedIds.delete(id)
  try {
    localStorage.removeItem(`tooltip_dismissed_${id}`)
  } catch {
    // 忽略受限存储环境异常
  }
  emitTooltipDismissChange(id)
}

function subscribeTooltipDismiss(id: string, listener: () => void): () => void {
  let set = tooltipDismissListeners.get(id)
  if (!set) {
    set = new Set()
    tooltipDismissListeners.set(id, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) {
      tooltipDismissListeners.delete(id)
    }
  }
}

/** 基于 useSyncExternalStore 的响应式已读状态订阅（含 localStorage 异常内存降级） */
export function useTooltipDismissed(id: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeTooltipDismiss(id, onStoreChange),
    [id]
  )
  return useSyncExternalStore(
    subscribe,
    () => isTooltipDismissed(id),
    () => false
  )
}

export type PersistentTooltipPosition = 'top' | 'bottom' | 'left' | 'right'

interface PersistentTooltipBaseProps {
  id: string // 用于 localStorage 的 key
  className?: string
  triggerClassName?: string
  zIndexClassName?: string // 默认 'z-[30]'；GlobalSearchOverlay 内 'z-[40]'；MiniViewDisplaySettingsPopover 内 'z-[10000]'
  allowInSearchOverlay?: boolean // 默认 false；true 时允许在 GlobalSearchOverlay 打开期间渲染
  allowInPluginCenter?: boolean // 默认 false；true 时允许在 PluginCenterOverlay 打开期间渲染
  visible?: boolean // 外部控制显示
  onClose?: () => void
  onDismiss?: () => void // 持久化消隐时触发（幂等，仅触发一次）
  position?: PersistentTooltipPosition
  children: React.ReactNode
  delay?: number // 延迟显示时间
}

interface PersistentTooltipBubbleProps extends PersistentTooltipBaseProps {
  mode?: 'bubble'
  content: string
  step?: never
  badgeText?: never
  duration?: number // 自动消失时长(ms)，设置为 0 或 Infinity 表示无限时长显示，默认为 10000ms
  dismissOnTriggerClick?: boolean // 点击触发目标元素时是否同步视为已读并持久化关闭
}

interface PersistentTooltipBadgeProps extends PersistentTooltipBaseProps {
  mode: 'badge'
  step: number // 序号数字（1, 2, 3, ...），同时用于多徽标轮流跳动排序
  badgeText?: string // 可选自定义展示符号（如 '★'），不传时默认展示 step 数字
  content?: never // 编译期强制与文案气泡互斥
  duration?: never // badge 模式强制常驻，不分配自动消失定时器
  dismissOnTriggerClick?: never // badge 模式强制显式用户交互目标消隐
}

export type PersistentTooltipProps = PersistentTooltipBubbleProps | PersistentTooltipBadgeProps

function isDisabledEventTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  return Boolean(el.closest(':disabled, [aria-disabled="true"]'))
}

function isInteractiveSliderOrInputTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null
  if (!el || typeof el.closest !== 'function') return false
  return Boolean(el.closest('input[type="range"], [role="slider"], input, textarea'))
}

const BADGE_ACTIVATION_KEYS = new Set([
  'Enter',
  ' ',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown'
])

/**
 * 持久化提示组件（双模式互斥）
 * - mode="bubble"（默认）：文案气泡 + 「知道了」按钮
 * - mode="badge"：圆形镂空序号徽标 + 指向箭头 + 缓动弹动动效，无文案气泡与「知道了」按钮，直至用户真实交互目标控件才持久化消失
 * 使用 React Portal 确保提示框置于顶层，不受父容器 clip 或 z-index 影响
 */
export const PersistentTooltip: React.FC<PersistentTooltipProps> = props => {
  const {
    id,
    className,
    triggerClassName,
    zIndexClassName = 'z-[30]',
    allowInSearchOverlay = false,
    allowInPluginCenter = false,
    visible = true,
    onClose,
    onDismiss,
    position = 'bottom',
    children,
    delay = 500
  } = props

  const isBadgeMode = props.mode === 'badge'
  const duration = isBadgeMode ? Infinity : (props.duration ?? 10000)
  const dismissOnTriggerClick = isBadgeMode ? true : (props.dismissOnTriggerClick ?? false)
  const isPersistent = isBadgeMode || duration === 0 || duration === Infinity

  const isViewVisible = useViewVisible()
  const isSearchOverlayOpen = useSearchStore(state => state.isSearchOverlayOpen)
  const isPluginCenterOpen = usePluginCenterStore(state => state.isOverlayOpen)
  const effectiveVisible =
    visible &&
    isViewVisible &&
    (!isSearchOverlayOpen || allowInSearchOverlay) &&
    (!isPluginCenterOpen || allowInPluginCenter)

  const isDismissed = useTooltipDismissed(id)
  const badgeInstanceId = useId()
  const bounceSnapshot = useSyncExternalStore(
    subscribeBadgeBounce,
    getBadgeBounceSnapshot,
    getBadgeBounceSnapshot
  )
  const [isClient, setIsClient] = useState(false)
  const [show, setShow] = useState(false)
  const [isIntersecting, setIsIntersecting] = useState(false)
  const [coords, setCoords] = useState({ top: 0, left: 0, width: 0, height: 0 })
  const triggerRef = useRef<HTMLDivElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const pathname = useSafePathname()

  // 监听元素是否进入视口
  useEffect(() => {
    if (!triggerRef.current) return
    if (typeof IntersectionObserver === 'undefined') {
      setIsIntersecting(triggerRef.current.isConnected)
      return
    }

    const observer = new IntersectionObserver(
      ([entry]) => {
        setIsIntersecting(entry.isIntersecting)
      },
      {
        threshold: 0.1,
        // 考虑一些边距，防止在边缘处闪烁
        rootMargin: '5px'
      }
    )

    observer.observe(triggerRef.current)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setIsClient(true)

    // 只有当未被关闭、外部及所属 KeepAlive 视图均可见、且元素在视口中时，才开始计时显示
    if (!isDismissed && effectiveVisible && isIntersecting) {
      const timer = setTimeout(() => {
        setShow(true)
      }, delay)
      return () => clearTimeout(timer)
    } else {
      setShow(false)
    }
    return undefined
  }, [id, isDismissed, effectiveVisible, delay, isIntersecting])

  // 路由切换时仅隐藏自动消失类提示；持久提示（duration=0/Infinity 或 badge 模式）需由用户主动关闭
  useEffect(() => {
    if (!isPersistent) {
      setShow(false)
    }
  }, [pathname, isPersistent])

  // 自动消失逻辑（badge 模式显式跳过，不分配任何自动消失定时器）
  useEffect(() => {
    if (!isBadgeMode && show && duration > 0 && duration !== Infinity) {
      const timer = setTimeout(() => {
        setShow(false)
        onClose?.()
      }, duration)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [isBadgeMode, show, onClose, duration])

  // 计算位置（覆盖动画稳定帧、祖先容器尺寸变化与同级元素显隐引发的纯 x/y 位移）
  useEffect(() => {
    let pendingRafId: number | null = null
    let pendingSettleTimer: number | null = null

    const updatePosition = () => {
      if (!triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()

      // 判断元素是否还在 DOM 中且具有物理尺寸，且在视口内
      // 同时利用 checkVisibility 检测 CSS 隐藏情况（如 opacity: 0）
      const isVisible =
        document.body.contains(triggerRef.current) &&
        (rect.width > 0 || rect.height > 0) &&
        isIntersecting &&
        // @ts-ignore - checkVisibility is a modern API available in Electron/Chromium
        (typeof triggerRef.current.checkVisibility === 'function'
          ? triggerRef.current.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
          : true)

      if (!isVisible) {
        if (!isPersistent) {
          setShow(false)
        } else {
          // 持久提示在元素暂时不可见时仅收起定位，待元素恢复可见后自动重新显示
          setCoords(prev =>
            prev.top === 0 && prev.left === 0 && prev.width === 0 && prev.height === 0
              ? prev
              : { top: 0, left: 0, width: 0, height: 0 }
          )
        }
        return
      }

      setCoords(prev =>
        Math.abs(prev.top - rect.top) < 0.5 &&
        Math.abs(prev.left - rect.left) < 0.5 &&
        Math.abs(prev.width - rect.width) < 0.5 &&
        Math.abs(prev.height - rect.height) < 0.5
          ? prev
          : {
              top: rect.top,
              left: rect.left,
              width: rect.width,
              height: rect.height
            }
      )
    }

    const scheduleUpdatePosition = () => {
      if (pendingRafId === null) {
        pendingRafId = window.requestAnimationFrame(() => {
          pendingRafId = null
          updatePosition()
        })
      }
      if (pendingSettleTimer !== null) {
        window.clearTimeout(pendingSettleTimer)
      }
      // 覆盖 CSS 过渡动画（如侧栏/卡片折叠 duration-200）结束后的稳定坐标
      pendingSettleTimer = window.setTimeout(() => {
        pendingSettleTimer = null
        updatePosition()
      }, 220)
    }

    if (show && triggerRef.current) {
      updatePosition()
      const initRafId = window.requestAnimationFrame(updatePosition)
      // 覆盖 Popover duration-150 进场缩放动画后的稳定位置重测
      const initSettleTimer = window.setTimeout(updatePosition, 160)

      window.addEventListener('resize', scheduleUpdatePosition)
      // 使用 capture: true 确保捕获所有层级的滚动
      window.addEventListener('scroll', scheduleUpdatePosition, true)

      // 沿祖先链观察全部父容器（直至 document.body），覆盖任意上层容器高度/宽度变化
      const resizeObserver =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(scheduleUpdatePosition) : null
      if (resizeObserver) {
        let node: HTMLElement | null = triggerRef.current
        while (node) {
          resizeObserver.observe(node)
          if (node === document.body) break
          node = node.parentElement
        }
      }

      // 观察页面 DOM 显隐与结构变更（如全选文件时同级面板/卡片折叠隐藏导致的纯 y 轴上移）
      const mutationObserver =
        typeof MutationObserver !== 'undefined' && document.body
          ? new MutationObserver(mutations => {
              const hasExternalMutation = mutations.some(m => {
                if (tooltipRef.current && tooltipRef.current.contains(m.target)) {
                  return false
                }
                return true
              })
              if (hasExternalMutation) {
                scheduleUpdatePosition()
              }
            })
          : null
      mutationObserver?.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden']
      })

      return () => {
        window.cancelAnimationFrame(initRafId)
        window.clearTimeout(initSettleTimer)
        if (pendingRafId !== null) {
          window.cancelAnimationFrame(pendingRafId)
        }
        if (pendingSettleTimer !== null) {
          window.clearTimeout(pendingSettleTimer)
        }
        window.removeEventListener('resize', scheduleUpdatePosition)
        window.removeEventListener('scroll', scheduleUpdatePosition, true)
        resizeObserver?.disconnect()
        mutationObserver?.disconnect()
      }
    }
    return undefined
  }, [
    show,
    isIntersecting,
    isPersistent,
    isViewVisible,
    isSearchOverlayOpen,
    isPluginCenterOpen,
    pathname
  ])

  const dismissPermanently = () => {
    if (isTooltipDismissed(id)) return
    dismissTooltipPermanently(id)
    setShow(false)
    onDismiss?.()
    onClose?.()
  }

  const handleDismiss = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    dismissPermanently()
  }

  const canHandleTriggerInteraction = (target: EventTarget | null): boolean => {
    if (isDismissed || !effectiveVisible) return false
    if (tooltipRef.current && tooltipRef.current.contains(target as Node)) return false
    if (isDisabledEventTarget(target)) return false
    return true
  }

  // 点击触发目标元素时同步持久化关闭（忽略 Tooltip 浮层内部点击与禁用态点击）
  const handleTriggerClickCapture = (e: React.MouseEvent) => {
    if (!dismissOnTriggerClick || !canHandleTriggerInteraction(e.target)) return
    dismissPermanently()
  }

  // badge 模式：仅滑块与输入框在 pointerDown 时立即消隐，避免按钮按下后拖出取消误消隐
  const handleTriggerPointerDownCapture = (e: React.PointerEvent) => {
    if (!isBadgeMode || !canHandleTriggerInteraction(e.target)) return
    if (!isInteractiveSliderOrInputTarget(e.target)) return
    dismissPermanently()
  }

  // badge 模式：仅激活键与滑块方向键触发消隐，严禁被动 Tab/focus 路过消隐
  const handleTriggerKeyDownCapture = (e: React.KeyboardEvent) => {
    if (!isBadgeMode || !canHandleTriggerInteraction(e.target)) return
    if (!BADGE_ACTIVATION_KEYS.has(e.key)) return
    dismissPermanently()
  }

  // badge 模式：搜索框输入或滑块数值变化时消隐
  const handleTriggerInputCapture = (e: React.FormEvent) => {
    if (!isBadgeMode || !canHandleTriggerInteraction(e.target)) return
    dismissPermanently()
  }

  const isBadgeActuallyRendered =
    isBadgeMode &&
    isClient &&
    !isDismissed &&
    effectiveVisible &&
    show &&
    (coords.width > 0 || coords.height > 0)

  const badgeStep = isBadgeMode ? props.step : 0

  // badge 模式可见时注册进全局顺序跳动调度器；关闭/隐藏/卸载时立即注销并跳过动画时间
  useEffect(() => {
    if (!isBadgeActuallyRendered) {
      unregisterActiveBadge(badgeInstanceId)
      return
    }
    registerActiveBadge(badgeInstanceId, id, badgeStep)
    return () => {
      unregisterActiveBadge(badgeInstanceId)
    }
  }, [isBadgeActuallyRendered, badgeInstanceId, id, badgeStep])

  if (!isClient || isDismissed || !effectiveVisible) {
    return (
      <div ref={triggerRef} className={cn('inline-flex', triggerClassName)}>
        {children}
      </div>
    )
  }

  const { top, left, width, height } = coords

  const triggerEventHandlers = {
    onClickCapture: handleTriggerClickCapture,
    onPointerDownCapture: isBadgeMode ? handleTriggerPointerDownCapture : undefined,
    onKeyDownCapture: isBadgeMode ? handleTriggerKeyDownCapture : undefined,
    onInputCapture: isBadgeMode ? handleTriggerInputCapture : undefined
  }

  // 如果坐标还没准备好，先不渲染 Portal，防止漂移到左上角
  if (width === 0 && height === 0) {
    return (
      <div
        ref={triggerRef}
        className={cn('inline-flex', triggerClassName)}
        {...triggerEventHandlers}
      >
        {children}
      </div>
    )
  }

  const offsetPx = isBadgeMode ? 8 : 10
  const positionStyles: Record<PersistentTooltipPosition, React.CSSProperties> = {
    top: {
      bottom: `calc(100% - ${top}px + ${offsetPx}px)`,
      left: `${left + width / 2}px`,
      transform: 'translateX(-50%)'
    },
    bottom: {
      top: `${top + height + offsetPx}px`,
      left: `${left + width / 2}px`,
      transform: 'translateX(-50%)'
    },
    left: {
      top: `${top + height / 2}px`,
      right: `calc(100% - ${left}px + ${offsetPx}px)`,
      transform: 'translateY(-50%)'
    },
    right: {
      top: `${top + height / 2}px`,
      left: `${left + width + offsetPx}px`,
      transform: 'translateY(-50%)'
    }
  }

  const isBouncing = isBadgeMode && bounceSnapshot.activeInstanceId === badgeInstanceId
  const bounceSuffix = bounceSnapshot.activeCount <= 1 ? 'loop' : 'turn'
  const badgeBounceClass = isBouncing
    ? `persistent-tooltip-badge-hop-${position}-${bounceSuffix}`
    : undefined

  return (
    <div ref={triggerRef} className={cn('inline-flex', triggerClassName)} {...triggerEventHandlers}>
      {children}
      {show &&
        createPortal(
          isBadgeMode ? (
            <div
              ref={tooltipRef}
              style={positionStyles[position]}
              aria-hidden="true"
              data-testid={`persistent-tooltip-badge-${id}`}
              data-tooltip-id={id}
              data-tooltip-step={props.step}
              data-badge-bouncing={isBouncing ? 'true' : 'false'}
              className={cn('fixed pointer-events-none select-none', zIndexClassName, className)}
            >
              <div
                className={cn('relative inline-flex items-center justify-center', badgeBounceClass)}
              >
                <div
                  className={cn(
                    'w-6 h-6 rounded-full border-2 border-primary bg-background/90 text-primary text-xs font-extrabold tabular-nums leading-none flex items-center justify-center shadow-md transition-shadow duration-200',
                    isBouncing
                      ? 'ring-4 ring-primary/35 shadow-primary/30'
                      : 'ring-2 ring-primary/20'
                  )}
                >
                  {props.badgeText?.trim() || props.step}
                </div>
                {/* 指向目标控件的三角形箭头 */}
                <span
                  className={cn(
                    'absolute w-0 h-0',
                    position === 'top' &&
                      '-bottom-[6px] left-1/2 -translate-x-1/2 border-x-[5px] border-x-transparent border-t-[6px] border-t-primary',
                    position === 'bottom' &&
                      '-top-[6px] left-1/2 -translate-x-1/2 border-x-[5px] border-x-transparent border-b-[6px] border-b-primary',
                    position === 'left' &&
                      '-right-[6px] top-1/2 -translate-y-1/2 border-y-[5px] border-y-transparent border-l-[6px] border-l-primary',
                    position === 'right' &&
                      '-left-[6px] top-1/2 -translate-y-1/2 border-y-[5px] border-y-transparent border-r-[6px] border-r-primary'
                  )}
                />
              </div>
            </div>
          ) : (
            <div
              ref={tooltipRef}
              style={positionStyles[position]}
              className={cn(
                'fixed p-3 bg-linear-to-br from-primary to-primary/80 text-primary-foreground text-xs rounded-lg shadow-[0_10px_25px_-5px_rgba(0,0,0,0.3)] border border-primary/20 animate-in fade-in zoom-in-95 duration-300 max-w-[240px] backdrop-blur-sm pointer-events-auto',
                zIndexClassName,
                className
              )}
            >
              <div className="flex flex-col gap-2">
                <div className="leading-relaxed font-medium">{props.content}</div>
                <div className="flex justify-end">
                  <button
                    onClick={handleDismiss}
                    className="text-[10px] font-semibold text-primary-foreground hover:bg-white/20 px-2 py-0.5 rounded-sm transition-all duration-200 active:scale-95 cursor-pointer"
                  >
                    {t('知道了')}
                  </button>
                </div>
              </div>

              {/* 小箭头 */}
              <div
                className={cn(
                  'absolute w-2.5 h-2.5 bg-primary rotate-45',
                  position === 'top' && 'bottom-[-5px] left-1/2 -translate-x-1/2',
                  position === 'bottom' && 'top-[-5px] left-1/2 -translate-x-1/2',
                  position === 'left' && 'right-[-5px] top-1/2 -translate-y-1/2',
                  position === 'right' && 'left-[-5px] top-1/2 -translate-y-1/2'
                )}
              />
            </div>
          ),
          document.body
        )}
    </div>
  )
}
