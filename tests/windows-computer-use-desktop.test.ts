import { expect, it } from 'vitest'
import { WindowsComputerUseDesktop } from '../src/main/windows-computer-use-desktop'

it.runIf(process.platform === 'win32')('boots the full desktop helper and processes consecutive UTF-8 requests', async () => {
  const desktop = new WindowsComputerUseDesktop()
  const signal = new AbortController().signal
  try {
    // Exercise the real PowerShell transport without observing or interacting with the user's desktop.
    for (const operation of ['探针一', '探针二']) {
      await expect(desktop.request({ operation, hostPids: [] }, signal))
        .rejects.toThrow(`unsupported computer use operation: ${operation}`)
    }
  } finally {
    await desktop.close()
  }
}, 30_000)
