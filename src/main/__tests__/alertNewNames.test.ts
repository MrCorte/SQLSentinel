/**
 * Un allarme che elenca elementi (database, volumi, file) viene sostituito
 * quando alla stessa condizione si aggiunge un elemento nuovo.
 */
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
vi.mock('../store/sqlserver/settingsRepository', () => ({
  getSettings: vi.fn(async () => ({ retentionMinutes: 60 }))
}))
vi.mock('../store/sqlserver/serverDatabasesRepository', () => ({
  upsertDatabases: vi.fn(async () => {}),
  syncFullSnapshot: vi.fn(async () => {}),
  deleteByNames: vi.fn(async () => {}),
  getAllGroupedByServer: vi.fn(async () => ({}))
}))
vi.mock('../store/sqlserver/alertsRepository', () => ({
  loadRecent: vi.fn(async () => []),
  tryInsert: vi.fn(),
  tryAcknowledge: vi.fn(),
  tryPrune: vi.fn()
}))
vi.mock('../store/sqlserver/serverRepository')

import { collectMetrics } from '../collectors/sqlCollector'
import * as alertsRepository from '../store/sqlserver/alertsRepository'
import {
  startWorker,
  onAlert,
  getAlerts,
  acknowledgeAlert,
  __resetForTests
} from '../metricsWorker'
import type { Alert } from '../ipc/types'
import type { DatabaseFile, ServerMetrics } from '../collectors/types'

const SID = '10.0.0.1:1433'

function metrics(overrides: Partial<ServerMetrics> = {}): ServerMetrics {
  return {
    collectedAt: new Date(),
    instanceInfo: {
      version: '2019',
      edition: 'Dev',
      memoryUsedMb: 100,
      memoryTargetMb: 200,
      cpuUsagePercent: 10,
      uptimeDays: 1,
      logicalCpus: 8,
      physicalCpus: 4
    },
    databases: [],
    activeSessions: [],
    topQueries: [],
    backupStatus: [],
    waitStats: [],
    diskVolumes: [],
    databaseFiles: [],
    ...overrides
  }
}

/** Database A, B, C sempre presenti; quelli nominati sono OFFLINE. */
function offline(...names: string[]): Partial<ServerMetrics> {
  return {
    databases: ['A', 'B', 'C'].map((name) => ({
      name,
      stateDesc: names.includes(name) ? 'OFFLINE' : 'ONLINE',
      recoveryModel: 'FULL',
      sizeMb: 100,
      logSizeMb: 10
    }))
  }
}

function overdue(...names: string[]): Partial<ServerMetrics> {
  return {
    backupStatus: ['A', 'B'].map((databaseName) => ({
      databaseName,
      lastFullBackup: names.includes(databaseName) ? null : new Date(),
      lastDiffBackup: null,
      lastLogBackup: null
    })) as ServerMetrics['backupStatus']
  }
}

function volumes(freePct: Record<string, number>): Partial<ServerMetrics> {
  return {
    diskVolumes: Object.entries(freePct).map(([volume_mount_point, free_pct]) => ({
      volume_mount_point,
      logical_volume_name: '',
      total_gb: 100,
      free_gb: free_pct,
      used_gb: 100 - free_pct,
      free_pct
    }))
  }
}

function files(...list: [db: string, file: string, freeMb: number][]): Partial<ServerMetrics> {
  return {
    databaseFiles: list.map(
      ([database_name, file_name, free_mb]): DatabaseFile => ({
        database_name,
        file_name,
        type_desc: 'ROWS',
        physical_name: `D:\\${file_name}.mdf`,
        size_mb: 1000,
        used_mb: 1000 - free_mb,
        free_mb,
        max_mb: null,
        is_percent_growth: false,
        growth: 0
      })
    )
  }
}

let emitted: Alert[] = []

/** Esegue un poll per ogni elemento della sequenza. */
async function polls(...sequence: Partial<ServerMetrics>[]): Promise<void> {
  for (const [i, overrides] of sequence.entries()) {
    vi.mocked(collectMetrics).mockResolvedValue(metrics(overrides))
    if (i === 0 && vi.mocked(collectMetrics).mock.calls.length === 0) {
      startWorker({
        intervalSeconds: 60,
        // Server attivo: poll ogni 60s e databaseFiles sempre aggiornati.
        activeServerId: SID,
        servers: [{ ip: '10.0.0.1', port: 1433, useWindowsAuth: true }]
      })
      await vi.advanceTimersByTimeAsync(0)
    } else {
      await vi.advanceTimersByTimeAsync(60_000)
    }
  }
}

const messages = (): string[] => emitted.map((a) => a.message)
const open = (): string[] =>
  getAlerts()
    .filter((a) => !a.acknowledgedAt)
    .map((a) => a.message)

function stored(message: string, extra: Partial<Alert> = {}): Alert {
  return {
    id: 'alert-salvato',
    serverId: SID,
    category: 'database_offline',
    severity: 'CRITICAL',
    message,
    detectedAt: new Date(),
    acknowledgedAt: null,
    ...extra
  }
}

function reload(alert: Alert): void {
  vi.mocked(alertsRepository.loadRecent).mockResolvedValue([alert])
}

beforeEach(() => {
  vi.useFakeTimers()
  __resetForTests()
  vi.mocked(collectMetrics).mockReset()
  vi.mocked(alertsRepository.loadRecent).mockReset().mockResolvedValue([])
  emitted = []
  onAlert((a) => emitted.push(a))
})

afterEach(() => {
  __resetForTests()
  vi.useRealTimers()
})

describe('un elemento nuovo si aggiunge a un allarme già aperto', () => {
  it('database offline: A poi A, B', async () => {
    await polls(offline('A'), offline('A', 'B'))
    expect(messages()).toEqual(['DB offline: A', 'DB offline: A, B'])
  })

  it('due elementi nuovi insieme danno un solo allarme', async () => {
    await polls(offline('A'), offline('A', 'B', 'C'))
    expect(messages()).toEqual(['DB offline: A', 'DB offline: A, B, C'])
    expect(open()).toEqual(['DB offline: A, B, C'])
  })

  it('un database ne sostituisce un altro', async () => {
    await polls(offline('A'), offline('B'))
    expect(open()).toEqual(['DB offline: B'])
    expect(emitted).toHaveLength(2)
  })

  it('backup scaduto', async () => {
    await polls(overdue('A'), overdue('A', 'B'))
    expect(open()).toEqual(['Full backup overdue/missing: A, B'])
  })

  it('volume CRITICAL', async () => {
    await polls(volumes({ 'D:\\': 5 }), volumes({ 'D:\\': 5, 'L:\\': 4 }))
    expect(open()).toEqual(['Volume space critical: D:\\ (5.0% free), L:\\ (4.0% free)'])
  })

  it('volume WARNING', async () => {
    await polls(volumes({ 'D:\\': 20 }), volumes({ 'D:\\': 20, 'L:\\': 15 }))
    expect(open()).toEqual(['Volume space running low: D:\\ (20.0% free), L:\\ (15.0% free)'])
  })

  it('autogrowth: database nuovo', async () => {
    await polls(files(['A', 'a1', 50]), files(['A', 'a1', 50], ['B', 'b1', 40]))
    expect(open()).toEqual(['Autogrowth disabled: A (ROWS): 50 MB free, B (ROWS): 40 MB free'])
  })

  it('autogrowth: altro file dello stesso database', async () => {
    await polls(files(['A', 'a1', 50]), files(['A', 'a1', 50], ['A', 'a2', 50]))
    expect(emitted).toHaveLength(2)
    expect(open()).toHaveLength(1)
  })

  it("dopo la conferma dell'operatore un solo allarme con l'elenco completo", async () => {
    await polls(offline('A'))
    acknowledgeAlert(emitted[0].id)
    await polls(offline('A', 'B'))
    expect(messages()).toEqual(['DB offline: A', 'DB offline: A, B'])
  })

  it('resta un solo allarme aperto e il primo risulta risolto', async () => {
    await polls(offline('A'), offline('A', 'B'))
    expect(open()).toEqual(['DB offline: A, B'])
    expect(getAlerts().find((a) => a.id === emitted[0].id)?.acknowledgedAt).toBeInstanceOf(Date)
    expect(alertsRepository.tryAcknowledge).toHaveBeenCalledWith([emitted[0].id], expect.any(Date))
  })

  it('A, B poi A poi A, B dà 2 allarmi in tutto', async () => {
    await polls(offline('A', 'B'), offline('A'))
    expect(open()).toEqual(['DB offline: A, B'])
    await polls(offline('A', 'B'))
    expect(messages()).toEqual(['DB offline: A, B', 'DB offline: A, B'])
  })

  it('un volume che cambia fascia è nuovo nella fascia in cui entra', async () => {
    await polls(volumes({ 'D:\\': 5, 'L:\\': 20 }), volumes({ 'D:\\': 5, 'L:\\': 4 }))
    expect(open()).toEqual(['Volume space critical: D:\\ (5.0% free), L:\\ (4.0% free)'])
    expect(emitted).toHaveLength(3)
  })

  it('allarme ricaricato dallo storage, poi A e B offline', async () => {
    reload(stored('DB offline: A'))
    await polls(offline('A', 'B'))
    expect(messages()).toEqual(['DB offline: A, B'])
    expect(open()).toEqual(['DB offline: A, B'])
  })

  it('autogrowth ricaricato: due file dello stesso database contano due voci', async () => {
    reload(
      stored('Autogrowth disabled: A (ROWS): 50 MB free', {
        category: 'disk_space_low',
        severity: 'WARNING',
        dedupTag: 'autogrowth'
      })
    )
    await polls(files(['A', 'a1', 50], ['A', 'a2', 50]))
    expect(emitted).toHaveLength(1)
  })
})

describe('casi normali', () => {
  it('lo stesso database offline non produce altri allarmi', async () => {
    await polls(offline('A'), offline('A'))
    expect(messages()).toEqual(['DB offline: A'])
  })

  it('un elemento che esce non cambia il testo aperto', async () => {
    await polls(offline('A', 'B'), offline('B'))
    expect(emitted).toHaveLength(1)
    expect(open()).toEqual(['DB offline: A, B'])
  })

  it("nessun elemento: l'allarme si risolve", async () => {
    await polls(offline('A'), offline())
    expect(emitted).toHaveLength(1)
    expect(open()).toEqual([])
  })

  it('A, poi elenco database vuoto, poi A: 1 allarme in tutto', async () => {
    await polls(offline('A'), { databases: [] })
    expect(open()).toEqual(['DB offline: A'])
    await polls(offline('A'))
    expect(emitted).toHaveLength(1)
  })

  it('lo stesso volume al 5,0% e poi al 4,0%: 1 allarme in tutto', async () => {
    await polls(volumes({ 'D:\\': 5 }), volumes({ 'D:\\': 4 }))
    expect(emitted).toHaveLength(1)
  })

  it('allarme ricaricato dallo storage, poi A ancora offline: 0 allarmi nuovi', async () => {
    reload(stored('DB offline: A'))
    await polls(offline('A'))
    expect(emitted).toHaveLength(0)
    expect(open()).toEqual(['DB offline: A'])
  })

  it.each([
    [
      'volumi',
      stored('Volume space critical: D:\\ (5.0% free), L:\\ (4.0% free)', {
        category: 'disk_space_low',
        dedupTag: 'volume'
      }),
      volumes({ 'D:\\': 3, 'L:\\': 2 })
    ],
    [
      'autogrowth',
      stored('Autogrowth disabled: A (ROWS): 50 MB free, A (ROWS): 40 MB free', {
        category: 'disk_space_low',
        severity: 'WARNING',
        dedupTag: 'autogrowth'
      }),
      files(['A', 'a1', 10], ['A', 'a2', 20])
    ],
    [
      'nomi con la virgola',
      stored('DB offline: x, y'),
      {
        databases: offline('A').databases!.map((d) => ({
          ...d,
          name: d.name === 'A' ? 'x, y' : d.name
        }))
      }
    ]
  ])('%s ricaricati e invariati: 0 allarmi nuovi', async (_nome, alert, current) => {
    reload(alert)
    await polls(current)
    expect(emitted).toHaveLength(0)
  })
})
