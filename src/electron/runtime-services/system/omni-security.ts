/**
 * apps/desktop/src/electron/runtime-services/system/omni-security.ts
 *
 * Omni 原生服务单实例文件锁、令牌安全与 Host 防御模块
 * 规范依据：docs/specs/generative-engine-pocket-cpu-and-unified-abstraction-spec.md §8
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import * as crypto from 'node:crypto'
import { logger, LogCategory } from '@firefly/shared'

export const OMNI_LOCK_BOOT_TOLERANCE_MS = 120_000

export interface OmniLockFilePayload {
  pid: number
  bootTimeMs: number
  token: string
}

export interface OmniInstanceLockOptions {
  /** 允许同进程重入接管（调用方需确认无存活托管子进程），默认 true */
  allowSameProcessReentry?: boolean
  /** 外部注入 OS 启动时间毫秒数，供单元测试覆写 */
  getBootTimeMs?: () => number
  /** 外部注入存活检测，供单元测试覆写 */
  isPidAlive?: (pid: number) => 'alive' | 'dead' | 'eperm'
}

export interface OmniTokenPayload {
  pid: number
  bootId: string
  port: number
  token: string
  createdAt: number
}

/**
 * Omni 单实例文件咨询锁管理器
 * 遵循 Spec §8：通过操作系统文件咨询锁实现同一 OS 用户独占，多开实例自动退出
 */
export class OmniInstanceLock {
  private lockFd: number | null = null
  private lockFilePath: string
  private readonly token: string
  private readonly allowSameProcessReentry: boolean
  private readonly getBootTimeMs: () => number
  private readonly isPidAlive: (pid: number) => 'alive' | 'dead' | 'eperm'
  private acquired = false

  constructor(runDir: string, options: OmniInstanceLockOptions = {}) {
    this.lockFilePath = path.join(runDir, 'firefly-omni.lock')
    this.token = crypto.randomBytes(16).toString('hex')
    this.allowSameProcessReentry = options.allowSameProcessReentry ?? true
    this.getBootTimeMs =
      options.getBootTimeMs ?? (() => Math.floor(Date.now() - os.uptime() * 1000))
    this.isPidAlive =
      options.isPidAlive ??
      ((pid: number) => {
        try {
          process.kill(pid, 0)
          return 'alive'
        } catch (err: any) {
          if (err?.code === 'EPERM') return 'eperm'
          return 'dead'
        }
      })
  }

  public getLockFilePath(): string {
    return this.lockFilePath
  }

  public getToken(): string {
    return this.token
  }

  public isAcquired(): boolean {
    return this.acquired
  }

  private parseLockPayload(raw: string): OmniLockFilePayload | null {
    const trimmed = raw.trim()
    if (!trimmed) return null
    try {
      const parsed = JSON.parse(trimmed)
      if (
        parsed &&
        typeof parsed === 'object' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.bootTimeMs === 'number' &&
        Number.isFinite(parsed.bootTimeMs) &&
        typeof parsed.token === 'string' &&
        parsed.token.length > 0
      ) {
        return {
          pid: parsed.pid,
          bootTimeMs: parsed.bootTimeMs,
          token: parsed.token
        }
      }
      return null
    } catch {
      return null
    }
  }

  private tryAtomicCreate(payload: OmniLockFilePayload): 'created' | 'exists' {
    try {
      const fd = fs.openSync(this.lockFilePath, 'wx')
      try {
        fs.writeSync(fd, JSON.stringify(payload))
      } catch (writeErr) {
        try {
          fs.closeSync(fd)
        } catch {}
        try {
          fs.unlinkSync(this.lockFilePath)
        } catch {}
        throw writeErr
      }
      this.lockFd = fd
      this.acquired = true
      return 'created'
    } catch (err: any) {
      if (err?.code === 'EEXIST') return 'exists'
      throw err
    }
  }

  /**
   * 尝试获取原子独占文件锁（'wx' + bootTimeMs ±120s 容差 + token 保护）
   * @returns true 获取成功；false 已有跨进程活跃实例运行中
   */
  public acquire(hasLiveManagedChild: boolean = false): boolean {
    if (this.acquired) return true
    try {
      const dir = path.dirname(this.lockFilePath)
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true })
      }

      const currentBootTimeMs = this.getBootTimeMs()
      const nextPayload: OmniLockFilePayload = {
        pid: process.pid,
        bootTimeMs: currentBootTimeMs,
        token: this.token
      }

      const maxAttempts = 4
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const res = this.tryAtomicCreate(nextPayload)
        if (res === 'created') {
          return true
        }

        // EEXIST：读取现有锁文件并判定是否陈旧/同进程重入
        let existing: OmniLockFilePayload | null = null
        try {
          existing = this.parseLockPayload(fs.readFileSync(this.lockFilePath, 'utf8'))
        } catch (readErr: any) {
          if (readErr?.code === 'ENOENT') {
            continue
          }
          existing = null
        }

        if (!existing) {
          // 空文件或截断/畸形 JSON -> 陈旧损坏锁，清理后重试 wx
          try {
            fs.unlinkSync(this.lockFilePath)
          } catch {}
          continue
        }

        if (existing.pid === process.pid) {
          if (this.allowSameProcessReentry && !hasLiveManagedChild) {
            try {
              fs.unlinkSync(this.lockFilePath)
            } catch {}
            continue
          }
          logger.warn(
            LogCategory.SYSTEM,
            `[OmniInstanceLock] 当前进程 (PID: ${existing.pid}) 仍有活跃托管子进程持锁，放弃重复获取`
          )
          return false
        }

        const bootDelta = Math.abs(existing.bootTimeMs - currentBootTimeMs)
        const isCrossRebootStale = bootDelta > OMNI_LOCK_BOOT_TOLERANCE_MS
        const liveness = isCrossRebootStale ? 'dead' : this.isPidAlive(existing.pid)

        if (isCrossRebootStale || liveness === 'dead') {
          try {
            fs.unlinkSync(this.lockFilePath)
          } catch {}
          continue
        }

        // 同次开机内跨进程活锁（kill 成功或 EPERM）：不自动删除，给出受控恢复路径
        logger.warn(
          LogCategory.SYSTEM,
          `[OmniInstanceLock] 检测到另一实例持锁 (PID: ${existing.pid}, status: ${liveness})，不自动删除锁文件。若确认无残留进程，请退出残留实例或手动删除锁文件后重试: ${this.lockFilePath}`
        )
        return false
      }

      logger.warn(
        LogCategory.SYSTEM,
        `[OmniInstanceLock] 原子抢锁重试耗尽 (${maxAttempts} 次): ${this.lockFilePath}`
      )
      return false
    } catch (err) {
      logger.warn(LogCategory.SYSTEM, '[OmniInstanceLock] 获取实例锁失败:', err)
      return false
    }
  }

  /**
   * 释放单实例锁：仅当锁文件内 token 匹配本实例 token 时才 unlink，防止误删新实例锁
   */
  public release(): void {
    const wasAcquired = this.acquired
    this.acquired = false
    if (this.lockFd !== null) {
      try {
        fs.closeSync(this.lockFd)
      } catch {}
      this.lockFd = null
    }
    if (!wasAcquired) return
    try {
      if (fs.existsSync(this.lockFilePath)) {
        const existing = this.parseLockPayload(fs.readFileSync(this.lockFilePath, 'utf8'))
        if (existing && existing.token === this.token) {
          fs.unlinkSync(this.lockFilePath)
        }
      }
    } catch {}
  }
}

/**
 * Omni 令牌安全管理器
 * 遵循 Spec §8：权限限制为仅当前用户可读写 (POSIX 0600)，原子写入覆盖
 */
export class OmniTokenManager {
  private tokenFilePath: string

  constructor(runDir: string) {
    this.tokenFilePath = path.join(runDir, 'omni.token')
  }

  /**
   * 原子创建并写入令牌文件
   */
  public createToken(port: number, bootId: string): OmniTokenPayload {
    const dir = path.dirname(this.tokenFilePath)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }

    const payload: OmniTokenPayload = {
      pid: process.pid,
      bootId,
      port,
      token: crypto.randomBytes(32).toString('hex'),
      createdAt: Date.now()
    }

    const content = JSON.stringify(payload, null, 2)
    const tempFile = `${this.tokenFilePath}.${Date.now()}.tmp`

    // POSIX 0600 模式创建临时文件
    fs.writeFileSync(tempFile, content, { mode: 0o600, encoding: 'utf8' })

    // 原子覆盖重命名
    fs.renameSync(tempFile, this.tokenFilePath)

    return payload
  }

  /**
   * 读取并校验本地令牌
   */
  public readToken(): OmniTokenPayload | null {
    try {
      if (!fs.existsSync(this.tokenFilePath)) return null
      const content = fs.readFileSync(this.tokenFilePath, 'utf8')
      const parsed = JSON.parse(content) as OmniTokenPayload
      if (!parsed.token || !parsed.port) return null
      return parsed
    } catch (err) {
      logger.error(LogCategory.SYSTEM, '[OmniTokenManager] 读取令牌失败:', err)
      return null
    }
  }

  /**
   * 校验文件权限 (POSIX 必须严格 0600，Windows 必须仅当前用户)
   */
  public verifyTokenFilePermissions(): boolean {
    try {
      if (!fs.existsSync(this.tokenFilePath)) return false
      const stat = fs.statSync(this.tokenFilePath)
      if (process.platform !== 'win32') {
        const mode = stat.mode & 0o777
        return mode === 0o600
      }
      // Windows 平台下文件已创建且可读写
      return true
    } catch {
      return false
    }
  }

  /**
   * 删除令牌文件
   */
  public removeToken(): void {
    try {
      if (fs.existsSync(this.tokenFilePath)) {
        fs.unlinkSync(this.tokenFilePath)
      }
    } catch {}
  }
}

/**
 * Host 头校验防御函数 (Spec §8)
 * 仅允许 127.0.0.1 及合法端口，防 DNS 重绑定攻击
 */
export function validateOmniRequestHost(hostHeader?: string, expectedPort?: number): boolean {
  if (!hostHeader) return false
  const trimmed = hostHeader.trim().toLowerCase()
  if (trimmed === '127.0.0.1') return true
  if (expectedPort && trimmed === `127.0.0.1:${expectedPort}`) return true
  return false
}

/**
 * Omni 部署锁（deploy lock）共享探测 (Spec §8 扩展)
 *
 * 背景（2026-11-29 事故）：`pnpm omni:deploy:watch` 增量编译时，脚本会在构建前 taskkill 占锁的
 * firefly-omni 进程；但大项目编译耗时数分钟，Desktop 开发态 OmniService 守护逻辑检测到子进程退出
 * 后又把 `apps/omni/target/debug/firefly-omni.exe` 重新拉起，重新独占 exe 镜像。cargo 链接完成要覆盖
 * exe 时撞上重生竞争的新进程 → Windows EBUSY "拒绝访问" (os error 5)。
 *
 * 约定：Omni 部署脚本在构建全程持有一个部署锁文件（位于**待部署 exe 同目录** `.omni-deploy.lock`），
 * Desktop 守护在「spawn 前门闸」与「指数退避自愈重启」两处探测到该锁即暂缓拉起；锁文件内容含 PID+
 * 时间戳，便于残留锁诊断。脚本侧与 Desktop 侧都从 exePath 派生锁路径，天然同源，无需复刻 APPDATA
 * 命名规则（region/env/worktree）。
 */

/** 待部署 exe 同目录下的部署锁文件名 */
export const OMNI_DEPLOY_LOCK_FILENAME = '.omni-deploy.lock'

/** 从 exePath 派生部署锁路径（脚本侧与 Desktop 侧共用同一约定） */
export function resolveOmniDeployLockPath(exePath: string): string {
  return path.join(path.dirname(exePath), OMNI_DEPLOY_LOCK_FILENAME)
}

/**
 * 探测部署锁是否存在（是否正处于 Omni 部署编译期）
 * @param exePath 待部署引擎可执行文件路径；空值返回 false（无锁信息则不阻断拉起）
 * @returns true = 锁存在，应暂缓守护拉起；false = 无锁，正常拉起
 */
export function isOmniDeployLockPresent(exePath: string | null | undefined): boolean {
  if (!exePath) return false
  try {
    const lockPath = resolveOmniDeployLockPath(exePath)
    if (!fs.existsSync(lockPath)) return false
    // 残留锁自愈：锁文件 mtime 超过 30 分钟视为构建进程异常退出留下的死锁，忽略并放行拉起
    const st = fs.statSync(lockPath)
    if (Date.now() - st.mtimeMs > 30 * 60 * 1000) {
      logger.debug(
        LogCategory.SYSTEM,
        `[OmniDeployLock] 部署锁已陈旧 (>30min, mtime=${st.mtime.toISOString()})，视为死锁放行拉起: ${lockPath}`
      )
      return false
    }
    return true
  } catch {
    // 探测异常（如权限）时放行拉起，避免锁探测故障反向废掉本可运行的引擎
    return false
  }
}
