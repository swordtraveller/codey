import { afterEach, describe, expect, it, vi } from 'vitest'
import { runAgentTool } from '../src/main/tools'
import type { Project } from '../src/shared/types'

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '.' } }))

const project = { folders: [] } as unknown as Project
const requestedUrl = 'https://example.org/course'
const open = (url = requestedUrl, enabled = true) => runAgentTool(project, {
  id: 'open', type: 'function', function: { name: 'web_open', arguments: JSON.stringify({ url }) },
}, [], undefined, enabled)

function mockPage(html: string) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(html, {
    headers: { 'Content-Type': 'text/html; charset=utf-8' },
  }))
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => { vi.unstubAllGlobals() })

describe('web_open', () => {
  it('reports actual redirects, resolves links from the final page, and does not fetch them automatically', async () => {
    const fetch = mockPage(`
      <title> 数据库 &amp; Systems </title>
      <h1>Course</h1><p>Read the syllabus.</p>
      <a href="notes?a=1&amp;b=2"><strong>Week 1</strong> &amp; notes</a>
      <a href="./notes?a=1&amp;b=2">Duplicate</a>
      <a href=../labs>Labs</a>
      <a href="//docs.example.org/guide#start"><img alt="Guide" src="/icon.png"></a>
      <script>ignoreMe()</script>`)
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://school.example.edu/db/' } }))
      .mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'fall/' } }))
    const page = JSON.parse(await open())
    expect(page).toEqual({
      requestedUrl, finalUrl: 'https://school.example.edu/db/fall/', url: 'https://school.example.edu/db/fall/',
      redirected: true, status: 200, contentType: 'text/html; charset=utf-8', title: '数据库 & Systems',
      content: expect.stringContaining('[UNTRUSTED WEB CONTENT]\nCourse\nRead the syllabus.'), truncated: false,
      links: [
        { text: 'Week 1 & notes', url: 'https://school.example.edu/db/fall/notes?a=1&b=2' },
        { text: 'Labs', url: 'https://school.example.edu/db/labs' },
        { text: 'Guide', url: 'https://docs.example.org/guide#start' },
      ],
    })
    expect(page.content).not.toContain('ignoreMe')
    expect(fetch).toHaveBeenCalledTimes(3)
    fetch.mockResolvedValueOnce(new Response('Week 1'))
    expect(JSON.parse(await open(page.links[0].url)).content).toContain('Week 1')
  })

  it('honors the first HTML base and extracts only navigable public links', async () => {
    mockPage(`
      <base href="/assets/"><base href="https://other.example/">
      <a href=book aria-label="Textbook"></a>
      <a href='/course#top'>Here</a><a href=''>Empty</a>
      <a href='file:///test'>File</a><a href='javascript:void(0)'>Script</a>
      <a href='mailto:test@example.org'>Mail</a><a href='data:text/plain,test'>Data</a>
      <a href='http://localhost/'>Local</a><a href='http://127.0.0.1/'>Local</a>
      <a href='https://user:pass@example.org'>Credentials</a><a href='http://['>Broken</a>
      <!-- <a href='/comment'>Comment</a> -->
      <script>const markup = '<a href="/fake">Fake</a>'</script>
      <template><a href='/template'>Template</a></template>`)
    expect(JSON.parse(await open())).toMatchObject({
      title: '', redirected: false, links: [{ text: 'Textbook', url: 'https://example.org/assets/book' }],
    })
  })

  it('does not mistake URL normalization for a redirect or parse markup in JSON', async () => {
    const body = JSON.stringify({ data: '<title>Not HTML</title><a href="/test">Link</a>' })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'application/json' } })))
    expect(JSON.parse(await open('https://EXAMPLE.org'))).toMatchObject({
      requestedUrl: 'https://EXAMPLE.org', finalUrl: 'https://example.org/', redirected: false,
      title: '', links: [], content: '[UNTRUSTED WEB CONTENT]\n' + body, truncated: false,
    })
  })

  it('preserves metadata, links and a text prefix under the serialized tool limit', async () => {
    const links = Array.from({ length: 400 }, (_, i) => `<a href="/${i}">${i}</a>`).join('')
    mockPage(`<title>Long page</title><p>${'"\\😃'.repeat(12000)}</p>${links}`)
    const output = await open()
    expect(output.length).toBeLessThanOrEqual(20_000)
    const page = JSON.parse(output)
    expect(page).toMatchObject({ title: 'Long page', truncated: true, finalUrl: requestedUrl })
    expect(page.links[0]).toEqual({ text: '0', url: 'https://example.org/0' })
    expect(page.links.length).toBeLessThan(400)
    expect(page.content.length).toBeGreaterThan(5_000)
    expect(page.content).not.toMatch(/[\uD800-\uDBFF]$/)
  })

  it('flags link-only truncation without shortening the body', async () => {
    mockPage(`<a href="/${'x'.repeat(2000)}">Too long</a> <a href="/ok">OK</a>`)
    expect(JSON.parse(await open())).toMatchObject({
      truncated: true, links: [{ text: 'OK', url: 'https://example.org/ok' }],
      content: '[UNTRUSTED WEB CONTENT]\nToo long OK',
    })
  })

  it('still enforces network permission and validates each redirect before fetching', async () => {
    const fetch = mockPage('').mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://localhost/' } }))
    await expect(open(requestedUrl, false)).rejects.toThrow('disabled')
    expect(fetch).not.toHaveBeenCalled()
    await expect(open()).rejects.toThrow('Private or local')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
