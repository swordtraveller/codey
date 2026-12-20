import { parse, type DefaultTreeAdapterTypes as Html } from 'parse5'
import { maxOutputSize } from './sandbox'

const webRequestTimeoutMs = 15_000
const maxLinkOutputSize = 6_000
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

export async function fetchWebResponse(input: string, signal?: AbortSignal): Promise<{ response: Response; url: string; redirected: boolean }> {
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
      return { response, url: url.toString(), redirected: redirect > 0 }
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

type PageLink = { text: string; url: string }
const excludedTags = new Set(['script', 'style', 'noscript', 'svg', 'template'])
const blockTags = new Set(['br', 'div', 'p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'tr', 'pre', 'blockquote'])

function attribute(element: Html.Element, name: string) {
  return element.attrs.find(attr => attr.name === name)?.value
}

// Walk iteratively so deeply nested pages cannot overflow the call stack.
function* pageNodes(root: Html.ParentNode) {
  const stack = root.childNodes.slice().reverse()
  while (stack.length) {
    const node = stack.pop()!
    if ('tagName' in node) {
      if (excludedTags.has(node.tagName)) continue
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i])
      yield node
    } else if ('value' in node) {
      yield node
    }
  }
}

function label(element: Html.Element) {
  const parts: string[] = []
  for (const node of pageNodes(element)) {
    if ('value' in node) parts.push(node.value)
    else if (node.tagName === 'img') parts.push(attribute(node, 'alt') ?? '')
    else if (node.tagName === 'br') parts.push(' ')
  }
  return parts.join('').replace(/\s+/g, ' ').trim() || attribute(element, 'aria-label')?.trim() || attribute(element, 'title')?.trim() || ''
}

function extractPage(raw: string, finalUrl: string) {
  let title = ''
  let base: string | undefined
  const anchors: Html.Element[] = []
  const text: string[] = []
  for (const node of pageNodes(parse(raw))) {
    if ('value' in node) {
      if (node.parentNode?.nodeName !== 'title') text.push(node.value)
      continue
    }
    if (node.tagName === 'title' && !title) title = label(node)
    if (node.tagName === 'base') base ??= attribute(node, 'href')
    if (node.tagName === 'a') anchors.push(node)
    if (blockTags.has(node.tagName)) text.push('\n')
  }

  let baseUrl = finalUrl
  if (base) {
    try { baseUrl = new URL(base, finalUrl).href } catch { /* Invalid base: use the document URL. */ }
  }
  const links: PageLink[] = []
  const documentUrl = finalUrl.split('#', 1)[0]
  const seen = new Set<string>()
  let truncated = title.length > 512
  let remaining = maxLinkOutputSize
  for (const anchor of anchors) {
    const href = attribute(anchor, 'href')?.trim()
    if (!href) continue
    let url: string
    try {
      url = validateWebUrl(new URL(href, baseUrl).href).href
    } catch { continue }
    if (url.split('#', 1)[0] === documentUrl || seen.has(url)) continue
    if (url.length > 2_000) {
      truncated = true
      continue
    }
    const name = label(anchor)
    const link = { text: name.slice(0, 240), url }
    const size = JSON.stringify(link).length + 1
    if (size > remaining) {
      truncated = true
      break
    }
    if (name.length > link.text.length) truncated = true
    remaining -= size
    seen.add(url)
    links.push(link)
  }
  const content = text.join(' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title: title.slice(0, 512), content, links, truncated }
}

// Account for JSON escaping before stringifyResult applies its all-or-nothing limit.
function fitContent(text: string, budget: number) {
  if (text.length <= budget && JSON.stringify(text).length - 2 <= budget) return text
  let low = 0
  let high = Math.min(text.length, budget)
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (JSON.stringify(text.slice(0, mid)).length - 2 <= budget) low = mid
    else high = mid - 1
  }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '')
}

export async function webOpen(input: string, signal?: AbortSignal) {
  const { response, url, redirected } = await fetchWebResponse(input, signal)
  if (!response.ok) throw new Error('Web request failed with HTTP ' + response.status)
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
  if (!contentType.startsWith('text/') && !contentType.includes('json') && !contentType.includes('xml')) {
    throw new Error('Only text, HTML, JSON, or XML web content is supported')
  }
  const contentLength = Number(response.headers.get('content-length') ?? 0)
  if (contentLength > maxWebResponseBytes) throw new Error('Web response is too large')
  const { text: raw, truncated: responseTruncated } = await readWebText(response, signal)
  const page = contentType.includes('html') ? extractPage(raw, url) : { title: '', content: raw, links: [], truncated: false }
  const result = {
    requestedUrl: input,
    finalUrl: url,
    url,
    redirected,
    status: response.status,
    contentType,
    title: page.title,
    links: page.links,
    content: '[UNTRUSTED WEB CONTENT]\n',
    truncated: responseTruncated || page.truncated,
  }
  const budget = maxOutputSize - JSON.stringify(result).length
  if (budget < 0) throw new Error('Web page metadata exceeds the tool output limit')
  const content = fitContent(page.content, budget)
  result.content += content
  result.truncated ||= content.length < page.content.length
  return result
}
