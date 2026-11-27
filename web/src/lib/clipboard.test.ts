import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from './clipboard.js'

const realClipboard = navigator.clipboard

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true })
}

afterEach(() => {
  setClipboard(realClipboard)
  vi.restoreAllMocks()
})

describe('copyText', () => {
  it('uses the clipboard api when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })

    await expect(copyText('sess-1')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('sess-1')
  })

  it('falls back to execCommand when the clipboard api rejects', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true, writable: true })

    await expect(copyText('sess-2')).resolves.toBe(true)
    expect(exec).toHaveBeenCalledWith('copy')
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })

  it('reports failure when neither path works', async () => {
    setClipboard(undefined)
    Object.defineProperty(document, 'execCommand', { value: undefined, configurable: true, writable: true })

    await expect(copyText('sess-3')).resolves.toBe(false)
    expect(document.querySelectorAll('textarea')).toHaveLength(0)
  })
})
