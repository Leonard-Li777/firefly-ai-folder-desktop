import { t } from '@app/languages'

export interface RenderErrorDiagnosis {
  /** 错误分类标识 */
  category: 'module-load' | 'resource-exhausted' | 'render-runtime'
  /** 面向用户的清晰标题 */
  title: string
  /** 面向用户的错误原因说明 */
  reason: string
  /** 分条可执行的解决办法 */
  solutions: string[]
}

export interface DiagnoseRenderErrorOptions {
  /** 'panel' 表示局部区域（如预览面板）隔离报错，'app' 表示应用级兜底 */
  scope?: 'panel' | 'app'
  /** 局部区域名称，用于文案中明确指出受影响范围 */
  panelName?: string
}

const MODULE_LOAD_PATTERNS = [
  /failed to fetch dynamically imported module/i,
  /importing a module script failed/i,
  /error loading dynamically imported module/i,
  /loading chunk [\d\w-]+ failed/i,
  /chunkloaderror/i,
  /dynamically imported module/i
]

const RESOURCE_EXHAUSTED_PATTERNS = [
  /err_insufficient_resources/i,
  /out of memory/i,
  /allocation failed/i,
  /webgl/i,
  /context lost/i,
  /gpu.*(crashed|launch-failed|gone)/i
]

/**
 * 将渲染层异常翻译为用户可读的「错误原因 + 解决办法」，
 * 避免仅展示裸堆栈或模糊的“应用出现错误”。
 */
export function diagnoseRenderError(
  error: Error | null | undefined,
  options?: DiagnoseRenderErrorOptions
): RenderErrorDiagnosis {
  const scope = options?.scope ?? 'app'
  const panelLabel = options?.panelName ?? t('当前区域')
  const rawMessage = `${error?.name ?? ''} ${error?.message ?? ''} ${error?.stack ?? ''}`

  if (MODULE_LOAD_PATTERNS.some(re => re.test(rawMessage))) {
    return {
      category: 'module-load',
      title:
        scope === 'panel' ? t('{panel}加载失败', { panel: panelLabel }) : t('界面模块加载失败'),
      reason: t('系统可用内存或虚拟内存不足，或本地资源服务暂时繁忙，导致界面模块未能完成加载。'),
      solutions: [
        t('关闭占用内存较高的后台程序（或退出重复打开的应用实例）以释放系统内存'),
        t('点击下方「重试」重新加载该模块，无需重启整个应用'),
        t('若重试后仍无法加载，请点击「刷新页面」或重启应用')
      ]
    }
  }

  if (RESOURCE_EXHAUSTED_PATTERNS.some(re => re.test(rawMessage))) {
    return {
      category: 'resource-exhausted',
      title:
        scope === 'panel'
          ? t('{panel}因系统资源不足无法显示', { panel: panelLabel })
          : t('系统资源不足'),
      reason: t('当前系统内存或显存余量偏低，导致界面渲染或媒体解码受限。'),
      solutions: [
        t('关闭部分占用高内存或显存的软件后，点击「重试」'),
        t('如预览画面或硬件加速仍异常，请重启应用以恢复 GPU 渲染')
      ]
    }
  }

  return {
    category: 'render-runtime',
    title: scope === 'panel' ? t('{panel}出现异常', { panel: panelLabel }) : t('应用出现错误'),
    reason:
      scope === 'panel'
        ? t('{panel}渲染时发生意外错误，其他功能区域不受影响。', { panel: panelLabel })
        : t('应用渲染时遇到意外错误。'),
    solutions: [
      t('点击「重试」尝试恢复当前界面'),
      t('如问题反复出现，可点击「刷新页面」或重启应用，并展开「错误详情」排查')
    ]
  }
}
