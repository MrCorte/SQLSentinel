import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('../../../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))
const getAllStripped = vi.fn(() => [{ id: 'A', host: 'a', port: 1433 }])
vi.mock('../../../store/sqlserver/serverRepository', () => ({
  getAllStripped: () => getAllStripped()
}))
const findPendingBuckets = vi.fn(async () => [])
vi.mock('../../../store/sqlserver/telemetryDigestRepository', () => ({
  findPendingBuckets: (...a: unknown[]) => findPendingBuckets(...(a as [])),
  loadBucketSnapshots: vi.fn(),
  loadBucketAlerts: vi.fn(),
  loadBucketIncidents: vi.fn(),
  loadBaselineHistory: vi.fn(),
  insertDigest: vi.fn(),
  purgeOldDigests: vi.fn(async () => 0)
}))
vi.mock('../../embedder', () => ({ embedDocument: vi.fn(), packEmbedding: vi.fn() }))
vi.mock('../telemetryRetrieval', () => ({ onDigestInserted: vi.fn() }))

import { startDigestJob, stopDigestJob, runDigestJobOnce } from '../digestJob'

beforeEach(() => {
  vi.useFakeTimers()
  findPendingBuckets.mockClear()
})
afterEach(() => {
  stopDigestJob()
  vi.useRealTimers()
})

describe('digestJob lifecycle', () => {
  it('stopping within the first 30s cancels the scheduled initial run', async () => {
    startDigestJob()
    stopDigestJob()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(findPendingBuckets).not.toHaveBeenCalled()
  })

  it('runs after the initial delay when not stopped', async () => {
    startDigestJob()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(findPendingBuckets).toHaveBeenCalledTimes(1)
  })

  it('refuses manual runs after stop', async () => {
    startDigestJob()
    stopDigestJob()
    expect(await runDigestJobOnce()).toBe(0)
    expect(findPendingBuckets).not.toHaveBeenCalled()
  })
})
