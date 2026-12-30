// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { AIPanel } from '../components/ai/AIPanel'
import { useAiChatStore } from '../store/aiChatStore'
import { useAppStore } from '../store/appStore'

type Event = Record<string, unknown>
type Options = { targetServerId?: string; requestId?: string }

const listeners = new Set<(ev: Event) => void>()
const aiAgentStream = vi.fn(async (_q: string, _h: unknown, _o: Options) => ({ ok: true }))
const aiAgentCancel = vi.fn(async () => {})
const requestId = (call: number) => aiAgentStream.mock.calls[call][2].requestId
// Like the IPC channel: every listener receives the events of every request
const push = (ev: Event) => act(() => [...listeners].forEach((l) => l(ev)))

async function ask(text: string, server: string) {
  useAppStore.setState({ selectedServerId: server })
  const input = screen.getByRole('textbox')
  fireEvent.change(input, { target: { value: text } })
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' })
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  listeners.clear()
  useAiChatStore.getState().clear()
  Element.prototype.scrollIntoView = vi.fn()
  Object.defineProperty(window, 'sqlSentinel', {
    configurable: true,
    value: {
      aiGetSettings: async () => ({ ok: false, error: '' }),
      aiCheck: async () => ({ ok: true, data: true }),
      aiAgentStream,
      aiAgentCancel,
      onAiStreamEvent: (l: (ev: Event) => void) => {
        listeners.add(l)
        return () => listeners.delete(l)
      }
    }
  })
  await act(async () => {
    render(<AIPanel open onClose={() => {}} />)
  })
})

afterEach(cleanup)

describe('AIPanel streaming', () => {
  it('records the selected server on the question and on its answer', async () => {
    await ask('chi blocca?', 'b')
    expect(aiAgentStream.mock.calls[0][2].targetServerId).toBe('b')
    push({ type: 'token', text: 'La 57', requestId: requestId(0) })
    // changing selection while the answer arrives must not relabel it
    act(() => useAppStore.setState({ selectedServerId: 'a' }))
    push({ type: 'done', requestId: requestId(0) })
    expect(useAiChatStore.getState().messages).toMatchObject([
      { role: 'user', targetServerId: 'b' },
      { role: 'assistant', content: 'La 57', targetServerId: 'b' }
    ])
  })

  it('never files a late answer of a cleared chat under the next question', async () => {
    await ask('chi blocca?', 'b')
    push({ type: 'token', text: 'La 57', requestId: requestId(0) })
    fireEvent.click(screen.getByLabelText('Clear AI chat history'))
    expect(aiAgentCancel).toHaveBeenCalledOnce()
    await ask('risolvi', 'a')
    expect(requestId(1)).not.toBe(requestId(0))
    push({ type: 'token', text: 'blocca la 57', requestId: requestId(0) })
    push({ type: 'done', requestId: requestId(0) })
    expect(useAiChatStore.getState().loading).toBe(true)
    push({ type: 'token', text: 'La 12', requestId: requestId(1) })
    push({ type: 'done', requestId: requestId(1) })
    expect(useAiChatStore.getState().messages.map((m) => [m.content, m.targetServerId])).toEqual([
      ['risolvi', 'a'],
      ['La 12', 'a']
    ])
  })
})
