/// <reference types="node" />
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from '../../../src/renderer/src/App'
import { createDevelopmentProgressState } from '../../../src/shared/development-progress'
import { defaultAppConfig, defaultModelDefinition, type Project } from '../../../src/shared/types'
import i18n from '../../../src/renderer/src/i18n'
import '../../../src/renderer/src/styles.css'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, label: string, ms = 5000): Promise<void> {
  const end = performance.now() + ms
  while (!check()) {
    if (performance.now() >= end) throw new Error(`${label}: ${document.body.innerText}`)
    await pause(20)
  }
}

async function runTests() {
  await i18n.changeLanguage('zh-CN')
  localStorage.removeItem('codey:computer-use-settings')
  const captures: boolean[] = []
  const subscribe = () => () => undefined
  const project: Project = {
    id: 'p', name: 'Project', archived: false, defaultModelConfigId: null,
    contextConfigOverride: null, agentLimitsDefault: null, commandExecutionDefault: null,
    skillSelection: { enabledIds: [], disabledIds: [] }, knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
    folders: [{ id: 'f', path: 'D:/fixture' }], pythonEnvironmentFolderId: null,
    conversations: [{ id: 'c', title: 'Conversation', archived: false, modelConfigId: null,
      contextConfigOverride: null, agentLimits: null, commandExecution: null,
      skillSelection: { enabledIds: [], disabledIds: [] }, knowledgeBaseSelection: { enabledIds: [], disabledIds: [] },
      messages: [], agentMessages: [] }],
  }
  Object.assign(window, { codey: {
    computerUseSupported: true,
    screenshot: async (hide: boolean) => { captures.push(hide); return null },
    getConfig: async () => ({
      ...structuredClone(defaultAppConfig), language: 'zh-CN',
      providers: [{ id: 'provider', name: 'Provider', baseUrl: 'https://example.invalid/v1', apiKey: 'test-only' }],
      modelDefinitions: [{ ...defaultModelDefinition, id: 'definition', modelName: 'example-model', supportsImageInput: true }],
      models: [{ id: 'model', name: 'Model', providerId: 'provider', definitionId: 'definition' }],
      activeModelConfigId: 'model',
    }),
    getProjects: async () => [structuredClone(project)],
    getConversationMessages: async () => ({ messages: [], before: null, revision: '' }),
    getConversationRuntimeStates: async () => ({}),
    subscribeDevelopmentProgress: async () => createDevelopmentProgressState(),
    listSkills: async () => [], listKnowledgeBases: async () => [],
    getPerformanceTraceStatus: async () => null, getCachedShellDetection: async () => null,
    recordPerformanceTrace: () => undefined, onDevelopmentProgress: subscribe,
    onConversationStateChange: subscribe, onProjectUpdated: subscribe, onNotificationClicked: subscribe,
    onMessageNavigation: subscribe, onCommandReviewRequest: subscribe,
  } })
  const root = createRoot(document.getElementById('root')!)
  root.render(<StrictMode><App /></StrictMode>)

  const toggle = () => document.querySelector<HTMLInputElement>('.computer-use-switch input')!
  const plus = () => document.querySelector<HTMLButtonElement>('.attachment-menu > button:enabled')
  const items = () => [...document.querySelectorAll<HTMLButtonElement>('.attachment-menu-popover [role="menuitem"]')]
  async function choose(key: string) {
    await until(() => !!plus() && !items().length, 'composer ready')
    plus()!.click()
    await until(() => items().length > 0, 'open attachment menu')
    const expected = ['captureScreenshot', 'captureScreenshotHideWindow', 'uploadImage']
    const labels = items().map(item => item.innerText)
    if (JSON.stringify(labels) !== JSON.stringify(expected.map(name => i18n.t(name)))) {
      throw new Error(`Unexpected attachment menu: ${labels.join(', ')}`)
    }
    const item = items().find(button => button.innerText === i18n.t(key))
    if (!item || item.disabled) throw new Error(`Unavailable menu item: ${key}`)
    item.click()
  }

  await choose('captureScreenshot')
  await choose('captureScreenshotHideWindow')
  if (captures.join() !== 'false,true') throw new Error('Incorrect screenshot modes')
  let uploads = 0
  const fileInput = document.querySelector<HTMLInputElement>('.composer input[type=file][accept*="image/"]')!
  fileInput.addEventListener('click', event => { event.preventDefault(); uploads++ })
  await choose('uploadImage')
  if (uploads !== 1) throw new Error('Image picker did not open')

  toggle().click()
  await until(() => toggle().checked, 'enable Computer Use')
  await choose('uploadImage')
  toggle().click()
  await until(() => !toggle().checked, 'disable Computer Use')
  root.unmount()
  return { passed: ['attachment menu', 'screenshot modes', 'image picker', 'Computer Use toggle'] }
}

Object.assign(window, { runTests })
