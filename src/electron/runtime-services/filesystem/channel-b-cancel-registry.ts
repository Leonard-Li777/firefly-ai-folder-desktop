/**
 * 通道 B 乱序取消注册表（60s TTL，供 LocalInferenceLease 薄 Facade 复用）
 */

export const PENDING_CANCEL_TTL_MS = 60_000

export class ChannelBCancelRegistry {
  private readonly pending = new Map<string, number>()

  prune(now = Date.now()): void {
    for (const [id, expiresAt] of this.pending.entries()) {
      if (expiresAt <= now) {
        this.pending.delete(id)
      }
    }
  }

  consume(signalId: string, now = Date.now()): boolean {
    this.prune(now)
    if (!this.pending.has(signalId)) return false
    this.pending.delete(signalId)
    return true
  }

  defer(signalId: string, now = Date.now()): void {
    this.prune(now)
    this.pending.set(signalId, now + PENDING_CANCEL_TTL_MS)
  }

  clear(): void {
    this.pending.clear()
  }
}
