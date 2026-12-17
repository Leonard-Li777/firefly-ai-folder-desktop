import path from 'node:path'
import { app } from 'electron'
import type { UnifiedAppConfig } from '@firefly/types/config-types'

import { DEFAULT_UNIFIED_CONFIG } from '@firefly/shared'
import { getRegionHint, resolveDefaultLanguageForRegion } from '../main/worktree-env'

function deepMerge<T extends Record<string, any>>(target: T, source: any): T {
  const output = { ...target } as any
  if (source && typeof source === 'object') {
    for (const key of Object.keys(source)) {
      if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
        output[key] = deepMerge(target[key] || {}, source[key])
      } else if (source[key] !== undefined) {
        output[key] = source[key]
      }
    }
  }
  return output
}

function safeGetPath(name: Parameters<typeof app.getPath>[0], fallbackFolder: string): string {
  try {
    return app.getPath(name)
  } catch {
    return path.join(process.cwd(), fallbackFolder)
  }
}

/** 构建期注入的 AI 引擎常量（不触发任何 userData/temp 路径求值） */
export const DEFAULT_BUILD_TIME_AI_ENGINE: string =
  typeof __AI_ENGINE__ !== 'undefined' ? __AI_ENGINE__ : 'llama.cpp'

function resolveDefaultPaths() {
  const userDataPath = safeGetPath('userData', '.firefly-user-data')
  const tempPath = safeGetPath('temp', '.firefly-temp')
  return {
    // PRD-0044：MODEL_STORAGE_PATH 默认值随配置键删除，模型目录由萤核AI引擎独占管理
    LOG_PATH: path.join(userDataPath, 'logs'), // 日志路径
    TEMP_PATH: path.join(tempPath, 'firefly-temp'), // 临时文件路径
    PLUGIN_MODULES_PATH: path.join(userDataPath, 'modules'),
    PREVIOUS_PLUGIN_MODULES_PATH: '',
    COMMON_RESOURCE_PATH: path.join(userDataPath, 'resources'),
    PREVIOUS_COMMON_RESOURCE_PATH: ''
  }
}

/**
 * 动态生成默认统一配置（Spec §2.3 / ADR-0083）：
 * 严禁在模块顶层缓存 app.getPath('userData')，防止打包产物中共享 chunk 早于
 * initWorktreeEnvironment() 求值时把默认路径永久冻结到未隔离的旧目录。
 */
export function getDefaultUnifiedConfig(): UnifiedAppConfig {
  return deepMerge(DEFAULT_UNIFIED_CONFIG, {
    app: {
      VERSION: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '3.3.2', // 注入当前真实应用版本号
      DOWNLOAD_MIRROR: 'cn', // 默认为官方原版，后面会动态探测
      // 按区域提示动态派生底层默认语言（intl -> en-US，cn -> zh-CN），仅作 deepMerge 底层缺省，绝不覆写安装器选语或已确认语言
      DEFAULT_LANGUAGE: resolveDefaultLanguageForRegion(getRegionHint())
    },
    ui: {
      // PRD-0044：SELECTED_MODEL_ID / SELECTED_MODEL_SOURCE 默认值随配置键删除（模型身份真相 = 萤核AI引擎桥接快照）
    },
    ai: {
      AI_ENGINE: DEFAULT_BUILD_TIME_AI_ENGINE
    },
    paths: resolveDefaultPaths()
  })
}

/**
 * 兼容旧引用方的默认统一配置视图：
 * 保留 DEFAULT_UNIFIED_CONFIG.paths 原有字段，并将 4 个依赖 userData/temp 的目录字段
 * 定义为可枚举惰性 getter，每次读取均反映当前生效的 app.getPath('userData')。
 * @deprecated 新代码请优先调用 getDefaultUnifiedConfig()
 */
export const defaultUnifiedConfig: UnifiedAppConfig = (() => {
  const base = deepMerge(DEFAULT_UNIFIED_CONFIG, {
    app: {
      VERSION: typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '3.3.2',
      DOWNLOAD_MIRROR: 'cn'
    },
    ui: {},
    ai: {
      AI_ENGINE: DEFAULT_BUILD_TIME_AI_ENGINE
    }
  })
  const lazyPaths = {
    ...(base.paths || {}),
    PREVIOUS_PLUGIN_MODULES_PATH: '',
    PREVIOUS_COMMON_RESOURCE_PATH: ''
  } as UnifiedAppConfig['paths']
  Object.defineProperties(lazyPaths, {
    LOG_PATH: {
      enumerable: true,
      configurable: true,
      get: () => path.join(safeGetPath('userData', '.firefly-user-data'), 'logs')
    },
    TEMP_PATH: {
      enumerable: true,
      configurable: true,
      get: () => path.join(safeGetPath('temp', '.firefly-temp'), 'firefly-temp')
    },
    PLUGIN_MODULES_PATH: {
      enumerable: true,
      configurable: true,
      get: () => path.join(safeGetPath('userData', '.firefly-user-data'), 'modules')
    },
    COMMON_RESOURCE_PATH: {
      enumerable: true,
      configurable: true,
      get: () => path.join(safeGetPath('userData', '.firefly-user-data'), 'resources')
    }
  })
  base.paths = lazyPaths
  return base
})()
