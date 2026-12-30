/**
 * La pulizia dello storico conserva gli ultimi `retentionMinutes` minuti.
 * Passa dal worker vero: startWorker → impostazioni → cleanup → DELETE.
 * Il parametro della DELETE viene convertito come fa il driver (tedious).
 */
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest'
import { TYPES } from 'tedious'
import * as sql from 'mssql'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const db = vi.hoisted(() => ({
  settings: [] as Array<{ key: string; value: string }>,
  deletes: [] as Array<{ text: string; params: Record<string, { type: unknown; value: unknown }> }>
}))

vi.mock('../sqlserver/connection', () => ({
  getPool: () => ({
    request: () => {
      const params: Record<string, { type: unknown; value: unknown }> = {}
      const request = {
        input(name: string, type: unknown, value: unknown) {
          params[name] = { type, value }
          return request
        },
        async query(text: string) {
          if (text.includes('FROM dbo.settings')) return { recordset: db.settings }
          if (text.includes('DELETE')) db.deletes.push({ text, params })
          return { recordset: [{ rows: 0 }] }
        }
      }
      return request
    }
  })
}))
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: vi.fn(() => []) }
}))
vi.mock('../../collectors/sqlCollector', () => ({
  collectMetrics: vi.fn(),
  collectMetricsCritical: vi.fn()
}))
vi.mock('../../collectors/agCollector', () => ({
  detectAndSyncReplicaRoles: vi.fn(() => Promise.resolve([]))
}))
vi.mock('../sqlserver/alertsRepository', () => ({
  loadRecent: vi.fn(async () => [])
}))
vi.mock('../sqlserver/serverRepository', () => ({
  getAllStripped: vi.fn(() => [])
}))

import { startWorker, __resetForTests } from '../../metricsWorker'
import { cleanup } from '../sqlserver/metricsRepository'

const MINUTES_PER_UNIT: Record<string, number> = { MINUTE: 1, HOUR: 60, DAY: 1440 }

/** Minuti di storico che la DELETE lascia nella tabella. */
function retainedMinutes({ text, params }: (typeof db.deletes)[number]): number {
  const match = /DATEADD\(\s*(\w+)\s*,\s*-@(\w+)\s*,\s*GETUTCDATE\(\)\s*\)/i.exec(text)
  if (!match) throw new Error(`cutoff non riconosciuto: ${text}`)
  const [, unit, name] = match
  const param = params[name]
  expect(param.type).toBe(sql.Int)
  return TYPES.Int.validate(param.value, undefined)! * MINUTES_PER_UNIT[unit.toUpperCase()]
}

async function retentionAfterWorkerStart(stored?: string): Promise<number> {
  db.settings = stored === undefined ? [] : [{ key: 'retentionMinutes', value: stored }]
  startWorker({ servers: [], intervalSeconds: 60 })
  await vi.waitFor(() => expect(db.deletes).toHaveLength(1))
  return retainedMinutes(db.deletes[0])
}

beforeEach(() => {
  __resetForTests()
  db.settings = []
  db.deletes = []
})

afterEach(() => __resetForTests())

describe('pulizia dello storico metriche avviata dal worker', () => {
  it('nessuna impostazione salvata: conserva 1440 minuti di default', async () => {
    expect(await retentionAfterWorkerStart()).toBe(1440)
  })

  it('storage Docker nuovo: il valore iniziale dello script conserva 1440 minuti', async () => {
    const script = readFileSync(resolve(process.cwd(), 'docker/init/sentinel.sql'), 'utf8')
    const seeded = /N'retentionMinutes',\s*N'([^']*)'/.exec(script)?.[1]
    expect(seeded).toBeDefined()
    expect(await retentionAfterWorkerStart(seeded)).toBe(1440)
  })

  it.each(['testo', '0', '-60'])('valore salvato non valido (%s): 1440 minuti', async (stored) => {
    expect(await retentionAfterWorkerStart(stored)).toBe(1440)
  })

  it.each([60, 180, 360, 720, 1440, 2160, 4320, 10080, 43200])(
    'retentionMinutes = %i: conserva gli stessi minuti',
    async (minutes) => {
      expect(await retentionAfterWorkerStart(String(minutes))).toBe(minutes)
    }
  )
})

describe('cleanup', () => {
  it.each([0, -1, -1440])('periodo %i: nessuna DELETE', async (period) => {
    await cleanup(period)
    expect(db.deletes).toHaveLength(0)
  })
})
