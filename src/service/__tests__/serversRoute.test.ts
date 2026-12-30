/**
 * Tolto l'ultimo server, il worker del servizio deve saperlo: stopWorker() da
 * solo è anche la pausa e conserva ciò che ricorda dei server.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../main/metricsWorker', () => ({ syncServers: vi.fn(), stopWorker: vi.fn() }))
vi.mock('../../main/store/sqlserver/serverRepository', () => ({
  getAll: vi.fn(() => []),
  remove: vi.fn(async () => {}),
  writeAutoBackup: vi.fn()
}))

import { syncServers, stopWorker } from '../../main/metricsWorker'
import { createServersRouter } from '../routes/servers'

describe('DELETE /api/servers/:id', () => {
  it("tolto l'ultimo server: sincronizza la lista vuota e ferma il worker", async () => {
    const app = express()
    app.use('/api/servers', createServersRouter())
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    const { port } = server.address() as AddressInfo

    const res = await fetch(`http://127.0.0.1:${port}/api/servers/x`, { method: 'DELETE' })
    server.close()

    expect(res.status).toBe(200)
    expect(syncServers).toHaveBeenCalledWith([])
    expect(stopWorker).toHaveBeenCalled()
  })
})
