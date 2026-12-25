/**
 * 产品形态（full vs search_free）与品牌/目录/协议隔离薄转发层
 *
 * 权威真相源已收敛至 `apps/desktop/src/shared/edition/`（`EditionBundleManifest` & `EditionPolicy`）。
 * 本文件同时向后兼容既有导出签名，并转出 `./edition/index` 的全量策略工厂与清单导出
 *（避免 Node/Vite 文件优先解析规则下 `import ... from '.../shared/edition'` 遮蔽同名目录）。
 */

import {
  createEditionPolicy,
  resolveEditionFromRuntime,
  type EditionIdentity,
  type FireflyEdition
} from './edition/index'

export * from './edition/index'

export function getFireflyEdition(): FireflyEdition {
  return resolveEditionFromRuntime()
}

export function isSearchFreeEdition(): boolean {
  return resolveEditionFromRuntime() === 'search_free'
}

export function getEditionIdentity(edition?: FireflyEdition): EditionIdentity {
  const resolved = edition ?? resolveEditionFromRuntime()
  return createEditionPolicy(resolved).identity
}
