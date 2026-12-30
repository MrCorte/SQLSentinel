import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const mockProviderStream = vi.fn()
const mockProviderHealth = vi.fn(async () => true)
vi.mock('../providers', () => ({
  getProvider: vi.fn(() => ({
    name: 'claude',
    model: 'claude-test',
    health: mockProviderHealth,
    stream: mockProviderStream
  }))
}))
vi.mock('../../store/sqlserver/serverRepository', () => ({
  getAll: vi.fn(() => []),
  getAllStripped: vi.fn(() => [])
}))
vi.mock('../../store/sqlserver/metricsRepository', () => ({
  findLastNBulk: vi.fn(async () => ({}))
}))
vi.mock('../../metricsWorker', () => ({
  getAlerts: vi.fn(() => []),
  getHistoryAll: vi.fn(() => ({}))
}))
vi.mock('../../store/sqlserver/knowledgeRepository', () => ({
  searchFts: vi.fn(async () => []),
  semanticSearch: vi.fn(async () => [
    { title: 'Mock Semantic', text: 'Relevant semantic result.', score: 0.82 }
  ]),
  warmupEmbedder: vi.fn(async () => {})
}))
vi.mock('../../store/sqlserver/settingsRepository', () => ({
  getRawSetting: vi.fn(async () => null)
}))
vi.mock('../actionTools', () => ({ buildServerActionTools: vi.fn(() => []) }))
vi.mock('../telemetry/telemetryRetrieval', () => ({
  // match semplice per nome host, sufficiente per i test di scope
  matchServers: (q: string, servers: { host: string }[]) =>
    servers.filter((s) => q.toLowerCase().includes(s.host.split('.')[0].toLowerCase())),
  retrieveTelemetry: vi.fn(async (question: string) => ({
    block: /ieri|yesterday/i.test(question)
      ? '[2026-11-11 14:00–15:00] prod01 — blocking up to 6 sessions ⚠ ANOMALIES: blocking'
      : '',
    display: 'mock telemetry',
    temporal: /ieri|yesterday/i.test(question),
    windowDigests: 1,
    anomalous: 1,
    precedents: []
  }))
}))
import { langGraphAsk, langGraphStream, abortActiveStream } from '../langGraphAgent'
import * as serverStore from '../../store/sqlserver/serverRepository'
import * as metricsRepository from '../../store/sqlserver/metricsRepository'
import { buildServerActionTools } from '../actionTools'
import type { AiStreamEvent } from '../../ipc/types'

beforeEach(() => {
  vi.clearAllMocks()
  mockProviderHealth.mockResolvedValue(true)
  mockProviderStream.mockImplementation(async (req) => {
    req.onEvent({ type: 'token', text: 'Hello world' })
    req.onEvent({ type: 'done' })
  })
})

describe('langGraphStream', () => {
  it('langGraphAsk returns text from the configured provider path', async () => {
    const answer = await langGraphAsk('test', [])

    expect(answer).toBe('Hello world')
    expect(mockProviderStream).toHaveBeenCalledOnce()
  })

  it('emits token events for LLM output', async () => {
    const events: AiStreamEvent[] = []
    await langGraphStream('test', [], (e) => events.push(e))

    expect(events).toContainEqual({ type: 'token', text: 'Hello world' })
    expect(events[events.length - 1]).toEqual({ type: 'done' })
  })

  it('streams through the configured provider instead of hardcoded Ollama', async () => {
    const events: AiStreamEvent[] = []
    await langGraphStream('test', [], (e) => events.push(e))

    expect(mockProviderHealth).toHaveBeenCalledOnce()
    expect(mockProviderStream).toHaveBeenCalledOnce()
    expect(mockProviderStream.mock.calls[0][0].systemPrompt).toContain('SQL Server DBA assistant')
  })

  it('emits tool_start and tool_end for all five parallel tools', async () => {
    const events: AiStreamEvent[] = []
    await langGraphStream('test', [], (e) => events.push(e))

    const toolNames = events
      .filter((e) => e.type === 'tool_start')
      .map((e) => (e as { type: 'tool_start'; name: string }).name)
    expect(toolNames).toContain('get_server_metrics')
    expect(toolNames).toContain('get_recent_alerts')
    expect(toolNames).toContain('knowledge_retrieval')
    expect(toolNames).toContain('get_slow_queries')
    expect(toolNames).toContain('get_server_notes')
  })

  it('injects <<KNOWLEDGE>> block when semantic search returns results', async () => {
    await langGraphStream('blocking query', [], () => {})

    const systemPrompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('<<KNOWLEDGE>>')
    expect(systemPrompt).toContain('Mock Semantic')
  })

  it('injects <<TELEMETRY_HISTORY>> for temporal questions and calls the telemetry tool', async () => {
    const events: AiStreamEvent[] = []
    await langGraphStream('perché ieri era lento?', [], (e) => events.push(e))

    const toolNames = events
      .filter((e) => e.type === 'tool_start')
      .map((e) => (e as { name: string }).name)
    expect(toolNames).toContain('telemetry_history')
    const systemPrompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).toContain('<<TELEMETRY_HISTORY>>')
    expect(systemPrompt).toContain('blocking up to 6 sessions')
    // blocco temporale vicino alla fine: dopo SERVER_METRICS/RECENT_ALERTS se presenti
    expect(systemPrompt.indexOf('<<TELEMETRY_HISTORY>>')).toBeGreaterThan(
      systemPrompt.indexOf('Context:')
    )
  })

  it('omits <<TELEMETRY_HISTORY>> when the retriever has nothing', async () => {
    await langGraphStream('show blocking sessions', [], () => {})
    const systemPrompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
    expect(systemPrompt).not.toContain('<<TELEMETRY_HISTORY>>')
  })

  describe('scoped context (prompt size)', () => {
    const mkServer = (i: number) => ({ id: `id-${i}`, host: `srv${i}.corp`, port: 1433 })
    const mkSnap = (cpu: number, blocked = 0) => ({
      collectedAt: new Date(),
      instanceInfo: { cpuUsagePercent: cpu, memoryUsedMb: 1, memoryTargetMb: 2 },
      activeSessions: Array.from({ length: blocked }, () => ({ blockingSessionId: 1 })),
      databases: [],
      topQueries: [
        {
          queryText: 'SELECT heavy FROM t',
          executionCount: 5,
          totalElapsedTimeMs: 999,
          avgCpuTimeMs: 10
        }
      ]
    })

    beforeEach(() => {
      const servers = Array.from({ length: 8 }, (_, i) => mkServer(i))
      vi.mocked(serverStore.getAllStripped).mockReturnValue(servers as never)
      const bulk: Record<string, unknown[]> = {}
      servers.forEach((s, i) => (bulk[s.id] = [mkSnap(i === 3 ? 95 : 10, i === 5 ? 4 : 0)]))
      vi.mocked(metricsRepository.findLastNBulk).mockResolvedValue(bulk as never)
    })

    afterEach(() => {
      vi.mocked(serverStore.getAllStripped).mockReturnValue([])
      vi.mocked(metricsRepository.findLastNBulk).mockResolvedValue({})
    })

    it('fleet-wide: lists only servers with issues plus a summary, in one storage read', async () => {
      await langGraphStream('show blocking sessions', [], () => {})
      const prompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
      expect(prompt).toContain('srv3.corp:1433')
      expect(prompt).toContain('srv5.corp:1433')
      expect(prompt).not.toContain('srv1.corp:1433')
      expect(prompt).toContain('6 healthy (not listed)')
      // metrics + slow queries share a single read
      expect(metricsRepository.findLastNBulk).toHaveBeenCalledTimes(1)
    })

    it('skips SLOW_QUERIES for non-performance questions', async () => {
      await langGraphStream('show blocking sessions', [], () => {})
      const prompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
      expect(prompt).not.toContain('<<SLOW_QUERIES>>')
    })

    it('withholds fix tools when the question names a server other than the selected one', async () => {
      await langGraphStream('perché srv2 è lento?', [], () => {}, { targetServerId: 'id-1' })
      expect(buildServerActionTools).not.toHaveBeenCalled()
      const prompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
      expect(prompt).toContain('Remediation tools are NOT available')
      expect(mockProviderStream.mock.calls[0][0].tools).toEqual([])
    })

    it('withholds fix tools when the question names the selected server together with another one', async () => {
      await langGraphStream('confronta srv1 e srv2: chi blocca?', [], () => {}, {
        targetServerId: 'id-1'
      })
      const request = mockProviderStream.mock.calls[0][0]
      // Both servers are in the context, so a session id could come from either one
      expect(request.systemPrompt).toContain('srv1.corp:1433')
      expect(request.systemPrompt).toContain('srv2.corp:1433')
      expect(buildServerActionTools).not.toHaveBeenCalled()
      expect(request.tools).toEqual([])
      expect(request.systemPrompt).toContain('Remediation tools are NOT available')
    })

    it('withholds fix tools when two instances share the named host', async () => {
      vi.mocked(serverStore.getAllStripped).mockReturnValue([
        { id: 'a', host: 'srv1.corp', port: 1433 },
        { id: 'b', host: 'srv1.corp', port: 1434 }
      ] as never)
      await langGraphStream('perché srv1 è bloccato?', [], () => {}, { targetServerId: 'a' })
      expect(buildServerActionTools).not.toHaveBeenCalled()
      expect(mockProviderStream.mock.calls[0][0].tools).toEqual([])
    })

    it('keeps fix tools when the question is about the selected server', async () => {
      await langGraphStream('perché srv2 è lento?', [], () => {}, { targetServerId: 'id-2' })
      expect(buildServerActionTools).toHaveBeenCalledWith('id-2', expect.any(Function))
      const prompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
      expect(prompt).not.toContain('Remediation tools are NOT available')
    })

    it('keeps fix tools when the question names no server', async () => {
      await langGraphStream('show blocking sessions', [], () => {}, { targetServerId: 'id-1' })
      expect(buildServerActionTools).toHaveBeenCalledWith('id-1', expect.any(Function))
    })

    describe('chat history when fix tools are active', () => {
      const turn = (question: string, answer: string, targetServerId?: string) => [
        { role: 'user' as const, content: question, targetServerId },
        { role: 'assistant' as const, content: answer, targetServerId }
      ]
      const sent = () => mockProviderStream.mock.calls[0][0]
      const sentText = () => JSON.stringify(sent().messages)

      it('drops turns made while another server was selected, even if no server is named', async () => {
        const history = turn('chi blocca?', 'La sessione 57 blocca le altre', 'id-2')
        await langGraphStream('risolvi', history, () => {}, { targetServerId: 'id-1' })
        expect(buildServerActionTools).toHaveBeenCalledWith('id-1', expect.any(Function))
        expect(sentText()).not.toContain('57')
        expect(sent().messages).toEqual([{ role: 'user', content: 'risolvi' }])
        expect(sent().systemPrompt).toContain('Earlier messages about other servers were left out')
      })

      it('drops turns with no selected server and turns that do not say which one', async () => {
        const history = [
          ...turn('quali server hanno problemi?', 'Blocca la sessione 57'),
          { role: 'user' as const, content: 'e poi?' },
          { role: 'assistant' as const, content: 'Anche la 58' }
        ]
        await langGraphStream('risolvi', history, () => {}, { targetServerId: 'id-1' })
        expect(sent().messages).toEqual([{ role: 'user', content: 'risolvi' }])
      })

      it('drops the whole turn when its question or answer names another server', async () => {
        const history = [
          ...turn('chi blocca su srv2?', 'La sessione 57', 'id-1'),
          ...turn('altro?', 'Su srv3 la sessione 58', 'id-1')
        ]
        await langGraphStream('risolvi', history, () => {}, { targetServerId: 'id-1' })
        expect(sent().messages).toEqual([{ role: 'user', content: 'risolvi' }])
      })

      it('keeps turns about the selected server, also after a detour on another one', async () => {
        const history = [
          ...turn('chi blocca?', 'La sessione 12', 'id-1'),
          ...turn('e qui?', 'La sessione 57', 'id-2'),
          ...turn('e su srv2?', 'La sessione 58', 'id-2')
        ]
        await langGraphStream('risolvi', history, () => {}, { targetServerId: 'id-1' })
        expect(sent().messages).toEqual([
          { role: 'user', content: 'chi blocca?' },
          { role: 'assistant', content: 'La sessione 12' },
          { role: 'user', content: 'risolvi' }
        ])
      })

      it('drops an answer whose question was cut off, because it may have named another server', async () => {
        const history = [
          { role: 'assistant' as const, content: 'La sessione 57', targetServerId: 'id-1' },
          ...turn('chi blocca?', 'La sessione 12', 'id-1')
        ]
        await langGraphStream('risolvi', history, () => {}, { targetServerId: 'id-1' })
        expect(sentText()).not.toContain('57')
        expect(sentText()).toContain('12')
        // cut off by the length limit, not because of another server
        expect(sent().systemPrompt).not.toContain('were left out')
      })

      it('says nothing about left out messages when none were', async () => {
        await langGraphStream('risolvi', turn('chi blocca?', 'La 12', 'id-1'), () => {}, {
          targetServerId: 'id-1'
        })
        expect(sent().systemPrompt).not.toContain('were left out')
      })

      it('sends the full history when fix tools are not available', async () => {
        const history = turn('chi blocca?', 'La sessione 57', 'id-2')
        await langGraphStream('spiega meglio', history, () => {})
        expect(sentText()).toContain('57')
        expect(sent().messages[0]).toEqual({ role: 'user', content: 'chi blocca?' })
      })
    })

    it('includes SLOW_QUERIES for performance questions, scoped to the named server', async () => {
      await langGraphStream('perché srv2 è lento?', [], () => {})
      const prompt = mockProviderStream.mock.calls[0][0].systemPrompt as string
      expect(prompt).toContain('<<SLOW_QUERIES>>')
      expect(prompt).toContain('srv2.corp:1433')
      expect(prompt).not.toContain('srv3.corp:1433')
      expect(metricsRepository.findLastNBulk).toHaveBeenCalledWith(['id-2'], 1)
    })
  })

  it('emits error event when LLM stream throws', async () => {
    mockProviderStream.mockImplementation(async () => {
      throw new Error('Provider down')
    })

    const events: AiStreamEvent[] = []
    await langGraphStream('test', [], (e) => events.push(e))

    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      message: 'Provider down'
    })
  })

  it('stops emitting tokens once abortActiveStream() is called mid-stream', async () => {
    mockProviderStream.mockImplementation(async (req) => {
      req.onEvent({ type: 'token', text: 'before' })
      abortActiveStream()
      if (!req.signal.aborted) {
        req.onEvent({ type: 'token', text: 'after' })
      }
    })

    const events: AiStreamEvent[] = []
    await langGraphStream('test', [], (e) => events.push(e))

    const tokens = events
      .filter((e) => e.type === 'token')
      .map((e) => (e as { type: 'token'; text: string }).text)
    // 'before' may or may not arrive depending on tool ordering; 'after' must not.
    expect(tokens).not.toContain('after')
  })
})
