/// <reference types="node" />
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ControlPractice } from '../../../src/main/control-practice'
import type { PracticeEvent, PracticeMode } from '../../../src/shared/control-practice'
import { App } from '../../../src/renderer/src/App'
import { createDevelopmentProgressState } from '../../../src/shared/development-progress'
import { defaultAppConfig, defaultModelDefinition, type Project } from '../../../src/shared/types'
import i18n from '../../../src/renderer/src/i18n'
import '../../../src/renderer/src/styles.css'

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, label: string, ms = 1500): Promise<void> {
  const end = performance.now() + ms
  while (!check()) {
    if (performance.now() >= end) throw new Error(`${label}: ${document.body.innerText}`)
    await pause(20)
  }
}
function button(label: string): HTMLButtonElement {
  const result = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(b => b.innerText.includes(label))
  if (!result || result.disabled) throw new Error(`Unavailable: ${label}`)
  return result
}

async function runTests() {
  await i18n.changeLanguage('zh-CN')
  // Offscreen windows have no OS focus. Keep Chromium's actual activeElement and selection.
  document.hasFocus = () => true
  let listener: ((event: PracticeEvent) => void) | undefined
  let emergency: (() => void) | undefined
  function triggerStop(): void { emergency?.() }
  const practice = new ControlPractice({
    focused: () => true,
    send: event => queueMicrotask(() => listener?.(event)),
    registerStop: callback => { emergency = callback; return true },
    unregisterStop: () => { emergency = undefined },
  })
  const bridge: Pick<Window['codey'], 'authorizePractice' | 'readyPractice' | 'acknowledgePractice' |
    'stopPractice' | 'detachPractice' | 'onPracticeEvent'> = {
    authorizePractice: async (project, conversation, mode) => practice.authorize(`${project}:${conversation}`, 'pad', mode),
    readyPractice: async id => { void practice.ready(id, 'pad') },
    acknowledgePractice: async (id, seq, verified) => practice.acknowledge(id, seq, verified),
    stopPractice: async (id, interrupted) => practice.stop(id, interrupted ? 'interrupted' : 'stopped'),
    detachPractice: async id => practice.detach(id),
    onPracticeEvent: callback => { listener = callback; return () => { listener = undefined } },
  }
  // Mount the actual conversation and composer: closing must remove the dialog portal,
  // not just invoke a callback on a separately mounted dialog.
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
    ...bridge, windowObservationSupported: true,
    getConfig: async () => ({
      ...structuredClone(defaultAppConfig), language: 'zh-CN',
      providers: [{ id: 'provider', name: 'Provider', baseUrl: 'https://example.invalid/v1', apiKey: 'test-only' }],
      modelDefinitions: [{ ...defaultModelDefinition, id: 'definition', modelName: 'example-model' }],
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
  async function openPractice() {
    const plus = () => document.querySelector<HTMLButtonElement>('.attachment-menu > button:enabled')
    await until(() => !!plus(), 'composer ready')
    plus()!.click()
    const menuItem = () => [...document.querySelectorAll<HTMLButtonElement>('.attachment-menu-item')]
      .find(item => item.innerText === i18n.t('practiceTitle'))
    await until(() => !!menuItem(), 'practice menu item')
    menuItem()!.click()
    await until(() => !!document.querySelector('.practice-pad'), 'dialog')
    return document.querySelector<HTMLTextAreaElement>('.practice-pad')!
  }
  let pad = await openPractice()
  const status = (text: string) => document.body.innerText.includes(text)
  async function start(mode: PracticeMode) {
    button('清空练习区').click()
    await pause(40)
    const select = document.querySelector<HTMLSelectElement>('[role="dialog"] select')!
    select.value = mode
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await pause(40)
    button('授权本次练习').click()
    await until(() => status('请点击'), 'ready')
    pad.focus()
    pad.click()
    await until(() => status('操作中'), 'started')
  }
  await start('edit')
  await until(() => pad.value === '验收甲\n编号 731', 'initial text', 2500)
  await until(() => status('已完成') && status('核对 7 步') && pad.value === '验收乙\n编号 731' && pad.selectionStart === 3, 'local edit', 3500)
  await start('lines')
  await until(() => status('已完成') && status('核对 19 步') && pad.value === '1\n2\n3\n4\n5\n6\n7\n8\n9\n10', 'ten lines', 12000)
  button('关闭').click()
  await until(() => !pad.isConnected && !document.querySelector('[role="dialog"]') && !listener, 'close completed practice')
  pad = await openPractice()
  if (pad.value || document.querySelectorAll('.practice-pad').length !== 1) throw new Error('stale practice after reopen')
  await start('lines')
  await until(() => pad.value === '1\n2\n3', 'third line', 4000)
  button('Ctrl+Alt+F8').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }))
  await until(() => status('已停止'), 'stop', 1000)
  pad.setRangeText('\n我已接管', pad.value.length, pad.value.length, 'end')
  pad.dispatchEvent(new InputEvent('input', { bubbles: true }))
  await pause(5000)
  if (practice.active() || typeof emergency !== 'undefined' || pad.value !== '1\n2\n3\n我已接管') throw new Error('input after stop')
  await start('lines')
  pad.blur()
  await until(() => status('已中断') && !practice.active(), 'blur')
  await start('lines')
  triggerStop()
  await until(() => status('已停止') && !practice.active(), 'emergency stop')
  await start('lines')
  pad.value = 'manual'
  await until(() => status('已中断') && pad.value === 'manual', 'unexpected change', 2000)
  await start('lines')
  await until(() => pad.value === '1', 'first line', 2000)
  pad.setSelectionRange(0, 0)
  await until(() => status('已中断') && pad.value === '1', 'caret moved', 2000)
  await start('edit')
  const edit = pad.setRangeText.bind(pad)
  pad.setRangeText = () => edit('wrong', 0, 0, 'end')
  await until(() => status('已中断') && status('核对 0 步') && pad.value === 'wrong', 'wrong readback', 2000)
  root.unmount()
  return { passed: ['local edit', 'ten lines', 'close and reopen', 'stop and take over', 'blur', 'stop callback', 'manual change', 'caret moved', 'wrong readback'] }
}
Object.assign(window, { runTests })
