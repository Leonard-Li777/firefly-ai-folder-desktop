/**
 * WebGL / 3D 渲染错误分类与用户可读原因格式化工具
 *
 * 用于在显存/内存紧张、GPU 子进程异常重启或 Chromium 临时封禁 3D API 时，
 * 在预览区域明确展示失败原因与恢复建议，而非静默空白或抛出未捕获异常。
 */

import { t } from '@app/languages'

export type WebGLErrorKind = 'context_blocked' | 'context_lost' | 'context_unavailable' | 'generic'

export interface WebGLRenderErrorInfo {
  isWebGL: boolean
  kind: WebGLErrorKind
  title: string
  reason: string
  detail?: string
}

export function extractErrorMessage(errorOrMessage: unknown): string {
  if (typeof errorOrMessage === 'string') {
    return errorOrMessage.trim()
  }
  if (errorOrMessage instanceof Error) {
    return (errorOrMessage.message || '').trim()
  }
  if (
    errorOrMessage &&
    typeof errorOrMessage === 'object' &&
    'message' in errorOrMessage &&
    typeof (errorOrMessage as { message?: unknown }).message === 'string'
  ) {
    return ((errorOrMessage as { message: string }).message || '').trim()
  }
  return ''
}

export function classifyWebGLError(errorOrMessage: unknown): WebGLErrorKind {
  const msg = extractErrorMessage(errorOrMessage)
  if (!msg) return 'generic'

  if (/context loss and was blocked|domain.*block|blocked.*webgl/i.test(msg)) {
    return 'context_blocked'
  }
  if (/webglcontextlost|context[\s_-]*lost/i.test(msg)) {
    return 'context_lost'
  }
  if (
    /error creating webgl context|webgl context could not be created|webgl.*not supported|webgl.*unavailable|shader.*compile|program.*link/i.test(
      msg
    )
  ) {
    return 'context_unavailable'
  }
  return 'generic'
}

export function formatWebGLRenderErrorReason(errorOrMessage: unknown): WebGLRenderErrorInfo {
  const detail = extractErrorMessage(errorOrMessage) || undefined
  const kind = classifyWebGLError(detail)

  if (kind === 'context_blocked') {
    return {
      isWebGL: true,
      kind,
      title: t('3D 渲染引擎暂时不可用'),
      reason: t(
        '系统显存或内存紧张导致 GPU 图形进程异常重启，WebGL 渲染被暂时限制。请稍候片刻或释放部分显存/内存后点击重试，也可重启应用立即恢复。'
      ),
      detail
    }
  }

  if (kind === 'context_lost') {
    return {
      isWebGL: true,
      kind,
      title: t('3D 图形上下文已中断'),
      reason: t(
        'GPU 图形进程发生重置或当前显存不足，导致 3D 渲染上下文丢失。等待 GPU 恢复后点击重试即可重新加载。'
      ),
      detail
    }
  }

  if (kind === 'context_unavailable') {
    return {
      isWebGL: true,
      kind,
      title: t('无法创建 WebGL 3D 渲染环境'),
      reason: t(
        '当前无法初始化 WebGL 图形上下文，通常由系统显存/内存不足、GPU 进程异常重启或显卡驱动未启用硬件加速引起。请释放资源后重试。'
      ),
      detail
    }
  }

  return {
    isWebGL: false,
    kind: 'generic',
    title: t('预览加载失败'),
    reason: detail || t('无法加载预览，请检查文件格式或重试。'),
    detail
  }
}
