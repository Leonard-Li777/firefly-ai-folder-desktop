import type { LeaseHandle, ResourceArbiter } from '@runtime/resource-arbiter'

export type InferenceLeaseOwner = 'queue' | 'channel_b'

export interface ActiveChannelBLease {
  signalId: string
  abortController: AbortController
  hardCancelable: boolean
  preemptedByQueue: boolean
  cancelRequested: boolean
  released: boolean
  arbiterLease: LeaseHandle
  releaseWaiters: Array<() => void>
}

/**
 * 开源构建最小降级存根（`@pro/hibernation/local-inference-lease`，真实实现位于 `apps/desktop/pro/src/hibernation/`）
 */
export class LocalInferenceLease {
  private static instance: LocalInferenceLease

  constructor(_arbiter?: ResourceArbiter) {}

  static getInstance(): LocalInferenceLease {
    if (!LocalInferenceLease.instance) {
      LocalInferenceLease.instance = new LocalInferenceLease()
    }
    return LocalInferenceLease.instance
  }

  isQueueActive(): boolean {
    return false
  }

  isChannelBActive(): boolean {
    return false
  }

  getActiveQueueLeaseId(): string | undefined {
    return undefined
  }

  async acquireForQueue(
    _waitTimeoutMs = 5_000
  ): Promise<{ acquired: boolean; leaseId?: string; release: () => void }> {
    return { acquired: true, release: () => {} }
  }

  tryAcquireForChannelB(
    _signalId: string,
    _options?: { hardCancelable?: boolean }
  ):
    | {
        acquired: true
        leaseId: string
        abortController: AbortController
        isPreemptedByQueue: () => boolean
        release: () => void
      }
    | { acquired: false; errorCode: 'ENGINE_BUSY' | 'GENERATION_ABORTED' } {
    return {
      acquired: true,
      leaseId: 'stub_channel_b_lease',
      abortController: new AbortController(),
      isPreemptedByQueue: () => false,
      release: () => {}
    }
  }

  cancelChannelB(_signalId: string): { cancelled: boolean; deferred?: boolean } {
    return { cancelled: false }
  }

  resetForTest(): void {}
}

export const localInferenceLease = LocalInferenceLease.getInstance()
