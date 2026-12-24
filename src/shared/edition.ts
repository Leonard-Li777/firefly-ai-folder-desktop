/**
 * 产品形态（full vs search_free）与品牌/目录/协议隔离单一权威事实源
 */

export type FireflyEdition = 'full' | 'search_free'

export interface EditionIdentity {
  edition: FireflyEdition
  productName: string
  displayNameZh: string
  displayNameEn: string
  bundleId: string
  userDataDirName: string
  updaterCacheDirName: string
  modelsDirName: string
  programDataAppDirName: string
  protocolScheme: string
  updateChannel: string
  websiteOrigin: string
  downloadOrigin: string
  installerGuid: string
}

const FULL_IDENTITY: EditionIdentity = {
  edition: 'full',
  productName: 'firefly-ai-folder_v4',
  displayNameZh: '萤核智能文件夹',
  displayNameEn: 'Firefly AI Folder',
  bundleId: 'com.firefly.ai-folder',
  userDataDirName: 'firefly-ai-folder_v4',
  updaterCacheDirName: 'firefly-ai-folder_v4-updater',
  modelsDirName: 'firefly-models',
  programDataAppDirName: 'firefly-ai-folder',
  protocolScheme: 'firefly-ai-folder',
  updateChannel: 'latest',
  websiteOrigin: 'https://www.aifolder.net',
  downloadOrigin: 'https://download.iocn.cn/firefly-ai-folder',
  installerGuid: '9f3e7b1a-5c24-4d8e-8a11-3b7e2f4c9d01'
}

const SEARCH_FREE_IDENTITY: EditionIdentity = {
  edition: 'search_free',
  productName: 'firefly-alight',
  displayNameZh: '萤核千寻',
  displayNameEn: 'Firefly Alight',
  bundleId: 'com.firefly.alight',
  userDataDirName: 'firefly-alight_v1',
  updaterCacheDirName: 'firefly-alight_v1-updater',
  modelsDirName: 'firefly-alight-models',
  programDataAppDirName: 'firefly-alight',
  protocolScheme: 'firefly-alight',
  updateChannel: 'alight',
  websiteOrigin: 'https://fireflyalight.com',
  downloadOrigin: 'https://dl.fireflyalight.com',
  installerGuid: 'a17f9c4e-8b3d-4e21-9a56-7c8d9e0f1a2b'
}

export function getFireflyEdition(): FireflyEdition {
  const g = globalThis as Record<string, unknown>
  if (g.__FIREFLY_EDITION__ === 'search_free' || g.__IS_SEARCH_FREE__ === true) {
    return 'search_free'
  }
  if (typeof __FIREFLY_EDITION__ !== 'undefined' && __FIREFLY_EDITION__ === 'search_free') {
    return 'search_free'
  }
  if (
    typeof process !== 'undefined' &&
    process.env?.FIREFLY_EDITION?.trim().toLowerCase() === 'search_free'
  ) {
    return 'search_free'
  }
  return 'full'
}

export function isSearchFreeEdition(): boolean {
  return getFireflyEdition() === 'search_free'
}

export function getEditionIdentity(edition?: FireflyEdition): EditionIdentity {
  const resolved = edition ?? getFireflyEdition()
  return resolved === 'search_free' ? SEARCH_FREE_IDENTITY : FULL_IDENTITY
}
