import { LogCategory, logger } from '@firefly/shared'
import React, { Component, ErrorInfo, ReactNode } from 'react'

import { t } from '@app/languages'
import { diagnoseRenderError } from './error-diagnosis'

interface Props {
  children: ReactNode
  fallback?: ReactNode | ((error: Error | null, reset: () => void) => ReactNode)
  onError?: (error: Error, errorInfo: ErrorInfo) => void
  onReset?: () => void
  /** 任意元素变化时自动重置错误状态（例如切换预览文件） */
  resetKeys?: ReadonlyArray<unknown>
  /** 'panel' 表示局部区域隔离展示，不撑满全屏；默认 'app' */
  variant?: 'app' | 'panel'
  /** 局部区域名称（如「文件预览」），用于更精准的错误提示 */
  panelName?: string
}

interface State {
  hasError: boolean
  error: Error | null
}

function haveResetKeysChanged(
  prevKeys?: ReadonlyArray<unknown>,
  nextKeys?: ReadonlyArray<unknown>
): boolean {
  if (!prevKeys && !nextKeys) return false
  if (!prevKeys || !nextKeys) return true
  if (prevKeys.length !== nextKeys.length) return true
  for (let i = 0; i < prevKeys.length; i += 1) {
    if (!Object.is(prevKeys[i], nextKeys[i])) return true
  }
  return false
}

/**
 * 错误边界组件
 * 用于捕获渲染过程中的错误并显示友好的错误原因与解决办法，避免局部报错拖垮整个界面
 */
export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props)
    this.state = {
      hasError: false,
      error: null
    }
  }

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      error
    }
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.hasError && haveResetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.props.onReset?.()
      this.setState({ hasError: false, error: null })
    }
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logger.error(LogCategory.ERROR_HANDLING, '[Error Boundary] 捕获到错误:', error)
    logger.error(LogCategory.ERROR_HANDLING, '[Error Boundary] 错误信息:', errorInfo)
    this.props.onError?.(error, errorInfo)
  }

  private handleReset = () => {
    this.props.onReset?.()
    this.setState({ hasError: false, error: null })
  }

  render() {
    if (this.state.hasError) {
      if (typeof this.props.fallback === 'function') {
        return this.props.fallback(this.state.error, this.handleReset)
      }
      if (this.props.fallback) {
        return this.props.fallback
      }

      const isPanel = this.props.variant === 'panel'
      const diagnosis = diagnoseRenderError(this.state.error, {
        scope: isPanel ? 'panel' : 'app',
        panelName: this.props.panelName
      })

      return (
        <div
          className={
            isPanel
              ? 'h-full w-full flex items-center justify-center p-6 bg-muted/20'
              : 'h-screen w-screen flex items-center justify-center p-6 bg-gray-50 dark:bg-neutral-950'
          }
        >
          <div className="w-full max-w-md rounded-xl border border-border/70 bg-background/95 p-6 shadow-sm text-left">
            <h2 className="text-lg font-semibold text-destructive mb-2">{diagnosis.title}</h2>
            <p className="text-sm text-foreground/85 mb-3 leading-relaxed">{diagnosis.reason}</p>

            <div className="mb-4 rounded-lg bg-muted/50 px-3.5 py-2.5">
              <div className="text-xs font-medium text-muted-foreground mb-1.5">
                {t('建议解决办法')}
              </div>
              <ol className="list-decimal list-inside space-y-1 text-xs text-foreground/80 leading-relaxed">
                {diagnosis.solutions.map((step, index) => (
                  <li key={index}>{step}</li>
                ))}
              </ol>
            </div>

            {this.state.error && (
              <details className="text-xs text-muted-foreground mb-4">
                <summary className="cursor-pointer font-medium select-none">
                  {t('错误详情')}
                </summary>
                <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-2 text-[11px] leading-snug">
                  {this.state.error.message || this.state.error.stack}
                </pre>
              </details>
            )}

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={this.handleReset}
                className="px-3.5 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:opacity-90 transition-opacity"
              >
                {t('重试')}
              </button>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-3.5 py-1.5 text-sm font-medium bg-secondary text-secondary-foreground rounded-md hover:bg-secondary/80 transition-colors"
              >
                {t('刷新页面')}
              </button>
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
