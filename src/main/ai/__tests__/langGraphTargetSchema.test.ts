// TARGET_SCHEMA deve riguardare lo stesso server di metriche, alert e query lente.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockProviderStream = vi.fn()
vi.mock('../providers', () => ({
  getProvider: vi.fn(() => ({
    name: 'claude',
    model: 'claude-test',
    health: vi.fn(async () => true),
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
  semanticSearch: vi.fn(async () => []),
  warmupEmbedder: vi.fn(async () => {})
}))
vi.mock('../../store/sqlserver/settingsRepository', () => ({
  getRawSetting: vi.fn(async () => null)
}))
vi.mock('../actionTools', () => ({ buildServerActionTools: vi.fn(() => []) }))
vi.mock('../schemaContext', () => ({ getTargetSchemaBlock: vi.fn() }))
// matchServers è quello vero: "nominati" deve avere lo stesso significato delle metriche
vi.mock('../telemetry/telemetryRetrieval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/telemetryRetrieval')>()),
  retrieveTelemetry: vi.fn(async () => ({
    block: '',
    display: 'mock telemetry',
    temporal: false,
    windowDigests: 0,
    anomalous: 0,
    precedents: []
  }))
}))
import { langGraphStream } from '../langGraphAgent'
import * as serverStore from '../../store/sqlserver/serverRepository'
import { getTargetSchemaBlock } from '../schemaContext'
import type { AiStreamEvent } from '../../ipc/types'

const SERVERS = [
  { id: 'id-1', host: 'srv1.corp', port: 1433 },
  { id: 'id-2', host: 'srv2.corp', port: 1433 },
  { id: 'id-3a', host: 'srv3.corp', port: 1433 },
  { id: 'id-3b', host: 'srv3.corp', port: 1434 }
]

async function ask(
  question: string,
  targetServerId?: string
): Promise<{ prompt: string; events: AiStreamEvent[] }> {
  const events: AiStreamEvent[] = []
  await langGraphStream(question, [], (e) => events.push(e), { targetServerId })
  return { prompt: mockProviderStream.mock.calls[0][0].systemPrompt as string, events }
}

const schemaEvents = (events: AiStreamEvent[]): AiStreamEvent[] =>
  events.filter((e) => 'name' in e && e.name === 'get_target_schema')

// Il testo fisso del prompt cita TARGET_SCHEMA: il blocco si riconosce dai delimitatori
const BLOCK = '<<TARGET_SCHEMA>>'
const header = (label: string): string =>
  `<<TARGET_SCHEMA>>\nObjects available on ${label} (use only these table/view names — do not invent):\n`

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(serverStore.getAllStripped).mockReturnValue(SERVERS as never)
  vi.mocked(getTargetSchemaBlock).mockImplementation(async (id) => `tables: dbo.of_${id}`)
  mockProviderStream.mockImplementation(async (req) => req.onEvent({ type: 'done' }))
})

describe('TARGET_SCHEMA segue il server dei dati (SRV1 selezionato)', () => {
  it.each([
    ['nessun server nominato', 'quali sono le tabelle più grandi?', 'id-1', 'srv1.corp:1433'],
    ['solo SRV1', 'tabelle più grandi di srv1', 'id-1', 'srv1.corp:1433'],
    ['solo SRV2', 'scrivimi una query sulle tabelle più grandi di srv2', 'id-2', 'srv2.corp:1433']
  ])('%s', async (_caso, question, id, label) => {
    const { prompt } = await ask(question, 'id-1')

    expect(vi.mocked(getTargetSchemaBlock).mock.calls).toEqual([[id]])
    expect(prompt).toContain(`${header(label)}tables: dbo.of_${id}\n<<END_TARGET_SCHEMA>>`)
  })

  it.each([
    ['SRV1 e SRV2', 'confronta le tabelle di srv1 e srv2'],
    ['due server diversi da SRV1', 'confronta le tabelle di srv2 e srv3'],
    ['due istanze sullo stesso host', 'tabelle più grandi di srv3']
  ])('due o più server (%s): blocco assente', async (_caso, question) => {
    const { prompt, events } = await ask(question, 'id-1')

    expect(getTargetSchemaBlock).not.toHaveBeenCalled()
    expect(schemaEvents(events)).toEqual([])
    expect(prompt).not.toContain(BLOCK)
  })

  it.each([
    ['fallisce', () => Promise.reject(new Error('timeout'))],
    ['non riesce', () => Promise.resolve(null)],
    ['è vuota', () => Promise.resolve('')]
  ])('se la lettura su SRV2 %s non ripiega su SRV1', async (_caso, result) => {
    vi.mocked(getTargetSchemaBlock).mockImplementation(result)

    const { prompt } = await ask('tabelle più grandi di srv2', 'id-1')

    expect(vi.mocked(getTargetSchemaBlock).mock.calls).toEqual([['id-2']])
    expect(prompt).not.toContain(BLOCK)
  })

  it('senza server selezionato non c’è blocco, anche se la domanda nomina un server', async () => {
    const { prompt, events } = await ask('tabelle più grandi di srv2')

    expect(getTargetSchemaBlock).not.toHaveBeenCalled()
    expect(schemaEvents(events)).toEqual([])
    expect(prompt).not.toContain(BLOCK)
  })
})
