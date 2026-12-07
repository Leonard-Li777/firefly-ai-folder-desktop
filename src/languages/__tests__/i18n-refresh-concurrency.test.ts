import { describe, it, expect, vi } from 'vitest'
import { VoerkaI18nScope } from '@voerkai18n/runtime'
import { installSerializedLanguageSwitch } from '../index'

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createTestScope(options?: { failLang?: string; jaDelayMs?: number }) {
  const scope = new VoerkaI18nScope({
    id: `test_scope_${Math.random().toString(36).slice(2)}`,
    library: true,
    languages: [
      { name: 'zh-CN', title: '简体中文', default: true, active: true },
      { name: 'en-US', title: 'English' },
      { name: 'ja-JP', title: '日本語' }
    ],
    messages: {
      'zh-CN': { hello: '你好' },
      'en-US': async () => {
        if (options?.failLang === 'en-US') {
          throw new Error('simulated load failure')
        }
        await new Promise(resolve => setTimeout(resolve, 25))
        return { hello: 'Hello' }
      },
      'ja-JP': async () => {
        if (options?.failLang === 'ja-JP') {
          throw new Error('simulated load failure')
        }
        await new Promise(resolve => setTimeout(resolve, options?.jaDelayMs ?? 10))
        return { hello: 'こんにちは' }
      }
    }
  })
  return scope
}

describe('installSerializedLanguageSwitch (VoerkaI18n 并发 refresh 竞态防护)', () => {
  it('安装串行锁后并发 refresh 全部安全收敛且重复安装幂等', async () => {
    const scope = createTestScope()
    installSerializedLanguageSwitch(scope as any)
    // 幂等重复安装不得叠加包装
    installSerializedLanguageSwitch(scope as any)

    const results = await Promise.all([
      scope.refresh('en-US'),
      scope.refresh('ja-JP'),
      scope.refresh('en-US')
    ])

    expect(results).toEqual(['en-US', 'ja-JP', 'en-US'])
    expect(scope.activeLanguage).toBe('en-US')
  })

  it('并发 change() 按顺序串行执行，不抛出 _refreshSignal 未定义错误', async () => {
    const scope = createTestScope()
    installSerializedLanguageSwitch(scope as any)

    const results = await Promise.all([
      scope.change('en-US'),
      scope.change('ja-JP'),
      scope.change('zh-CN'),
      scope.change('ja-JP')
    ])

    expect(results).toEqual(['en-US', 'ja-JP', 'zh-CN', 'ja-JP'])
    expect(scope.activeLanguage).toBe('ja-JP')
  })

  it('ABA 并发切换（zh-CN -> 慢 ja-JP -> zh-CN）在临界区内判重，最终正确回切至 zh-CN', async () => {
    const scope = createTestScope({ jaDelayMs: 40 })
    installSerializedLanguageSwitch(scope as any)

    const [first, second] = await Promise.all([scope.change('ja-JP'), scope.change('zh-CN')])

    expect(first).toBe('ja-JP')
    expect(second).toBe('zh-CN')
    expect(scope.activeLanguage).toBe('zh-CN')
  })

  it('change() 与 refresh() 混合并发交错调用时既不死锁也不触发 TypeError', async () => {
    const scope = createTestScope()
    installSerializedLanguageSwitch(scope as any)

    const results = await Promise.all([
      scope.change('en-US'),
      scope.refresh('ja-JP'),
      scope.change('zh-CN')
    ])

    expect(results).toEqual(['en-US', 'ja-JP', 'zh-CN'])
    expect(scope.activeLanguage).toBe('zh-CN')
  })

  it('前一次 change/refresh 抛错后队列自动恢复，后续切换不受阻塞', async () => {
    let shouldFail = true
    const mockScope: any = {
      activeLanguage: 'zh-CN',
      messages: { 'zh-CN': {}, 'en-US': {} },
      refresh: vi.fn(async (lang?: string) => {
        if (shouldFail) {
          shouldFail = false
          throw new Error('transient refresh error')
        }
        mockScope.activeLanguage = lang
        return lang
      }),
      change: vi.fn(async (lang: string) => mockScope.refresh(lang))
    }

    installSerializedLanguageSwitch(mockScope)

    const first = mockScope.change('en-US')
    const second = mockScope.change('en-US')

    await expect(first).rejects.toThrow('transient refresh error')
    await expect(second).resolves.toBe('en-US')
    expect(mockScope.activeLanguage).toBe('en-US')
  })

  it('语言包加载失败触发内部 fallback 递归 refresh({ fallback: true }) 时不会发生死锁', async () => {
    const scope = createTestScope({ failLang: 'en-US' })
    installSerializedLanguageSwitch(scope as any)

    const finalLang = await scope.refresh('en-US')
    expect(finalLang).toBe('zh-CN')
    expect(scope.activeLanguage).toBe('zh-CN')
  })

  it('若构造期 _initRefresh 仍有未释放的 _refreshSignal，后续 refresh 会先等待 changing() 完成', async () => {
    const gate = createDeferred<void>()
    const events: string[] = []

    const mockScope: any = {
      _refreshSignal: () => gate.promise,
      changing: vi.fn(async () => {
        events.push('wait-changing-start')
        await gate.promise
        mockScope._refreshSignal = undefined
        events.push('wait-changing-end')
      }),
      refresh: vi.fn(async (lang?: string) => {
        events.push(`refresh:${lang}`)
        return lang
      })
    }

    installSerializedLanguageSwitch(mockScope)

    const p = mockScope.refresh('en-US')
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(events).toEqual(['wait-changing-start'])
    gate.resolve()

    await expect(p).resolves.toBe('en-US')
    expect(events).toEqual(['wait-changing-start', 'wait-changing-end', 'refresh:en-US'])
    expect(mockScope.changing).toHaveBeenCalledWith(5000)
  })

  it('若 changing() 超时返回后 _refreshSignal 仍未释放，必须抛错中止而非并发重入', async () => {
    const originalRefresh = vi.fn(async (lang?: string) => lang)
    const mockScope: any = {
      _refreshSignal: () => Promise.resolve(),
      changing: vi.fn(async () => undefined),
      refresh: originalRefresh
    }

    installSerializedLanguageSwitch(mockScope)

    await expect(mockScope.refresh('en-US')).rejects.toThrow(
      'Timed out waiting for in-flight language refresh'
    )
    expect(originalRefresh).not.toHaveBeenCalled()
  })
})
