import { describe, it, expect } from 'vitest'
import path from 'path'
// @ts-ignore CommonJS 脚本模块
import verifier from '../../../scripts/ci/verify-workflow-secrets-contract.cjs'

describe('verify-workflow-secrets-contract (v2.5 Slice V2-1 PR 3)', () => {
  it('真实仓库 release-orchestrator.yml 与所有被调用工作流的 secrets 三方严格对齐', () => {
    const desktopRoot = path.resolve(__dirname, '../../..')
    const res = verifier.verifyOrchestratorSecretsContract({ desktopRoot })
    expect(res.errors).toEqual([])
    expect(res.ok).toBe(true)
    expect(res.checkedCalls.length).toBeGreaterThanOrEqual(3)
  })
})
