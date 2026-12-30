import { describe, it, expect, vi } from 'vitest'
import { parseTimeRange, asksForHistory } from '../timeRange'

// Mercoledì 12/11/2026 ore 10:30 locali
const NOW = new Date(2026, 10, 12, 10, 30, 0)
const at = (d: number, h: number, m = 0): number => new Date(2026, 10, d, h, m, 0).getTime()

describe('parseTimeRange', () => {
  it('returns null when there is no time reference', () => {
    expect(parseTimeRange('show blocking sessions', NOW)).toBeNull()
  })

  it('parses "ieri" / "yesterday" as the full previous day', () => {
    for (const q of ['cosa è successo ieri su PROD01?', 'what happened yesterday']) {
      const r = parseTimeRange(q, NOW)!
      expect(r.from.getTime()).toBe(at(11, 0))
      expect(r.to.getTime()).toBe(at(12, 0))
    }
  })

  it('parses "stanotte" / "last night" as 22:00 → 07:00', () => {
    for (const q of ['perché era lento stanotte?', 'ieri notte CPU alta', 'slow last night']) {
      const r = parseTimeRange(q, NOW)!
      expect(r.from.getTime()).toBe(at(11, 22))
      expect(r.to.getTime()).toBe(at(12, 7))
    }
  })

  it('clamps "stanotte" to now when still in the night', () => {
    const early = new Date(2026, 10, 12, 3, 0, 0)
    const r = parseTimeRange('stanotte', early)!
    expect(r.from.getTime()).toBe(at(11, 22))
    expect(r.to.getTime()).toBe(early.getTime())
  })

  it('parses "ultime N ore" / "last N hours"', () => {
    expect(parseTimeRange('blocking nelle ultime 3 ore', NOW)!.from.getTime()).toBe(
      NOW.getTime() - 3 * 3_600_000
    )
    expect(parseTimeRange('cpu in the last two hours', NOW)!.from.getTime()).toBe(
      NOW.getTime() - 2 * 3_600_000
    )
  })

  it('parses "alle 15" as ±1h, rolling to yesterday when in the future', () => {
    const r = parseTimeRange('cosa è successo alle 15?', NOW)!
    expect(r.from.getTime()).toBe(at(11, 14))
    expect(r.to.getTime()).toBe(at(11, 16))
    const r2 = parseTimeRange('ieri alle 9:30', NOW)!
    expect(r2.from.getTime()).toBe(at(11, 8, 30))
    const r3 = parseTimeRange('at 9am', NOW)!
    expect(r3.from.getTime()).toBe(at(12, 8))
    expect(r3.to.getTime()).toBe(at(12, 10))
  })

  it('parses "2 ore fa" / "3 hours ago"', () => {
    const r = parseTimeRange('2 ore fa il server era lento', NOW)!
    expect(r.from.getTime()).toBe(NOW.getTime() - 3 * 3_600_000)
    expect(r.to.getTime()).toBe(NOW.getTime() - 1 * 3_600_000)
  })

  it('parses parts of the day and weeks', () => {
    expect(parseTimeRange('stamattina', NOW)!.from.getTime()).toBe(at(12, 6))
    expect(parseTimeRange('stamattina', NOW)!.to.getTime()).toBe(NOW.getTime())
    expect(parseTimeRange('trend della settimana scorsa', NOW)!.from.getTime()).toBe(
      NOW.getTime() - 7 * 86_400_000
    )
    expect(parseTimeRange('oggi', NOW)!.from.getTime()).toBe(at(12, 0))
  })
})

describe('asksForHistory', () => {
  it('detects comparison / recurrence intent', () => {
    expect(asksForHistory('è normale questa CPU?')).toBe(true)
    expect(asksForHistory('è già successo questo blocking?')).toBe(true)
    expect(asksForHistory('has this happened before?')).toBe(true)
    expect(asksForHistory('show me blocking sessions')).toBe(false)
  })
})

describe('parseTimeRange: "N giorni fa"', () => {
  const check = (q: string, from: number, to: number): void => {
    const r = parseTimeRange(q, NOW)
    expect(r, q).not.toBeNull()
    expect([r!.from.getTime(), r!.to.getTime()], q).toEqual([from, to])
  }

  it('returns the whole calendar day', () => {
    for (const q of ['cosa è successo 3 giorni fa?', 'what happened 3 days ago?']) {
      check(q, at(9, 0), at(10, 0))
    }
    for (const q of ['due giorni fa', 'two days ago']) check(q, at(10, 0), at(11, 0))
    for (const q of ['un giorno fa', 'a day ago']) check(q, at(11, 0), at(12, 0))
  })

  it('applies a time of day to that day', () => {
    for (const q of ['3 giorni fa alle 15', '3 days ago at 3pm', 'alle 15, 3 giorni fa']) {
      check(q, at(9, 14), at(9, 16))
    }
    check('alle 9 di 3 giorni fa', at(9, 8), at(9, 10))
  })

  it('wins when cited before another period', () => {
    check('cosa è successo 3 giorni fa? oggi va bene', at(9, 0), at(10, 0))
    check('3 giorni fa su PROD01 alle 15? oggi va bene', at(9, 14), at(9, 16))
    check('3 giorni fa era lento, nelle ultime 3 ore no', at(9, 0), at(10, 0))
    check('3 days ago it was slow, not 2 hours ago', at(9, 0), at(10, 0))
  })

  it('is ignored when another period is cited first', () => {
    check('why was PROD01 slow overnight? 2 days ago it was fine', at(11, 22), at(12, 7))
    check('perché PROD01 è lento stanotte? 2 giorni fa andava bene', at(11, 22), at(12, 7))
    check('ieri alle 15 PROD01 era lento, 3 giorni fa no', at(11, 14), at(11, 16))
    check('oggi alle 9 PROD01 era lento, 3 giorni fa no', at(12, 8), at(12, 10))
    const hours = parseTimeRange('2 ore fa era lento, 3 giorni fa no', NOW)!
    expect(hours).toEqual(parseTimeRange('2 ore fa era lento', NOW))
    const days = parseTimeRange('negli ultimi 3 giorni, non 5 giorni fa', NOW)!
    expect(days).toEqual(parseTimeRange('negli ultimi 3 giorni', NOW))
  })

  // "fa" qui è il verbo: "ultimi 3 giorni" comincia prima di "3 giorni fa".
  it('is ignored when an overlapping period starts first', () => {
    for (const q of [
      'perché PROD01 negli ultimi 3 giorni fa timeout?',
      'what happened in the last 3 days ago?'
    ]) {
      check(q, NOW.getTime() - 3 * 86_400_000, NOW.getTime())
    }
  })

  it('does not read the number of days as a time of day', () => {
    check('what happened around 3 days ago?', at(9, 0), at(10, 0))
    check('around 3 days ago, at 3pm', at(9, 14), at(9, 16))
  })

  it('does not read the hours of a later "N hours ago" as a time of day', () => {
    check('3 days ago it was slow, around 2 hours ago it was fine', at(9, 0), at(10, 0))
    check('3 giorni fa era lento, verso le 2 ore fa no', at(9, 0), at(10, 0))
    check('3 days ago it was slow, around 2 hours ago it was fine, at 3pm', at(9, 14), at(9, 16))
  })

  it('labels the right day', () => {
    for (const q of ['3 giorni fa', '3 days ago at 3pm']) {
      const { label } = parseTimeRange(q, NOW)!
      expect(label).toContain('3 days ago')
      expect(label).not.toMatch(/today|yesterday/)
    }
    expect(parseTimeRange('a day ago', NOW)!.label).toBe('yesterday')
  })

  it('spans local midnight to midnight across a DST change', () => {
    vi.stubEnv('TZ', 'Europe/Rome')
    try {
      // il 29/03/2026 dura 23 ore
      const r = parseTimeRange('2 giorni fa', new Date(2026, 2, 31, 10, 30))!
      expect(r.from.getTime()).toBe(new Date(2026, 2, 29).getTime())
      expect(r.to.getTime()).toBe(new Date(2026, 2, 30).getTime())
      expect(r.to.getTime() - r.from.getTime()).toBe(23 * 3_600_000)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  // In questi fusi l'ora legale scatta a mezzanotte: le 00:00 di quel giorno non esistono.
  it.each([
    // il 24/04/2026 comincia alle 01:00
    ['Africa/Cairo', '3 giorni fa', [3, 24], [3, 21], [3, 22]],
    ['Africa/Cairo', 'un giorno fa', [3, 25], [3, 24], [3, 25]],
    ['Africa/Cairo', '2 days ago', [3, 26], [3, 24], [3, 25]],
    // il 06/09/2026 comincia alle 01:00
    ['America/Santiago', '3 giorni fa', [8, 6], [8, 3], [8, 4]],
    ['America/Santiago', 'a day ago', [8, 7], [8, 6], [8, 7]]
  ])('spans local midnight to midnight in %s: "%s"', (tz, q, today, from, to) => {
    vi.stubEnv('TZ', tz)
    try {
      const day = ([month, date]: number[]): Date => new Date(2026, month, date)
      const r = parseTimeRange(q, new Date(2026, today[0], today[1], 10, 30))!
      expect([r.from, r.to]).toEqual([day(from), day(to)])
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
