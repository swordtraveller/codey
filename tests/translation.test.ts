import { describe, expect, it, vi } from 'vitest'
import { translateMessage } from '../src/main/translation'

function success(text: string): Response {
  return Response.json({ responseStatus: '200', responseData: { translatedText: text } })
}

describe('anonymous MyMemory translation', () => {
  it.each([
    ['Hello & goodbye?', 'en|zh-CN', '你好，再见？'],
    ['请检查 API 的设置。', 'zh-CN|en', 'Please check the API settings.'],
  ])('translates %s without credentials', async (content, langpair, text) => {
    const request = vi.fn(async (_url: string, _init: RequestInit) => success(text))
    expect(await translateMessage(content, request)).toEqual({ ok: true, text })
    const [url, init] = request.mock.calls[0]!
    expect(url).toBe(`https://api.mymemory.translated.net/get?${new URLSearchParams({ q: content, langpair })}`)
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
  })

  it('respects UTF-8 byte and paragraph boundaries without losing text', async () => {
    const content = '  ' + '好'.repeat(166) + '🌍你好。' + '短句。'.repeat(70) + '\r\n\n' + 'a'.repeat(501)
    const sent: string[] = []
    const result = await translateMessage(content, async url => {
      const q = new URL(url).searchParams.get('q')!
      sent.push(q)
      return success(q)
    })
    expect(result).toEqual({ ok: true, text: content })
    expect(sent.length).toBeGreaterThan(3)
    for (const q of sent) {
      expect(Buffer.byteLength(q)).toBeLessThanOrEqual(500)
      expect(q).not.toMatch(/[\r\n�]/)
    }
  })

  it('keeps fenced and inline code, links and diagnostics local', async () => {
    const content = 'Read `secret` at https://example.org/private\n```ts\nconst secret = 1\n```\nError: private\n  at fn (private:1)\nDone'
    const sent: string[] = []
    const result = await translateMessage(content, async url => {
      const q = new URL(url).searchParams.get('q')!
      sent.push(q)
      return success(q.toUpperCase())
    })
    expect(sent).toEqual(['Read', 'at', 'Done'])
    expect(result).toEqual({ ok: true, text: content.replace('Read', 'READ').replace(' at ', ' AT ').replace('Done', 'DONE') })
  })

  it('does not count artificial split points against the character limit', async () => {
    const content = 'x'.repeat(5000)
    const result = await translateMessage(content, async url => success(new URL(url).searchParams.get('q')!))
    expect(result).toEqual({ ok: true, text: content })
  })

  it('does not submit empty, code-only or oversized messages', async () => {
    const request = vi.fn()
    for (const content of ['', '`hello`', '~~~\nprivate']) {
      expect(await translateMessage(content, request)).toEqual({ ok: false, error: 'translationEmpty' })
    }
    expect(await translateMessage('x'.repeat(5001), request)).toEqual({ ok: false, error: 'translationTooLong' })
    expect(request).not.toHaveBeenCalled()
  })

  it('stops on quota and never returns server details or network errors', async () => {
    for (const response of [new Response(null, { status: 429 }), Response.json({ responseStatus: 429 })]) {
      const request = vi.fn(async () => response)
      expect(await translateMessage('Hello\nWorld', request)).toEqual({ ok: false, error: 'translationQuota' })
      expect(request).toHaveBeenCalledTimes(1)
    }
    const failed = { ok: false, error: 'translationFailed' }
    expect(await translateMessage('Hello', async () => { throw Error('private URL') })).toEqual(failed)
    expect(await translateMessage('Hello', async () => Response.json({ responseStatus: 400, responseDetails: 'private' }))).toEqual(failed)
    expect(await translateMessage('Hello', async () => success(''))).toEqual(failed)
  })
})
