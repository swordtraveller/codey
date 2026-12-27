import { readdir, readFile } from 'node:fs/promises'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import * as Core from '../src/core'

const coreRoot = fileURLToPath(new URL('../src/core/', import.meta.url))
const projectRoot = resolve(coreRoot, '..', '..')

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const nested = await Promise.all(entries.map(async entry => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return entry.isFile() && path.endsWith('.ts') ? [path] : []
  }))
  return nested.flat()
}

function moduleSpecifiers(content: string): string[] {
  const specifiers: string[] = []
  const pattern = /\b(?:from\s*|import\s*\(|require\s*\()\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm
  for (const match of content.matchAll(pattern)) specifiers.push(match[1] ?? match[2])
  return specifiers
}

describe('Codey Core integration boundary', () => {
  it('exposes the composed kernel and execution engine through the public entrypoint', () => {
    expect(typeof Core.createCodeyKernel).toBe('function')
    expect(typeof Core.runAgentLoop).toBe('function')
    expect(typeof Core.createAgentOrchestrator).toBe('function')
  })

  it('keeps desktop Agent adapters on the public Core entrypoint', async () => {
    const adapters = ['src/main/agent.ts', 'src/main/parallel-agents.ts']
    const internalImports = (await Promise.all(adapters.map(async path => {
      const source = await readFile(resolve(projectRoot, path), 'utf8')
      return moduleSpecifiers(source).filter(specifier => specifier.startsWith('../core/')).map(specifier => path + ' -> ' + specifier)
    }))).flat()
    expect(internalImports).toEqual([])
  })

  it('does not depend on Electron or desktop main/renderer adapters', async () => {
    const files = await sourceFiles(coreRoot)
    const violations: string[] = []
    for (const file of files) {
      const source = await readFile(file, 'utf8')
      for (const specifier of moduleSpecifiers(source)) {
        const packageIsElectron = specifier === 'electron' || specifier.startsWith('electron/')
        const target = specifier.startsWith('.') ? resolve(dirname(file), specifier).replaceAll('\\', '/') : ''
        const isWithin = (root: string) => target === root || target.startsWith(root + '/')
        const importsDesktop = isWithin(resolve(projectRoot, 'src/main').replaceAll('\\', '/')) ||
          isWithin(resolve(projectRoot, 'src/renderer').replaceAll('\\', '/'))
        if (packageIsElectron || importsDesktop) violations.push(`${relative(projectRoot, file)} -> ${specifier}`)
      }
    }
    expect(violations).toEqual([])
  })
})