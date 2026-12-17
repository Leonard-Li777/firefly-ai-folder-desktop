import { VoerkaI18nScope } from '@voerkai18n/runtime'
import storage from './storage'
import formatters from '@voerkai18n/formatters'
import loader from './loader'
import paragraphs from './paragraphs'
import idMap from './messages/idMap.json'
import { component, type TranslateComponentType } from './component'
import { transform, type TransformResultType } from './transform'
import settings from './settings.json'
import defaultMessages from './messages/zh-CN'

const messages = {
  'zh-CN': defaultMessages,
  'en-US': () => import('./messages/en-US'),
  'es-ES': () => import('./messages/es-ES'),
  'ar-EG': () => import('./messages/ar-EG'),
  'pt-PT': () => import('./messages/pt-PT'),
  'ru-RU': () => import('./messages/ru-RU'),
  'ja-JP': () => import('./messages/ja-JP'),
  'de-DE': () => import('./messages/de-DE'),
  'fr-FR': () => import('./messages/fr-FR'),
  'ko-KR': () => import('./messages/ko-KR')
}

// 创建 i18n 作用域
export const i18nScope = new VoerkaI18nScope<TranslateComponentType, TransformResultType>({
  id: 'desktop__1_0_0', // 当前作用域的id
  idMap, // 消息id映射列表
  formatters, // 格式化器
  storage, // 语言配置存储器
  messages, // 语言包
  paragraphs, // 段落
  component, // 翻译组件
  loader, // 语言包加载器
  transform,
  ...settings
})

interface SerializableI18nScope {
  activeLanguage?: string
  messages?: Record<string, unknown>
  _refreshSignal?: unknown
  changing?: (timeout?: number) => Promise<unknown> | void
  refresh?: (
    language?: string,
    options?: { patch?: boolean; fallback?: boolean }
  ) => Promise<string>
  change?: (language: string) => Promise<string>
}

const installedScopes = new WeakSet<object>()

async function waitForInFlightRefresh(scope: SerializableI18nScope): Promise<void> {
  if (!scope._refreshSignal || typeof scope.changing !== 'function') {
    return
  }
  await Promise.resolve(scope.changing(5000)).catch(() => undefined)
  if (scope._refreshSignal) {
    throw new Error('Timed out waiting for in-flight language refresh')
  }
}

/**
 * 串行化 VoerkaI18nScope 的 refresh / change 调用，避免 @voerkai18n/runtime
 * 在并发 refresh() 时先结束的调用清空 _refreshSignal，导致后结束的调用在 finally 中
 * 抛出 TypeError: Cannot read properties of undefined (reading 'resolve')。
 *
 * 注意：
 * - refresh(..., { fallback: true }) 为库内失败回退的递归调用，必须直通放行以免自锁；
 * - 若构造期 _initRefresh() 仍在异步加载语言包（_refreshSignal 尚未释放），
 *   先经 changing() 等待其完成，超时后仍未释放则抛错中止，严禁并发重入；
 * - 同语言去重放在 changeQueue 临界区内，杜绝锁外判重引发的 ABA 丢回切；
 * - 禁止在 scope/change 事件监听器中 await 再次调用 scope.change()/scope.refresh()，以免重入自锁。
 */
export function installSerializedLanguageSwitch(
  scope: SerializableI18nScope | null | undefined
): void {
  if (!scope || typeof scope !== 'object' || installedScopes.has(scope)) {
    return
  }
  installedScopes.add(scope)

  if (typeof scope.refresh === 'function') {
    const originalRefresh = scope.refresh.bind(scope)
    let refreshQueue: Promise<unknown> = Promise.resolve()

    scope.refresh = (language?: string, options?: { patch?: boolean; fallback?: boolean }) => {
      if (options?.fallback) {
        return originalRefresh(language, options)
      }

      const run = async () => {
        await waitForInFlightRefresh(scope)
        return await originalRefresh(language, options)
      }

      const task = refreshQueue.then(run, run)
      refreshQueue = task.then(
        () => undefined,
        () => undefined
      )
      return task
    }
  }

  if (typeof scope.change === 'function') {
    const originalChange = scope.change.bind(scope)
    let changeQueue: Promise<unknown> = Promise.resolve()

    scope.change = (language: string) => {
      const run = async () => {
        await waitForInFlightRefresh(scope)
        const messagePack = scope.messages?.[language]
        if (scope.activeLanguage === language && typeof messagePack !== 'function') {
          return language
        }
        return await originalChange(language)
      }
      const task = changeQueue.then(run, run)
      changeQueue = task.then(
        () => undefined,
        () => undefined
      )
      return task
    }
  }
}

installSerializedLanguageSwitch(i18nScope as unknown as SerializableI18nScope)

// 导出基本的翻译函数
// 特殊修改：使用函数包装导出，避免在模块加载阶段提前触发 appScope 访问导致主进程崩溃
export const t = (...args: any[]) => (i18nScope.t as any)(...args)
// 特殊修改：使用函数包装导出，避免在模块加载阶段提前触发 appScope 访问导致主进程崩溃 (TypeError: Cannot read properties of undefined (reading 'scope'))
export const $t = (...args: any[]) => (i18nScope.$t as any)(...args)
// 特殊修改：使用函数包装导出，确保 Translate 组件在 manager 准备就绪后再初始化
export const Translate = (props: any) => (i18nScope.Translate as any)(props)

// 导出语言管理函数
// 注意：VoerkaI18nScope 实例上没有 getLanguage()/changeLanguage() 方法，
// 当前语言应读取 activeLanguage getter，切换语言应调用 change()（useVoerkaI18n hook 内部即 change.bind(scope)）
export const getLanguage = () => (i18nScope as any).activeLanguage
export const changeLanguage = (lang: string) => (i18nScope as any).change(lang)

// 导出其他有用的属性
export const languages = i18nScope.languages

export {
  SUPPORTED_LOCALES,
  normalizeSupportedLocale,
  loadStaticLocaleMessages,
  createStaticLocaleTranslator,
  type SupportedLocale,
  type StaticLocaleTranslator
} from './static-locale'

// 简化的命名空间支持
export const useNamespace = (namespace: string) => {
  return {
    t: (key: string, params?: any) => i18nScope.t(`${namespace}.${key}`, params),
    $t: (key: string, params?: any) => i18nScope.$t(`${namespace}.${key}`, params)
  }
}

// 命名空间快捷方式
export const welcomeNS = useNamespace('welcome')
export const commonNS = useNamespace('common')
export const downloadNS = useNamespace('download')
export const settingsNS = useNamespace('settings')
export const errorNS = useNamespace('error')
export const analysisNS = useNamespace('analysis')
export const organizeNS = useNamespace('organize')
export const headerNS = useNamespace('header')

// 默认导出 i18nScope
export default i18nScope
