import type { TranslationResult } from '../shared/translation'

const maxQueryBytes = 500
// Bound the number of sequential requests even for short, heavily formatted messages.
const maxRequests = 50
const maxCharacters = 5000

type Part = { text: string; translate: boolean }

// Prefer sentence and word boundaries without splitting a UTF-8 code point.
function splitProse(text: string): Part[] {
  const parts: Part[] = []
  while (text) {
    let bytes = 0
    let end = 0
    let sentence = 0
    let word = 0
    for (const char of text) {
      bytes += Buffer.byteLength(char)
      if (bytes > maxQueryBytes) break
      end += char.length
      if (/[。！？!?]/.test(char) || (char === '.' && /\s/.test(text[end]))) sentence = end
      if (/\s/.test(char)) word = end
    }
    if (end < text.length) end = sentence || word || end
    const chunk = text.slice(0, end)
    const query = chunk.trim()
    const start = chunk.indexOf(query)
    if (start) parts.push({ text: chunk.slice(0, start), translate: false })
    if (query) parts.push({ text: query, translate: /[a-z\p{Script=Han}]/iu.test(query) })
    if (start + query.length < end) parts.push({ text: chunk.slice(start + query.length), translate: false })
    text = text.slice(end)
  }
  return parts
}

// Keep code, common diagnostics and link destinations out of translation requests.
const literal = /(`+[^`\r\n]*`+|https?:\/\/\S+|\]\([^)\r\n]+\)|(?:[a-z]:[\\/]|\.{0,2}\/)[^\s]+|\r\n|\n|\r)/gi
const diagnostic = /^\s*(?:Traceback \(most recent call last\):|(?:\w*Error|\w*Exception|Caused by):|at \S+ \(|\d{4}-\d{2}-\d{2}[T ]|\[?(?:DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b)/

function messageParts(content: string): Part[] {
  const parts: Part[] = []
  let fence = ''
  let traceback = false
  for (const line of content.split(/(?<=\n)/)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (/^\s*Traceback \(most recent call last\):/.test(line)) traceback = true
    if (!line.trim()) traceback = false
    if (fence || marker || traceback || diagnostic.test(line)) {
      parts.push({ text: line, translate: false })
      if (!fence && marker) fence = marker
      else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = ''
      continue
    }
    for (const [index, text] of line.split(literal).entries()) {
      if (index % 2) parts.push({ text, translate: false })
      else parts.push(...splitProse(text))
    }
  }
  return parts
}

export async function translateMessage(
  content: string,
  request: (url: string, init: RequestInit) => Promise<Response>,
): Promise<TranslationResult> {
  if (typeof content !== 'string' || !content.trim()) return { ok: false, error: 'translationEmpty' }
  const parts = messageParts(content)
  const queries = parts.filter(part => part.translate)
  if (!queries.length) return { ok: false, error: 'translationEmpty' }
  if (queries.length > maxRequests || queries.reduce((count, part) => count + Array.from(part.text).length, 0) > maxCharacters) {
    return { ok: false, error: 'translationTooLong' }
  }
  const prose = queries.map(part => part.text).join(' ')
  const han = prose.match(/\p{Script=Han}/gu)?.length ?? 0
  const words = prose.match(/[a-z]+/gi)?.length ?? 0
  const langpair = han > 0 && han >= words ? 'zh-CN|en' : 'en|zh-CN'
  const signal = AbortSignal.timeout(30_000)
  try {
    for (const part of queries) {
      const params = new URLSearchParams({ q: part.text, langpair })
      const response = await request(`https://api.mymemory.translated.net/get?${params}`, {
        signal, redirect: 'error', credentials: 'omit', cache: 'no-store',
      })
      if (response.status === 429) return { ok: false, error: 'translationQuota' }
      if (!response.ok) return { ok: false, error: 'translationFailed' }
      const data = await response.json()
      if (Number(data.responseStatus) === 429 || data.quotaFinished === true) {
        return { ok: false, error: 'translationQuota' }
      }
      const text = data.responseData?.translatedText
      if (Number(data.responseStatus) !== 200 || typeof text !== 'string' || !text.trim()) {
        return { ok: false, error: 'translationFailed' }
      }
      part.text = text
    }
    return { ok: true, text: parts.map(part => part.text).join('') }
  } catch {
    // Network errors may contain the URL, including the user's text.
    return { ok: false, error: 'translationFailed' }
  }
}
