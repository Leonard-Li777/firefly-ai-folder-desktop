/**
 * 主进程启动致命错误受控退出辅助模块（Ticket 01 / Spec §2.1）
 *
 * 设计目标：
 * 1. 主进程冷启动正常路径零字节求值 `@app/languages`（静态导入 `idMap.json` + `zh-CN.ts` > 1MB）；
 * 2. 仅当致命错误真实触发时，在内部 try/catch 中动态加载 `@app/languages/static-locale` 并通过
 *    强类型 `FatalStartupErrorKey` + `assertNever` 穷尽解析多语言文案；
 * 3. 若动态加载或分支解析异常，显式 `console.error`（禁止静默吞错）并降级为硬编码兜底文案，
 *    确保绝不产生 unhandled rejection，稳定执行 `dialog.showErrorBox` → `flushLogsBeforeExit()` →
 *    `app.exit(1)` → `process.exit(1)`。
 */

export enum FatalStartupErrorKey {
  LOCAL_DATA_INIT_FAILED = 'LOCAL_DATA_INIT_FAILED',
  TEST_MODE_INIT_FAILED = 'TEST_MODE_INIT_FAILED',
  CORE_SERVICES_INIT_FAILED = 'CORE_SERVICES_INIT_FAILED'
}

export interface FatalStartupErrorCopy {
  title: string
  message: string
}

export interface StaticLocaleModuleLike {
  createStaticLocaleTranslator: (language?: string | null) => Promise<{
    t: (sourceText: string, vars?: Record<string, string | number>) => string
  }>
}

export interface FatalStartupErrorDeps {
  isAutomated: boolean
  resolveLocale: () => string | null | undefined
  logError: (message: string, error?: unknown) => void
  logWarn: (message: string, error?: unknown) => void
  destroySplash: () => void
  showErrorBox: (title: string, content: string) => void
  flushLogsBeforeExit: () => void
  appExit: (code: number) => void
  processExit: (code: number) => never
  loadStaticLocale?: () => Promise<StaticLocaleModuleLike>
}

const FALLBACK_TITLE = '应用启动失败'
const FALLBACK_DEFAULT_MESSAGE = '应用启动失败，请检查本地数据目录后重启应用。'

function assertNever(value: never): never {
  throw new Error(`未处理的 FatalStartupErrorKey: ${String(value)}`)
}

function getFallbackCopy(key: FatalStartupErrorKey): FatalStartupErrorCopy {
  switch (key) {
    case FatalStartupErrorKey.LOCAL_DATA_INIT_FAILED:
      return {
        title: FALLBACK_TITLE,
        message: '本地数据初始化失败，请检查磁盘空间与文件权限后重试。'
      }
    case FatalStartupErrorKey.TEST_MODE_INIT_FAILED:
      return {
        title: FALLBACK_TITLE,
        message: '测试模式初始化失败'
      }
    case FatalStartupErrorKey.CORE_SERVICES_INIT_FAILED:
      return {
        title: FALLBACK_TITLE,
        message: '应用核心服务初始化失败，请检查本地数据目录后重启应用。'
      }
    default:
      return {
        title: FALLBACK_TITLE,
        message: FALLBACK_DEFAULT_MESSAGE
      }
  }
}

/**
 * 动态加载静态词典解析致命启动错误文案。
 * 内部完整 try/catch 包裹动态 import、`createStaticLocaleTranslator` 与 `switch(key) + assertNever`，
 * 异常时显式 `console.error` 并降级为硬编码兜底文案，永不向上抛出。
 */
export async function resolveFatalStartupErrorCopy(
  key: FatalStartupErrorKey,
  locale?: string | null,
  loadStaticLocale?: () => Promise<StaticLocaleModuleLike>
): Promise<FatalStartupErrorCopy> {
  try {
    const mod = await (loadStaticLocale
      ? loadStaticLocale()
      : import('@app/languages/static-locale'))
    const translator = await mod.createStaticLocaleTranslator(locale)
    const title = translator.t('应用启动失败')
    let message: string
    switch (key) {
      case FatalStartupErrorKey.LOCAL_DATA_INIT_FAILED:
        message = translator.t('本地数据初始化失败，请检查磁盘空间与文件权限后重试。')
        break
      case FatalStartupErrorKey.TEST_MODE_INIT_FAILED:
        message = translator.t('测试模式初始化失败')
        break
      case FatalStartupErrorKey.CORE_SERVICES_INIT_FAILED:
        message = translator.t('应用核心服务初始化失败，请检查本地数据目录后重启应用。')
        break
      default:
        assertNever(key)
    }
    return { title, message }
  } catch (i18nErr) {
    console.error(
      '[FATAL_STARTUP_ERROR] 动态加载静态错误文案失败，降级使用硬编码兜底文案:',
      i18nErr
    )
    return getFallbackCopy(key)
  }
}

/**
 * 启动致命错误唯一受控退出执行器（async Promise<never>，0 unhandled rejection）。
 */
export async function executeFatalStartupError(
  key: FatalStartupErrorKey,
  error: unknown,
  deps: FatalStartupErrorDeps
): Promise<never> {
  let locale: string | null | undefined
  try {
    locale = deps.resolveLocale()
  } catch (localeErr) {
    console.error('[FATAL_STARTUP_ERROR] 读取语言配置失败，将回退默认语种:', localeErr)
  }

  const { title, message } = await resolveFatalStartupErrorCopy(key, locale, deps.loadStaticLocale)

  deps.logError(`[FATAL_STARTUP_ERROR] ${message}`, error)
  console.error('[FATAL_STARTUP_ERROR]', message, error)
  deps.destroySplash()

  if (!deps.isAutomated) {
    try {
      deps.showErrorBox(title, message)
    } catch (dialogErr) {
      deps.logWarn('[FATAL_STARTUP_ERROR] 显示错误弹窗失败:', dialogErr)
    }
  }

  deps.flushLogsBeforeExit()
  deps.appExit(1)
  return deps.processExit(1)
}
