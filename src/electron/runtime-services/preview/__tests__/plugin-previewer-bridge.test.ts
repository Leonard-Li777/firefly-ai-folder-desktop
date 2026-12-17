/**
 * 插件沙箱预览器主进程桥接 (PluginPreviewerBridge) 与 PLUGIN_STATIC_CSP 单测
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockSend = vi.fn()

vi.mock('electron-conf', () => ({
  Conf: class {
    get() {
      return undefined
    }
    set() {}
  }
}))

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    isPackaged: false
  },
  ipcMain: {
    handle: vi.fn()
  },
  protocol: {
    handle: vi.fn()
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => [
      {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: mockSend
        }
      }
    ])
  }
}))

import { PLUGIN_STATIC_CSP, PreviewResourceService } from '../preview-resource-service'
import {
  PLUGIN_PREVIEWERS_CHANGED_CHANNEL,
  getActivePluginPreviewerEvents,
  hydrateActivePluginPreviewers,
  resetActivePluginPreviewerEventsForTest,
  syncPluginPreviewersFromDir
} from '../plugin-previewer-bridge'
import {
  detectCoverImageMimeType,
  isUnsafePreviewFilePath
} from '../../../main/ipc-handlers/preview'

describe('PluginPreviewerBridge 与 PLUGIN_STATIC_CSP 契约', () => {
  let tmpDir: string

  beforeEach(() => {
    mockSend.mockClear()
    resetActivePluginPreviewerEventsForTest()
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-preview-bridge-'))
  })

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('PLUGIN_STATIC_CSP 允许宿主 iframe 嵌入（含 ff-app://renderer）与 ff-preview://session 拉流，且严禁 unsafe-eval 与公网外连', () => {
    expect(PLUGIN_STATIC_CSP).toContain("script-src ff-preview://plugin 'wasm-unsafe-eval'")
    expect(PLUGIN_STATIC_CSP).not.toContain("'unsafe-eval'")
    expect(PLUGIN_STATIC_CSP).toContain(
      'connect-src ff-preview://session ff-preview://plugin blob:'
    )
    expect(PLUGIN_STATIC_CSP).toContain(
      "frame-ancestors 'self' ff-app://renderer file: http://localhost:* http://127.0.0.1:*"
    )
    expect(PLUGIN_STATIC_CSP).not.toContain("frame-ancestors 'none'")
    expect(PLUGIN_STATIC_CSP).not.toContain('https:')
  })

  it('启用含 preview:sandbox-iframe 权限的插件时挂载静态路由并广播，停用后立即 404 并清空活跃表', async () => {
    const pluginDir = path.join(tmpDir, 'pack-pro-design')
    fs.mkdirSync(path.join(pluginDir, 'preview'), { recursive: true })
    fs.writeFileSync(path.join(pluginDir, 'preview', 'index.html'), '<h1>ok</h1>', 'utf-8')
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'pack-pro-design',
        name: 'Pro Design Asset Pack',
        version: '1.0.0',
        permissions: ['preview:sandbox-iframe'],
        contributes: {
          previewers: [
            {
              id: 'pro-design-viewer',
              name: 'Pro Design Asset Viewer',
              extensions: ['.sketch', 'exr'],
              entryHtml: 'preview/index.html',
              declaredPriority: 60,
              allowPrivateWorkspace: true
            }
          ]
        }
      }),
      'utf-8'
    )

    const enabled = syncPluginPreviewersFromDir({
      pluginId: 'pack-pro-design',
      action: 'enabled',
      rootDir: pluginDir,
      isOfficialCertified: true
    })

    expect(enabled).not.toBeNull()
    expect(enabled!.action).toBe('enabled')
    expect(enabled!.previewers).toHaveLength(1)
    expect(enabled!.previewers[0].extensions).toEqual(['sketch', 'exr'])
    expect(getActivePluginPreviewerEvents()).toHaveLength(1)
    expect(mockSend).toHaveBeenCalledWith(PLUGIN_PREVIEWERS_CHANGED_CHANNEL, enabled)

    // 静态路由立即可访问，且兼容 sandbox="allow-scripts" 不透明 Origin ("null") CORS
    const svc = PreviewResourceService.getInstance()
    const okRes = await svc.handleRequest(
      new Request(
        `ff-preview://plugin/pack-pro-design/preview/index.html?gen=${enabled!.generation}`,
        {
          headers: { origin: 'null' }
        }
      )
    )
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('Access-Control-Allow-Origin')).toBe('*')

    // 停用后静态路由立即 404，并广播清空
    const disabled = syncPluginPreviewersFromDir({
      pluginId: 'pack-pro-design',
      action: 'disabled'
    })
    expect(disabled).not.toBeNull()
    expect(disabled!.action).toBe('disabled')
    expect(disabled!.previewers).toHaveLength(0)
    expect(getActivePluginPreviewerEvents()).toHaveLength(0)

    const revokedRes = await svc.handleRequest(
      new Request(
        `ff-preview://plugin/pack-pro-design/preview/index.html?gen=${enabled!.generation}`
      )
    )
    expect(revokedRes.status).toBe(404)
  })

  it('缺少 preview:sandbox-iframe 权限或 entryHtml 含路径穿越时拒绝注册', () => {
    const noPermDir = path.join(tmpDir, 'no-perm')
    fs.mkdirSync(noPermDir, { recursive: true })
    fs.writeFileSync(
      path.join(noPermDir, 'manifest.json'),
      JSON.stringify({
        id: 'no-perm',
        permissions: ['vfs:read-user-selected'],
        contributes: {
          previewers: [{ id: 'v', extensions: ['sketch'], entryHtml: 'preview/index.html' }]
        }
      }),
      'utf-8'
    )
    expect(
      syncPluginPreviewersFromDir({ pluginId: 'no-perm', action: 'enabled', rootDir: noPermDir })
    ).toBeNull()

    const traversalDir = path.join(tmpDir, 'traversal')
    fs.mkdirSync(traversalDir, { recursive: true })
    fs.writeFileSync(
      path.join(traversalDir, 'manifest.json'),
      JSON.stringify({
        id: 'traversal',
        permissions: ['preview:sandbox-iframe'],
        contributes: {
          previewers: [{ id: 'v', extensions: ['sketch'], entryHtml: '../secret.html' }]
        }
      }),
      'utf-8'
    )
    expect(
      syncPluginPreviewersFromDir({
        pluginId: 'traversal',
        action: 'enabled',
        rootDir: traversalDir
      })
    ).toBeNull()

    // 拒绝盘符、查询/哈希注入、URL 编码、非 HTML 后缀与空扩展名列表
    const badEntriesDir = path.join(tmpDir, 'bad-entries')
    fs.mkdirSync(path.join(badEntriesDir, 'preview'), { recursive: true })
    fs.writeFileSync(path.join(badEntriesDir, 'preview', 'index.html'), '<h1>x</h1>', 'utf-8')
    fs.writeFileSync(path.join(badEntriesDir, 'preview', 'script.js'), 'console.log(1)', 'utf-8')
    fs.writeFileSync(
      path.join(badEntriesDir, 'manifest.json'),
      JSON.stringify({
        id: 'bad-entries',
        permissions: ['preview:sandbox-iframe'],
        contributes: {
          previewers: [
            { id: 'v1', extensions: ['sketch'], entryHtml: 'C:/Windows/evil.html' },
            { id: 'v2', extensions: ['sketch'], entryHtml: 'preview/index.html?gen=999' },
            { id: 'v3', extensions: ['sketch'], entryHtml: 'preview/index.html#frag' },
            { id: 'v4', extensions: ['sketch'], entryHtml: '%2e%2e/index.html' },
            { id: 'v5', extensions: ['sketch'], entryHtml: 'preview/script.js' },
            { id: 'v6', extensions: ['   ', '.'], entryHtml: 'preview/index.html' }
          ]
        }
      }),
      'utf-8'
    )
    expect(
      syncPluginPreviewersFromDir({
        pluginId: 'bad-entries',
        action: 'enabled',
        rootDir: badEntriesDir
      })
    ).toBeNull()
  })

  it('插件更新丧失权限时自动吊销旧静态映射，且启动水合 hydrateActivePluginPreviewers 同步活跃列表', async () => {
    const pluginDir = path.join(tmpDir, 'pack-upgrade')
    fs.mkdirSync(path.join(pluginDir, 'preview'), { recursive: true })
    fs.writeFileSync(path.join(pluginDir, 'preview', 'index.html'), '<h1>v1</h1>', 'utf-8')
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'pack-upgrade',
        permissions: ['preview:sandbox-iframe'],
        contributes: {
          previewers: [{ id: 'viewer', extensions: ['exr'], entryHtml: 'preview/index.html' }]
        }
      }),
      'utf-8'
    )

    const hydrated = hydrateActivePluginPreviewers(
      [
        {
          id: 'pack-upgrade',
          install_state: 'active',
          install_path: pluginDir,
          author_code: 'official'
        }
      ],
      tmpDir
    )
    expect(hydrated).toBe(1)
    expect(getActivePluginPreviewerEvents()).toHaveLength(1)

    // 模拟更新后移除 preview:sandbox-iframe 权限，必须主动吊销旧映射
    fs.writeFileSync(
      path.join(pluginDir, 'manifest.json'),
      JSON.stringify({
        id: 'pack-upgrade',
        permissions: [],
        contributes: {
          previewers: [{ id: 'viewer', extensions: ['exr'], entryHtml: 'preview/index.html' }]
        }
      }),
      'utf-8'
    )
    const afterUpdate = syncPluginPreviewersFromDir({
      pluginId: 'pack-upgrade',
      action: 'updated',
      rootDir: pluginDir
    })
    expect(afterUpdate?.action).toBe('disabled')
    expect(getActivePluginPreviewerEvents()).toHaveLength(0)
  })

  it('preview:get-design-cover 路径安全校验与图片魔数 MIME 探测正确拦截异常输入', () => {
    expect(isUnsafePreviewFilePath('')).toBe(true)
    expect(isUnsafePreviewFilePath('relative/file.sketch')).toBe(true)
    expect(isUnsafePreviewFilePath('\\\\server\\share\\file.sketch')).toBe(true)
    expect(isUnsafePreviewFilePath('\\\\?\\C:\\file.sketch')).toBe(true)
    expect(isUnsafePreviewFilePath('C:\\assets\\..\\secret.sketch')).toBe(true)
    expect(isUnsafePreviewFilePath('C:\\assets\\hero.sketch\0.png')).toBe(true)
    expect(isUnsafePreviewFilePath(path.join(tmpDir, 'ok.sketch'))).toBe(false)

    const webpBuf = Buffer.from('524946460000000057454250', 'hex')
    const pngBuf = Buffer.from('89504e470d0a1a0a', 'hex')
    const jpgBuf = Buffer.from('ffd8ffe0', 'hex')
    expect(detectCoverImageMimeType(webpBuf)).toBe('image/webp')
    expect(detectCoverImageMimeType(pngBuf)).toBe('image/png')
    expect(detectCoverImageMimeType(jpgBuf)).toBe('image/jpeg')
  })
})
