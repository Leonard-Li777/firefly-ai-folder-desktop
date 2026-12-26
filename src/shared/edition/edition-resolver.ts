/**
 * 运行时版本唯一解析器 (EditionResolver)
 *
 * 100% 浏览器安全叶子模块：严禁导入 node:*、electron 或反向导入 pro/。
 * // @pitfall: 必须作为 index.ts 首条静态 import 执行；打包态身份缺失/冲突须在访问 userData 前 fail-fast 退出，禁止静默降级
 */

import type { FireflyEdition } from './edition-manifest'

declare const __FIREFLY_EDITION__: string | undefined

const editionOverrideStack: FireflyEdition[] = []

export function isValidFireflyEdition(value: unknown): value is FireflyEdition {
  return value === 'full' || value === 'search_free'
}

export function parseFireflyEdition(value: unknown): FireflyEdition | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (normalized === 'full' || normalized === 'search_free') {
    return normalized
  }
  return null
}

function isTestRuntime(): boolean {
  if (typeof process === 'undefined' || !process.env) return false
  return process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST)
}

/**
 * 测试专用同步版本覆盖（禁止跨 await 异步并发污染）。
 * 仅在 `NODE_ENV === 'test' || VITEST` 下生效。
 */
export function withEditionOverride<T>(edition: FireflyEdition, syncFn: () => T): T {
  if (!isTestRuntime()) {
    throw new Error('[EditionResolver] withEditionOverride is only permitted in test environments')
  }
  editionOverrideStack.push(edition)
  try {
    const result = syncFn()
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      throw new Error(
        '[EditionResolver] withEditionOverride requires a synchronous callback; async/Promise callbacks are forbidden'
      )
    }
    return result
  } finally {
    editionOverrideStack.pop()
  }
}

/**
 * 读取编译期 `__FIREFLY_EDITION__` 原始值（用于打包态区分「未定义」与「已定义但为非法字符串」）。
 */
export function readRawCompileTimeEdition(): unknown {
  if (typeof __FIREFLY_EDITION__ === 'undefined') return undefined
  return __FIREFLY_EDITION__
}

/**
 * 读取编译期 `__FIREFLY_EDITION__` 常量（安全 typeof 检测防 ReferenceError）。
 */
export function readCompileTimeEdition(): FireflyEdition | null {
  if (typeof __FIREFLY_EDITION__ === 'undefined') return null
  return parseFireflyEdition(__FIREFLY_EDITION__)
}

/**
 * 从当前运行时上下文解析产品版本（100% 浏览器安全，严禁 import electron）。
 *
 * 解析优先级：
 * 1. 测试专用同步覆盖 `withEditionOverride(edition, syncFn)`（仅 test 环境）
 * 2. （测试环境优先兼容历史测试写入的 `globalThis.__FIREFLY_EDITION__`）
 * 3. 编译期常量 `__FIREFLY_EDITION__`
 * 4. 进程级标记 `globalThis.__FIREFLY_EDITION__`
 * 5. Node 环境变量 `process.env.FIREFLY_EDITION`（仅开发/测试环境）
 * 6. 开发/Open-Core 源码态默认 `'full'`
 */
export function resolveEditionFromRuntime(): FireflyEdition {
  // 1. 测试专用同步覆盖栈
  if (isTestRuntime() && editionOverrideStack.length > 0) {
    return editionOverrideStack[editionOverrideStack.length - 1]
  }

  const g = globalThis as Record<string, unknown>

  // 测试环境下，Vitest define 会在启动时固化 __FIREFLY_EDITION__ = 'full'；
  // 若单测显式修改了 globalThis.__FIREFLY_EDITION__，优先尊重新值。
  if (isTestRuntime()) {
    const globalEditionInTest = parseFireflyEdition(g.__FIREFLY_EDITION__)
    if (globalEditionInTest) return globalEditionInTest
  }

  // 2. 编译期常量
  const compileTimeEdition = readCompileTimeEdition()
  if (compileTimeEdition) {
    return compileTimeEdition
  }

  // 3. 进程级标记（主进程由 edition-bootstrap.ts 同步；预加载由 contextBridge/argv 透传）
  const globalEdition = parseFireflyEdition(g.__FIREFLY_EDITION__)
  if (globalEdition) {
    return globalEdition
  }

  // 4. Node 环境变量（仅开发/测试环境允许）
  if (typeof process !== 'undefined' && process.env) {
    const envEdition = parseFireflyEdition(process.env.FIREFLY_EDITION)
    if (envEdition) {
      return envEdition
    }
  }

  // 5. 开发 / Open-Core 源码态默认 full
  return 'full'
}
