/**
 * Un nuovo elemento (database, backup, volume) che si aggiunge a un allarme già
 * aperto deve essere segnalato. Passa dal worker vero: startWorker → poll →
 * processAlerts → callback.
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

import { collectMetrics } from '../collectors/sqlCollector'
import * as alertsRepository from '../store/sqlserver/alertsRepository'
import {
  startWorker,
  getAlerts,
  onAlert,
  onIncidentAlert,
  acknowledgeAlert,
  syncServers,
  stopWorker,
  __resetForTests
} from '../metricsWorker'
import type { Alert } from '../ipc/types'
import type { ServerMetrics } from '../collectors/types'

const SID = '10.0.0.1:1433'
const T0 = new Date('2026-01-15T10:00:00.000Z')
const POLL_MS = 60_000

type Overrides = Partial<ServerMetrics>

function makeMetrics(overrides: Overrides = {}): ServerMetrics {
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

// Forma prodotta da queryDatabases(): tutti i DB utente, ordinati per nome.
function dbs(states: Record<string, 'ONLINE' | 'OFFLINE'>): Overrides {
  return {
    databases: Object.entries(states).map(([name, stateDesc]) => ({
      name,
      stateDesc,
      recoveryModel: 'FULL',
      sizeMb: 100,
      logSizeMb: 10
    })) as ServerMetrics['databases']
  }
}

// Forma prodotta da queryDiskVolumes().
function volumes(free: Record<string, number>): Overrides {
  return {
    diskVolumes: Object.entries(free).map(([mount, pct]) => ({
      volume_mount_point: mount,
      logical_volume_name: '',
      total_gb: 100,
      free_gb: pct,
      used_gb: 100 - pct,
      free_pct: pct
    }))
  }
}

// Forma prodotta da queryDatabaseFiles(): growth 0 = autogrowth disattivato.
function files(freeMb: Record<string, number>): Overrides {
  return {
    databaseFiles: Object.entries(freeMb).map(([db, free]) => ({
      database_name: db,
      file_name: db,
      type_desc: 'ROWS' as const,
      physical_name: `D:\\data\\${db}.mdf`,
      size_mb: 1000,
      used_mb: 1000 - free,
      free_mb: free,
      max_mb: null,
      is_percent_growth: false,
      growth: 0
    }))
  }
}

/** Database A, B, C sempre presenti; quelli nominati sono OFFLINE. */
function offline(...names: string[]): Overrides {
  const state = (name: string): 'ONLINE' | 'OFFLINE' =>
    names.includes(name) ? 'OFFLINE' : 'ONLINE'
  return dbs({ A: state('A'), B: state('B'), C: state('C') })
}

/** Backup di A e B: quelli nominati non hanno un full. */
function overdue(...names: string[]): Overrides {
  return {
    backupStatus: ['A', 'B'].map((databaseName) => ({
      databaseName,
      lastFullBackup: names.includes(databaseName) ? null : new Date(),
      lastDiffBackup: null,
      lastLogBackup: null
    })) as ServerMetrics['backupStatus']
  }
}

/** Come files(), ma con più file per lo stesso database. */
function namedFiles(...list: [db: string, file: string, freeMb: number][]): Overrides {
  return {
    databaseFiles: list.flatMap(([db, file, free]) =>
      files({ [db]: free }).databaseFiles!.map((f) => ({ ...f, file_name: file }))
    )
  }
}

let notified: Alert[]
let incidents: Alert[]

/** Esegue un poll per elemento, a 60 s l'uno dall'altro (server attivo). */
async function runPolls(polls: Overrides[]): Promise<void> {
  let n = 0
  vi.mocked(collectMetrics).mockImplementation(async () =>
    makeMetrics(polls[Math.min(n++, polls.length - 1)])
  )
  startWorker({
    intervalSeconds: 60,
    servers: [{ ip: '10.0.0.1', port: 1433, useWindowsAuth: true }],
    activeServerId: SID
  })
  await vi.advanceTimersByTimeAsync(0)
  for (let i = 1; i < polls.length; i++) await vi.advanceTimersByTimeAsync(POLL_MS)
  expect(collectMetrics).toHaveBeenCalledTimes(polls.length)
}

/** Un altro poll dopo runPolls, per agire o verificare tra un poll e l'altro. */
async function nextPoll(overrides: Overrides): Promise<void> {
  vi.mocked(collectMetrics).mockResolvedValue(makeMetrics(overrides))
  await vi.advanceTimersByTimeAsync(POLL_MS)
}

const messages = (list: Alert[]): string[] => list.map((a) => a.message)
const openMessages = (): string[] => messages(getAlerts().filter((a) => a.acknowledgedAt === null))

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
  vi.setSystemTime(T0)
  __resetForTests()
  vi.mocked(collectMetrics).mockReset()
  vi.mocked(alertsRepository.loadRecent).mockReset().mockResolvedValue([])
  notified = []
  incidents = []
  onAlert((a) => notified.push(a))
  onIncidentAlert((a) => incidents.push(a))
})

afterEach(() => {
  __resetForTests()
  vi.useRealTimers()
})

describe('casi normali (devono passare)', () => {
  it('lo stesso database offline per due poll genera una sola notifica', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' })
    ])
    expect(messages(notified)).toEqual(['DB offline: Fatture'])
    expect(messages(incidents)).toEqual(['DB offline: Fatture'])
    expect(openMessages()).toEqual(['DB offline: Fatture'])
  })

  it('due database offline nello stesso poll sono nominati entrambi', async () => {
    await runPolls([dbs({ Fatture: 'OFFLINE', Ordini: 'OFFLINE' })])
    expect(messages(notified)).toEqual(['DB offline: Fatture, Ordini'])
  })

  it('un poll intero senza database offline risolve, poi il secondo viene notificato', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'ONLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'ONLINE', Ordini: 'OFFLINE' })
    ])
    expect(messages(notified)).toEqual(['DB offline: Fatture', 'DB offline: Ordini'])
  })

  it('un volume che passa da WARNING a CRITICAL viene notificato', async () => {
    await runPolls([volumes({ 'D:\\': 20 }), volumes({ 'D:\\': 5 })])
    expect(notified.map((a) => a.severity)).toEqual(['WARNING', 'CRITICAL'])
  })

  it('un database che torna online mentre un altro resta offline non notifica nulla', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'OFFLINE' }),
      dbs({ Fatture: 'ONLINE', Ordini: 'OFFLINE' })
    ])
    expect(notified).toHaveLength(1)
  })
})

describe('un elemento nuovo si aggiunge a un allarme già aperto', () => {
  it('secondo database offline: onAlert lo nomina', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'OFFLINE', Ordini: 'OFFLINE' })
    ])
    expect(messages(notified).join(' | ')).toContain('Ordini')
  })

  it('secondo database offline: onIncidentAlert lo nomina', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'OFFLINE', Ordini: 'OFFLINE' })
    ])
    expect(messages(incidents).join(' | ')).toContain('Ordini')
  })

  it('secondo database offline: gli allarmi aperti lo nominano', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'OFFLINE', Ordini: 'OFFLINE' })
    ])
    expect(openMessages().join(' | ')).toContain('Ordini')
  })

  it('scambio nello stesso poll: Fatture torna online e Ordini va offline', async () => {
    await runPolls([
      dbs({ Fatture: 'OFFLINE', Ordini: 'ONLINE' }),
      dbs({ Fatture: 'ONLINE', Ordini: 'OFFLINE' })
    ])
    expect(openMessages().join(' | ')).toContain('Ordini')
  })

  it('un secondo backup supera le 24 ore', async () => {
    const backups: Overrides = {
      backupStatus: [
        {
          databaseName: 'Fatture',
          lastFullBackup: null,
          lastDiffBackup: null,
          lastLogBackup: null
        },
        {
          databaseName: 'Ordini',
          // 23h 59m 30s al primo poll, oltre 24 ore al secondo
          lastFullBackup: new Date(T0.getTime() - 86_400_000 + 30_000),
          lastDiffBackup: null,
          lastLogBackup: null
        }
      ]
    }
    await runPolls([backups, backups])
    expect(messages(notified)[0]).toBe('Full backup overdue/missing: Fatture')
    expect(messages(notified).join(' | ')).toContain('Ordini')
  })

  it('un secondo volume scende sotto il 10%', async () => {
    await runPolls([volumes({ 'D:\\': 5, 'L:\\': 50 }), volumes({ 'D:\\': 5, 'L:\\': 4 })])
    expect(messages(notified).join(' | ')).toContain('L:\\')
  })

  it('un secondo volume scende sotto il 30%', async () => {
    await runPolls([volumes({ 'D:\\': 20, 'L:\\': 50 }), volumes({ 'D:\\': 20, 'L:\\': 25 })])
    expect(messages(notified).join(' | ')).toContain('L:\\')
  })

  it('un secondo file senza autogrowth scende sotto i 100 MB', async () => {
    await runPolls([files({ Fatture: 50, Ordini: 500 }), files({ Fatture: 50, Ordini: 40 })])
    expect(messages(notified).join(' | ')).toContain('Ordini')
  })

  // Riepilogo: chi non segnala il secondo elemento, con i valori osservati.
  it('riepilogo per categoria', async () => {
    const backup = (ordiniAgeMs: number): Overrides => ({
      backupStatus: [
        { databaseName: 'A', lastFullBackup: null, lastDiffBackup: null, lastLogBackup: null },
        {
          databaseName: 'B',
          lastFullBackup: new Date(Date.now() - ordiniAgeMs),
          lastDiffBackup: null,
          lastLogBackup: null
        }
      ]
    })
    const scenarios: Record<string, [Overrides, Overrides]> = {
      db: [dbs({ A: 'OFFLINE', B: 'ONLINE' }), dbs({ A: 'OFFLINE', B: 'OFFLINE' })],
      swap: [dbs({ A: 'OFFLINE', B: 'ONLINE' }), dbs({ A: 'ONLINE', B: 'OFFLINE' })],
      exit: [dbs({ A: 'OFFLINE', B: 'OFFLINE' }), dbs({ A: 'ONLINE', B: 'OFFLINE' })],
      backup: [backup(3_600_000), backup(90_000_000)],
      vol10: [volumes({ A: 5, B: 50 }), volumes({ A: 5, B: 4 })],
      vol30: [volumes({ A: 20, B: 50 }), volumes({ A: 20, B: 25 })],
      growth: [files({ A: 50, B: 500 }), files({ A: 50, B: 40 })]
    }
    const missed: string[] = []
    for (const [name, polls] of Object.entries(scenarios)) {
      __resetForTests()
      vi.mocked(collectMetrics).mockReset()
      notified = []
      incidents = []
      onAlert((a) => notified.push(a))
      onIncidentAlert((a) => incidents.push(a))
      await runPolls(polls)
      if (notified.length === 1) {
        missed.push(`${name} ${notified.length}/${incidents.length} ${openMessages().join('+')}`)
      }
    }
    // Solo l'uscita di un nome può restare senza notifica.
    // Formato: scenario, onAlert/onIncidentAlert, messaggi aperti.
    const names = missed.map((m) => m.split(' ')[0])
    if (names.join() !== 'exit') throw new Error(missed.join(' ; '))
  })
})

describe("sostituzione dell'allarme aperto", () => {
  it('resta un solo allarme aperto e il primo risulta risolto', async () => {
    await runPolls([offline('A'), offline('A', 'B')])
    expect(messages(notified)).toEqual(['DB offline: A', 'DB offline: A, B'])
    expect(openMessages()).toEqual(['DB offline: A, B'])
    expect(getAlerts().find((a) => a.id === notified[0].id)?.acknowledgedAt).toBeInstanceOf(Date)
    expect(alertsRepository.tryAcknowledge).toHaveBeenCalledWith([notified[0].id], expect.any(Date))
  })

  it('due elementi nuovi insieme danno un solo allarme', async () => {
    await runPolls([offline('A'), offline('A', 'B', 'C')])
    expect(messages(notified)).toEqual(['DB offline: A', 'DB offline: A, B, C'])
    expect(openMessages()).toEqual(['DB offline: A, B, C'])
  })

  it('un database ne sostituisce un altro', async () => {
    await runPolls([offline('A'), offline('B')])
    expect(openMessages()).toEqual(['DB offline: B'])
    expect(notified).toHaveLength(2)
  })

  it('A, B poi A poi A, B dà 2 allarmi in tutto', async () => {
    await runPolls([offline('A', 'B'), offline('A')])
    expect(openMessages()).toEqual(['DB offline: A, B'])
    await nextPoll(offline('A', 'B'))
    expect(messages(notified)).toEqual(['DB offline: A, B', 'DB offline: A, B'])
  })

  it('backup scaduto: elenco completo', async () => {
    await runPolls([overdue('A'), overdue('A', 'B')])
    expect(openMessages()).toEqual(['Full backup overdue/missing: A, B'])
  })

  it('volume CRITICAL: elenco completo', async () => {
    await runPolls([volumes({ 'D:\\': 5 }), volumes({ 'D:\\': 5, 'L:\\': 4 })])
    expect(openMessages()).toEqual(['Volume space critical: D:\\ (5.0% free), L:\\ (4.0% free)'])
  })

  it('volume WARNING: elenco completo', async () => {
    await runPolls([volumes({ 'D:\\': 20 }), volumes({ 'D:\\': 20, 'L:\\': 15 })])
    expect(openMessages()).toEqual([
      'Volume space running low: D:\\ (20.0% free), L:\\ (15.0% free)'
    ])
  })

  it('un volume che cambia fascia è nuovo nella fascia in cui entra', async () => {
    await runPolls([volumes({ 'D:\\': 5, 'L:\\': 20 }), volumes({ 'D:\\': 5, 'L:\\': 4 })])
    expect(openMessages()).toEqual(['Volume space critical: D:\\ (5.0% free), L:\\ (4.0% free)'])
    expect(notified).toHaveLength(3)
  })

  it('autogrowth: database nuovo, elenco completo', async () => {
    await runPolls([namedFiles(['A', 'a1', 50]), namedFiles(['A', 'a1', 50], ['B', 'b1', 40])])
    expect(openMessages()).toEqual([
      'Autogrowth disabled: A/a1 (ROWS): 50 MB free, B/b1 (ROWS): 40 MB free'
    ])
  })

  it('autogrowth: altro file dello stesso database', async () => {
    await runPolls([namedFiles(['A', 'a1', 50]), namedFiles(['A', 'a1', 50], ['A', 'a2', 50])])
    expect(notified).toHaveLength(2)
    expect(openMessages()).toHaveLength(1)
  })

  it("dopo la conferma dell'operatore un solo allarme con l'elenco completo", async () => {
    await runPolls([offline('A')])
    acknowledgeAlert(notified[0].id)
    await nextPoll(offline('A', 'B'))
    expect(messages(notified)).toEqual(['DB offline: A', 'DB offline: A, B'])
  })
})

describe('nessun elemento nuovo', () => {
  it('un elemento che esce non cambia il testo aperto', async () => {
    await runPolls([offline('A', 'B'), offline('B')])
    expect(notified).toHaveLength(1)
    expect(openMessages()).toEqual(['DB offline: A, B'])
  })

  it("nessun elemento: l'allarme si risolve", async () => {
    await runPolls([offline('A'), offline()])
    expect(notified).toHaveLength(1)
    expect(openMessages()).toEqual([])
  })

  it('A, poi elenco database vuoto, poi A: 1 allarme in tutto', async () => {
    await runPolls([offline('A'), { databases: [] }])
    expect(openMessages()).toEqual(['DB offline: A'])
    await nextPoll(offline('A'))
    expect(notified).toHaveLength(1)
  })

  it('lo stesso volume al 5,0% e poi al 4,0%: 1 allarme in tutto', async () => {
    await runPolls([volumes({ 'D:\\': 5 }), volumes({ 'D:\\': 4 })])
    expect(notified).toHaveLength(1)
  })
})

describe('allarmi ricaricati dallo storage', () => {
  it('A ancora offline: 0 allarmi nuovi', async () => {
    reload(stored('DB offline: A'))
    await runPolls([offline('A')])
    expect(notified).toHaveLength(0)
    expect(openMessages()).toEqual(['DB offline: A'])
  })

  it('A e B offline: 1 allarme nuovo', async () => {
    reload(stored('DB offline: A'))
    await runPolls([offline('A', 'B')])
    expect(messages(notified)).toEqual(['DB offline: A, B'])
    expect(openMessages()).toEqual(['DB offline: A, B'])
  })

  const v1 = 'Vendite/v1 (ROWS): 50 MB free'
  const v2 = 'Vendite/v2 (ROWS): 40 MB free'
  const prima = 'Vendite (ROWS): 50 MB free' // formato precedente, senza il nome del file

  it.each<[string, string, [string, string, number][], string[]]>([
    ['v1 ancora pieno', v1, [['Vendite', 'v1', 50]], []],
    ['v1 ora con 30 MB', v1, [['Vendite', 'v1', 30]], []],
    ['v2 al posto di v1', v1, [['Vendite', 'v2', 40]], [v2]],
    [
      'v1 e v2',
      v1,
      [
        ['Vendite', 'v1', 50],
        ['Vendite', 'v2', 40]
      ],
      [`${v1}, ${v2}`]
    ],
    ['testo di prima, v1', prima, [['Vendite', 'v1', 50]], []],
    [
      'testo di prima, v1 e v2',
      prima,
      [
        ['Vendite', 'v1', 50],
        ['Vendite', 'v2', 40]
      ],
      [`${v1}, ${v2}`]
    ]
  ])('autogrowth, %s', async (_nome, salvato, colpiti, nuovi) => {
    reload(
      stored(`Autogrowth disabled: ${salvato}`, {
        category: 'disk_space_low',
        severity: 'WARNING',
        dedupTag: 'autogrowth'
      })
    )
    await runPolls([namedFiles(...colpiti)])
    expect(messages(notified)).toEqual(nuovi.map((voci) => `Autogrowth disabled: ${voci}`))
  })

  it('autogrowth: due file dello stesso database contano due voci', async () => {
    reload(
      stored('Autogrowth disabled: A (ROWS): 50 MB free', {
        category: 'disk_space_low',
        severity: 'WARNING',
        dedupTag: 'autogrowth'
      })
    )
    await runPolls([namedFiles(['A', 'a1', 50], ['A', 'a2', 50])])
    expect(notified).toHaveLength(1)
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
      namedFiles(['A', 'a1', 10], ['A', 'a2', 20])
    ],
    ['nomi con la virgola', stored('DB offline: x, y'), dbs({ 'x, y': 'OFFLINE' })]
  ])('%s invariati: 0 allarmi nuovi', async (_nome, alert, current) => {
    reload(alert)
    await runPolls([current])
    expect(notified).toHaveLength(0)
  })
})

describe('server tolto dal monitoraggio', () => {
  const primo = { ip: '10.0.0.1', port: 1433, useWindowsAuth: true }
  const secondo = { ip: '10.0.0.1', port: 14330, useWindowsAuth: true }

  /** Apre `DB offline: A, B`, poi B torna online: l'allarme resta aperto. */
  async function apertoConBTornato(): Promise<void> {
    await runPolls([offline('A', 'B'), offline('A')])
    notified = []
  }

  async function rimetti(overrides: Overrides): Promise<void> {
    vi.mocked(collectMetrics).mockResolvedValue(makeMetrics(overrides))
    syncServers([primo])
    await vi.advanceTimersByTimeAsync(0)
  }

  it.each<[string, string[], string[]]>([
    ['solo A', ['A'], []],
    ['A e B', ['A', 'B'], []],
    ['A, B e C', ['A', 'B', 'C'], ['DB offline: A, B, C']]
  ])('rimesso con offline %s', async (_nome, colpiti, nuovi) => {
    await apertoConBTornato()
    syncServers([])
    expect(openMessages()).toEqual(['DB offline: A, B'])
    await rimetti(offline(...colpiti))
    expect(messages(notified)).toEqual(nuovi)
  })

  it.each<[string, Overrides, Overrides]>([
    ['backup', overdue('A', 'B'), overdue('A')],
    ['volumi', volumes({ 'D:\\': 5, 'L:\\': 4 }), volumes({ 'D:\\': 5, 'L:\\': 50 })],
    ['autogrowth', files({ A: 50, B: 40 }), files({ A: 50, B: 500 })]
  ])('%s: rimesso con gli stessi elementi, 0 allarmi nuovi', async (_nome, tutti, senzaUno) => {
    await runPolls([tutti, senzaUno])
    notified = []
    syncServers([])
    await rimetti(tutti)
    expect(notified).toHaveLength(0)
  })

  it('tolto mentre il worker è in pausa: gli elementi noti sono cancellati', async () => {
    await apertoConBTornato()
    stopWorker()
    syncServers([])
    await rimetti(offline('A', 'B'))
    expect(notified).toHaveLength(0)
  })

  it('tolto con un poll in corso: il poll non riscrive gli elementi noti', async () => {
    await apertoConBTornato()
    let finisci: (m: ServerMetrics) => void = () => {}
    vi.mocked(collectMetrics).mockImplementation(
      () => new Promise<ServerMetrics>((resolve) => (finisci = resolve))
    )
    await vi.advanceTimersByTimeAsync(POLL_MS)
    syncServers([])
    finisci(makeMetrics(offline('A')))
    await vi.advanceTimersByTimeAsync(0)
    await rimetti(offline('A', 'B'))
    expect(notified).toHaveLength(0)
  })

  it('server aggiornato: gli elementi noti restano', async () => {
    await apertoConBTornato()
    syncServers([{ ...primo, username: 'altro' }])
    await nextPoll(offline('A', 'B'))
    expect(messages(notified)).toEqual(['DB offline: A, B'])
  })

  it.each<[string, string[], string[]]>([
    ['ancora solo A: 0 allarmi nuovi', ['A'], []],
    ['B di nuovo offline: 1 allarme, come prima', ['A', 'B'], ['DB offline: A, B']]
  ])('togliere il primo non tocca il secondo, %s', async (_nome, colpiti, nuovi) => {
    let delSecondo = offline('A', 'B')
    vi.mocked(collectMetrics).mockImplementation(async (server) =>
      makeMetrics(server.port === secondo.port ? delSecondo : offline())
    )
    startWorker({ intervalSeconds: 60, servers: [primo, secondo] })
    await vi.advanceTimersByTimeAsync(0)
    delSecondo = offline('A')
    await vi.advanceTimersByTimeAsync(5 * POLL_MS)
    expect(openMessages()).toEqual(['DB offline: A, B'])
    notified = []

    syncServers([secondo])
    delSecondo = offline(...colpiti)
    await vi.advanceTimersByTimeAsync(5 * POLL_MS)
    expect(messages(notified)).toEqual(nuovi)
  })
})
