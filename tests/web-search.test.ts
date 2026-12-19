import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAgentTools, runAgentTool } from '../src/main/tools'
import { webSearch, webSearchTool } from '../src/main/web-search'
import type { Project } from '../src/shared/types'

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '.' } }))

const project = { folders: [] } as unknown as Project
const call = (args: object, enabled = true) => runAgentTool(project, {
  id: 'search', type: 'function', function: { name: 'web_search', arguments: JSON.stringify(args) },
}, [], undefined, enabled)

function mockFetch() {
  const fetch = vi.fn<typeof globalThis.fetch>()
  vi.stubGlobal('fetch', fetch)
  return fetch
}

function bingResult(url: string) {
  return `<li class="b_algo"><h2><a href="${url}">A <strong>result</strong></a></h2><div class="b_caption"><p>Details &amp; links</p></div></li>`
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('anonymous web_search', () => {
  it('checks both network permission and source allowlist before making any requests', async () => {
    const fetch = mockFetch()
    expect(createAgentTools(project, false)).not.toContainEqual(webSearchTool)
    expect(createAgentTools(project, true)).toContainEqual(webSearchTool)
    await expect(call({ query: 'test', sources: ['bing'] }, false)).rejects.toThrow('disabled')
    for (const sources of [[], 'github', ['bing', 'google'], [null], ['https://example.org/']]) {
      await expect(call({ query: 'test', sources })).rejects.toThrow('sources')
    }
    await expect(call({ query: '  ' })).rejects.toThrow('query')
    await expect(call({ query: 'a'.repeat(501) })).rejects.toThrow('query')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps DuckDuckGo as the default and decodes its redirect exactly once', async () => {
    const url = 'https://example.org/path?value=a%26b'
    const fetch = mockFetch().mockResolvedValue(new Response(`
      <a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(url)}">Title</a>
      <a class="result__snippet">Example &amp; <b>more</b></a>
      <a href="http://127.0.0.1/private" class="result__a">Private</a>`))
    expect(JSON.parse(await call({ query: '  foo  ' }))).toMatchObject({
      query: 'foo', source: 'DuckDuckGo HTML', truncated: false,
      results: [{ title: 'Title', snippet: 'Example & more', url, source: 'duckduckgo' }],
    })
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('falls back on verification pages and validates Bing destinations, including redirects', async () => {
    const url = 'https://example.com/docs'
    const redirect = (target: string) => `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64url')}`
    const fetch = mockFetch()
      .mockResolvedValueOnce(new Response('verify', { status: 202 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cn.bing.com/search?q=test' } }))
      .mockResolvedValueOnce(new Response([redirect('http://localhost/'), redirect(url), url, 'javascript:void(0)'].map(bingResult).join('')))
    const data = await webSearch('test')
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(data.errors?.duckduckgo).toContain('202')
    expect(data.results).toEqual([{ source: 'bing', title: 'A result', snippet: 'Details & links', url }])
  })

  it('does not fall back on explicit sources, normal no-results pages, or cancellation', async () => {
    const controller = new AbortController()
    const fetch = mockFetch()
      .mockResolvedValueOnce(new Response('verification required'))
      .mockResolvedValueOnce(new Response('<div class="no-results">No matches</div>'))
      .mockImplementationOnce(async () => { controller.abort(); throw new Error('stopped') })
    await expect(webSearch('test', ['duckduckgo'])).rejects.toThrow('verification')
    expect((await webSearch('test')).results).toEqual([])
    await expect(webSearch('test', undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it('combines public repositories, issues/PRs and Stack Overflow questions without credentials', async () => {
    const query = 'C++ & 中文 #123'
    const repos = Array.from({ length: 8 }, (_, i) => ({ full_name: `org/r${i}`, html_url: `https://github.com/org/r${i}`, description: 'project' }))
    const fetch = mockFetch()
      .mockResolvedValueOnce(Response.json({ items: repos }))
      .mockResolvedValueOnce(Response.json({ items: [{ title: 'Fix', html_url: 'https://github.com/org/r0/pull/1', body: 'x'.repeat(50000) }] }))
      .mockResolvedValueOnce(Response.json({ items: [{ title: 'Q &amp; A', link: 'https://stackoverflow.com/questions/1', owner: { display_name: 'Alice' }, score: 5, answer_count: 1, accepted_answer_id: 2, tags: ['c++'], body: '<p>Details</p>' }] }))
    const data = JSON.parse(await call({ query, sources: ['github', 'github_issues', 'stackoverflow', 'github'] }))
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/search/repositories', '/search/issues', '/2.3/search/advanced'])
    for (const [url, options] of fetch.mock.calls) {
      expect(new URL(String(url)).searchParams.get('q')).toBe(query)
      const headers = new Headers(options?.headers)
      expect(headers.has('authorization')).toBe(false)
      expect(headers.has('cookie')).toBe(false)
    }
    expect(data.results).toHaveLength(8)
    expect(data.truncated).toBe(true)
    expect(data.results[0]).toMatchObject({ source: 'github', title: 'org/r0' })
    expect(data.results[1]).toMatchObject({ source: 'github_issues', title: 'Fix', snippet: 'x'.repeat(500) })
    expect(data.results[2]).toMatchObject({ source: 'stackoverflow', title: 'Q & A', snippet: expect.stringMatching(/Alice.*accepted.*Details/) })
  })

  it('isolates source failures and removes duplicate links across providers', async () => {
    const url = 'https://github.com/org/project'
    mockFetch().mockResolvedValueOnce(new Response(bingResult(url)))
      .mockResolvedValueOnce(Response.json({ items: [{ html_url: url, full_name: 'org/project' }] }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
    const data = await webSearch('test', ['bing', 'github', 'stackoverflow'])
    expect(data.results).toHaveLength(1)
    expect(data.errors?.stackoverflow).toContain('429')
  })

  it('respects Stack Exchange backoff without blocking other providers', async () => {
    vi.useFakeTimers()
    const fetch = mockFetch().mockResolvedValueOnce(Response.json({ items: [], backoff: 3 }))
      .mockResolvedValueOnce(Response.json({ items: [] })).mockResolvedValueOnce(Response.json({ items: [] }))
    await webSearch('test', ['stackoverflow'])
    const data = await webSearch('other', ['stackoverflow', 'github'])
    expect(data.errors?.stackoverflow).toContain('backoff')
    vi.advanceTimersByTime(3001)
    await webSearch('again', ['stackoverflow'])
    expect(fetch).toHaveBeenCalledTimes(3)
  })
})
