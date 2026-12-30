// Email rimandata quando, prima della scadenza, il service torna a essere il
// collector: se alla scadenza è connesso l'email non parte e si perde.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { Alert } from '../ipc/types'

const mockSendMail = vi.fn()
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: mockSendMail })) }
}))

vi.mock('../store/sqlserver/emailSettingsRepository', () => ({
  getEmailSettings: vi.fn(async () => ({
    emailEnabled: true,
    smtpHost: 'smtp.example.com',
    smtpPort: 587,
    smtpUser: 'user@example.com',
    smtpPassword: 'pass',
    smtpTls: true,
    emailRecipients: ['dest@example.com']
  }))
}))

const mockGetStatus = vi.fn()
const mockServiceGetAlerts = vi.fn()
vi.mock('../serviceClient', () => ({
  getStatus: mockGetStatus,
  serviceApi: {
    getAlerts: mockServiceGetAlerts,
    // Il service non conosce l'id del worker in-app: risponde ok: false.
    acknowledgeAlert: vi.fn(async () => ({ ok: false }))
  }
}))

// Memoria del worker in-app nel processo main.
const stored: Alert[] = []
vi.mock('../metricsWorker', () => ({
  getAlerts: () => stored,
  acknowledgeAlert: (id: string) => {
    const alert = stored.find((a) => a.id === id)
    if (alert) alert.acknowledgedAt = new Date()
    return Boolean(alert)
  }
}))

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
vi.mock('../ipc/handleWrapper', () => ({
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) =>
    handlers.set(channel, fn),
  safeError: String,
  log: { error: vi.fn() }
}))

function offlineAlert(id: string, dbs: string): Alert {
  return {
    id,
    serverId: '10.0.0.1:1433',
    category: 'database_offline',
    severity: 'CRITICAL',
    message: `DB offline: ${dbs}`,
    detectedAt: new Date(),
    acknowledgedAt: null
  }
}

/** Come arriva dal service: date in formato JSON. */
function fromService(alert: Alert, patch: Record<string, unknown> = {}) {
  return { ...JSON.parse(JSON.stringify(alert)), ...patch }
}

const at = (time: string) =>
  vi.advanceTimersByTimeAsync(new Date(`2026-03-24T${time}:00Z`).getTime() - Date.now())

describe('email rimandata con il service tornato attivo', () => {
  let pending: Alert

  // 10:00 parte `A`, 10:05 `A, B` è fermata dal limite, 10:08 torna il service.
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-24T10:00:00Z'))
    stored.length = 0
    mockSendMail.mockResolvedValue({ messageId: 'ok' })
    mockGetStatus.mockReturnValue('disconnected')

    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(offlineAlert('alert-1', 'A'))
    await at('10:05')
    pending = offlineAlert('alert-2', 'A, B')
    stored.push(pending)
    await sendAlertEmail(pending)
    await at('10:08')
    mockGetStatus.mockReturnValue('connected')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function emailsAfterDeadline(serviceAlerts: unknown[]): Promise<number> {
    mockServiceGetAlerts.mockResolvedValue({ ok: true, data: serviceAlerts })
    await at('10:30')
    return mockSendMail.mock.calls.length - 1
  }

  it("confermato dall'operatore tramite il service: non parte nulla", async () => {
    const { registerAlarmHandlers } = await import('../ipc/handlers/alarms.ipc')
    registerAlarmHandlers()
    await at('10:10')
    await handlers.get('alerts:acknowledge')!({}, { alertId: 'alert-2' })
    // Il service ha un suo allarme aperto per lo stesso problema.
    expect(await emailsAfterDeadline([fromService(offlineAlert('svc-1', 'A, B'))])).toBe(0)
  })

  it('risolto o confermato nel service: non parte nulla', async () => {
    const resolved = fromService(pending, { acknowledgedAt: '2026-03-24T10:10:00.000Z' })
    expect(await emailsAfterDeadline([resolved])).toBe(0)
  })

  it('ancora aperto nel service: non parte', async () => {
    expect(await emailsAfterDeadline([fromService(pending)])).toBe(0)
  })

  it('il service ha un altro id per lo stesso problema, ancora aperto: non parte', async () => {
    expect(await emailsAfterDeadline([fromService(offlineAlert('svc-1', 'A, B'))])).toBe(0)
  })

  it('il service non ha più nessun allarme aperto per il problema: non parte', async () => {
    expect(await emailsAfterDeadline([])).toBe(0)
  })

  it('il service non risponde: non parte', async () => {
    mockServiceGetAlerts.mockRejectedValue(new Error('fetch failed'))
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it('il service ha aperto solo un allarme su altri database: non parte, senza chiedere', async () => {
    expect(await emailsAfterDeadline([fromService(offlineAlert('svc-1', 'C'))])).toBe(0)
    expect(mockServiceGetAlerts).not.toHaveBeenCalled()
  })

  it("il service cade dopo la scadenza: l'email persa non parte più", async () => {
    await at('10:20')
    mockGetStatus.mockReturnValue('disconnected')
    await at('11:00')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it.each(['disconnected', 'connecting'])(
    "service %s alla scadenza, allarme aperto nell'app: parte",
    async (status) => {
      await at('10:12')
      mockGetStatus.mockReturnValue(status)
      await at('10:30')
      expect(mockSendMail).toHaveBeenCalledTimes(2)
      expect(mockSendMail.mock.calls[1][0].html).toContain('DB offline: A, B')
    }
  )

  it('confermato nel service, che poi cade prima della scadenza: parte', async () => {
    const { registerAlarmHandlers } = await import('../ipc/handlers/alarms.ipc')
    registerAlarmHandlers()
    await at('10:10')
    await handlers.get('alerts:acknowledge')!({}, { alertId: 'alert-2' })
    await at('10:12')
    mockGetStatus.mockReturnValue('disconnected')
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
  })

  it("l'email persa non occupa il limite: l'allarme successivo parte subito", async () => {
    const { sendAlertEmail } = await import('../emailService')
    await at('10:16')
    await sendAlertEmail(offlineAlert('alert-3', 'C'))
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    expect(mockSendMail.mock.calls[1][0].html).toContain('DB offline: C')
  })

  it("invio fallito con il service connesso: l'allarme fermato nel frattempo parte subito", async () => {
    const { sendAlertEmail } = await import('../emailService')
    mockServiceGetAlerts.mockResolvedValue({
      ok: true,
      data: [fromService(offlineAlert('alert-4', 'D'))]
    })
    await at('10:31')
    mockSendMail.mockClear()
    let fail!: (err: Error) => void
    mockSendMail.mockImplementationOnce(() => new Promise((_, reject) => (fail = reject)))
    const first = sendAlertEmail(offlineAlert('alert-3', 'C'))
    const failed = expect(first).rejects.toThrow('smtp down')
    await at('10:32')
    await sendAlertEmail(offlineAlert('alert-4', 'D'))
    fail(new Error('smtp down'))
    await failed
    await at('10:33')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    expect(mockSendMail.mock.calls[1][0].html).toContain('DB offline: D')
  })
})
