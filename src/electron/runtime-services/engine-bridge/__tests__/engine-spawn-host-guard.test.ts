import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { readEngineBridgeServiceSources } from './_read-engine-bridge-sources'

/**
 * 源码契约护栏：桌面端拉起 Tier 2 引擎时必须保留 stdin 管道并声明 ENGINE_WATCH_STDIN=1。
 *
 * 背景：Windows 没有「父进程退出即带走子进程」的内核语义，而 Electron 主进程侧也没有
 * Job Object 调用能力（仓库无原生插件）。引擎靠 stdin EOF 感知宿主消失：宿主被任务管理器
 * / taskkill /F 强杀时，管道写端由内核关闭，引擎读到 EOF 后主动退出，并借自身 Job Object
 * 带走 llama-server。若把 stdio[0] 改回 'ignore'，引擎拿到 NUL 设备句柄，永远读不到 EOF，
 * 引擎与 llama-server 就会残留为孤儿进程（占用 38400 端口、模型文件句柄与显存）。
 */
const here = path.dirname(fileURLToPath(import.meta.url))

describe('EngineBridgeService 引擎拉起契约', () => {
  const source = readEngineBridgeServiceSources(here)

  it('引擎子进程必须保留 stdin 管道，不得退化为 ignore（stdout 用于 FIREFLY_READY 快路径）', () => {
    expect(source).toMatch(/stdio:\s*\[\s*'pipe',\s*'pipe',\s*'ignore'\s*\]/)
  })

  it('必须以 ENGINE_WATCH_STDIN=1 声明宿主生命周期守护', () => {
    expect(source).toMatch(/ENGINE_WATCH_STDIN:\s*'1'/)
  })

  it('必须注入 FIREFLY_USER_DATA_DIR 以支撑 userData/run/engine-config.json 同源发现', () => {
    expect(source).toMatch(/FIREFLY_USER_DATA_DIR:\s*this\.userDataPath/)
  })

  it('必须注入 FIREFLY_LANGUAGE 并通过 --lang 参数透传当前展示语言', () => {
    expect(source).toMatch(/FIREFLY_LANGUAGE:\s*activeLanguage/)
    expect(source).toMatch(/`--lang=\$\{activeLanguage\}`/)
  })

  it('必须显式注入 APP_ENV 与开发态 FIREFLY_ENGINE_DEV，并在生产态清除脏开发标记与透传 WORKTREE_NAME', () => {
    expect(source).toMatch(/APP_ENV:\s*resolvedAppEnv/)
    expect(source).toMatch(/env\.FIREFLY_ENGINE_DEV\s*=\s*'1'/)
    expect(source).toMatch(/delete env\.FIREFLY_ENGINE_DEV/)
    expect(source).toMatch(/delete env\.OMNI_DEV_MODE/)
    expect(source).toMatch(/env\.WORKTREE_NAME\s*=\s*resolvedWorktreeName/)
  })
})
