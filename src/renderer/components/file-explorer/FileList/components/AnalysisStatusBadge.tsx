import React from 'react'
import { AnalysisStatus } from '@firefly/types'
import { MaterialIcon } from '../../../../lib/utils'
import { t } from '@app/languages'

/**
 * 渲染列表行内文件分析状态徽标（从已下线的 RowRenderer 独立抽离，供 VirtualRowRenderer 复用）
 */
export const renderAnalysisStatus = (status?: AnalysisStatus, error?: string) => {
  if (!status) return null

  const title = status === 'failed' ? error || t('未知失败原因') : undefined

  switch (status) {
    case 'completed':
      return (
        <div className="flex items-center space-x-1 text-green-600" title={title}>
          <MaterialIcon icon="check_circle" className="text-sm" />
          <span className="text-xs font-medium">{t('已分析')}</span>
        </div>
      )
    case 'pending':
      return (
        <div
          className="flex items-center space-x-1 text-yellow-600 dark:text-yellow-500"
          title={title}
        >
          <MaterialIcon icon="pending" className="text-sm" />
          <span className="text-xs font-medium">{t('分析队列中')}</span>
        </div>
      )
    case 'analyzing':
      return (
        <div className="flex items-center space-x-1 text-primary dark:text-primary" title={title}>
          <MaterialIcon icon="sync" className="text-sm animate-spin" />
          <span className="text-xs font-medium">{t('分析中')}</span>
        </div>
      )
    case 'failed':
      return (
        <div className="flex items-center space-x-1 text-red-600" title={title}>
          <MaterialIcon icon="error" className="text-sm" />
          <span className="text-xs font-medium">{t('失败')}</span>
        </div>
      )
    default:
      return null
  }
}
