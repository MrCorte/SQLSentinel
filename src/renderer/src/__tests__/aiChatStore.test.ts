import { describe, it, expect, beforeEach } from 'vitest'
import { chatHistory, useAiChatStore } from '../store/aiChatStore'

function getStore() {
  return useAiChatStore.getState()
}

beforeEach(() => {
  useAiChatStore.getState().clear()
})

describe('aiChatStore streaming state', () => {
  it('startStreaming clears streamingText and toolSteps', () => {
    const s = getStore()
    s.appendToken('leftover')
    s.addToolStep('old_tool')
    s.startStreaming()
    expect(getStore().streamingText).toBe('')
    expect(getStore().toolSteps).toHaveLength(0)
  })

  it('appendToken accumulates text', () => {
    const s = getStore()
    s.appendToken('Hello')
    s.appendToken(' world')
    expect(getStore().streamingText).toBe('Hello world')
  })

  it('addToolStep adds a running step', () => {
    const s = getStore()
    s.addToolStep('get_server_metrics')
    const steps = getStore().toolSteps
    expect(steps).toHaveLength(1)
    expect(steps[0]).toEqual({ name: 'get_server_metrics', status: 'running', output: undefined })
  })

  it('completeToolStep marks step done and adds output', () => {
    const s = getStore()
    s.addToolStep('get_server_metrics')
    s.completeToolStep('get_server_metrics', '{"cpu":90}')
    const step = getStore().toolSteps[0]
    expect(step.status).toBe('done')
    expect(step.output).toBe('{"cpu":90}')
  })

  it('finalizeStreaming moves streamingText to messages and clears streaming state', () => {
    const s = getStore()
    s.startStreaming()
    s.appendToken('Final answer')
    s.addToolStep('get_server_metrics')
    s.finalizeStreaming()
    const state = getStore()
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]).toMatchObject({ role: 'assistant', content: 'Final answer' })
    expect(state.streamingText).toBe('')
    expect(state.toolSteps).toHaveLength(0)
  })

  it('finalizeStreaming does nothing if streamingText is empty', () => {
    getStore().finalizeStreaming()
    expect(getStore().messages).toHaveLength(0)
  })

  it('resetStreaming surfaces a whitelisted error and clears streaming state', () => {
    const s = getStore()
    s.appendToken('partial')
    // "connection refused" matches the safe-error allowlist, so it is surfaced
    // verbatim rather than replaced by the generic redacted message.
    s.resetStreaming('Ollama connection refused')
    const state = getStore()
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].content).toContain('connection refused')
    expect(state.streamingText).toBe('')
    expect(state.toolSteps).toHaveLength(0)
  })

  it('resetStreaming redacts an unrecognized error to a generic message', () => {
    const s = getStore()
    s.appendToken('partial')
    s.resetStreaming('secret internal detail xyz')
    const state = getStore()
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0].content).not.toContain('secret internal detail xyz')
    expect(state.messages[0].content).toContain('AI provider error')
  })
})

describe('aiChatStore feedback', () => {
  it('addMessage assigns a stable id when none is provided', () => {
    const s = getStore()
    s.addMessage({ role: 'user', content: 'hi', ts: 1 })
    const msg = getStore().messages[0]
    expect(msg.id).toBeTruthy()
    expect(typeof msg.id).toBe('string')
  })

  it('setFeedback updates feedbackByMessageId', () => {
    const s = getStore()
    s.addMessage({ role: 'assistant', content: 'ans', ts: 1 })
    const msg = getStore().messages[0]
    s.setFeedback(msg.id, 1)
    expect(getStore().feedbackByMessageId[msg.id]).toBe(1)
    s.setFeedback(msg.id, -1)
    expect(getStore().feedbackByMessageId[msg.id]).toBe(-1)
  })

  it('clear resets feedbackByMessageId', () => {
    const s = getStore()
    s.addMessage({ role: 'assistant', content: 'a', ts: 1 })
    s.setFeedback(getStore().messages[0].id, 1)
    s.clear()
    expect(getStore().feedbackByMessageId).toEqual({})
  })

  it('finalizeStreaming produces messages with stable ids', () => {
    const s = getStore()
    s.startStreaming()
    s.appendToken('hello')
    s.finalizeStreaming()
    const msg = getStore().messages[0]
    expect(msg.id).toBeTruthy()
    expect(msg.role).toBe('assistant')
  })
})

describe('server recorded on chat messages', () => {
  beforeEach(() => useAiChatStore.getState().clear())

  it('gives the answer the server of its question', () => {
    const store = useAiChatStore.getState()
    store.addMessage({ role: 'user', content: 'chi blocca?', ts: 1, targetServerId: 'b' })
    store.appendToken('La sessione 57')
    store.finalizeStreaming()
    expect(chatHistory(useAiChatStore.getState().messages)).toEqual([
      { role: 'user', content: 'chi blocca?', targetServerId: 'b' },
      { role: 'assistant', content: 'La sessione 57', targetServerId: 'b' }
    ])
  })

  it('does the same for an error answer', () => {
    const store = useAiChatStore.getState()
    store.addMessage({ role: 'user', content: 'chi blocca?', ts: 1, targetServerId: 'b' })
    store.resetStreaming('timeout')
    expect(chatHistory(useAiChatStore.getState().messages)[1].targetServerId).toBe('b')
  })

  it('sends only the last six messages', () => {
    for (let i = 0; i < 8; i++)
      useAiChatStore.getState().addMessage({ role: 'user', content: String(i), ts: i })
    expect(chatHistory(useAiChatStore.getState().messages).map((m) => m.content)).toEqual([
      '2',
      '3',
      '4',
      '5',
      '6',
      '7'
    ])
  })
})
