/**
 * 萤核千寻（Firefly Alight / search_free）只读内置插件根目录解析器（方案 B）
 *
 * 打包期由 pro/scripts/prepare-alight-bundled-plugins.js 将 3 大内置插件
 * （engine_gemma_unified / perception_nsfw / asr_sensevoice_onnx）对应的 4 份模型资产
 * 预解压至 `<App>/resources/bundled-plugins/_shared/<sharedSubDir>/` 并写入 `.ready.json`。
 *
 * 运行时将 PluginPathResolver 根目录直接指向该只读目录，使：
 * - ModularResourceService 命中 L1 fast_hit（零拷贝、零双份磁盘、不写安装目录）；
 * - firefly-omni 满足 `canon_dir.starts_with(FIREFLY_SHARED_DIR)` 强隔离断言；
 * - FFPC 密文容器保持磁盘加密态，由 firefly-omni 纯内存解密并 `commit_from_memory` 加载。
 */

import fs from 'fs'
import path from 'path'

export const ALIGHT_BUNDLED_PLUGINS_DIR_NAME = 'bundled-plugins'

export function resolveAlightBundledPluginsRoot(options?: {
  resourcesPath?: string
  appPath?: string
  cwd?: string
}): string | null {
  const candidates: string[] = []
  const resourcesPath = options?.resourcesPath ?? process.resourcesPath
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, ALIGHT_BUNDLED_PLUGINS_DIR_NAME))
  }
  const appPath = options?.appPath
  if (appPath) {
    candidates.push(path.join(appPath, 'build', 'extraResources', ALIGHT_BUNDLED_PLUGINS_DIR_NAME))
  }
  const cwd = options?.cwd ?? process.cwd()
  if (cwd) {
    candidates.push(path.join(cwd, 'build', 'extraResources', ALIGHT_BUNDLED_PLUGINS_DIR_NAME))
    candidates.push(
      path.join(cwd, 'apps', 'desktop', 'build', 'extraResources', ALIGHT_BUNDLED_PLUGINS_DIR_NAME)
    )
  }

  for (const root of candidates) {
    try {
      const sharedDir = path.join(root, '_shared')
      if (fs.existsSync(sharedDir) && fs.statSync(sharedDir).isDirectory()) {
        return path.resolve(root)
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null
}
