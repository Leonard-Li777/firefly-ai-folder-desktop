/**
 * PreviewContent 异步按需边界（预览根拆包）
 *
 * 三个预览宿主（PreviewOverlay / SplitPreviewPanel / FilePreviewPanel）统一经本边界
 * 消费 PreviewContent：预览内容子树（含重型预览器依赖）整体拆为独立异步 chunk，
 * 主渲染首屏 bundle 不再承载；首次打开预览时按需加载，Suspense 占位与既有加载态一致。
 */
import React, { Suspense, lazy, useCallback, useMemo, useState } from 'react'
import { t } from '@app/languages'
import { ErrorBoundary } from '../common/ErrorBoundary'
import type { PreviewContentProps } from './PreviewContent'

function createPreviewContentLazy() {
  return lazy(() => import('./PreviewContent').then(m => ({ default: m.PreviewContent })))
}

export const PreviewContent: React.FC<PreviewContentProps> = props => {
  const [retrySeq, setRetrySeq] = useState(0)
  // 每次重试创建全新的 React.lazy 实例，避免已失败的模块 Promise 被永久缓存导致点击重试无效
  const PreviewContentImpl = useMemo(() => createPreviewContentLazy(), [retrySeq])

  const handleReset = useCallback(() => {
    setRetrySeq(prev => prev + 1)
  }, [])

  return (
    <ErrorBoundary
      variant="panel"
      panelName={t('文件预览')}
      resetKeys={[props.filePath]}
      onReset={handleReset}
    >
      <Suspense
        fallback={
          <div className="flex items-center justify-center h-full">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          </div>
        }
      >
        <PreviewContentImpl {...props} />
      </Suspense>
    </ErrorBoundary>
  )
}

export default PreviewContent
