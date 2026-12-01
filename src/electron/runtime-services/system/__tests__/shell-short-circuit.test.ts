import { describe, it, expect } from 'vitest'
import { evaluateShellShortCircuit, type BundledBuildIdentity } from '../shell-short-circuit'

const LOCAL_ID: BundledBuildIdentity = {
  schemaVersion: 2,
  version: '4.0.0',
  shellBuildSha: 'a'.repeat(40),
  publicResourcesSha: '1'.repeat(40),
  privateContentSha: 'c'.repeat(64),
  privateResourcesCommitSha: '2'.repeat(40),
  releaseSnapshotId: '3'.repeat(64),
  builtAt: '2026-12-01T00:00:00.000Z'
}

describe('AC-10: evaluateShellShortCircuit（分平台复合短路 6 交叉场景）', () => {
  it('① 同壳同本平台 priv（改别平台不误触发）-> hot-engine-only', () => {
    const decision = evaluateShellShortCircuit({
      localIdentity: LOCAL_ID,
      currentPlatform: 'win32-x64',
      remoteVersion: '4.0.1',
      remoteSchemaVersion: 2,
      remoteShellBuildSha: 'a'.repeat(40),
      remotePrivateContentShaByPlatform: {
        'win32-x64': 'c'.repeat(64),
        'darwin-arm64': 'f'.repeat(64)
      },
      remoteMinVersion: '0.0.0',
      needsShellUpgrade: false,
      isManual: false,
      hasBrokenEngine: false
    })
    expect(decision).toEqual({
      action: 'hot-engine-only',
      reason: 'same_shell_and_private_content'
    })
  })

  it('② 改本平台 priv -> full-upgrade (private_content_changed)', () => {
    const decision = evaluateShellShortCircuit({
      localIdentity: LOCAL_ID,
      currentPlatform: 'win32-x64',
      remoteVersion: '4.0.1',
      remoteSchemaVersion: 2,
      remoteShellBuildSha: 'a'.repeat(40),
      remotePrivateContentShaByPlatform: { 'win32-x64': 'd'.repeat(64) },
      remoteMinVersion: '0.0.0',
      needsShellUpgrade: false,
      isManual: false,
      hasBrokenEngine: false
    })
    expect(decision).toEqual({ action: 'full-upgrade', reason: 'private_content_changed' })
  })

  it('③ minVersion > local -> full-upgrade (mandatory_min_version)', () => {
    const decision = evaluateShellShortCircuit({
      localIdentity: LOCAL_ID,
      currentPlatform: 'win32-x64',
      remoteVersion: '4.0.1',
      remoteSchemaVersion: 2,
      remoteShellBuildSha: 'a'.repeat(40),
      remotePrivateContentShaByPlatform: { 'win32-x64': 'c'.repeat(64) },
      remoteMinVersion: '4.0.1',
      needsShellUpgrade: false,
      isManual: false,
      hasBrokenEngine: false
    })
    expect(decision).toEqual({ action: 'full-upgrade', reason: 'mandatory_min_version' })
  })

  it('④ minVersion 非法 -> 抛 ERR_LATEST_MINVERSION_INVALID (Fail-Closed)', () => {
    expect(() =>
      evaluateShellShortCircuit({
        localIdentity: LOCAL_ID,
        currentPlatform: 'win32-x64',
        remoteVersion: '4.0.1',
        remoteSchemaVersion: 2,
        remoteShellBuildSha: 'a'.repeat(40),
        remotePrivateContentShaByPlatform: { 'win32-x64': 'c'.repeat(64) },
        remoteMinVersion: 'invalid',
        needsShellUpgrade: false,
        isManual: false,
        hasBrokenEngine: false
      })
    ).toThrow(/ERR_LATEST_MINVERSION_INVALID/)
  })

  it('⑤ needsShellUpgrade=true -> full-upgrade (engine_requires_newer_shell)', () => {
    const decision = evaluateShellShortCircuit({
      localIdentity: LOCAL_ID,
      currentPlatform: 'win32-x64',
      remoteVersion: '4.0.1',
      remoteSchemaVersion: 2,
      remoteShellBuildSha: 'a'.repeat(40),
      remotePrivateContentShaByPlatform: { 'win32-x64': 'c'.repeat(64) },
      remoteMinVersion: '0.0.0',
      needsShellUpgrade: true,
      isManual: false,
      hasBrokenEngine: false
    })
    expect(decision).toEqual({ action: 'full-upgrade', reason: 'engine_requires_newer_shell' })
  })

  it('⑥ 远端版本 <= 本地版本 -> not-available (remote_not_newer) & 缺失平台键保守整包', () => {
    expect(
      evaluateShellShortCircuit({
        localIdentity: LOCAL_ID,
        currentPlatform: 'win32-x64',
        remoteVersion: '4.0.0',
        remoteSchemaVersion: 2,
        remoteShellBuildSha: 'a'.repeat(40),
        remotePrivateContentShaByPlatform: { 'win32-x64': 'c'.repeat(64) },
        remoteMinVersion: '0.0.0',
        needsShellUpgrade: false,
        isManual: false,
        hasBrokenEngine: false
      })
    ).toEqual({ action: 'not-available', reason: 'remote_not_newer' })

    expect(
      evaluateShellShortCircuit({
        localIdentity: LOCAL_ID,
        currentPlatform: 'win32-x64',
        remoteVersion: '4.0.1',
        remoteSchemaVersion: 2,
        remoteShellBuildSha: 'a'.repeat(40),
        remotePrivateContentShaByPlatform: { 'darwin-arm64': 'c'.repeat(64) },
        remoteMinVersion: '0.0.0',
        needsShellUpgrade: false,
        isManual: false,
        hasBrokenEngine: false
      })
    ).toEqual({ action: 'full-upgrade', reason: 'private_content_changed' })
  })
})
