import { expect, it } from 'vitest'
import { WindowsComputerUseDesktop } from '../src/main/windows-computer-use-desktop'

it('cancels queued input before starting the desktop helper', async () => {
  const desktop = new WindowsComputerUseDesktop()
  const controller = new AbortController()
  const pending = desktop.request({ operation: 'type', targetId: 'invalid', text: '下一行', hostPids: [] }, controller.signal)
  controller.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  await desktop.close()
})

it.runIf(process.platform === 'win32')('boots the full desktop helper and processes consecutive UTF-8 requests', async () => {
  const desktop = new WindowsComputerUseDesktop()
  const signal = new AbortController().signal
  try {
    // Exercise the real PowerShell transport without observing or interacting with the user's desktop.
    for (const operation of ['探针一', '探针二']) {
      await expect(desktop.request({ operation, hostPids: [] }, signal))
        .rejects.toThrow(`unsupported computer use operation: ${operation}`)
    }
    // Neither identity can resolve to a window. Validation must precede activation.
    await expect(desktop.request({ operation: 'focus_window', targetId: 'invalid', hostPids: [] }, signal))
      .rejects.toThrow('target identity invalid')
    await expect(desktop.request({ operation: 'focus_window', targetId: '0:0:0:0', hostPids: [] }, signal))
      .rejects.toThrow('target window is unavailable or identity changed')
  } finally {
    await desktop.close()
  }
}, 30_000)
