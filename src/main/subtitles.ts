/** A subtitle cue keeps positions in the original file, not in normalized text. */
export type SubtitleCue = {
  content: string
  lineStart: number
  lineEnd: number
  subtitleStartMs: number
  subtitleEndMs: number
}

export class SubtitleParseError extends Error {}

function decodeSubtitle(data: Uint8Array): string {
  try {
    const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le'
      : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8'
    const text = new TextDecoder(encoding, { fatal: true }).decode(data)
    if (text.includes('\0')) throw new Error('Unexpected NUL character')
    return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  } catch {
    throw new SubtitleParseError('Unsupported subtitle encoding; save the SRT as UTF-8 or UTF-16 with a BOM')
  }
}

function cleanSubtitleLine(line: string): string {
  return line
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<\/?(?:i|b|u|s|font)\b[^>]*>/gi, '')
    .replace(/\{\\an[1-9]\}/g, '')
    .replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (entity, value: string) => {
      const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
      const key = value.toLowerCase()
      if (!key.startsWith('#')) return named[key] ?? entity
      const code = key.startsWith('#x') ? Number.parseInt(key.slice(2), 16) : Number.parseInt(key.slice(1), 10)
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : entity
    })
    .trim()
}

function timestampMs(value: string): number {
  const [hours, minutes, seconds, millis] = value.split(/[:,.]/).map(Number)
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis
}

export function parseSrt(data: Uint8Array): SubtitleCue[] {
  const lines = decodeSubtitle(data).split('\n')
  const cues: SubtitleCue[] = []
  const timestamp = '(\\d{2,}:[0-5]\\d:[0-5]\\d[,.]\\d{3})'
  const timing = new RegExp('^' + timestamp + '\\s+-->\\s+' + timestamp + '(?:\\s+.*)?$')
  let offset = 0
  while (offset < lines.length) {
    if (!lines[offset].trim()) { offset += 1; continue }
    let end = offset + 1
    while (end < lines.length && lines[end].trim()) end += 1
    const timeLine = /^\d+$/.test(lines[offset].trim()) ? offset + 1 : offset
    const match = lines[timeLine]?.trim().match(timing)
    if (!match || timeLine >= end) throw new SubtitleParseError('Invalid SRT timestamp at line ' + (timeLine + 1))
    const subtitleStartMs = timestampMs(match[1])
    const subtitleEndMs = timestampMs(match[2])
    if (!Number.isSafeInteger(subtitleEndMs) || subtitleEndMs < subtitleStartMs) {
      throw new SubtitleParseError('Invalid SRT time range at line ' + (timeLine + 1))
    }
    for (let line = timeLine + 1; line < end; line += 1) {
      if (timing.test(lines[line].trim())) {
        throw new SubtitleParseError('Missing SRT cue separator before line ' + (line + 1))
      }
    }
    const body = lines.slice(timeLine + 1, end).map(cleanSubtitleLine)
    const first = body.findIndex((line) => line.length > 0)
    let last = body.length - 1
    while (last >= 0 && !body[last]) last -= 1
    if (first >= 0) cues.push({
      content: body.slice(first, last + 1).join('\n'),
      lineStart: timeLine + 2 + first,
      lineEnd: timeLine + 2 + last,
      subtitleStartMs,
      subtitleEndMs,
    })
    offset = end
  }
  if (cues.length === 0) throw new SubtitleParseError('SRT contains no readable subtitle cues')
  return cues
}
