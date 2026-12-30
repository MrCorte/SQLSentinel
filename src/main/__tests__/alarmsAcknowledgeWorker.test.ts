// Conferma di un allarme del worker in-app dall'handler, con il worker vero.
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: vi.fn(() => []) }
}))
vi.mock('../collectors/sqlCollector', () => ({
  collectMetrics: vi.fn(),
  collectMetricsCritical: vi.fn()
}))
vi.mock('../collectors/agCollector', () => ({
  detectAndSyncReplicaRoles: vi.fn(() => Promise.resolve([]))
}))
vi.mock('../store/sqlserver/dbCustomFieldsRepository', () => ({
  getAllCustomFields: vi.fn(async () => ({}))
}))
vi.mock('../store/sqlserver/metricsRepository', () => ({
  cleanup: vi.fn(async () => {}),
  findLastNBulk: vi.fn(async () => ({})),
  batchSave: vi.fn(async () => {})
}))
vi.mock('../store/sqlserver/alertsRepository', () => ({
  loadRecent: vi.fn(async () => []),
  tryInsert: vi.fn(),
  tryAcknowledge: vi.fn(),
  tryPrune: vi.fn()
}))
vi.mock('../store/sqlserver/settingsRepository', () => ({
  getSettings: vi.fn(async () => ({ retentionMinutes: 60 }))
}))
vi.mock('../store/sqlserver/serverDatabasesRepository', () => ({
  upsertDatabases: vi.fn(async () => {}),
  syncFullSnapshot: vi.fn(async () => {}),
  deleteByNames: vi.fn(async () => {}),
  getAllGroupedByServer: vi.fn(async () => ({}))
}))
vi.mock('../store/sqlserver/serverRepository')

const { mockGetStatus } = vi.hoisted(() => ({ mockGetStatus: vi.fn() }))
vi.mock('../serviceClient', () => ({
  getStatus: mockGetStatus,
  // Il service non conosce l'id del worker in-app: risponde ok: false.
  serviceApi: { getAlerts: vi.fn(), acknowledgeAlert: vi.fn(async () => ({ ok: false })) }
}))

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
vi.mock('../ipc/handleWrapper', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) =>
    handlers.set(channel, fn),
  safeError: String,
  log: { error: vi.fn() }
}))

import { collectMetrics } from '../collectors/sqlCollector'
import { startWorker, getAlerts, stopWorker, __resetForTests } from '../metricsWorker'
import { registerAlarmHandlers } from '../ipc/handlers/alarms.ipc'
import type { ServerMetrics } from '../collectors/types'

const POLL_MS = 60_000

// Il database A è sempre offline.
function metrics(): ServerMetrics {
  return {
    collectedAt: new Date(),
    instanceInfo: {
      version: 'Microsoft SQL Server 2022',
      edition: 'Developer',
      memoryUsedMb: 100,
      memoryTargetMb: 200,
      cpuUsagePercent: 10,
      uptimeDays: 1,
      logicalCpus: 8,
      physicalCpus: 4
    },
    databases: [
      { name: 'A', stateDesc: 'OFFLINE', recoveryModel: 'FULL', sizeMb: 100, logSizeMb: 10 }
    ] as ServerMetrics['databases'],
    activeSessions: [],
    topQueries: [],
    backupStatus: [],
    waitStats: [],
    diskVolumes: [],
    databaseFiles: []
  }
}

const openAlerts = () => getAlerts().filter((a) => a.acknowledgedAt === null)

describe('conferma di un allarme con il worker in-app', () => {
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'))
    __resetForTests()
    mockGetStatus.mockReturnValue('disconnected')
    vi.mocked(collectMetrics).mockImplementation(async () => metrics())
    registerAlarmHandlers()
    startWorker({
      servers: [{ ip: '10.0.0.1', port: 1433, username: 'u', password: 'p' }],
      intervalSeconds: POLL_MS / 1000,
      activeServerId: '10.0.0.1:1433',
      staggerStartup: false
    })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(openAlerts()).toHaveLength(1)
  })

  afterEach(() => {
    stopWorker()
    vi.useRealTimers()
  })

  async function newAlertsAfterAcknowledge(): Promise<number> {
    const before = getAlerts().length
    await handlers.get('alerts:acknowledge')!({}, { alertId: openAlerts()[0].id })
    mockGetStatus.mockReturnValue('disconnected')
    const polls = vi.mocked(collectMetrics).mock.calls.length
    await vi.advanceTimersByTimeAsync(2 * POLL_MS)
    expect(vi.mocked(collectMetrics).mock.calls.length).toBeGreaterThan(polls)
    return getAlerts().length - before
  }

  it('confermato con il service connesso, che poi cade: nessun allarme nuovo', async () => {
    mockGetStatus.mockReturnValue('connected')
    expect(await newAlertsAfterAcknowledge()).toBe(0)
  })

  it('service mai connesso: un allarme nuovo al poll successivo', async () => {
    expect(await newAlertsAfterAcknowledge()).toBe(1)
  })
})
