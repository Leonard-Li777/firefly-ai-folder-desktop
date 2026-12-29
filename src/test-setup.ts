/// <reference path="./global.d.ts" />
/**
 * 测试环境设置文件
 * 仅注入全局变量与 @testing-library 扩展；不在此处定义任何 vi.mock 调用。
 *
 * ⚠️ 重要原则：
 * 1. 大多数测试用例应当走真实模块，避免在全局 setup 中 mock 第三方库。
 * 2. 如果某个测试需要 mock electron / electron-conf / @app/languages /
 *    @voerkai18n/runtime / @firefly/core-engine 等模块，请：
 *    - 优先使用 `tests/unit/mocks/` 下导出的共享 mock 工厂；
 *    - 在测试文件顶层用 `vi.mock(...)` 调用，以便 vitest 提升（hoist）到所有 import 之前。
 * 3. 共享 mock 详见 `tests/unit/mocks/index.ts`：
 *    - `electron-mock.ts`          → electron / electron-conf
 *    - `language-mock.ts`          → @app/languages / @voerkai18n/runtime / core-engine languages
 *    - `electron-api-mock.ts`      → 渲染进程 window.electronAPI 桥接
 *    - `better-sqlite3-mock.ts`    → better-sqlite3
 *    - `node-mocks.ts`             → fs / fs/promises / child_process / net / os
 *    - `core-engine-mocks.ts`      → pdfjs-dist / exifr / music-metadata / ffmpeg-static / textract
 *    - `supabase-mock.ts`          → @firefly/server
 *    - `platform-adapter-mock.ts`  → platformAdapter spy 工具
 */

import '@testing-library/jest-dom'
import { vi } from 'vitest'
import { registerEditionPolicyProvider } from '@firefly/shared'
import { getEditionPolicy } from './shared/edition'

// 统一在 Desktop 测试运行时注册版本策略 DI Provider，避免业务包在单测中触发未注册抛错
registerEditionPolicyProvider(() => getEditionPolicy())

// 强制 monorepo 根 node_modules 中的测试库（如 @testing-library/react）与 apps/desktop 共享同一份 react / react-dom 实例，
// 防止 node-linker=hoisted 下同时存在根与子包双份物理副本导致 Invalid hook call。
if (typeof process !== 'undefined') {
  try {
    const Module = require('module')
    const path = require('path')
    const desktopPkgPath = path.resolve(__dirname, '../package.json')
    const desktopRequire = Module.createRequire(desktopPkgPath)
    const origResolveFilename = Module._resolveFilename
    if (
      typeof origResolveFilename === 'function' &&
      !(origResolveFilename as any).__fireflyReactDeduped
    ) {
      const patched = function (
        this: any,
        request: string,
        parent: any,
        isMain: boolean,
        options: any
      ) {
        if (
          request === 'react' ||
          request.startsWith('react/') ||
          request === 'react-dom' ||
          request.startsWith('react-dom/')
        ) {
          try {
            return desktopRequire.resolve(request)
          } catch {
            // fallback to original resolution
          }
        }
        return origResolveFilename.call(this, request, parent, isMain, options)
      }
      ;(patched as any).__fireflyReactDeduped = true
      Module._resolveFilename = patched
    }
  } catch {}
}

// 全局变量设置
;(globalThis as unknown as { vi: typeof vi }).vi = vi
;(globalThis as any).__APP_VERSION__ = '2.2.0'
;(globalThis as any).__BUILD_REGION__ = 'CN'
;(globalThis as any).__APP_REGION__ = 'CN'
;(globalThis as any).__AI_ENGINE__ = 'llama.cpp'
;(globalThis as any).__IS_DEV__ = true
;(globalThis as any).__IS_PROD__ = false

// 捕获 EPIPE (broken pipe) 错误，防止测试中断或终端关闭时触发 Electron 弹窗崩溃
if (typeof process !== 'undefined') {
  try {
    const net = require('net')
    if (net?.Socket?.prototype?.write) {
      const origWrite = net.Socket.prototype.write
      net.Socket.prototype.write = function (this: any, ...args: any[]) {
        try {
          return origWrite.apply(this, args)
        } catch (err: any) {
          if (
            err &&
            (err.code === 'EPIPE' ||
              err.code === 'ERR_STREAM_DESTROYED' ||
              String(err.message || '').includes('EPIPE') ||
              String(err.message || '').includes('broken pipe'))
          ) {
            const cb = args.find((a: any) => typeof a === 'function')
            if (cb) cb()
            return true
          }
          throw err
        }
      }
    }
  } catch {}

  process.stdout?.on?.('error', (err: any) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
      process.exit(0)
    }
  })
  process.stderr?.on?.('error', (err: any) => {
    if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
      process.exit(0)
    }
  })
  process.on?.('uncaughtException', (err: any) => {
    if (
      err?.code === 'EPIPE' ||
      err?.code === 'ERR_STREAM_DESTROYED' ||
      String(err?.message || '').includes('EPIPE') ||
      String(err?.message || '').includes('broken pipe')
    ) {
      process.exit(0)
    }
  })
}
