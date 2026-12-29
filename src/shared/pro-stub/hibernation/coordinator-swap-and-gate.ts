import type {
  AdmissionToken,
  CancelSwapResult,
  DrainTransactionContext,
  GateRequest,
  HibernationLeaseHandle,
  LifecycleOperation,
  SwapCancelContext
} from '@runtime/hibernation/types'
import { CoordinatorProcessOpsMixin } from '@runtime/hibernation/module-hibernation-coordinator/coordinator-process-ops'

/**
 * 开源构建最小降级存根（`@pro/hibernation/coordinator-swap-and-gate`，真实实现位于 `apps/desktop/pro/src/hibernation/`）
 */
export abstract class CoordinatorSwapAndGateMixin extends CoordinatorProcessOpsMixin {
  async awaitAllInFlightOpsSettled(
    _targetId: string,
    _cancelCtx: SwapCancelContext,
    _timeoutMs = 15_000
  ): Promise<void> {}

  cancelInFlightEngineLeases(_targetId: string, _reason: string): void {}

  async waitForLeasesDrained(_targetId: string, _timeoutMs: number): Promise<boolean> {
    return true
  }

  async beginModelSwap(
    targetId: string,
    _nextModelId: string
  ): Promise<{ status: 'swapped'; generation: number }> {
    return { status: 'swapped', generation: this.runtimeStore.get(targetId)?.modelGeneration ?? 0 }
  }

  async cancelModelSwap(_targetId: string): Promise<CancelSwapResult> {
    return { status: 'no_swap_in_progress' }
  }

  tryAcquireAdmissionSlot(
    targetId: string,
    _epoch?: number,
    operation: LifecycleOperation = 'unload_retry'
  ): AdmissionToken | undefined {
    return this.beginLifecycleOperation(targetId, operation)
  }

  releaseAdmissionSlot(token?: AdmissionToken): void {
    this.endLifecycleOperation(token)
  }

  isClusterDrainSafe(_clusterId: 'analysis_suite' | 'tts_media'): boolean {
    return true
  }

  enqueueForTarget(req: GateRequest): Promise<HibernationLeaseHandle> {
    return Promise.resolve(this.acquireLeaseForRequest(req))
  }

  dispatchWaitingForTarget(_targetId: string, _error?: Error): void {}

  rejectAllForTarget(_targetId: string, _error: Error): number {
    return 0
  }

  clearDrain(_targetId: string, _ctx?: DrainTransactionContext): void {}

  guardBeforeIrreversibleDrain(_ctx: DrainTransactionContext): boolean {
    return false
  }

  async drainModuleTwoStage(_targetId: string): Promise<boolean> {
    return false
  }

  protected async ensureOmniGenerationAlignedAndGrant(
    req: GateRequest
  ): Promise<HibernationLeaseHandle> {
    return this.acquireLeaseForRequest(req)
  }

  async acquireStreamLease(
    req: GateRequest
  ): Promise<{ lease: HibernationLeaseHandle; signal: AbortSignal }> {
    const lease = await this.ensureOmniGenerationAlignedAndGrant(req)
    return {
      lease,
      signal: lease.abortController?.signal as AbortSignal
    }
  }

  async withHibernationGate<T>(
    req: GateRequest,
    fn: (lease: HibernationLeaseHandle, signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const lease = await this.ensureOmniGenerationAlignedAndGrant(req)
    try {
      return await fn(lease, lease.abortController?.signal as AbortSignal)
    } finally {
      lease.release()
    }
  }

  protected async enqueueOrGrant(req: GateRequest): Promise<HibernationLeaseHandle> {
    return this.acquireLeaseForRequest(req)
  }

  protected acquireLeaseForRequest(req: GateRequest): HibernationLeaseHandle {
    const abortCtrl = new AbortController()
    return {
      leaseId: `stub_lease_${Date.now()}`,
      targetId: req.targetId,
      clusterId: req.clusterId ?? 'analysis_suite',
      abortController: abortCtrl,
      release: () => {}
    } as HibernationLeaseHandle
  }
}
