import type { HardwareInfo } from '@firefly/types'

let cachedHardwareInfo: HardwareInfo | null = null
let inflightHardwarePromise: Promise<HardwareInfo | null> | null = null

/**
 * 渲染端硬件信息单例缓存：
 * - 单次应用进程生命周期内硬件规格恒定，命中成功缓存直接零 IPC 返回；
 * - 并发调用复用同一在途 Promise；
 * - 失败或返回 null 时不缓存并显式上报警告，允许后续调用重试。
 */
export function getCachedHardwareInfo(): Promise<HardwareInfo | null> {
  if (cachedHardwareInfo) {
    return Promise.resolve(cachedHardwareInfo)
  }
  if (inflightHardwarePromise) {
    return inflightHardwarePromise
  }
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!api?.getHardwareInfo) {
    return Promise.resolve(null)
  }

  inflightHardwarePromise = api
    .getHardwareInfo()
    .then((hw: HardwareInfo | null | undefined) => {
      if (hw) {
        cachedHardwareInfo = hw
        return hw
      }
      return null
    })
    .catch((err: unknown) => {
      console.warn('[HardwareInfoCache] 读取硬件信息失败:', err)
      return null
    })
    .finally(() => {
      inflightHardwarePromise = null
    })

  return inflightHardwarePromise
}

/** 仅用于单测隔离，不参与生产逻辑 */
export function resetHardwareInfoCacheForTest(): void {
  cachedHardwareInfo = null
  inflightHardwarePromise = null
}
