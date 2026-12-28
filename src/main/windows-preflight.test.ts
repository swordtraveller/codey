import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { windowsPreflight } from './windows-preflight'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))

function setup() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stdin: Object.assign(new EventEmitter(), { write: vi.fn() }), kill: vi.fn(),
  })
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>)
  const progress = vi.fn()
  const controller = new AbortController()
  const result = windowsPreflight.check({ key: 'id', title: 'test', app: 'Notepad', pid: 7 }, progress,
    controller.signal, 'takeover', (_, dispatch) => dispatch())
  child.stdout.write('waiting\r\nchecking\r\n')
  async function readback(step: number) {
    child.stdout.write(`ready:${step}\n`)
    expect(child.stdin.write).toHaveBeenLastCalledWith(`commit:${step}\n`)
    child.stdout.write(`step:${step}\n`)
    await vi.advanceTimersByTimeAsync(0)
  }
  return { child, progress, controller, result, readback }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('Windows paced Notepad helper protocol (no OS input)', () => {
  it('paces each confirmed line for one second, and never requests a trailing line break', async () => {
    const { child, progress, result, readback } = setup()
    for (let step = 1; step <= 19; step++) {
      await readback(step)
      if (step % 2 === 0) {
        expect(progress).toHaveBeenLastCalledWith(`takeoverLine:${step / 2}`)
        await vi.advanceTimersByTimeAsync(999)
        expect(child.stdin.write).toHaveBeenLastCalledWith(`commit:${step}\n`)
        await vi.advanceTimersByTimeAsync(1)
      }
      if (step < 19) expect(child.stdin.write).toHaveBeenLastCalledWith(`next:${step}\n`)
    }
    expect(progress).toHaveBeenLastCalledWith('takeoverLine:10')
    expect(child.stdin.write).toHaveBeenLastCalledWith('commit:19\n')
    child.stdout.write('verified')
    child.emit('close', 0)
    expect(await result).toBe('verified')
  })
  it('cancels the pending next step when the user stops between lines', async () => {
    const { child, result, controller, readback } = setup()
    await readback(1)
    await readback(2)
    controller.abort()
    expect(child.kill).toHaveBeenCalledOnce()
    child.emit('close', null)
    await expect(result).rejects.toThrow()
    await vi.advanceTimersByTimeAsync(5000)
    expect(child.stdin.write).toHaveBeenLastCalledWith('commit:2\n')
  })
})
