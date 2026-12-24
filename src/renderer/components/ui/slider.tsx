import * as React from 'react'

import { cn } from '../../lib/utils'

/**
 * 项目级滑块原语（单一事实源）。
 *
 * 收敛 GlobalSearchOverlay / DoneView / SmartClusteringView 三处手写复制的
 * input[type=range] 样式：appearance-none 移除原生外观后必须显式定义 thumb 与轨道，
 * 否则亮色模式浅色面板上仅剩 bg-muted 浅轨，滑块圆点与滑轨均不可辨。
 * 轨道进度填充走语义 CSS 变量以适配明暗两态；焦点环挂 thumb 伪元素——input 自身的
 * inline boxShadow（轨道内描边）优先级高于类级 ring，焦点样式不得依赖 input 自身载体。
 */

/** thumb 描边与焦点环主题色（映射表全量字面量，Tailwind 静态扫描要求类名完整出现） */
export type SliderAccent = 'primary' | 'amber' | 'emerald' | 'blue'

/** 轨道填充形态：progress=按 value 位置进度填充；gradient=整条自定义渐变（如分区色带） */
export type SliderTrackFill =
  | { type: 'progress'; color: string }
  | { type: 'gradient'; gradient: string }

export interface SliderProps extends Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'type' | 'onChange' | 'value'
> {
  /** 受控当前值（受控组件语义，必填；进度填充 pct 依赖它计算） */
  value: number | string
  /** 轨道填充形态；缺省为语义 primary 进度填充 */
  trackFill?: SliderTrackFill
  /** thumb 描边与焦点环主题色；缺省 primary */
  accent?: SliderAccent
  /** 数值变化回调（直接回传 number，屏蔽事件对象换算） */
  onChange: (value: number) => void
  /** 松手或键盘确认提交回调（用于高成本操作防抖/终态重塑） */
  onValueCommit?: (value: number) => void
}

// 基础轨道与手势：disabled 态由调用方 disabled 属性驱动
const SLIDER_BASE_CLASS =
  'w-full h-1.5 rounded-full appearance-none cursor-pointer focus:outline-none disabled:cursor-not-allowed disabled:opacity-50'

// thumb 视觉：白底圆点 + 描边主题色 + 悬停放大
const SLIDER_THUMB_CLASS =
  '[&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:shadow-sm [&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:hover:scale-110 [&::-moz-range-thumb]:w-3.5 [&::-moz-range-thumb]:h-3.5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:shadow-sm'

// 主题色映射：border 与 focus-visible 焦点环成对出现（焦点环挂在 thumb 伪元素上）
const ACCENT_THUMB_CLASS: Record<SliderAccent, string> = {
  primary:
    '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-primary [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-primary [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-primary/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-primary/40',
  amber:
    '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-amber-500 [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-amber-500 [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-amber-500/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-amber-500/40',
  emerald:
    '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-emerald-500 [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-emerald-500 [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-emerald-500/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-emerald-500/40',
  blue: '[&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-blue-500 [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-blue-500 [&:focus-visible::-webkit-slider-thumb]:ring-2 [&:focus-visible::-webkit-slider-thumb]:ring-blue-500/40 [&:focus-visible::-moz-range-thumb]:ring-2 [&:focus-visible::-moz-range-thumb]:ring-blue-500/40'
}

export const Slider = React.forwardRef<HTMLInputElement, SliderProps>(
  (
    {
      trackFill = { type: 'progress', color: 'var(--primary)' },
      accent = 'primary',
      className,
      style: styleProp,
      min = 0,
      max = 100,
      value,
      onChange,
      onValueCommit,
      onPointerUp,
      onTouchEnd,
      onKeyUp,
      ...props
    },
    ref
  ) => {
    // 轨道背景：progress 型按 value 位置进度填充（语义主题色 + --border 未滑段），
    // 并附加 inset 内描边保证亮/暗两态下滑轨边界始终可见；
    // gradient 型整条透传（如搜索匹配度分区色带），不附加内描边——保持该形态原始像素。
    let trackStyle: React.CSSProperties
    if (trackFill.type === 'gradient') {
      trackStyle = { background: trackFill.gradient }
    } else {
      const span = Number(max) - Number(min)
      const pct = span > 0 ? ((Number(value) - Number(min)) / span) * 100 : 0
      trackStyle = {
        background: `linear-gradient(to right, ${trackFill.color} 0%, ${trackFill.color} ${pct}%, var(--border) ${pct}%, var(--border) 100%)`,
        boxShadow: 'inset 0 0 0 1px var(--border)'
      }
    }

    return (
      <input
        ref={ref}
        type="range"
        min={min}
        max={max}
        value={value}
        onChange={e => onChange(Number(e.target.value))}
        onPointerUp={e => {
          onPointerUp?.(e)
          onValueCommit?.(Number((e.currentTarget as HTMLInputElement).value))
        }}
        onTouchEnd={e => {
          onTouchEnd?.(e)
          onValueCommit?.(Number((e.currentTarget as HTMLInputElement).value))
        }}
        onKeyUp={e => {
          onKeyUp?.(e)
          if (
            e.key === 'ArrowLeft' ||
            e.key === 'ArrowRight' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === 'Home' ||
            e.key === 'End' ||
            e.key === 'PageUp' ||
            e.key === 'PageDown'
          ) {
            onValueCommit?.(Number((e.currentTarget as HTMLInputElement).value))
          }
        }}
        style={{ ...trackStyle, ...styleProp }}
        className={cn(SLIDER_BASE_CLASS, SLIDER_THUMB_CLASS, ACCENT_THUMB_CLASS[accent], className)}
        {...props}
      />
    )
  }
)

Slider.displayName = 'Slider'
