/**
 * 主进程版本身份引导与 DI 注册（Edition Bootstrap）
 *
 * // @pitfall: 必须作为 index.ts 首条静态 import 执行；打包态身份缺失/冲突须在访问 userData 前 fail-fast 退出，禁止静默降级
 *
 * 职责（严格在 worktree-bootstrap / app.getPath('userData') / 自动更新与任何 pro/packages/* 业务模块求值前执行）：
 * 1. 打包态（app.isPackaged === true）校验编译期 `__FIREFLY_EDITION__` 与 `package.json.fireflyEdition` 一致性：
 *    - 两者冲突、或编译期缺失且回退字段缺失/非法 → 立即 fail-fast 退出（桌面态 dialog.showErrorBox + app.exit(1)；
 *      CI / --no-dialog 无头环境 stderr + app.exit(1) 防止流水线挂起），绝不静默降级污染 userDataDir 或更新通道；
 * 2. 同步 `globalThis.__FIREFLY_EDITION__`；
 * 3. 向 `@firefly/shared` 注册 `registerEditionPolicyProvider(() => getEditionPolicy())`。
 */

import * as fs from 'node:fs'
import * as path from 'node:path'
import { app, dialog } from 'electron'
import { registerEditionPolicyProvider } from '@firefly/shared'
import {
  getEditionPolicy,
  parseFireflyEdition,
  readCompileTimeEdition,
  readRawCompileTimeEdition,
  resolveEditionFromRuntime,
  type FireflyEdition
} from '../../shared/edition'

export interface EditionIdentityVerificationInput {
  isPackaged: boolean
  compileTimeEdition: FireflyEdition | null
  /** 可选原始编译期 `__FIREFLY_EDITION__` 值，用于识别「已定义但非法」的注入并触发 fail-fast */
  rawCompileTimeEdition?: unknown
  packageJsonEdition: unknown
  isHeadless: boolean
  onErrorDialog: (title: string, content: string) => void
  onStderr: (message: string) => void
  onExit: (code: number) => void
}

export interface EditionIdentityVerificationResult {
  ok: boolean
  edition?: FireflyEdition
  reason?: string
}

function isHeadlessRuntime(
  argv: readonly string[],
  env: Record<string, string | undefined>
): boolean {
  if (Boolean(env.CI) && env.CI !== '0' && env.CI !== 'false') {
    return true
  }
  return argv.includes('--no-dialog') || argv.includes('--headless')
}

function readPackageJsonFireflyEdition(): unknown {
  try {
    const appPath = typeof app?.getAppPath === 'function' ? app.getAppPath() : process.cwd()
    const pkgPath = path.join(appPath, 'package.json')
    if (!fs.existsSync(pkgPath)) return undefined
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { fireflyEdition?: unknown }
    return parsed?.fireflyEdition
  } catch {
    return undefined
  }
}

/**
 * 纯函数化的打包态版本身份守卫（可供单测直接验证桌面态弹窗退出与 CI/headless 无头退出分支）。
 */
export function verifyPackagedEditionIdentity(
  input: EditionIdentityVerificationInput
): EditionIdentityVerificationResult {
  if (!input.isPackaged) {
    return {
      ok: true,
      edition:
        input.compileTimeEdition ?? parseFireflyEdition(input.packageJsonEdition) ?? undefined
    }
  }

  const parsedCompile = input.compileTimeEdition ?? parseFireflyEdition(input.rawCompileTimeEdition)
  const rawCompilePresent =
    input.rawCompileTimeEdition !== undefined &&
    input.rawCompileTimeEdition !== null &&
    String(input.rawCompileTimeEdition).trim() !== ''

  const parsedPkg = parseFireflyEdition(input.packageJsonEdition)
  const rawPkgPresent =
    input.packageJsonEdition !== undefined &&
    input.packageJsonEdition !== null &&
    String(input.packageJsonEdition).trim() !== ''

  let fatalReason: string | null = null

  if (rawCompilePresent && !parsedCompile) {
    fatalReason = `Invalid compile-time __FIREFLY_EDITION__ value: "${String(input.rawCompileTimeEdition)}". Expected "full" or "search_free".`
  } else if (rawPkgPresent && !parsedPkg) {
    fatalReason = `Invalid package.json fireflyEdition value: "${String(input.packageJsonEdition)}". Expected "full" or "search_free".`
  } else if (parsedCompile && parsedPkg && parsedCompile !== parsedPkg) {
    fatalReason = `Edition identity conflict: compile-time __FIREFLY_EDITION__="${parsedCompile}" disagrees with package.json fireflyEdition="${parsedPkg}".`
  } else if (!parsedCompile && !parsedPkg) {
    fatalReason =
      'Missing packaged edition identity: both compile-time __FIREFLY_EDITION__ and package.json fireflyEdition are absent or invalid.'
  }

  if (fatalReason) {
    const title = 'Firefly Edition Identity Verification Failed'
    const message =
      `[EditionBootstrap] ${fatalReason}\n` +
      'Startup aborted before accessing userData to protect existing user data and update channels.'
    if (input.isHeadless) {
      input.onStderr(`${message}\n`)
    } else {
      try {
        input.onErrorDialog(title, message)
      } catch {
        input.onStderr(`${message}\n`)
      }
    }
    input.onExit(1)
    return { ok: false, reason: fatalReason }
  }

  const verified = (parsedCompile ?? parsedPkg) as FireflyEdition
  return { ok: true, edition: verified }
}

export function bootstrapMainEdition(): FireflyEdition {
  const isPackaged = Boolean(app && typeof app.isPackaged === 'boolean' && app.isPackaged)
  const rawCompileTimeEdition = readRawCompileTimeEdition()
  const compileTimeEdition = readCompileTimeEdition()
  const packageJsonEdition = isPackaged ? readPackageJsonFireflyEdition() : undefined

  const verification = verifyPackagedEditionIdentity({
    isPackaged,
    compileTimeEdition,
    rawCompileTimeEdition,
    packageJsonEdition,
    isHeadless: isHeadlessRuntime(process.argv, process.env),
    onErrorDialog: (title, content) => {
      if (dialog && typeof dialog.showErrorBox === 'function') {
        dialog.showErrorBox(title, content)
      }
    },
    onStderr: msg => {
      process.stderr.write(msg)
    },
    onExit: code => {
      if (app && typeof app.exit === 'function') {
        app.exit(code)
      } else {
        process.exit(code)
      }
    }
  })

  const resolvedEdition = verification.edition ?? resolveEditionFromRuntime()
  ;(globalThis as Record<string, unknown>).__FIREFLY_EDITION__ = resolvedEdition
  registerEditionPolicyProvider(() => getEditionPolicy())
  return resolvedEdition
}

// 模块求值阶段立即执行（必须早于 worktree-bootstrap / userData 与任何 pro/packages/* 业务模块）
export const bootstrappedEdition: FireflyEdition = bootstrapMainEdition()
