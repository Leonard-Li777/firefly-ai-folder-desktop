import React, { useState, useCallback, useEffect, useRef } from 'react'
import { cn } from '../../../../lib/utils'

interface ColumnResizerProps {
  onResize: (width: number) => void
  /** 双击分隔线恢复默认列宽 */
  onResetWidth?: () => void
  currentWidth: number
  minWidth?: number
}

export const ColumnResizer: React.FC<ColumnResizerProps> = ({
  onResize,
  onResetWidth,
  currentWidth,
  minWidth = 50
}) => {
  const [isResizing, setIsResizing] = useState(false)
  const [guideLineX, setGuideLineX] = useState<number | null>(null)
  const listenersRef = useRef<{
    move: (e: MouseEvent) => void
    up: (e: MouseEvent) => void
    rafId: number | null
  } | null>(null)

  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault()
      e.stopPropagation()

      const startX = e.clientX
      const startWidth = currentWidth
      const isRtl =
        getComputedStyle(e.currentTarget as HTMLElement).direction === 'rtl' ||
        document.documentElement.dir === 'rtl'
      const deltaSign = isRtl ? -1 : 1
      let latestClientX = startX

      const onMouseMove = (moveEvent: MouseEvent) => {
        latestClientX = moveEvent.clientX
        if (!listenersRef.current || listenersRef.current.rafId !== null) return
        listenersRef.current.rafId = requestAnimationFrame(() => {
          if (listenersRef.current) listenersRef.current.rafId = null
          const nextWidth = Math.max(minWidth, startWidth + deltaSign * (latestClientX - startX))
          const clampedX = startX + deltaSign * (nextWidth - startWidth)
          setGuideLineX(clampedX)
        })
      }

      const onMouseUp = (upEvent: MouseEvent) => {
        document.removeEventListener('mousemove', onMouseMove)
        document.removeEventListener('mouseup', onMouseUp)
        if (listenersRef.current?.rafId != null) {
          cancelAnimationFrame(listenersRef.current.rafId)
        }
        listenersRef.current = null
        setIsResizing(false)
        setGuideLineX(null)
        document.body.style.cursor = ''

        const finalWidth = Math.max(
          minWidth,
          Math.round(startWidth + deltaSign * (upEvent.clientX - startX))
        )
        if (finalWidth !== startWidth) {
          onResize(finalWidth)
        }
      }

      document.addEventListener('mousemove', onMouseMove)
      document.addEventListener('mouseup', onMouseUp)
      listenersRef.current = { move: onMouseMove, up: onMouseUp, rafId: null }
      setIsResizing(true)
      setGuideLineX(startX)
      document.body.style.cursor = 'col-resize'
    },
    [currentWidth, minWidth, onResize]
  )

  useEffect(() => {
    return () => {
      if (listenersRef.current) {
        document.removeEventListener('mousemove', listenersRef.current.move)
        document.removeEventListener('mouseup', listenersRef.current.up)
        if (listenersRef.current.rafId != null) {
          cancelAnimationFrame(listenersRef.current.rafId)
        }
        document.body.style.cursor = ''
      }
    }
  }, [])

  return (
    <>
      <div
        className={cn(
          'absolute -right-2 top-0 h-full w-4 cursor-col-resize z-20 group flex justify-center items-center',
          isResizing && 'z-30'
        )}
        onMouseDown={handleMouseDown}
        onClick={e => e.stopPropagation()}
        onDoubleClick={e => {
          e.stopPropagation()
          onResetWidth?.()
        }}
      >
        <div
          className={cn(
            'h-1/2 w-[1px] bg-border/50 group-hover:bg-primary/50 transition-colors',
            isResizing && 'bg-primary w-[2px] h-full'
          )}
        />
      </div>
      {isResizing && guideLineX !== null && (
        <div
          className="fixed top-0 bottom-0 w-[2px] bg-primary/80 pointer-events-none z-[120]"
          style={{ left: guideLineX }}
        />
      )}
    </>
  )
}
