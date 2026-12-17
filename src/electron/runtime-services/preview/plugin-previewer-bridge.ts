/**
 * 插件沙箱预览器主进程桥接服务 (PluginPreviewerBridge)
 *
 * 职责：
 * 1. 插件启用/更新时，原子挂载 `ff-preview://plugin/${pluginId}/` 静态快照并递增 generation；
 * 2. 插件停用/卸载时，先行递增 generation 并吊销静态快照（立即 404），再向全部渲染窗口广播 `plugin:previewers-changed`；
 * 3. 维护内存活跃事件缓存，供新打开的渲染窗口（主窗口、独立预览窗口）启动期拉取水合 `PreviewRouter`。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { BrowserWindow } from 'electron'
import type { PluginPreviewerContribution, PreviewersChangedEvent } from '@firefly/types'
import { logger, LogCategory } from '@firefly/shared'
import { previewResourceService } from './preview-resource-service'

export const PLUGIN_PREVIEWERS_CHANGED_CHANNEL = 'plugin:previewers-changed'

const activePluginPreviewerEvents = new Map<string, PreviewersChangedEvent>()

function broadcastPreviewersChanged(event: PreviewersChangedEvent): void {
  try {
    const windows = BrowserWindow.getAllWindows()
    for (const win of windows) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(PLUGIN_PREVIEWERS_CHANGED_CHANNEL, event)
      }
    }
  } catch (err: unknown) {
    logger.warn(
      LogCategory.MAIN,
      `[PluginPreviewerBridge] 广播 plugin:previewers-changed 失败: ${String(err)}`
    )
  }
}

/**
 * 同步单个插件的预览器生命周期至 PreviewResourceService 并广播至渲染进程
 */
export function syncPluginPreviewersToRouter(params: {
  pluginId: string
  action: PreviewersChangedEvent['action']
  rootDir?: string
  previewers?: ReadonlyArray<PluginPreviewerContribution>
  isOfficialCertified?: boolean
}): PreviewersChangedEvent {
  const { pluginId, action, rootDir, previewers = [], isOfficialCertified = false } = params

  if ((action === 'enabled' || action === 'updated') && rootDir && previewers.length > 0) {
    const snapshot = previewResourceService.registerPluginStaticBundle({
      pluginId,
      rootDir,
      enabled: true
    })

    const event: PreviewersChangedEvent = {
      pluginId,
      action,
      generation: snapshot.generation,
      previewers: previewers.map(p => ({
        ...p,
        pluginId,
        isOfficialCertified,
        generation: snapshot.generation
      }))
    }
    activePluginPreviewerEvents.set(pluginId, event)
    broadcastPreviewersChanged(event)
    return event
  }

  // 停用、卸载或无有效预览器：先吊销静态快照并递增 generation，再广播清空
  const nextGen = previewResourceService.revokePluginStaticBundle(pluginId)
  activePluginPreviewerEvents.delete(pluginId)
  const event: PreviewersChangedEvent = {
    pluginId,
    action: action === 'uninstalled' ? 'uninstalled' : 'disabled',
    generation: nextGen,
    previewers: []
  }
  broadcastPreviewersChanged(event)
  return event
}

function revokeIfCurrentlyActive(pluginId: string): PreviewersChangedEvent | null {
  if (
    !activePluginPreviewerEvents.has(pluginId) &&
    !previewResourceService.getPluginStaticSnapshot(pluginId)
  ) {
    return null
  }
  return syncPluginPreviewersToRouter({ pluginId, action: 'disabled' })
}

function isContainedInRoot(realRoot: string, realTarget: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const normTarget = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget
  const rel = path.relative(normRoot, normTarget)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function validateSafeEntryHtml(rootDir: string, rawEntryHtml: string): string | null {
  if (!rawEntryHtml || rawEntryHtml.includes('\0')) return null
  // 拒绝盘符/协议冒号、查询/哈希注入与 URL 编码绕过
  if (/[:?#%]/.test(rawEntryHtml)) return null
  const entryClean = rawEntryHtml.trim().replace(/\\/g, '/').replace(/^\/+/, '')
  if (!entryClean) return null
  const segments = entryClean.split('/')
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) return null
  if (!/\.(html|htm)$/i.test(entryClean)) return null

  try {
    const realRoot = fs.realpathSync(rootDir)
    const candidate = path.resolve(rootDir, entryClean)
    const realEntry = fs.realpathSync(candidate)
    if (!isContainedInRoot(realRoot, realEntry)) return null
    const stat = fs.statSync(realEntry)
    if (!stat.isFile()) return null
  } catch {
    return null
  }
  return entryClean
}

/**
 * 从插件安装目录安全读取 manifest.json 并同步其 previewers 贡献
 * 仅在权限声明包含 'preview:sandbox-iframe' 且 entryHtml 为安全相对 HTML 文件路径时注册
 */
export function syncPluginPreviewersFromDir(params: {
  pluginId: string
  action: PreviewersChangedEvent['action']
  rootDir?: string
  isOfficialCertified?: boolean
}): PreviewersChangedEvent | null {
  const { pluginId, action, rootDir, isOfficialCertified = false } = params

  if (action === 'disabled' || action === 'uninstalled') {
    if (
      !activePluginPreviewerEvents.has(pluginId) &&
      !previewResourceService.getPluginStaticSnapshot(pluginId)
    ) {
      return null
    }
    return syncPluginPreviewersToRouter({ pluginId, action })
  }

  if (!rootDir) return revokeIfCurrentlyActive(pluginId)
  const manifestPath = path.join(rootDir, 'manifest.json')
  if (!fs.existsSync(manifestPath)) return revokeIfCurrentlyActive(pluginId)

  try {
    const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, any>
    const contributes = raw?.contributes
    const rawPreviewers = Array.isArray(contributes?.previewers) ? contributes.previewers : []
    if (rawPreviewers.length === 0) return revokeIfCurrentlyActive(pluginId)

    const permissions: string[] = Array.isArray(raw?.permissions) ? raw.permissions : []
    if (!permissions.includes('preview:sandbox-iframe')) {
      logger.warn(
        LogCategory.MAIN,
        `[PluginPreviewerBridge] 插件 "${pluginId}" 声明了 previewers 但缺少 'preview:sandbox-iframe' 权限，已跳过`
      )
      return revokeIfCurrentlyActive(pluginId)
    }

    const validated: PluginPreviewerContribution[] = []
    for (const item of rawPreviewers) {
      if (
        !item ||
        typeof item.id !== 'string' ||
        !item.id.trim() ||
        typeof item.entryHtml !== 'string' ||
        !item.entryHtml.trim() ||
        !Array.isArray(item.extensions) ||
        item.extensions.length === 0
      ) {
        continue
      }
      const entryClean = validateSafeEntryHtml(rootDir, item.entryHtml)
      if (!entryClean) {
        continue
      }
      const normalizedExtensions = item.extensions
        .filter((e: unknown): e is string => typeof e === 'string' && e.trim().length > 0)
        .map((e: string) => e.trim().toLowerCase().replace(/^\./, ''))
        .filter((e: string) => e.length > 0)
      if (normalizedExtensions.length === 0) {
        continue
      }
      validated.push({
        id: item.id.trim(),
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim(),
        extensions: normalizedExtensions,
        entryHtml: entryClean,
        declaredPriority: typeof item.declaredPriority === 'number' ? item.declaredPriority : 50,
        allowPrivateWorkspace: Boolean(item.allowPrivateWorkspace)
      })
    }

    if (validated.length === 0) return revokeIfCurrentlyActive(pluginId)
    return syncPluginPreviewersToRouter({
      pluginId,
      action,
      rootDir,
      previewers: validated,
      isOfficialCertified
    })
  } catch (err: unknown) {
    logger.warn(
      LogCategory.MAIN,
      `[PluginPreviewerBridge] 解析插件 "${pluginId}" manifest.json 失败: ${String(err)}`
    )
    return revokeIfCurrentlyActive(pluginId)
  }
}

/**
 * 启动期 / 对账后批量水合全部已激活插件的预览器贡献
 */
export function hydrateActivePluginPreviewers(
  modules: ReadonlyArray<{
    id: string
    install_state?: string | null
    install_path?: string | null
    author_code?: string | null
  }>,
  pluginsRootDir: string
): number {
  let hydratedCount = 0
  const activeIds = new Set<string>()
  for (const mod of modules) {
    if (!mod?.id) continue
    if (mod.install_state === 'active') {
      activeIds.add(mod.id)
      const rootDir = mod.install_path || path.join(pluginsRootDir, mod.id)
      const ev = syncPluginPreviewersFromDir({
        pluginId: mod.id,
        action: 'enabled',
        rootDir,
        isOfficialCertified: mod.author_code === 'official'
      })
      if (ev && ev.previewers.length > 0) {
        hydratedCount += 1
      }
    }
  }
  // 清理已不再处于 active 状态的旧快照
  for (const existingId of Array.from(activePluginPreviewerEvents.keys())) {
    if (!activeIds.has(existingId)) {
      syncPluginPreviewersToRouter({ pluginId: existingId, action: 'disabled' })
    }
  }
  return hydratedCount
}

/**
 * 获取当前全部活跃插件的预览器事件列表（供新窗口启动水合）
 */
export function getActivePluginPreviewerEvents(): PreviewersChangedEvent[] {
  return Array.from(activePluginPreviewerEvents.values())
}

/**
 * 仅用于单元测试重置内存状态
 */
export function resetActivePluginPreviewerEventsForTest(): void {
  activePluginPreviewerEvents.clear()
}
