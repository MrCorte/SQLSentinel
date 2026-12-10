import { describe, it, expect, vi, beforeEach } from 'vitest'

const handlers = new Map<string, (...a: unknown[]) => unknown>()
vi.mock('../../handleWrapper', () => ({
  handle: (ch: string, fn: (...a: unknown[]) => unknown) => handlers.set(ch, fn),
  safeError: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  log: { warn: vi.fn(), error: vi.fn(), info: vi.fn() }
}))
const getSession = vi.fn()
vi.mock('../../../authService', () => ({ getSession: () => getSession() }))
vi.mock('../../../store/sqlserver/ragTraceRepository', () => ({
  listTraces: vi.fn(async () => [])
}))
vi.mock('../../../utils/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() })
}))

import { registerRagObservabilityHandlers } from '../ragObservability.ipc'
import { IpcChannel } from '../../types'

beforeEach(() => {
  handlers.clear()
  registerRagObservabilityHandlers()
})

describe('RAG observability IPC access control', () => {
  it.each([IpcChannel.AI_RAG_LIST_TRACES, IpcChannel.AI_RAG_STATS])(
    '%s is admin-only',
    async (ch) => {
      getSession.mockReturnValue({ username: 'op', role: 'operator' })
      const res = (await handlers.get(ch)!({}, {})) as { ok: boolean; error?: string }
      expect(res).toEqual({ ok: false, error: 'FORBIDDEN' })

      getSession.mockReturnValue({ username: 'admin', role: 'admin' })
      const ok = (await handlers.get(ch)!({}, {})) as { ok: boolean }
      expect(ok.ok).toBe(true)
    }
  )
})
