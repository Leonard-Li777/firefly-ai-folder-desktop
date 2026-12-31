/**
 * 外部 AI 三步引导防误贴共享辅助模块
 *
 * 用于「外部 AI 生成目录结构」与「外部 AI 生成智能文件名/目录规则」两处三步引导：
 * 1. 检测用户是否误将第 1 步提示词直接粘贴到第 3 步输入框；
 * 2. 触发第 2 步外部 AI 链接区的平滑滚动、聚焦高亮及淡去动效。
 */
import { useEffect, useRef } from 'react'

const HIGHLIGHT_TRANSITION_CLASSES = ['transition-all', 'duration-500'] as const
const HIGHLIGHT_RING_CLASSES = [
  'ring-2',
  'ring-primary/70',
  'ring-offset-2',
  'ring-offset-background'
] as const

export const EXTERNAL_AI_STEP2_HIGHLIGHT_HOLD_MS = 1800
export const EXTERNAL_AI_STEP2_HIGHLIGHT_FADE_MS = 500
export const EXTERNAL_AI_PASTE_GUARD_TOAST_ID = 'external-ai-step2-paste-guard'
export const EXTERNAL_AI_PASTE_GUARD_TOAST_DURATION_MS = 5000

/** 归一化换行符与首尾空白，避免不同平台剪贴板 CRLF/CR/LF 差异导致漏检 */
export function normalizeExternalAiPrompt(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

/** 判断用户粘贴/输入内容是否与第 1 步生成的提示词一致 */
export function isPastedExternalAiPrompt(
  candidate: string,
  knownPrompts: Iterable<string>
): boolean {
  const normalizedCandidate = normalizeExternalAiPrompt(candidate)
  if (!normalizedCandidate) return false

  for (const prompt of knownPrompts) {
    const normalizedPrompt = normalizeExternalAiPrompt(prompt)
    if (normalizedPrompt && normalizedPrompt === normalizedCandidate) {
      return true
    }
  }
  return false
}

/**
 * 第 2 步外部 AI 链接区高亮聚焦与平滑淡去 Hook
 * triggerSeq > 0 时触发：滚动可见 -> 聚焦 -> 脉冲高亮环驻留 1.8s -> 500ms 平滑淡去。
 */
export function useStepFocusHighlight(
  targetRef: React.RefObject<HTMLElement | null>,
  triggerSeq: number,
  onComplete?: (completedSeq: number) => void
): void {
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  useEffect(() => {
    if (!triggerSeq || !targetRef.current) return
    const el = targetRef.current

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

    const existingClasses = Array.from(el.classList)
    const hasRounded = existingClasses.some(cls => /^rounded(-|$)/.test(cls))
    const replacedTransitionClasses = prefersReducedMotion
      ? []
      : existingClasses.filter(
          cls =>
            (/^transition(-|$)/.test(cls) && cls !== 'transition-all') ||
            (/^duration-/.test(cls) && cls !== 'duration-500')
        )
    const addedTransitionClasses = prefersReducedMotion
      ? []
      : HIGHLIGHT_TRANSITION_CLASSES.filter(cls => !el.classList.contains(cls))
    const flashClass = 'focus-highlight-flash'
    const targetVisualClasses = [...HIGHLIGHT_RING_CLASSES, ...(hasRounded ? [] : ['rounded-xl'])]
    const addedVisualClasses = targetVisualClasses.filter(cls => !el.classList.contains(cls))

    let fadeTimer: number | undefined
    let cleanupTimer: number | undefined

    const rafId = requestAnimationFrame(() => {
      el.scrollIntoView?.({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'nearest'
      })
      el.focus?.({ preventScroll: true })
      if (replacedTransitionClasses.length > 0) {
        el.classList.remove(...replacedTransitionClasses)
      }
      // 强制触发回流确保连续触发时闪烁动画从第 0 帧重新播放，且始终显式重新挂载 flashClass
      el.classList.remove(flashClass)
      void el.offsetWidth
      el.classList.add(...addedTransitionClasses, ...addedVisualClasses, flashClass)

      fadeTimer = window.setTimeout(() => {
        el.classList.remove(...addedVisualClasses, flashClass)
        if (prefersReducedMotion) {
          onCompleteRef.current?.(triggerSeq)
          return
        }
        cleanupTimer = window.setTimeout(() => {
          el.classList.remove(...addedTransitionClasses)
          if (replacedTransitionClasses.length > 0) {
            el.classList.add(...replacedTransitionClasses)
          }
          onCompleteRef.current?.(triggerSeq)
        }, EXTERNAL_AI_STEP2_HIGHLIGHT_FADE_MS)
      }, EXTERNAL_AI_STEP2_HIGHLIGHT_HOLD_MS)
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
  }, [targetRef, triggerSeq])
}
