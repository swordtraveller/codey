import { describe, expect, it } from 'vitest'
import { parseSrt } from '../src/main/subtitles'

const example = '1\n00:00:01,200 --> 00:00:03,400\n第一行\n第二行\n\n2\n00:00:04,000 --> 00:00:05,500\n下一句'

describe('SRT subtitles', () => {
  it('keeps multiline text, original line numbers and millisecond timestamps with BOM and CRLF', () => {
    const cues = parseSrt(Buffer.from('\uFEFF' + example.replace(/\n/g, '\r\n')))
    expect(cues).toEqual([
      { content: '第一行\n第二行', lineStart: 3, lineEnd: 4, subtitleStartMs: 1200, subtitleEndMs: 3400 },
      { content: '下一句', lineStart: 8, lineEnd: 8, subtitleStartMs: 4000, subtitleEndMs: 5500 },
    ])
  })

  it('accepts optional sequence numbers, decimal points and hour-long timestamps', () => {
    expect(parseSrt(Buffer.from('\n01:02:03.004 --> 01:02:05.006\nHello'))).toEqual([
      { content: 'Hello', lineStart: 3, lineEnd: 3, subtitleStartMs: 3723004, subtitleEndMs: 3725006 },
    ])
  })

  it('cleans common styling and entities without stripping literal comparisons', () => {
    const content = String.raw`{\an8}<i>Hello</i> <font color="red">world</font><br />&amp; &lt;b&gt; &#20013;&#x6587; x < y`
    const [cue] = parseSrt(Buffer.from('1\n00:00:01,000 --> 00:00:02,000\n' + content))
    expect(cue.content).toBe('Hello world & <b> 中文 x < y')
  })

  it.each(['LE', 'BE'])('decodes UTF-16%s with a BOM', (order) => {
    const data = Buffer.from('\uFEFF' + example, 'utf16le')
    if (order === 'BE') data.swap16()
    expect(parseSrt(data)[0].content).toBe('第一行\n第二行')
  })

  it('maps leading formatting-only lines and trailing whitespace back to source lines', () => {
    const cues = parseSrt(Buffer.from('\n1\n00:00:01,000 --> 00:00:02,000\n<i></i>\n正文\n<b></b>\n'))
    expect(cues[0]).toMatchObject({ content: '正文', lineStart: 5, lineEnd: 5 })
  })

  it.each([
    ['', 'no readable subtitle'],
    ['plain text', 'timestamp at line 1'],
    [example.replace('\n\n2', '\n2'), 'separator before line 6'],
    ['1\n00:00:99,000 --> 00:00:02,000\nInvalid', 'timestamp at line 2'],
    ['1\n00:00:03,000 --> 00:00:02,000\nInvalid', 'time range at line 2'],
    [example + '\n\n3\nbad timestamp\nLost text', 'timestamp at line 11'],
  ])('rejects malformed subtitles rather than indexing corrupt text (%s)', (text, message) => {
    expect(() => parseSrt(Buffer.from(text))).toThrow(message)
  })

  it('rejects invalid UTF-8 and UTF-16 without a BOM with an encoding explanation', () => {
    expect(() => parseSrt(Buffer.from([0xff, 0xff, 0xff]))).toThrow('encoding')
    expect(() => parseSrt(Buffer.from(example, 'utf16le'))).toThrow('encoding')
  })
})
