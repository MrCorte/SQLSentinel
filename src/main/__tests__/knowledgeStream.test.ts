import { describe, it, expect, vi } from 'vitest'

const { handlers, langGraphStream } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  langGraphStream: vi.fn()
}))
vi.mock('../ipc/handleWrapper', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn),
  safeError: (err: unknown) => String(err),
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}))
vi.mock('../ai/langGraphAgent', () => ({ langGraphStream }))
vi.mock('../ai/providers', () => ({}))
vi.mock('../store/sqlserver/knowledgeRepository', () => ({}))
vi.mock('../ai/embedder', () => ({}))
vi.mock('../ai/feedbackIndex', () => ({ preWarm: vi.fn() }))
vi.mock('../ai/responseCache', () => ({}))
vi.mock('../store/sqlserver/aiFeedbackRepository', () => ({ hashQuestion: vi.fn() }))

import { registerKnowledgeHandlers } from '../ipc/handlers/knowledge.ipc'
import { IpcChannel } from '../ipc/types'

describe('AI_AGENT_STREAM', () => {
  it('tags every event with the id of its request, including a late failure', async () => {
    langGraphStream.mockImplementation(async (_q, _h, onEvent) => {
      onEvent({ type: 'token', text: 'ciao' })
      throw new Error('boom')
    })
    registerKnowledgeHandlers()
    const send = vi.fn()
    const sender = { isDestroyed: () => false, send }
    await handlers.get(IpcChannel.AI_AGENT_STREAM)!({ sender }, 'q', [], { requestId: 'r1' })
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2))
    expect(send.mock.calls.map((c) => [c[1].type, c[1].requestId])).toEqual([
      ['token', 'r1'],
      ['error', 'r1']
    ])
  })
})
