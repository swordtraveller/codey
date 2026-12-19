import { truncateOutput } from './sandbox'

const webRequestTimeoutMs = 15_000
const maxWebContentSize = 50_000
const maxWebResponseBytes = 1_000_000

export function validateWebUrl(input: string): URL {
  let url: URL
  try {
    url = new URL(input)
  } catch {
    throw new Error('A valid HTTP(S) URL is required')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Only HTTP(S) URLs without credentials are allowed')
  }
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const privateIpv4 = /^(0|10|127|169\.254|192\.168)\./.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
  const privateIpv6 = hostname === '::1' || hostname === '0:0:0:0:0:0:0:1' ||
    hostname.startsWith('fc') || hostname.startsWith('fd') || hostname.startsWith('fe80:')
  if (
    hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') ||
    privateIpv4 || privateIpv6 || hostname === '169.254.169.254'
  ) {
    throw new Error('Private or local network URLs are not allowed')
  }
  return url
}

export function decodeHtml(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&(?:nbsp|ensp|emsp);/g, ' ')
    .replace(/&hellip;/g, '…')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

export function cleanHtml(value: string): string {
  return decodeHtml(value
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>|<\/div>|<\/li>|<\/h[1-6]>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export async function fetchWebResponse(input: string, signal?: AbortSignal): Promise<{ response: Response; url: string }> {
  let url = validateWebUrl(input)
  for (let redirect = 0; redirect <= 3; redirect += 1) {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), webRequestTimeoutMs)
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const response = await fetch(url, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'user-agent': 'Codey/0.5 (read-only web tool)' },
      })
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        if (!location) throw new Error('Web request returned a redirect without a location')
        if (redirect === 3) throw new Error('Too many web redirects')
        url = validateWebUrl(new URL(location, url).toString())
        continue
      }
      return { response, url: url.toString() }
    } catch (error) {
      signal?.throwIfAborted()
      if (controller.signal.aborted) throw new Error('Web request timed out after 15 seconds')
      throw error
    } finally {
      clearTimeout(timeoutId)
      signal?.removeEventListener('abort', abort)
    }
  }
  throw new Error('Too many web redirects')
}

export async function readWebText(response: Response, signal?: AbortSignal): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: '', truncated: false }
  signal?.throwIfAborted()
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  let timedOut = false
  const timeoutId = setTimeout(() => {
    timedOut = true
    void reader.cancel()
  }, webRequestTimeoutMs)
  const abort = () => void reader.cancel()
  signal?.addEventListener('abort', abort, { once: true })
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      const remaining = maxWebResponseBytes - total
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.slice(0, remaining))
        truncated = true
        await reader.cancel()
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
    signal?.throwIfAborted()
    if (timedOut) throw new Error('Web request timed out after 15 seconds')
    return { text: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8'), truncated }
  } finally {
    clearTimeout(timeoutId)
    signal?.removeEventListener('abort', abort)
  }
}

export async function webOpen(input: string, signal?: AbortSignal): Promise<unknown> {
  const { response, url } = await fetchWebResponse(input, signal)
  if (!response.ok) throw new Error('Web request failed with HTTP ' + response.status)
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.startsWith('text/') && !contentType.includes('json') && !contentType.includes('xml')) {
    throw new Error('Only text, HTML, JSON, or XML web content is supported')
  }
  const contentLength = Number(response.headers.get('content-length') ?? 0)
  if (contentLength > 1_000_000) throw new Error('Web response is too large')
  const { text: raw, truncated: responseTruncated } = await readWebText(response, signal)
  const content = truncateOutput(contentType.includes('html') ? cleanHtml(raw) : raw, maxWebContentSize)
  return {
    url,
    contentType,
    content: '[UNTRUSTED WEB CONTENT]\n' + content,
    truncated: responseTruncated || content.endsWith('[output truncated]'),
  }
}
