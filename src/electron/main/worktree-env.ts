import * as fs from 'node:fs'
import * as path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { app } from 'electron'
import type { LanguageCode } from '@firefly/types'
import { getEditionPolicy } from '../../shared/edition'

export type AppRegion = 'cn' | 'intl'
export type RegionSource =
  | 'app_env_file'
  | 'user_preference'
  | 'env_override'
  | 'unconfirmed'
  | 'search_free_default'
export type RegionConfirmedBy = 'login' | 'offline_license'
export type DeferredStartupPhase = 'idle' | 'running' | 'ready' | 'degraded'
export type PeerDataStatus = 'present' | 'absent' | 'unknown'

export const ERR_REGION_UNRESOLVED = 'ERR_REGION_UNRESOLVED'

export interface PersistedRegionPreference {
  version: 1
  region: AppRegion
  confirmedAt: string
  confirmedBy: RegionConfirmedBy
  accountLinked?: boolean
  /** 仅在 app_env_file 与 RegionProbe 冲突态下由用户主动切区确认时写入 true */
  overrideAppEnv?: boolean
}

export interface RegionProbeSnapshot {
  online: boolean
  cnReachable: boolean
  intlReachable: boolean
  timezoneRegion: AppRegion
  suggestedRegion: AppRegion
  rawTimeZone: string
  probedAt: number
  timeoutOccurred?: boolean
  cnTimedOut?: boolean
  intlTimedOut?: boolean
}

export interface AppRegionState {
  activeRegion: AppRegion
  pendingAuthRegion: AppRegion | null
  confirmed: boolean
  source: RegionSource
  confirmedBy: RegionConfirmedBy | null
  accountLinked: boolean
  canSwitchInAuth: boolean
  mountedDbRegion: AppRegion | null
  startupPhase: DeferredStartupPhase
  peerDataStatus: PeerDataStatus
  /** 与主进程建库门控完全同源的唯一激活事实（Spec v1.8 §3.2.2） */
  activationEstablished: boolean
  /** 本地离线授权证据（仅用于建库兜底与过期态识别，不构成授权放行） */
  offlineLicenseEvidence: boolean
  /** 本机是否曾完成过在线登录（退出登录后不重置） */
  hasEverLoggedIn: boolean
  /** 本次启动或首次激活的完整服务链是否处于降级态（activationEstablished && startupPhase === 'degraded'） */
  startupDegraded: boolean
  /** 当前 app_env_file 是否与最新在线 RegionProbe（时区 + 对侧连通性）存在明显冲突 */
  hasAppEnvProbeConflict: boolean
  /** 最近一次探针或时区推导的建议区域（同步透传至渲染层，消除 app_env_file 冲突态 suggestedRegion 断链） */
  suggestedRegion: AppRegion | null
}

export interface AuthAttemptSnapshot {
  attemptId: number
  targetRegion: AppRegion
  startedWhileSwitchAllowed: boolean
  pendingDeviceToken: string | null
}

export interface WorktreeEnvInfo {
  worktreeName: string
  region: AppRegion
  isProd: boolean
  appEnv: string
  appName: string
  userDataDir: string
  peerRegion?: AppRegion
}

interface RegionTestHooks {
  getTimeZone?: () => string
  getLocale?: () => string
  getResourcesDir?: () => string
  rename?: typeof fs.promises.rename
  retryDelayMs?: number
}

const MAINLAND_CHINA_TIMEZONES = new Set([
  'Asia/Shanghai',
  'Asia/Chongqing',
  'Asia/Harbin',
  'Asia/Urumqi',
  'Asia/Kashgar'
])

let cachedInfo: WorktreeEnvInfo | null = null
let regionConfirmed = false
let confirmedRegion: AppRegion | null = null
let regionSource: RegionSource = 'unconfirmed'
let regionConfirmedBy: RegionConfirmedBy | null = null
let regionAccountLinked = false
let regionSuggested: AppRegion | null = null
let pendingAuthRegion: AppRegion | null = null
let mountedDbRegion: AppRegion | null = null
let deferredStartupPhase: DeferredStartupPhase = 'idle'
let peerDataStatus: PeerDataStatus = 'unknown'
let regionSwitchQuitting = false
let regionConfirmInProgress = false
let currentAttemptId = 0
let authAbortController = new AbortController()
let currentAuthAttempt: AuthAttemptSnapshot | null = null
let regionPreferenceWriteLock: Promise<void> = Promise.resolve()
const regionPreferenceWriteLockContext = new AsyncLocalStorage<boolean>()
let tmpFileSeq = 0
let nextProbeSeq = 0
let lastAcceptedProbeSeq = 0
let latestRegionProbeResult: RegionProbeSnapshot | null = null
let appEnvProbeConflictLatched = false
let activationEstablishedReader: (() => boolean) | null = null
let testHooks: RegionTestHooks = {}

/**
 * 推导当前运行环境所属的 Worktree 名称
 */
/**
 * 推导当前运行环境所属的 Worktree 名称
 */
export function detectWorktreeName(): string {
  if (process.env.WORKTREE_NAME && process.env.WORKTREE_NAME.trim()) {
    return sanitizeName(process.env.WORKTREE_NAME.trim())
  }

  // 1. 优先从命令行启动参数（如外部唤起的 firefly:// 或 firefly-alight:// 协议链接）中提取目标 worktree
  try {
    const deepLinkArg = process.argv.find(
      arg => arg.startsWith('firefly://') || arg.startsWith('firefly-alight://')
    )
    if (deepLinkArg) {
      const parsed = new URL(deepLinkArg)
      const qWorktree = parsed.searchParams.get('worktree')
      if (qWorktree && qWorktree.trim()) {
        const sanitized = sanitizeName(qWorktree.trim())
        console.log(`🔗 [Worktree] 从深链接参数中解析到目标 Worktree: ${sanitized}`)
        return sanitized
      }
    }
  } catch {}

  try {
    let currentDir = process.cwd()
    for (let i = 0; i < 4; i++) {
      const gitPath = path.join(currentDir, '.git')
      if (fs.existsSync(gitPath)) {
        const stat = fs.statSync(gitPath)
        if (stat.isFile()) {
          const content = fs.readFileSync(gitPath, 'utf-8').trim()
          // 适配主工程与子模块 worktree 路径：
          // 例如: .git/worktrees/pay 或 .git/worktrees/pay/modules/apps/desktop
          const match = content.match(/worktrees[/\\]([^/\r\n\\]+)/i)
          if (match && match[1]) {
            return sanitizeName(match[1])
          }
          // 检查上一级目录名是否形如 xxx.worktrees/pay
          const topWorktreeMatch = currentDir.match(/worktrees[/\\]([^/\r\n\\]+)/i)
          if (topWorktreeMatch && topWorktreeMatch[1]) {
            return sanitizeName(topWorktreeMatch[1])
          }
          // 子模块场景（如 apps/desktop）：.git 文件指向 .../modules/xxx，不含 worktrees 段。
          // 此时严禁用目录名兜底（会错误地把 "desktop" 当成 worktree 后缀），
          // 应解析 gitdir 下的 HEAD 获取真实分支名，主分支返回 'main'
          const gitDirMatch = content.match(/gitdir:\s*(.+)/i)
          if (gitDirMatch && gitDirMatch[1]) {
            const gitDir = path.resolve(currentDir, gitDirMatch[1].trim())
            const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf-8').trim()
            const branchMatch = head.match(/refs[/\\]heads[/\\](.+)/i)
            if (branchMatch && branchMatch[1]) {
              return sanitizeName(branchMatch[1])
            }
            // detached HEAD（HEAD 内容为裸 commit SHA，submodule checkout 常见）：
            // 无法判定分支归属，安全回落主分支，严禁把 SHA 当成 worktree 后缀
            return 'main'
          }
          return 'main'
        } else if (stat.isDirectory()) {
          // 主仓库并且不是以 worktrees 命名的目录
          const topWorktreeMatch = currentDir.match(/worktrees[/\\]([^/\r\n\\]+)/i)
          if (topWorktreeMatch && topWorktreeMatch[1]) {
            return sanitizeName(topWorktreeMatch[1])
          }
          return 'main'
        }
      }
      const parent = path.dirname(currentDir)
      if (parent === currentDir) break
      currentDir = parent
    }
  } catch {
    // ignore
  }

  // 2. 开发环境下若外部未带 worktree 参数启动，尝试路由到最近活跃的开发实例
  if (!app.isPackaged && process.env.NODE_ENV !== 'production') {
    try {
      const activeFile = path.join(
        app.getPath('appData'),
        'firefly-ai-folder',
        'active-worktrees.json'
      )
      if (fs.existsSync(activeFile)) {
        const raw = fs.readFileSync(activeFile, 'utf-8')
        const activeMap = JSON.parse(raw)
        let latestWorktree = ''
        let latestTime = 0
        for (const [wt, info] of Object.entries<any>(activeMap)) {
          if (info && info.lastActive > latestTime) {
            latestTime = info.lastActive
            latestWorktree = wt
          }
        }
        if (latestWorktree) {
          console.log(
            `🎯 [Worktree] 外部无参数唤起，自动回退到最近活跃 Worktree: ${latestWorktree}`
          )
          return latestWorktree
        }
      }
    } catch {}
  }

  return 'main'
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()
}

export interface ActiveWorktreeMeta {
  platform?: NodeJS.Platform
  cdpPort?: number
  devServerPort?: number
  userDataDir?: string
}

/**
 * 解析当前工作区（Monorepo / Worktree）根目录：
 * 优先定位包含 pnpm-workspace.yaml 的顶层目录，避免从 apps/desktop 子模块目录启动时误命中子模块 .git
 */
export function resolveWorkspaceRootDir(startDir: string = process.cwd()): string {
  try {
    let currentDir = path.resolve(startDir)
    let outermostGitDir: string | null = null
    for (let i = 0; i < 6; i++) {
      if (fs.existsSync(path.join(currentDir, 'pnpm-workspace.yaml'))) {
        return currentDir
      }
      if (fs.existsSync(path.join(currentDir, '.git'))) {
        outermostGitDir = currentDir
      }
      const parent = path.dirname(currentDir)
      if (parent === currentDir) break
      currentDir = parent
    }
    if (outermostGitDir) {
      return outermostGitDir
    }
  } catch {
    // 忽略探测异常并回退 startDir
  }
  return path.resolve(startDir)
}

/**
 * 注册当前 Worktree 实例为活跃状态（记录 PID、时间戳及平台/CDP/DevServer/userData 元数据）
 */
export function touchActiveWorktree(worktreeName: string, meta?: ActiveWorktreeMeta): void {
  // 该文件仅被开发模式的 detectWorktreeName 回退逻辑读取（该处已有 !app.isPackaged 保护）。
  // 打包模式下写入只会在 appData 下创建裸 firefly-ai-folder 目录，污染用户数据目录，
  // 因此打包模式直接跳过，确保 prod 运行仅使用 firefly-ai-folder-[region]
  if (!isLocalDevRuntime()) return
  try {
    const commonDir = path.join(app.getPath('appData'), 'firefly-ai-folder')
    if (!fs.existsSync(commonDir)) {
      fs.mkdirSync(commonDir, { recursive: true })
    }
    const activeFile = path.join(commonDir, 'active-worktrees.json')
    let map: Record<string, any> = {}
    if (fs.existsSync(activeFile)) {
      try {
        map = JSON.parse(fs.readFileSync(activeFile, 'utf-8'))
      } catch {}
    }
    const prev = map[worktreeName] && typeof map[worktreeName] === 'object' ? map[worktreeName] : {}
    map[worktreeName] = {
      ...prev,
      pid: process.pid,
      lastActive: Date.now(),
      platform: meta?.platform ?? prev.platform ?? process.platform,
      ...(meta?.cdpPort !== undefined ? { cdpPort: meta.cdpPort } : {}),
      ...(meta?.devServerPort !== undefined ? { devServerPort: meta.devServerPort } : {}),
      ...(meta?.userDataDir !== undefined ? { userDataDir: meta.userDataDir } : {})
    }
    fs.writeFileSync(activeFile, JSON.stringify(map, null, 2), 'utf-8')
  } catch {}
}

/**
 * 解析并获取主版本号标识（如 'v4'）
 */
function getAppMajorVersion(): string {
  try {
    // 优先尝试从 apps/desktop/package.json 中直接解析
    const candidatePaths = [
      path.resolve(__dirname, '../../package.json'),
      path.resolve(__dirname, '../../../package.json'),
      path.resolve(process.cwd(), 'package.json')
    ]
    for (const p of candidatePaths) {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf-8')
        const pkg = JSON.parse(raw)
        if (pkg.version) {
          const match = String(pkg.version).match(/\d+/)
          if (match) return `v${match[0]}`
        }
      }
    }
  } catch {}

  try {
    const v = app.getVersion()
    if (v) {
      const match = v.match(/\d+/)
      if (match) return `v${match[0]}`
    }
  } catch {}

  return 'v4'
}

function createRegionUnresolvedError(detail?: string): Error & { code: string } {
  const err = new Error(
    detail ? `${ERR_REGION_UNRESOLVED}: ${detail}` : `${ERR_REGION_UNRESOLVED}: 应用区域尚未确认`
  ) as Error & { code: string }
  err.code = ERR_REGION_UNRESOLVED
  return err
}

function parseAppRegion(raw: unknown): AppRegion | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === 'cn') return 'cn'
  if (normalized === 'intl' || normalized === 'global') return 'intl'
  return null
}

export interface DevRegionProbeSimStep {
  cnReachable: boolean
  intlReachable: boolean
  cnTimedOut?: boolean
  intlTimedOut?: boolean
  delayMs?: number
}

export interface DevRegionSimulationConfig {
  appEnvRegion?: AppRegion | null
  timeZone?: string
  locale?: string
  peerDataStatus?: PeerDataStatus
  peerProbeDelayMs?: number
  probeSequence?: DevRegionProbeSimStep[]
  userDataDir?: string
  /** 仅开发环境区域仿真生效：跳过欢迎向导 Step 2-5 插件装配门禁，语言确认后直达主界面/登录验证 */
  skipPluginGate?: boolean
}

/**
 * 仅非打包开发环境生效的区域仿真配置（由一次性仿真启动脚本通过子进程环境变量 FF_DEV_REGION_SIM 注入）：
 * - 生产打包态（app.isPackaged）或 NODE_ENV === 'production' 严格返回 null，绝不渗透生产环境；
 * - 全程仅存活于当前子进程内存，不写 node_modules/app_env.json，退出即彻底清零。
 */
export function getDevRegionSimulationConfig(): DevRegionSimulationConfig | null {
  if (typeof app !== 'undefined' && app?.isPackaged) {
    return null
  }
  if (process.env.NODE_ENV === 'production') {
    return null
  }
  const raw = process.env.FF_DEV_REGION_SIM
  if (!raw || !raw.trim()) {
    return null
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return null
    const cfg: DevRegionSimulationConfig = {}
    if (parsed.appEnvRegion === null) {
      cfg.appEnvRegion = null
    } else if (typeof parsed.appEnvRegion === 'string') {
      const r = parseAppRegion(parsed.appEnvRegion)
      if (r) cfg.appEnvRegion = r
    }
    if (typeof parsed.timeZone === 'string' && parsed.timeZone.trim()) {
      cfg.timeZone = parsed.timeZone.trim()
    }
    if (typeof parsed.locale === 'string' && parsed.locale.trim()) {
      cfg.locale = parsed.locale.trim()
    }
    if (
      parsed.peerDataStatus === 'present' ||
      parsed.peerDataStatus === 'absent' ||
      parsed.peerDataStatus === 'unknown'
    ) {
      cfg.peerDataStatus = parsed.peerDataStatus
    }
    if (typeof parsed.peerProbeDelayMs === 'number' && parsed.peerProbeDelayMs >= 0) {
      cfg.peerProbeDelayMs = Math.min(parsed.peerProbeDelayMs, 10000)
    }
    if (typeof parsed.userDataDir === 'string' && parsed.userDataDir.trim()) {
      cfg.userDataDir = parsed.userDataDir.trim()
    }
    if (typeof parsed.skipPluginGate === 'boolean') {
      cfg.skipPluginGate = parsed.skipPluginGate
    }
    if (Array.isArray(parsed.probeSequence) && parsed.probeSequence.length > 0) {
      cfg.probeSequence = parsed.probeSequence
        .filter((s: unknown) => s && typeof s === 'object')
        .map((s: Record<string, unknown>) => ({
          cnReachable: Boolean(s.cnReachable),
          intlReachable: Boolean(s.intlReachable),
          ...(typeof s.cnTimedOut === 'boolean' ? { cnTimedOut: s.cnTimedOut } : {}),
          ...(typeof s.intlTimedOut === 'boolean' ? { intlTimedOut: s.intlTimedOut } : {}),
          ...(typeof s.delayMs === 'number' && s.delayMs >= 0
            ? { delayMs: Math.min(s.delayMs, 10000) }
            : {})
        }))
    }
    return cfg
  } catch (err) {
    console.warn('[WorktreeEnv] 解析 FF_DEV_REGION_SIM 失败，已忽略:', err)
    return null
  }
}

/**
 * 按系统时区与系统语言仲裁默认建议区域（Spec §3.2）：
 * - 仅中国大陆时区白名单归为 'cn'；
 * - 当 timeZone === 'Asia/Shanghai' 但 locale 为 zh-HK / zh-MO / zh-TW 时修正为 'intl'；
 * - 其余（港澳台及海外、UTC）均归为 'intl'。
 */
export function detectTimezoneRegion(): AppRegion {
  try {
    const sim = getDevRegionSimulationConfig()
    const timeZone =
      testHooks.getTimeZone?.() ??
      sim?.timeZone ??
      Intl.DateTimeFormat().resolvedOptions().timeZone ??
      ''
    if (!MAINLAND_CHINA_TIMEZONES.has(timeZone)) {
      return 'intl'
    }
    if (timeZone === 'Asia/Shanghai') {
      const locale = (
        testHooks.getLocale?.() ??
        sim?.locale ??
        (typeof app !== 'undefined' && typeof app?.getLocale === 'function' ? app.getLocale() : '')
      )
        .trim()
        .toLowerCase()
      if (locale.startsWith('zh-hk') || locale.startsWith('zh-mo') || locale.startsWith('zh-tw')) {
        return 'intl'
      }
    }
    return 'cn'
  } catch {
    return 'intl'
  }
}

function resolveUserDataDirForRegionFile(explicitDir?: string): string {
  if (explicitDir) return explicitDir
  if (cachedInfo?.userDataDir) return cachedInfo.userDataDir
  if (typeof app !== 'undefined' && typeof app?.getPath === 'function') {
    try {
      return app.getPath('userData')
    } catch {}
  }
  return ''
}

export function getRegionPreferenceFilePath(userDataDir?: string): string {
  return path.join(resolveUserDataDirForRegionFile(userDataDir), 'region.json')
}

function readAppEnvRegion(): AppRegion | null {
  try {
    const sim = !testHooks.getResourcesDir ? getDevRegionSimulationConfig() : null
    if (sim && 'appEnvRegion' in sim) {
      return sim.appEnvRegion ?? null
    }
    const resourcesDir =
      testHooks.getResourcesDir?.() ??
      process.resourcesPath ??
      (typeof app !== 'undefined' && typeof app?.getAppPath === 'function' ? app.getAppPath() : '')
    if (!resourcesDir) return null
    const configPath = path.join(resourcesDir, '..', 'app_env.json')
    const content = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    const parsed = parseAppRegion(content?.region)
    if (!parsed) {
      console.warn('[WorktreeEnv] app_env.json 中 region 字段非法，已忽略:', content?.region)
      return null
    }
    return parsed
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null
    console.warn('[WorktreeEnv] 读取 app_env.json 失败，已忽略:', err)
    return null
  }
}

/**
 * 读取统一 userData 目录下的 region.json（version === 1，忽略未知字段以保持向后兼容）。
 * 损坏、版本不匹配或字段非法时记 warn 并返回 null（进入未确认态），严禁崩溃或静默回落 CN。
 */
export function readPersistedRegionPreference(
  userDataDir?: string
): PersistedRegionPreference | null {
  try {
    const filePath = getRegionPreferenceFilePath(userDataDir)
    if (!filePath) return null
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!raw || typeof raw !== 'object') {
      console.warn('[WorktreeEnv] region.json 内容格式非法，已忽略')
      return null
    }
    if (raw.version !== 1) {
      console.warn('[WorktreeEnv] region.json 版本不匹配，已忽略:', raw.version)
      return null
    }
    const region = parseAppRegion(raw.region)
    if (!region) {
      console.warn('[WorktreeEnv] region.json region 字段非法，已忽略:', raw.region)
      return null
    }
    if (raw.confirmedBy !== 'login' && raw.confirmedBy !== 'offline_license') {
      console.warn('[WorktreeEnv] region.json confirmedBy 字段非法，已忽略:', raw.confirmedBy)
      return null
    }
    if (typeof raw.confirmedAt !== 'string' || !raw.confirmedAt.trim()) {
      console.warn('[WorktreeEnv] region.json confirmedAt 字段缺失，已忽略')
      return null
    }
    return {
      version: 1,
      region,
      confirmedAt: raw.confirmedAt,
      confirmedBy: raw.confirmedBy,
      ...(typeof raw.accountLinked === 'boolean' ? { accountLinked: raw.accountLinked } : {}),
      ...(raw.overrideAppEnv === true ? { overrideAppEnv: true } : {})
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') return null
    console.warn('[WorktreeEnv] 解析 region.json 失败，视同未确认态:', err)
    return null
  }
}

/**
 * 启动期清理 userData 目录下因异常退出遗留的孤儿 `.region.*.tmp` 文件
 */
export function cleanupOrphanRegionTempFiles(userDataDir?: string): void {
  const dir = resolveUserDataDirForRegionFile(userDataDir)
  if (!dir) return
  try {
    const entries = fs.readdirSync(dir)
    for (const name of entries) {
      if (/^\.region\..*\.tmp$/.test(name)) {
        try {
          fs.unlinkSync(path.join(dir, name))
        } catch (err) {
          console.warn('[WorktreeEnv] 清理孤儿区域临时文件失败:', name, err)
        }
      }
    }
  } catch (err: any) {
    if (err?.code === 'ENOENT') return
    console.warn('[WorktreeEnv] 扫描孤儿区域临时文件失败:', err)
  }
}

/**
 * 唯一串行写锁：保护 region.json 及其复合读改写操作，防止并发覆盖与 Windows 句柄竞争。
 * 通过 AsyncLocalStorage 支持同异步上下文可重入，避免在锁内调用 persistRegionJsonAtomic 时自死锁。
 */
export function withRegionPreferenceWriteLock<T>(task: () => Promise<T>): Promise<T> {
  if (regionPreferenceWriteLockContext.getStore() === true) {
    return Promise.resolve().then(task)
  }
  const run = regionPreferenceWriteLock.then(
    () => regionPreferenceWriteLockContext.run(true, task),
    () => regionPreferenceWriteLockContext.run(true, task)
  )
  regionPreferenceWriteLock = run.then(
    () => undefined,
    () => undefined
  )
  return run
}

async function writeRegionJsonAtomicUnlocked(
  preference: PersistedRegionPreference,
  userDataDir?: string
): Promise<void> {
  const dir = resolveUserDataDirForRegionFile(userDataDir)
  if (!dir) {
    throw new Error('无法解析 region.json 目标 userData 目录')
  }
  await fs.promises.mkdir(dir, { recursive: true })
  const destPath = path.join(dir, 'region.json')
  const tmpPath = path.join(dir, `.region.${process.pid}.${Date.now()}.${++tmpFileSeq}.tmp`)
  const payload = JSON.stringify(
    {
      version: 1,
      region: preference.region,
      confirmedAt: preference.confirmedAt,
      confirmedBy: preference.confirmedBy,
      ...(preference.accountLinked !== undefined
        ? { accountLinked: preference.accountLinked }
        : {}),
      ...(preference.overrideAppEnv === true ? { overrideAppEnv: true } : {})
    },
    null,
    2
  )

  let handle: fs.promises.FileHandle | null = null
  try {
    handle = await fs.promises.open(tmpPath, 'w')
    await handle.writeFile(payload, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null

    const renameFn = testHooks.rename ?? fs.promises.rename
    const baseDelay = testHooks.retryDelayMs ?? 30
    const maxAttempts = 5
    let lastErr: unknown = null
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await renameFn(tmpPath, destPath)
        lastErr = null
        break
      } catch (err: any) {
        lastErr = err
        const code = err?.code
        if ((code === 'EPERM' || code === 'EBUSY') && attempt < maxAttempts) {
          await new Promise(resolve => setTimeout(resolve, baseDelay * attempt))
          continue
        }
        throw err
      }
    }
    if (lastErr) {
      throw lastErr
    }

    // POSIX 下追加父目录 fsync，保证 rename 目录项落盘
    if (process.platform !== 'win32') {
      try {
        const dirHandle = await fs.promises.open(dir, 'r')
        try {
          await dirHandle.sync()
        } finally {
          await dirHandle.close()
        }
      } catch {}
    }
  } catch (err) {
    if (handle) {
      try {
        await handle.close()
      } catch {}
    }
    try {
      await fs.promises.unlink(tmpPath)
    } catch {}
    throw err
  }
}

/**
 * 原子持久化 region.json（自动经由 regionPreferenceWriteLock 串行化，同上下文可重入）
 */
export function persistRegionJsonAtomic(
  preference: PersistedRegionPreference,
  userDataDir?: string
): Promise<void> {
  return withRegionPreferenceWriteLock(() => writeRegionJsonAtomicUnlocked(preference, userDataDir))
}

/**
 * 在唯一串行写锁内执行「读 region.json -> 变更 -> 原子写回」复合操作（例如幂等补写 accountLinked）
 */
export function updateRegionPreferenceAtomic(
  updater: (current: PersistedRegionPreference | null) => PersistedRegionPreference | null,
  userDataDir?: string
): Promise<PersistedRegionPreference | null> {
  return withRegionPreferenceWriteLock(async () => {
    const current = readPersistedRegionPreference(userDataDir)
    const next = updater(current)
    if (!next) return current
    // 无损保留已存在的 overrideAppEnv === true（避免后置补写 accountLinked 等场景丢失纠偏标记）
    const merged: PersistedRegionPreference = {
      ...next,
      ...(current?.overrideAppEnv === true && next.overrideAppEnv === undefined
        ? { overrideAppEnv: true }
        : {})
    }
    await writeRegionJsonAtomicUnlocked(merged, userDataDir)
    return merged
  })
}

/**
 * 按决议优先级刷新主进程区域状态机（Spec v1.7 §2.3）：
 *   非打包开发态 (!isPackaged)：
 *     1. 环境变量 APP_REGION / BUILD_REGION -> confirmed (env_override)
 *     2. userData/region.json 且 overrideAppEnv === true -> confirmed (user_preference)
 *     3. 安装根目录 app_env.json -> confirmed (app_env_file)
 *     4. 普通 userData/region.json -> confirmed (user_preference)
 *     5. 均不存在或无效 -> unconfirmed
 *   生产打包态 (isPackaged)：
 *     1. userData/region.json 且 overrideAppEnv === true -> confirmed (user_preference)
 *     2. 安装根目录 app_env.json -> confirmed (app_env_file)
 *     3. 普通 userData/region.json -> confirmed (user_preference)
 *     4. 均不存在或无效 -> unconfirmed
 */
export function refreshRegionResolution(userDataDir?: string): void {
  const isPackaged = typeof app !== 'undefined' && Boolean(app?.isPackaged)
  regionSuggested = detectTimezoneRegion()

  // 非打包态优先级 1：环境变量覆盖（开发/测试最高优先级）
  if (!isPackaged) {
    const envRegion = parseAppRegion(process.env.APP_REGION || process.env.BUILD_REGION)
    if (envRegion) {
      regionConfirmed = true
      confirmedRegion = envRegion
      regionSource = 'env_override'
      regionConfirmedBy = null
      regionAccountLinked = false
      appEnvProbeConflictLatched = false
      return
    }
  }

  // 萤核千寻（search_free）离线免登录免切区：按时区自动确认，不阻塞冷启动
  if (!getEditionPolicy().hasCapability('account_cloud_sync')) {
    regionConfirmed = true
    confirmedRegion = regionSuggested
    regionSource = 'search_free_default'
    regionConfirmedBy = null
    regionAccountLinked = false
    appEnvProbeConflictLatched = false
    return
  }

  const persisted = readPersistedRegionPreference(userDataDir)

  // 经合法冲突纠偏写入的 region.json (overrideAppEnv === true) 优先于只读安装目录 app_env.json
  if (persisted && persisted.overrideAppEnv === true) {
    regionConfirmed = true
    confirmedRegion = persisted.region
    regionSource = 'user_preference'
    regionConfirmedBy = persisted.confirmedBy
    regionAccountLinked = Boolean(persisted.accountLinked)
    appEnvProbeConflictLatched = false
    return
  }

  // 安装目录 app_env.json
  const appEnvRegion = readAppEnvRegion()
  if (appEnvRegion) {
    if (regionSource !== 'app_env_file' || confirmedRegion !== appEnvRegion) {
      appEnvProbeConflictLatched = false
    }
    regionConfirmed = true
    confirmedRegion = appEnvRegion
    regionSource = 'app_env_file'
    regionConfirmedBy = null
    regionAccountLinked = false
    return
  }

  // 普通 userData/region.json 用户记忆源
  if (persisted) {
    regionConfirmed = true
    confirmedRegion = persisted.region
    regionSource = 'user_preference'
    regionConfirmedBy = persisted.confirmedBy
    regionAccountLinked = Boolean(persisted.accountLinked)
    appEnvProbeConflictLatched = false
    return
  }

  // 未确认态
  regionConfirmed = false
  confirmedRegion = null
  regionSource = 'unconfirmed'
  regionConfirmedBy = null
  regionAccountLinked = false
  appEnvProbeConflictLatched = false
}

/**
 * 零递归只读原语：获取当前区域决议来源（供外部激活判定复用，避免回调 resolveAppRegionState 成环）
 */
export function getRegionSource(): RegionSource {
  return regionSource
}

/**
 * 零递归只读原语：获取当前区域确认方式
 */
export function getRegionConfirmedBy(): RegionConfirmedBy | null {
  return regionConfirmedBy
}

/**
 * 按区域提示派生国际/国内底层默认语言（intl -> en-US，cn -> zh-CN）
 */
export function resolveDefaultLanguageForRegion(regionHint: AppRegion): LanguageCode {
  return regionHint === 'intl' ? 'en-US' : 'zh-CN'
}

/**
 * 注册只读激活态读取回调（由 region-lifecycle 初始化期一次性注入，保持本模块零外部服务耦合）
 */
export function registerActivationEstablishedReader(reader: () => boolean): void {
  activationEstablishedReader = reader
}

/**
 * 单点单调探针序号分配器（仅由 RegionDetectionService 在真实探测发起时分配）
 */
export function allocateProbeSeq(): number {
  nextProbeSeq += 1
  return nextProbeSeq
}

/**
 * 唯一冲突准入判定纯函数（Spec v1.9.1 §2.3）：
 * ① 严格单向对侧库直通：仅 appEnvRegion === 'intl' && options?.peerDataStatus === 'present' 直接返回 true（app_env=cn 严禁直通）；
 * ② 严格校验原始时区有效（非空且非 UTC / GMT / Etc/*）；
 * ③ 非对称网络放宽：
 *    - app_env=cn：要求 probe.online && timezoneRegion === 'intl' && intlReachable === true；
 *    - app_env=intl：要求 timezoneRegion === 'cn' && (cnReachable || probe.online || cnTimedOut)。
 */
export function evaluateAppEnvProbeConflict(
  appEnvRegion: AppRegion | null,
  probe: RegionProbeSnapshot | null,
  options?: { peerDataStatus?: PeerDataStatus }
): boolean {
  if (!appEnvRegion) {
    return false
  }
  if (appEnvRegion === 'intl' && options?.peerDataStatus === 'present') {
    return true
  }
  if (!probe) {
    return false
  }
  const rawTz = (probe.rawTimeZone ?? '').trim()
  if (!rawTz) {
    return false
  }
  const upperTz = rawTz.toUpperCase()
  if (upperTz === 'UTC' || upperTz === 'GMT' || upperTz.startsWith('ETC/')) {
    return false
  }
  if (appEnvRegion === 'cn') {
    return probe.online === true && probe.timezoneRegion === 'intl' && probe.intlReachable === true
  }
  if (appEnvRegion === 'intl') {
    return (
      probe.timezoneRegion === 'cn' &&
      (probe.cnReachable === true || probe.online === true || probe.cnTimedOut === true)
    )
  }
  return false
}

const regionProbeUpdatedListeners = new Set<() => void>()

/**
 * 注册区域探针状态槽更新观察者（Spec: region-probe-broadcast-sync-hardening-spec §3.2）：
 * - 零循环依赖，与 registerActivationEstablishedReader 同构；
 * - 返回幂等取消注册函数，避免单测多实例串扰与内存泄漏。
 */
export function registerRegionProbeUpdatedListener(listener: () => void): () => void {
  regionProbeUpdatedListeners.add(listener)
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    regionProbeUpdatedListeners.delete(listener)
  }
}

/**
 * 写入最新探针结果快照（纯状态槽写入器：唯一以单调 probeSeq 判新旧，拒绝 seq < lastAcceptedProbeSeq，相等幂等接受；
 * 严禁在此计算冲突、读取 activationEstablishedReader 或写入 appEnvProbeConflictLatched）
 */
export function setLatestRegionProbeResult(result: RegionProbeSnapshot, probeSeq: number): boolean {
  if (!Number.isInteger(probeSeq) || probeSeq < lastAcceptedProbeSeq) {
    return false
  }
  lastAcceptedProbeSeq = probeSeq
  latestRegionProbeResult = { ...result }
  regionSuggested = result.suggestedRegion
  for (const listener of Array.from(regionProbeUpdatedListeners)) {
    try {
      listener()
    } catch (err) {
      console.warn('[WorktreeEnv] 区域探针更新监听器执行异常:', err)
    }
  }
  return true
}

export function isRegionConfirmed(): boolean {
  return regionConfirmed && confirmedRegion !== null
}

/**
 * 读取持久化来源（region.json）记录的 accountLinked 标志，
 * 供离线授权后置补登幂等升级与 purchase:resume 消费判定使用，避免与实时登录态混淆。
 */
export function isPersistedRegionAccountLinked(): boolean {
  return regionAccountLinked
}

/**
 * 只读区域提示（Spec §2.2）：
 * 返回已确认区域或 pendingAuthRegion ?? suggestedRegion ?? timezoneRegion，
 * 仅供欢迎向导插件源、启动图、官网下载域名等只读 UX 路由使用，严禁用于云端 Schema 或建库。
 */
export function getRegionHint(): AppRegion {
  if (regionConfirmed && confirmedRegion) {
    return confirmedRegion
  }
  if (pendingAuthRegion) {
    return pendingAuthRegion
  }
  if (!regionSuggested) {
    regionSuggested = detectTimezoneRegion()
  }
  return regionSuggested
}

/**
 * 强约束已确认区域读取（Spec §2.2）：
 * 仅供云端 Schema、扣费 RPC 与正式建库路径使用；未确认态直接抛 ERR_REGION_UNRESOLVED。
 */
export function requireConfirmedRegion(): AppRegion {
  if (regionConfirmed && confirmedRegion) {
    return confirmedRegion
  }
  throw createRegionUnresolvedError('当前尚未完成区域确认，禁止访问区域敏感能力')
}

/**
 * 存量只读区域解析入口（与 getRegionHint 语义对齐并逐步收敛）
 */
export function resolveAppRegion(): AppRegion {
  // 若尚未调用 initWorktreeEnvironment（如单测直接调用），按最新环境同步刷新一次决议态
  if (!cachedInfo) {
    refreshRegionResolution()
  }
  return getRegionHint()
}

/**
 * 主进程唯一切区许可谓词：
 * - 尚未确认区域（source === 'unconfirmed'）且未绑定/未登录/未离线激活前允许选区；
 * - 处于 app_env_file 锁定态但未激活（activationEstablished === false）且命中「时区相反 + 对侧可达」双重冲突时，
 *   允许在登录/离线授权界面主动纠偏切区；
 * - 一旦已通过登录或离线授权确认区域、建立激活态或由 env_override 锁定，退出登录后同样禁止再切区（canSwitchInAuth = false）。
 */
export function computeCanSwitchInAuth(params: {
  source: RegionSource
  confirmedBy: RegionConfirmedBy | null
  accountLinked: boolean
  isAccountBound: boolean
  hasAppEnvProbeConflict?: boolean
  activationEstablished?: boolean
}): boolean {
  if (params.isAccountBound || params.confirmedBy !== null || params.accountLinked) {
    return false
  }
  if (params.source === 'unconfirmed') {
    return true
  }
  if (
    params.source === 'app_env_file' &&
    params.hasAppEnvProbeConflict === true &&
    params.activationEstablished === false
  ) {
    return true
  }
  return false
}

/**
 * 获取主进程完整区域状态快照（SSOT）
 */
export function resolveAppRegionState(options?: {
  isAccountBound?: boolean
  hasEverLoggedIn?: boolean
  activationEstablished?: boolean
  offlineLicenseEvidence?: boolean
  startupDegraded?: boolean
}): AppRegionState {
  if (!cachedInfo && !regionConfirmed && regionSuggested === null) {
    refreshRegionResolution()
  }
  const isAccountBound = Boolean(options?.isAccountBound)
  const hasEverLoggedIn =
    Boolean(options?.hasEverLoggedIn) || regionConfirmedBy === 'login' || regionAccountLinked
  const offlineLicenseEvidence =
    Boolean(options?.offlineLicenseEvidence) || regionConfirmedBy === 'offline_license'
  const readActivationEstablishedFailClosed = (): boolean => {
    if (!activationEstablishedReader) return true
    try {
      return Boolean(activationEstablishedReader())
    } catch {
      return true
    }
  }
  const activationEstablished =
    options?.activationEstablished !== undefined
      ? Boolean(options.activationEstablished)
      : isAccountBound ||
        hasEverLoggedIn ||
        offlineLicenseEvidence ||
        regionSource === 'env_override' ||
        readActivationEstablishedFailClosed()

  let hasAppEnvProbeConflict = false
  if (regionSource === 'app_env_file' && !activationEstablished) {
    const liveConflict = evaluateAppEnvProbeConflict(confirmedRegion, latestRegionProbeResult, {
      peerDataStatus
    })
    if (liveConflict) {
      appEnvProbeConflictLatched = true
    }
    hasAppEnvProbeConflict = liveConflict || appEnvProbeConflictLatched
  }

  const canSwitchInAuth = computeCanSwitchInAuth({
    source: regionSource,
    confirmedBy: regionConfirmedBy,
    accountLinked: regionAccountLinked,
    isAccountBound,
    hasAppEnvProbeConflict,
    activationEstablished
  })
  const startupDegraded =
    options?.startupDegraded !== undefined
      ? Boolean(options.startupDegraded)
      : activationEstablished && deferredStartupPhase === 'degraded'
  const effectiveAccountLinked =
    options?.isAccountBound !== undefined ? isAccountBound : regionAccountLinked
  const activeRegion = getRegionHint()
  const effectiveSuggestedRegion: AppRegion | null =
    regionSource === 'app_env_file' && hasAppEnvProbeConflict
      ? (confirmedRegion ?? activeRegion) === 'cn'
        ? 'intl'
        : 'cn'
      : regionSuggested
  return {
    activeRegion,
    pendingAuthRegion,
    confirmed: isRegionConfirmed(),
    source: regionSource,
    confirmedBy: regionConfirmedBy,
    accountLinked: effectiveAccountLinked,
    canSwitchInAuth,
    mountedDbRegion,
    startupPhase: deferredStartupPhase,
    peerDataStatus,
    activationEstablished,
    offlineLicenseEvidence,
    hasEverLoggedIn,
    startupDegraded,
    hasAppEnvProbeConflict,
    suggestedRegion: effectiveSuggestedRegion
  }
}

export function setSuggestedRegion(region: AppRegion): void {
  regionSuggested = region
}

export function setMountedDbRegion(region: AppRegion | null): void {
  mountedDbRegion = region
}

export function getMountedDbRegion(): AppRegion | null {
  return mountedDbRegion
}

export function setDeferredStartupPhase(phase: DeferredStartupPhase): void {
  deferredStartupPhase = phase
}

export function setPeerDataStatus(status: PeerDataStatus): void {
  peerDataStatus = status
}

export function setRegionSwitchQuitting(quitting: boolean): void {
  regionSwitchQuitting = quitting
}

export function isQuittingForRegionSwitch(): boolean {
  return regionSwitchQuitting
}

export function setRegionConfirmInProgress(inProgress: boolean): void {
  regionConfirmInProgress = inProgress
}

/**
 * 在 region.json 原子落盘成功后刷新内存已确认态与 process.env.APP_REGION。
 * 若当前处于锁定源（app_env_file / env_override），禁止降级 regionSource，且目标区域必须一致。
 */
export function applyConfirmedRegionState(preference: PersistedRegionPreference): void {
  if (regionSource === 'app_env_file' && preference.overrideAppEnv === true) {
    regionConfirmed = true
    confirmedRegion = preference.region
    regionSource = 'user_preference'
    regionConfirmedBy = preference.confirmedBy
    regionAccountLinked = Boolean(preference.accountLinked)
    pendingAuthRegion = null
    appEnvProbeConflictLatched = false
    process.env.APP_REGION = preference.region
    if (cachedInfo) {
      cachedInfo = {
        ...cachedInfo,
        region: preference.region,
        peerRegion: preference.region === 'cn' ? 'intl' : 'cn'
      }
    }
    return
  }

  if (regionSource === 'app_env_file' || regionSource === 'env_override') {
    if (confirmedRegion && preference.region !== confirmedRegion) {
      const err = new Error(
        `ERR_REGION_LOCKED: 当前区域由 ${regionSource} 锁定为 ${confirmedRegion}，禁止切换至 ${preference.region}`
      ) as Error & { code: string }
      err.code = 'ERR_REGION_LOCKED'
      throw err
    }
    regionConfirmedBy = preference.confirmedBy
    regionAccountLinked = Boolean(preference.accountLinked)
    pendingAuthRegion = null
    appEnvProbeConflictLatched = false
    return
  }

  regionConfirmed = true
  confirmedRegion = preference.region
  regionSource = 'user_preference'
  regionConfirmedBy = preference.confirmedBy
  regionAccountLinked = Boolean(preference.accountLinked)
  pendingAuthRegion = null
  appEnvProbeConflictLatched = false
  process.env.APP_REGION = preference.region
  if (cachedInfo) {
    cachedInfo = {
      ...cachedInfo,
      region: preference.region,
      peerRegion: preference.region === 'cn' ? 'intl' : 'cn'
    }
  }
}

/**
 * 更新登录/离线授权弹窗内未提交的目标区域，并同步中止旧认证请求、递增 attemptId
 */
export function setPendingAuthRegion(
  region: AppRegion | null,
  options?: { isAccountBound?: boolean; activationEstablished?: boolean }
): { ok: true } | { ok: false; code: 'ERR_IN_PROGRESS' | 'ERR_QUITTING' | 'ERR_REGION_LOCKED' } {
  if (regionSwitchQuitting) {
    return { ok: false, code: 'ERR_QUITTING' }
  }
  if (regionConfirmInProgress) {
    return { ok: false, code: 'ERR_IN_PROGRESS' }
  }
  const state = resolveAppRegionState(options)
  if (region !== null && !state.canSwitchInAuth) {
    return { ok: false, code: 'ERR_REGION_LOCKED' }
  }
  if (pendingAuthRegion !== region) {
    abortCurrentAuthAttempt()
    pendingAuthRegion = region
  }
  return { ok: true }
}

/**
 * 内部专用清理 pendingAuthRegion（供 confirmAndActivate 在持有 regionConfirmInProgress 锁期间调用，
 * 避免临时翻转全局锁标志位）
 */
export function clearPendingAuthRegionInternal(): void {
  if (pendingAuthRegion !== null) {
    abortCurrentAuthAttempt()
    pendingAuthRegion = null
  }
}

/**
 * 单点决议当前认证目标区域（Spec §3.3）：
 * 当 !canSwitchInAuth 时强制忽略 pendingAuthRegion，返回 activeRegion。
 */
export function resolveAuthTargetRegion(options?: {
  isAccountBound?: boolean
  activationEstablished?: boolean
}): AppRegion {
  const state = resolveAppRegionState(options)
  if (!state.canSwitchInAuth) {
    return state.activeRegion
  }
  return pendingAuthRegion ?? state.activeRegion
}

export function abortCurrentAuthAttempt(): void {
  authAbortController.abort()
  authAbortController = new AbortController()
  currentAttemptId += 1
  currentAuthAttempt = null
}

/**
 * 发起一次新的认证尝试并冻结 AuthAttemptSnapshot（Spec §3.2）：
 * 防止认证成功后动态 canSwitchInAuth 变化反向锁死合法跨区切换，并为凭据提供主进程内存暂存槽。
 */
export function beginAuthAttempt(options?: {
  targetRegion?: AppRegion
  isAccountBound?: boolean
  activationEstablished?: boolean
}): Readonly<AuthAttemptSnapshot> {
  if (regionSwitchQuitting) {
    const err = new Error('ERR_QUITTING: 正在跨区切换重启，禁止发起新的认证尝试') as Error & {
      code: string
    }
    err.code = 'ERR_QUITTING'
    throw err
  }
  if (regionConfirmInProgress) {
    const err = new Error(
      'ERR_IN_PROGRESS: 区域确认激活正在进行中，禁止覆写当前认证快照'
    ) as Error & {
      code: string
    }
    err.code = 'ERR_IN_PROGRESS'
    throw err
  }
  authAbortController.abort()
  authAbortController = new AbortController()
  currentAttemptId += 1
  const state = resolveAppRegionState({
    isAccountBound: options?.isAccountBound,
    activationEstablished: options?.activationEstablished
  })
  const targetRegion =
    options?.targetRegion && state.canSwitchInAuth
      ? options.targetRegion
      : resolveAuthTargetRegion({
          isAccountBound: options?.isAccountBound,
          activationEstablished: options?.activationEstablished
        })
  const snapshot: AuthAttemptSnapshot = {
    attemptId: currentAttemptId,
    targetRegion,
    startedWhileSwitchAllowed: state.canSwitchInAuth,
    pendingDeviceToken: null
  }
  currentAuthAttempt = snapshot
  return Object.freeze({ ...snapshot })
}

export function getCurrentAuthAttempt(): Readonly<AuthAttemptSnapshot> | null {
  return currentAuthAttempt ? Object.freeze({ ...currentAuthAttempt }) : null
}

export function isCurrentAttempt(attemptId: number): boolean {
  return currentAuthAttempt !== null && currentAuthAttempt.attemptId === attemptId
}

export function getAuthAbortSignal(): AbortSignal {
  return authAbortController.signal
}

/**
 * 在未确认态或跨区登录成功时，将设备 Token 暂存到当前 AuthAttemptSnapshot 内存槽（不下发渲染层）
 */
export function setPendingDeviceToken(attemptId: number, token: string | null): boolean {
  if (!isCurrentAttempt(attemptId) || !currentAuthAttempt) {
    return false
  }
  currentAuthAttempt.pendingDeviceToken = token
  return true
}

/**
 * 取出并清空当前 AuthAttemptSnapshot 的待落盘设备 Token
 */
export function consumePendingDeviceToken(attemptId: number): string | null {
  if (!isCurrentAttempt(attemptId) || !currentAuthAttempt) {
    return null
  }
  const token = currentAuthAttempt.pendingDeviceToken
  currentAuthAttempt.pendingDeviceToken = null
  return token
}

/**
 * 初始化并隔离当前 Worktree 实例的 app.name 与 userData 路径
 * 必须在 main/index.ts 顶部尽早调用！
 */
export function initWorktreeEnvironment(): WorktreeEnvInfo {
  if (cachedInfo) return cachedInfo

  const isPackaged = Boolean(app.isPackaged)
  process.env.FF_IS_PACKAGED = isPackaged ? '1' : '0'
  // 生产打包态启动先清除操作系统继承的 APP_REGION，禁止外部环境变量污染未确认态（Spec §2.1）
  if (isPackaged) {
    delete process.env.APP_REGION
  }

  let isProd = isPackaged || process.env.NODE_ENV === 'production'

  // 检查深链接中是否指明了环境
  try {
    const deepLinkArg = process.argv.find(arg => arg.startsWith('firefly://'))
    if (deepLinkArg) {
      const parsed = new URL(deepLinkArg)
      const qEnv = parsed.searchParams.get('env')
      if (qEnv === 'prod') {
        isProd = true
      } else if (qEnv === 'dev') {
        isProd = false
      }
    }
  } catch {}

  const rawEnv = (process.env.APP_ENV || (isProd ? 'production' : 'development'))
    .trim()
    .toLowerCase()
  const isE2eDevProfile =
    isPackaged &&
    process.env.IS_E2E_TEST === 'true' &&
    (rawEnv === 'development' || rawEnv === 'dev')
  let appEnv = 'development'
  if (rawEnv.includes('prod')) appEnv = 'production'
  else if (rawEnv.includes('can') || rawEnv.includes('gray')) appEnv = 'canary'
  else if (isE2eDevProfile) appEnv = 'development'
  else appEnv = isPackaged ? 'production' : 'development'

  // 将决议后的环境写回 process.env.APP_ENV，避免打包态下 process.env.APP_ENV 为空导致下游回落 development Schema
  if (isPackaged || !process.env.APP_ENV) {
    process.env.APP_ENV = appEnv
  }

  const worktreeName = detectWorktreeName()
  const majorVersion = getAppMajorVersion()
  const isMainWorktree = !worktreeName || worktreeName === 'main' || worktreeName === 'master'

  // 打包模式默认使用统一目录名 firefly-ai-folder_v4（Spec §2.3 / ADR-0083），共享插件/模型/日志；
  // 萤核千寻（search_free）隔离至 firefly-alight_v1（Spec v2.7.3）；
  // 显式 WORKTREE_NAME 时追加分支后缀隔离测试数据；
  // 非打包开发/测试模式保留 _[env]_[worktree] 隔离后缀，且主分支（main/master）严禁追加 _main/_master 后缀。
  const explicitWorktree = process.env.WORKTREE_NAME && process.env.WORKTREE_NAME.trim()
  const useBareName = isPackaged
  const hasIsolatedWorktree = !isMainWorktree
  const baseAppPrefix = getEditionPolicy().isSearchFree
    ? 'firefly-alight_v1'
    : `firefly-ai-folder_${majorVersion}`
  const appName =
    useBareName && (!explicitWorktree || isMainWorktree)
      ? baseAppPrefix
      : useBareName
        ? hasIsolatedWorktree
          ? `${baseAppPrefix}_${worktreeName}`
          : baseAppPrefix
        : hasIsolatedWorktree
          ? `${baseAppPrefix}_${appEnv}_${worktreeName}`
          : `${baseAppPrefix}_${appEnv}`

  app.setName(appName)

  const appDataDir = app.getPath('appData')

  // E2E / 集成测试模式隔离规约（Spec §4.4 Worktree 引导隔离规约）：
  // 当 FF_E2E_MODE === '1' 或非打包态集成测试（IS_INTEGRATION_TEST === 'true'）时，
  // 若命令行携带了 --user-data-dir，必须直接采纳沙箱 userDataDir，严禁覆写为默认 %APPDATA%/firefly-ai-folder 目录！
  let userDataDir: string
  const customUserDataArg = process.argv.find(arg => arg.startsWith('--user-data-dir='))
  const customUserDataPath = customUserDataArg ? customUserDataArg.split('=')[1]?.trim() : ''
  const simUserDataPath = !isPackaged ? getDevRegionSimulationConfig()?.userDataDir : undefined
  const allowCustomUserData =
    (process.env.FF_E2E_MODE === '1' ||
      (!isPackaged && process.env.IS_INTEGRATION_TEST === 'true')) &&
    Boolean(customUserDataPath)

  if (allowCustomUserData) {
    userDataDir = path.resolve(customUserDataPath)
  } else if (simUserDataPath) {
    userDataDir = path.resolve(simUserDataPath)
  } else {
    userDataDir = path.join(appDataDir, appName)
  }

  app.setPath('userData', userDataDir)

  try {
    fs.mkdirSync(userDataDir, { recursive: true })
  } catch {}

  // 启动期清理上次异常退出残留的孤儿 .region.*.tmp 文件
  cleanupOrphanRegionTempFiles(userDataDir)

  // 完成 userData 隔离后再执行区域状态机决议，确保 region.json 从正确 userData 目录读取
  refreshRegionResolution(userDataDir)
  const hintRegion = getRegionHint()

  // 仅在区域已确认时写入 process.env.APP_REGION；未确认态严格保持 undefined（Spec §2.1）
  if (isRegionConfirmed()) {
    process.env.APP_REGION = requireConfirmedRegion()
  } else {
    delete process.env.APP_REGION
  }

  process.env.APP_NAME = appName
  if (!isMainWorktree) {
    process.env.WORKTREE_NAME = worktreeName
  } else {
    delete process.env.WORKTREE_NAME
  }

  // Spec §2.3：跨区数据检测已剥离同步启动热路径，由后续异步查询负责
  cachedInfo = {
    worktreeName,
    region: hintRegion,
    isProd,
    appEnv,
    appName,
    userDataDir,
    peerRegion: hintRegion === 'cn' ? 'intl' : 'cn'
  }

  return cachedInfo
}

/**
 * 获取当前已初始化的 Worktree 实例环境信息
 */
export function getWorktreeInfo(): WorktreeEnvInfo | null {
  return cachedInfo
}

/**
 * 判定当前运行时是否属于本地开发热更环境 (SSOT)
 * 规则（一票否决制）：
 * 1. 若 app 存在且已打包 (app.isPackaged)，绝非开发环境；
 * 2. 若处于单测或集成测试态 (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.IS_INTEGRATION_TEST === 'true')，
 *    绝非本地热更开发环境（防止测试跑死/定时器悬挂）；
 * 3. 若 process.env.NODE_ENV === 'production'，绝非开发环境；
 * 4. 其余情况均视为本地开发环境（允许监听二进制热更新并自动重启）。
 */
export function isLocalDevRuntime(): boolean {
  if (typeof app !== 'undefined' && app?.isPackaged) {
    return false
  }
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.NODE_ENV === 'test' ||
    !!process.env.VITEST ||
    process.env.IS_INTEGRATION_TEST === 'true'
  ) {
    return false
  }
  return true
}

/**
 * 本地开发态是否应短路远端双引擎热更新（`firefly-ai-engine` / `firefly-omni`）。
 * 开发态默认始终运行本地编译/热部署的最新二进制；仅当显式设置
 * `FIREFLY_ALLOW_DEV_HOT_ENGINE=1` 时放行远端热更新调试。
 */
export function shouldBypassDevHotEngine(): boolean {
  return isLocalDevRuntime() && process.env.FIREFLY_ALLOW_DEV_HOT_ENGINE !== '1'
}

export function _setRegionTestHooksForTesting(hooks?: RegionTestHooks): void {
  testHooks = hooks ? { ...hooks } : {}
}

export function _resetCachedInfoForTesting(): void {
  cachedInfo = null
  regionConfirmed = false
  confirmedRegion = null
  regionSource = 'unconfirmed'
  regionConfirmedBy = null
  regionAccountLinked = false
  regionSuggested = null
  pendingAuthRegion = null
  mountedDbRegion = null
  deferredStartupPhase = 'idle'
  peerDataStatus = 'unknown'
  regionSwitchQuitting = false
  regionConfirmInProgress = false
  currentAttemptId = 0
  authAbortController = new AbortController()
  currentAuthAttempt = null
  regionPreferenceWriteLock = Promise.resolve()
  tmpFileSeq = 0
  nextProbeSeq = 0
  lastAcceptedProbeSeq = 0
  latestRegionProbeResult = null
  appEnvProbeConflictLatched = false
  regionProbeUpdatedListeners.clear()
  // 严禁清空模块加载期一次性注册的 activationEstablishedReader
  testHooks = {}
}
