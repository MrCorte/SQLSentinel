// @vitest-environment jsdom

/**
 * Senza un valore di retention caricato, la pagina Settings (dentro il vero
 * WorkerProvider) mostra selezionato «1 day».
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import { Settings } from '../pages/Settings'
import { WorkerProvider } from '../context/WorkerContext'

// Nessuna risposta dal bridge: le impostazioni non sono ancora state caricate
const pending = (): Promise<never> => new Promise(() => {})
const bridge = (): unknown =>
  new Proxy(pending, {
    get: (_target, key) => (key === 'then' ? undefined : bridge())
  })

vi.stubGlobal('sqlSentinel', bridge())

afterEach(() => cleanup())

describe('Settings, retention predefinita', () => {
  it('mostra selezionato «1 day»', () => {
    render(
      <WorkerProvider>
        <Settings />
      </WorkerProvider>
    )
    const select = screen
      .getAllByRole('combobox')
      .find((el) => el.closest('.MuiCard-root')?.textContent?.includes('Historical data retention'))
    expect(select?.textContent).toContain('1 day')
  })
})
