/**
 * 通用文件下载与资源解压服务 — 双轨源路由器与 429 冷却策略
 */

export function isSourceCooledDown(until: number, now = Date.now()): boolean {
  return until > now && until - now <= 15 * 60 * 1000
}

export class DualTrackSourceRouter {
  private sourcesState = new Map<
    string,
    {
      concurrency: number
      cooldownUntil: number
      consecutive429Count: number
      consecutiveSuccessCount: number
    }
  >()

  getConcurrency(url: string, defaultConcurrency = 8): number {
    return this.sourcesState.get(url)?.concurrency ?? defaultConcurrency
  }

  isCooling(url: string, now = Date.now()): boolean {
    const state = this.sourcesState.get(url)
    if (!state) return false
    return isSourceCooledDown(state.cooldownUntil, now)
  }

  handle429(
    url: string,
    retryAfterSeconds?: number,
    now = Date.now()
  ): {
    newConcurrency: number
    cooledDown: boolean
    cooldownUntil: number
  } {
    let state = this.sourcesState.get(url)
    if (!state) {
      state = {
        concurrency: 8,
        cooldownUntil: 0,
        consecutive429Count: 0,
        consecutiveSuccessCount: 0
      }
      this.sourcesState.set(url, state)
    }

    state.consecutive429Count++
    state.consecutiveSuccessCount = 0
    if (state.concurrency > 1) {
      // AIMD 乘性减并发 8 -> 4 -> 2 -> 1
      state.concurrency = Math.max(1, Math.floor(state.concurrency / 2))
      return {
        newConcurrency: state.concurrency,
        cooledDown: false,
        cooldownUntil: 0
      }
    }

    // 单并发下再次 429 -> 进入 15 分钟冷却
    const delayMs =
      retryAfterSeconds && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : 15 * 60 * 1000
    state.cooldownUntil = now + Math.min(delayMs, 15 * 60 * 1000)
    return {
      newConcurrency: 1,
      cooledDown: true,
      cooldownUntil: state.cooldownUntil
    }
  }

  recordSuccess(url: string): void {
    const state = this.sourcesState.get(url)
    if (state) {
      state.consecutive429Count = 0
      state.cooldownUntil = 0
      state.consecutiveSuccessCount++
      // AIMD 加性增：每连续成功 4 个块逐步恢复并发上限至 8，避免偶发抖动后并发永久锁死
      if (state.concurrency < 8 && state.consecutiveSuccessCount >= 4) {
        state.concurrency = Math.min(8, state.concurrency + 1)
        state.consecutiveSuccessCount = 0
      }
    }
  }

  reportFailure(url: string, failureReason?: string, now = Date.now()): void {
    let state = this.sourcesState.get(url)
    if (!state) {
      state = {
        concurrency: 8,
        cooldownUntil: 0,
        consecutive429Count: 0,
        consecutiveSuccessCount: 0
      }
      this.sourcesState.set(url, state)
    }
    state.consecutiveSuccessCount = 0
    if (state.concurrency > 1) {
      state.concurrency = Math.max(1, Math.floor(state.concurrency / 2))
    } else {
      // 连续失败进入 3 分钟冷却，让其他备用镜像源优先处理
      state.cooldownUntil = now + 3 * 60 * 1000
    }
  }

  selectBestSource(
    urls: readonly string[],
    now = Date.now()
  ): { url: string; concurrency: number } {
    if (urls.length === 0) {
      throw new Error('No candidate URLs provided')
    }

    // 1. 查找未冷却的源
    for (const url of urls) {
      if (!this.isCooling(url, now)) {
        return {
          url,
          concurrency: this.getConcurrency(url, 8)
        }
      }
    }

    // 2. 全源冷却保底：若所有源均处于冷却中，选择 cooldownUntil 最早到期的源解除冷却，并以单并发（concurrency = 1）重试，严禁全源死锁挂起
    let earliestUrl = urls[0]
    let earliestUntil = this.sourcesState.get(earliestUrl)?.cooldownUntil ?? Infinity
    for (const url of urls) {
      const until = this.sourcesState.get(url)?.cooldownUntil ?? Infinity
      if (until < earliestUntil) {
        earliestUntil = until
        earliestUrl = url
      }
    }

    return {
      url: earliestUrl,
      concurrency: 1
    }
  }
}
