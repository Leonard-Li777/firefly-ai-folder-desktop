import React, { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { useLocation } from 'react-router-dom'
import { MaterialIcon, cn } from '../../lib/utils'
import { useViewVisible } from '../../lib/view-visibility'
import { t } from '@app/languages'

const tooltipDismissListeners = new Map<string, Set<() => void>>()

/** 判断指定 ID 的持久提示是否已持久化关闭 */
export function isTooltipDismissed(id: string): boolean {
  try {
    return localStorage.getItem(`tooltip_dismissed_${id}`) === 'true'
  } catch {
    return false
  }
}

/** 持久化关闭指定 ID 的提示，并同步通知同窗口内所有已挂载的同 ID 实例 */
export function dismissTooltipPermanently(id: string): void {
  try {
    localStorage.setItem(`tooltip_dismissed_${id}`, 'true')
  } catch {
    // 忽略受限存储环境异常
  }
  const listeners = tooltipDismissListeners.get(id)
  if (listeners) {
    listeners.forEach(fn => fn())
  }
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

interface PersistentTooltipProps {
  id: string // 用于 localStorage 的 key
  content: string
  className?: string
  triggerClassName?: string
  visible?: boolean // 外部控制显示
  onClose?: () => void
  position?: 'top' | 'bottom' | 'left' | 'right'
  children: React.ReactNode
  delay?: number // 延迟显示时间
  duration?: number // 自动消失时长(ms)，设置为 0 或 Infinity 表示无限时长显示，默认为 10000ms
  dismissOnTriggerClick?: boolean // 点击触发目标元素时是否同步视为已读并持久化关闭
}

/**
 * 持久化提示组件
 * 用户点击关闭后，状态会记录在 localStorage 中，下次不再显示
 * 使用 React Portal 确保提示框置于顶层，不受父容器 clip 或 z-index 影响
 */
export const PersistentTooltip: React.FC<PersistentTooltipProps> = ({
  id,
  content,
  className,
  triggerClassName,
  visible = true,
  onClose,
  position = 'bottom',
  children,
  delay = 500,
  duration = 10000,
  dismissOnTriggerClick = false
}) => {
  const isPersistent = duration === 0 || duration === Infinity
  const isViewVisible = useViewVisible()
  const effectiveVisible = visible && isViewVisible
  const [isDismissed, setIsDismissed] = useState(true)
  const [isClient, setIsClient] = useState(false)
  const [show, setShow] = useState(false)
  const [isIntersecting, setIsIntersecting] = useState(false)
  const [coords, setCoords] = useState({ top: 0, left: 0, width: 0, height: 0 })
  const triggerRef = useRef<HTMLDivElement>(null)
  const tooltipRef = useRef<HTMLDivElement>(null)
  const location = useLocation()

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

  // 订阅同窗口跨实例的持久关闭事件（解决 KeepAlive / 多入口共享同 id 不同步问题）
  useEffect(() => {
    return subscribeTooltipDismiss(id, () => {
      setIsDismissed(true)
      setShow(false)
    })
  }, [id])

  useEffect(() => {
    setIsClient(true)
    const dismissed = isTooltipDismissed(id)
    setIsDismissed(dismissed)

    // 只有当未被关闭、外部及所属 KeepAlive 视图均可见、且元素在视口中时，才开始计时显示
    if (!dismissed && effectiveVisible && isIntersecting) {
      const timer = setTimeout(() => {
        setShow(true)
      }, delay)
      return () => clearTimeout(timer)
    } else {
      setShow(false)
    }
    return undefined
  }, [id, effectiveVisible, delay, isIntersecting])

  // 路由切换时仅隐藏自动消失类提示；持久提示（duration=0/Infinity）需由用户主动关闭
  useEffect(() => {
    if (!isPersistent) {
      setShow(false)
    }
  }, [location.pathname, isPersistent])

  // 自动消失逻辑
  useEffect(() => {
    if (show && duration > 0 && duration !== Infinity) {
      const timer = setTimeout(() => {
        setShow(false)
        onClose?.()
      }, duration)
      return () => clearTimeout(timer)
    }
    return undefined
  }, [show, onClose, duration])

  // 计算位置
  useEffect(() => {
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
          setCoords({ top: 0, left: 0, width: 0, height: 0 })
        }
        return
      }

      setCoords({
        top: rect.top,
        left: rect.left,
        width: rect.width,
        height: rect.height
      })
    }

    if (show && triggerRef.current) {
      updatePosition()

      window.addEventListener('resize', updatePosition)
      // 使用 capture: true 确保捕获所有层级的滚动
      window.addEventListener('scroll', updatePosition, true)

      // 额外监听布局变化
      const observer =
        typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : null
      observer?.observe(triggerRef.current)

      return () => {
        window.removeEventListener('resize', updatePosition)
        window.removeEventListener('scroll', updatePosition, true)
        observer?.disconnect()
      }
    }
    return undefined
  }, [show, isIntersecting, isPersistent, isViewVisible, location.pathname])

  const dismissPermanently = () => {
    dismissTooltipPermanently(id)
    setIsDismissed(true)
    setShow(false)
    onClose?.()
  }

  const handleDismiss = (e: React.MouseEvent) => {
    e.stopPropagation()
    e.preventDefault()
    dismissPermanently()
  }

  // 点击触发目标元素时同步持久化关闭（忽略 Tooltip 浮层内部点击，避免误触正文关闭或重复回调）
  const handleTriggerClickCapture = (e: React.MouseEvent) => {
    if (!dismissOnTriggerClick || isDismissed || !effectiveVisible) return
    if (tooltipRef.current && tooltipRef.current.contains(e.target as Node)) return
    dismissPermanently()
  }

  if (!isClient || isDismissed || !effectiveVisible) {
    return (
      <div ref={triggerRef} className={cn('inline-flex', triggerClassName)}>
        {children}
      </div>
    )
  }

  const { top, left, width, height } = coords

  // 如果坐标还没准备好，先不渲染，防止漂移到左上角
  if (width === 0 && height === 0) {
    return (
      <div
        ref={triggerRef}
        className={cn('inline-flex', triggerClassName)}
        onClickCapture={handleTriggerClickCapture}
      >
        {children}
      </div>
    )
  }

  const positionStyles: Record<string, React.CSSProperties> = {
    top: {
      bottom: `calc(100% - ${top}px + 10px)`,
      left: `${left + width / 2}px`,
      transform: 'translateX(-50%)'
    },
    bottom: {
      top: `${top + height + 10}px`,
      left: `${left + width / 2}px`,
      transform: 'translateX(-50%)'
    },
    left: {
      top: `${top + height / 2}px`,
      right: `calc(100% - ${left}px + 10px)`,
      transform: 'translateY(-50%)'
    },
    right: {
      top: `${top + height / 2}px`,
      left: `${left + width + 10}px`,
      transform: 'translateY(-50%)'
    }
  }

  return (
    <div
      ref={triggerRef}
      className={cn('inline-flex', triggerClassName)}
      onClickCapture={handleTriggerClickCapture}
    >
      {children}
      {show &&
        createPortal(
          <div
            ref={tooltipRef}
            style={positionStyles[position]}
            className={cn(
              'fixed z-[30] p-3 bg-linear-to-br from-primary to-primary/80 text-primary-foreground text-xs rounded-lg shadow-[0_10px_25px_-5px_rgba(0,0,0,0.3)] border border-primary/20 animate-in fade-in zoom-in-95 duration-300 max-w-[240px] backdrop-blur-sm pointer-events-auto',
              className
            )}
          >
            <div className="flex flex-col gap-2">
              <div className="leading-relaxed font-medium">{content}</div>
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
          </div>,
          document.body
        )}
    </div>
  )
}
