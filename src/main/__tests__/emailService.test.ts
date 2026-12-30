import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// --- Mock nodemailer ---
const mockSendMail = vi.fn().mockResolvedValue({ messageId: 'test-id' })
const mockTransporter = { sendMail: mockSendMail }
vi.mock('nodemailer', () => ({
  default: { createTransport: vi.fn(() => mockTransporter) }
}))

// --- Mock emailSettings store ---
const mockGetEmailSettings = vi.fn()
vi.mock('../store/sqlserver/emailSettingsRepository', () => ({
  getEmailSettings: mockGetEmailSettings
}))

// --- Default settings helper ---
function makeSettings(overrides: Record<string, unknown> = {}) {
  return {
    emailEnabled: true,
    smtpHost: 'smtp.example.com',
    smtpPort: 587,
    smtpUser: 'user@example.com',
    smtpPassword: 'pass',
    smtpTls: true,
    emailRecipients: ['dest@example.com'],
    ...overrides
  }
}

// --- Alert fixture ---
const testAlert = {
  id: '1',
  serverId: '10.0.0.1:1433',
  category: 'cpu_high' as const,
  severity: 'CRITICAL' as const,
  message: 'CPU al 95%',
  detectedAt: new Date('2026-03-24T10:00:00Z'),
  acknowledgedAt: null
}

describe('sendAlertEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('does nothing when emailEnabled=false', async () => {
    mockGetEmailSettings.mockResolvedValue(makeSettings({ emailEnabled: false }))
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(testAlert)
    expect(mockSendMail).not.toHaveBeenCalled()
  })

  it('does nothing when smtpHost is empty', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings({ smtpHost: '' }))
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(testAlert)
    expect(mockSendMail).not.toHaveBeenCalled()
  })

  it('does nothing when recipients list is empty', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings({ emailRecipients: [] }))
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(testAlert)
    expect(mockSendMail).not.toHaveBeenCalled()
  })

  it('sends email when all conditions are met', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(testAlert)
    expect(mockSendMail).toHaveBeenCalledOnce()
    const call = mockSendMail.mock.calls[0][0]
    expect(call.to).toContain('dest@example.com')
    expect(call.subject).toContain('CRITICAL')
    expect(call.subject).toContain('10.0.0.1:1433')
    // The HTML template renders the category as a human-readable label
    // (e.g. "CPU HIGH"), not the raw enum value.
    expect(call.html).toMatch(/cpu_high|CPU HIGH/i)
  })

  it('deduplicates: does not re-send within 15 minutes', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail(testAlert)
    await sendAlertEmail(testAlert) // second call — same server+category
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it('sends for WARNING alerts (email is not CRITICAL-only)', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    const { sendAlertEmail, __resetEmailDedupForTests } = await import('../emailService')
    __resetEmailDedupForTests()
    await sendAlertEmail({ ...testAlert, severity: 'WARNING' })
    expect(mockSendMail).toHaveBeenCalledOnce()
  })
})

describe('sendAlertEmail: email rimandata alla scadenza del limite', () => {
  // Stesso oggetto che il worker tiene in memoria: conferma e risoluzione
  // impostano acknowledgedAt su di esso.
  function offlineAlert(dbs: string) {
    return {
      id: dbs,
      serverId: '10.0.0.1:1433',
      category: 'database_offline' as const,
      severity: 'CRITICAL' as const,
      message: `DB offline: ${dbs}`,
      detectedAt: new Date(),
      acknowledgedAt: null as Date | null
    }
  }

  const at = (time: string) =>
    vi.advanceTimersByTimeAsync(new Date(`2026-03-24T${time}:00Z`).getTime() - Date.now())

  const sentHtml = (i: number): string => mockSendMail.mock.calls[i][0].html

  let send: (alert: ReturnType<typeof offlineAlert>) => Promise<void>

  // Alle 10:00 parte la prima email, `DB offline: A`.
  beforeEach(async () => {
    vi.clearAllMocks()
    vi.resetModules()
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-24T10:00:00Z'))
    mockSendMail.mockResolvedValue({ messageId: 'ok' })
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    const service = await import('../emailService')
    service.__resetEmailDedupForTests()
    send = service.sendAlertEmail
    await send(offlineAlert('A'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('nessun altro allarme: alle 10:15 non parte nulla', async () => {
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it('allarme fermato e ancora aperto: parte alle 10:15 con la sua ora', async () => {
    await at('10:05')
    const alert = offlineAlert('A, B')
    await send(alert)
    await at('10:14')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
    await at('10:15')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    expect(sentHtml(1)).toContain('DB offline: A, B\n')
    expect(sentHtml(1)).toContain(alert.detectedAt.toLocaleString('en-US'))
  })

  it("due allarmi fermati: parte solo l'ultimo", async () => {
    await at('10:05')
    const first = offlineAlert('A, B')
    await send(first)
    await at('10:08')
    // Il worker risolve il vecchio quando emette quello con l'elenco completo.
    first.acknowledgedAt = new Date()
    await send(offlineAlert('A, B, C'))
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    expect(sentHtml(1)).toContain('DB offline: A, B, C\n')
  })

  it('allarme risolto alle 10:10: non parte nulla', async () => {
    await at('10:05')
    const alert = offlineAlert('A, B')
    await send(alert)
    await at('10:10')
    alert.acknowledgedAt = new Date()
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it('allarme confermato alle 10:10 e non riemesso: non parte nulla', async () => {
    await at('10:05')
    const alert = offlineAlert('A, B')
    await send(alert)
    await at('10:10')
    alert.acknowledgedAt = new Date()
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(1)
  })

  it('confermato e riemesso alle 10:11: parte quello delle 10:11', async () => {
    await at('10:05')
    const first = offlineAlert('A, B')
    await send(first)
    await at('10:10')
    first.acknowledgedAt = new Date()
    await at('10:11')
    const again = offlineAlert('A, B')
    await send(again)
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    expect(sentHtml(1)).toContain(again.detectedAt.toLocaleString('en-US'))
  })

  it("dopo l'email rimandata il limite riparte", async () => {
    await at('10:05')
    await send(offlineAlert('A, B'))
    await at('10:20')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    await send(offlineAlert('A, B, C'))
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(3)
  })

  // SMTP lento: l'invio finisce (o fallisce) dopo 3 secondi.
  function slowSendOnce(error?: Error): void {
    mockSendMail.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) =>
          setTimeout(() => (error ? reject(error) : resolve({ messageId: 'ok' })), 3_000)
        )
    )
  }

  it("allarme arrivato mentre l'email rimandata è in invio: aspetta le 10:30", async () => {
    await at('10:05')
    const first = offlineAlert('A, B')
    await send(first)
    slowSendOnce()
    await at('10:15')
    await vi.advanceTimersByTimeAsync(1_000)
    first.acknowledgedAt = new Date()
    await send(offlineAlert('A, B, C'))
    await at('10:29')
    expect(mockSendMail).toHaveBeenCalledTimes(2)
    await at('10:30')
    expect(mockSendMail).toHaveBeenCalledTimes(3)
    expect(sentHtml(2)).toContain('DB offline: A, B, C\n')
  })

  it('invio fallito: il limite non resta occupato', async () => {
    await at('10:20')
    mockSendMail.mockRejectedValueOnce(new Error('SMTP down'))
    await expect(send(offlineAlert('A, B'))).rejects.toThrow('SMTP down')
    await send(offlineAlert('A, B, C'))
    expect(mockSendMail).toHaveBeenCalledTimes(3)
  })

  it("invio fallito: parte subito l'allarme arrivato nel frattempo", async () => {
    await at('10:20')
    slowSendOnce(new Error('SMTP down'))
    const failed = expect(send(offlineAlert('A, B'))).rejects.toThrow('SMTP down')
    await vi.advanceTimersByTimeAsync(1_000)
    await send(offlineAlert('A, B, C'))
    await at('10:21')
    await failed
    expect(mockSendMail).toHaveBeenCalledTimes(3)
    expect(sentHtml(2)).toContain('DB offline: A, B, C\n')
  })
})

describe('sendTestEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns { ok: false } when smtpHost is empty', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings({ smtpHost: '' }))
    const { sendTestEmail } = await import('../emailService')
    const result = await sendTestEmail()
    expect(result.ok).toBe(false)
    expect((result as { ok: false; error: string }).error).toBeTruthy()
  })

  it('returns { ok: false } when recipients is empty', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings({ emailRecipients: [] }))
    const { sendTestEmail } = await import('../emailService')
    const result = await sendTestEmail()
    expect(result.ok).toBe(false)
  })

  it('returns { ok: true } when sendMail succeeds', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    mockSendMail.mockResolvedValue({ messageId: 'ok' })
    const { sendTestEmail } = await import('../emailService')
    const result = await sendTestEmail()
    expect(result.ok).toBe(true)
    expect(mockSendMail).toHaveBeenCalledOnce()
  })

  it('returns { ok: false } when sendMail throws', async () => {
    vi.resetModules()
    mockGetEmailSettings.mockResolvedValue(makeSettings())
    mockSendMail.mockRejectedValue(new Error('SMTP connection refused'))
    const { sendTestEmail } = await import('../emailService')
    const result = await sendTestEmail()
    expect(result.ok).toBe(false)
    expect((result as { ok: false; error: string }).error).toContain('SMTP')
  })
})
