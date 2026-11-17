import { EventEmitter } from 'node:events'
import type { WebContents } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ shell: { openExternal: vi.fn().mockResolvedValue(undefined) } }))
vi.mock('../src/main/logger', () => ({ log: { warn: vi.fn() } }))

import { shell } from 'electron'
import { log } from '../src/main/logger'
import { registerExternalLinkNavigation } from '../src/main/external-link-navigation'

function setup() {
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  registerExternalLinkNavigation(contents as unknown as WebContents)
  const openWindow = contents.setWindowOpenHandler.mock.calls[0][0] as Parameters<WebContents['setWindowOpenHandler']>[0]
  return { contents, openWindow }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(shell.openExternal).mockResolvedValue(undefined)
})

describe('main window external links', () => {
  it.each(['http://example.com/docs', 'https://example.com/docs?q=hello#section'])(
    'opens %s in the default browser and cancels navigation', (url) => {
      const { contents } = setup()
      const preventDefault = vi.fn()
      contents.emit('will-navigate', { url, preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith(url)
      expect(preventDefault.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(shell.openExternal).mock.invocationCallOrder[0])
    },
  )

  it('opens new-window links externally without creating an Electron window', () => {
    const { openWindow } = setup()
    expect(openWindow({ url: 'https://example.com/' } as Parameters<typeof openWindow>[0])).toEqual({ action: 'deny' })
    expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/')
  })

  it.each([
    'file:///C:/Windows/notepad.exe',
    'javascript:alert(1)',
    'data:text/html,hello',
    'mailto:test@example.com',
    'codey://coderead/text?root=r&path=a.ts#L1-L2',
    'not a URL',
  ])('blocks unhandled non-website destinations: %s', (url) => {
    const { contents, openWindow } = setup()
    const preventDefault = vi.fn()
    contents.emit('will-navigate', { url, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(openWindow({ url } as Parameters<typeof openWindow>[0])).toEqual({ action: 'deny' })
    expect(shell.openExternal).not.toHaveBeenCalled()
  })

  it('cancels main-frame redirects and opens the website externally', () => {
    const { contents } = setup()
    const preventDefault = vi.fn()
    contents.emit('will-redirect', { url: 'https://example.com/', isMainFrame: true, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(shell.openExternal).toHaveBeenCalledExactlyOnceWith('https://example.com/')
  })

  it('does not launch the browser for subframe redirects', () => {
    const { contents } = setup()
    const preventDefault = vi.fn()
    contents.emit('will-redirect', { url: 'https://example.com/', isMainFrame: false, preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(shell.openExternal).not.toHaveBeenCalled()
  })

  it('keeps navigation blocked and records browser launch failures', async () => {
    const error = new Error('Browser unavailable')
    vi.mocked(shell.openExternal).mockRejectedValueOnce(error)
    const { contents } = setup()
    const preventDefault = vi.fn()
    contents.emit('will-navigate', { url: 'https://example.com/', preventDefault })
    await Promise.resolve()
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(log.warn).toHaveBeenCalledWith('external-link.open.failed', error)
  })
})
