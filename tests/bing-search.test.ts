import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

function desktop() {
  let status = 200
  let loaded = ''
  const page = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: vi.fn(),
    isDestroyed: () => false,
    close: vi.fn(),
    getURL: () => loaded,
    loadURL: vi.fn(async (url: string) => {
      loaded = url.replace('www.bing.com', 'cn.bing.com')
      page.emit('did-navigate', {}, loaded, status)
    }),
    executeJavaScript: vi.fn().mockResolvedValue(true),
  })
  const isolated = Object.assign(new EventEmitter(), {
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
    fetch: vi.fn<typeof fetch>(),
  })
  const fromPartition = vi.fn(() => isolated)
  const view = vi.fn(class { webContents = page })
  vi.doMock('electron', () => ({ session: { fromPartition }, WebContentsView: view }))
  return { page, isolated, view, fromPartition, setStatus: (code: number) => { status = code } }
}

beforeEach(() => {
  vi.resetModules()
  vi.stubGlobal('process', Object.create(process, { versions: { value: { ...process.versions, electron: '37' } } }))
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.doUnmock('electron')
  vi.unstubAllGlobals()
})

describe('desktop Bing searches', () => {
  it('reads results in the isolated session and keeps the original query on fallback and subsequent searches', async () => {
    const { page, isolated, view, fromPartition } = desktop()
    const { webSearch } = await import('../src/main/web-search')
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 202 }))
    const html = '<li class="b_algo"><h2><a href="https://example.org/course">CMU 15-445</a></h2></li>'
    isolated.fetch.mockImplementation(async () => new Response(html))
    const first = '数据库 神课 推荐 CMU 15-445'
    const second = 'site:example.org "C++" & C# 课程'
    const result = await webSearch(first)
    expect(result.results[0]).toMatchObject({ title: 'CMU 15-445', source: 'bing' })
    expect(result.errors?.duckduckgo).toContain('202')
    await webSearch(second, ['bing'])
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fromPartition).toHaveBeenCalledWith('codey-bing-search', { cache: false })
    expect(view).toHaveBeenCalledWith({ webPreferences: expect.objectContaining({
      session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true,
    }) })
    expect(page.loadURL).toHaveBeenCalledTimes(1)
    expect(new URL(page.loadURL.mock.calls[0][0]).searchParams.get('q')).toBe(first)
    expect(page.close).toHaveBeenCalledTimes(1)
    expect(isolated.fetch.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('q'))).toEqual([first, second])
    for (const [input, options] of isolated.fetch.mock.calls) {
      expect(new URL(String(input)).origin).toBe('https://cn.bing.com')
      expect(options?.redirect).toBe('error')
    }
  })

  it('blocks foreign destinations, non-search navigations, writes, and downloads', async () => {
    const { page, isolated } = desktop()
    const { webSearch } = await import('../src/main/web-search')
    isolated.fetch.mockResolvedValueOnce(new Response('<div class="b_no">No results</div>'))
    await webSearch('test', ['bing'])
    const [filter] = isolated.webRequest.onBeforeRequest.mock.calls[0]
    const blocked = (url: string, resourceType = 'mainFrame', method = 'GET') => {
      const respond = vi.fn()
      filter({ url, resourceType, method }, respond)
      return respond.mock.calls[0][0].cancel
    }
    expect(blocked('https://www.bing.com/search?q=test')).toBe(false)
    expect(blocked('https://r.bing.com/a.js', 'script')).toBe(false)
    expect(blocked('https://www.bing.com/search?q=test', 'other', 'POST')).toBe(true)
    expect(blocked('https://www.bing.com/login')).toBe(true)
    expect(blocked('https://example.org/a.js', 'script')).toBe(true)
    expect(blocked('http://127.0.0.1/search')).toBe(true)
    const preventDefault = vi.fn()
    page.emit('will-redirect', { url: 'https://cn.bing.com/search?q=changed', preventDefault })
    isolated.emit('will-download', { preventDefault })
    expect(preventDefault).toHaveBeenCalledTimes(2)
  })

  it.each([429, 200])('stops on a rate limit or verification page (HTTP %i)', async status => {
    const { page, isolated, setStatus } = desktop()
    const { webSearch } = await import('../src/main/web-search')
    setStatus(status)
    page.executeJavaScript.mockResolvedValueOnce(false)
    await expect(webSearch('CMU 15-445', ['bing'])).rejects.toThrow(status === 429 ? '429' : 'verification')
    expect(page.close).toHaveBeenCalledOnce()
    expect(isolated.fetch).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('closes the view on cancellation without sending another request', async () => {
    const { page, isolated } = desktop()
    const { webSearch } = await import('../src/main/web-search')
    const controller = new AbortController()
    page.loadURL.mockImplementationOnce(() => new Promise(() => {}))
    const pending = webSearch('React useEffect', ['bing'], controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(page.close).toHaveBeenCalledOnce()
    expect(isolated.fetch).not.toHaveBeenCalled()
  })
})
