/// <reference types="node" />
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { NotepadPreflight } from '../../../src/main/notepad-preflight'
import type { PreflightProgress, PreflightResult } from '../../../src/shared/notepad-preflight'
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
  let report: ((id: string, state: PreflightProgress) => void) | undefined
  let checking: () => void = () => { throw new Error('not started') }
  let finish: (result: PreflightResult) => void = () => { throw new Error('not started') }
  let sends = 0
  let dispatch: (() => Promise<void>) | undefined
  let dispatchStep: ((step: number) => Promise<void>) | undefined
  const preflight = new NotepadPreflight({
    list: async () => [{ key: 'private', app: 'Notepad', title: '无标题', pid: 42 }],
    check: async (_, progress, signal, mode, permit) => new Promise(resolve => {
      dispatch = mode === 'single' && permit ? (() => permit(1, async () => { sends++ })) : undefined
      let nextStep = 1
      dispatchStep = mode === 'twoLine' && permit ? (step => permit(step, async () => {
        if (step !== nextStep) throw new Error('out of sequence')
        sends++
        nextStep++
      })) : undefined
      progress('waiting')
      checking = () => progress('checking')
      finish = resolve
      signal.addEventListener('abort', () => resolve('stopped'))
    }),
  }, {
    focused: () => true, send: (id, state) => report?.(id, state),
    registerStop: callback => { emergency = callback; return true },
    unregisterStop: () => { emergency = undefined },
  })
  const bridge: Pick<Window['codey'], 'authorizePractice' | 'readyPractice' | 'acknowledgePractice' |
    'stopPractice' | 'detachPractice' | 'onPracticeEvent' | 'listNotepads' | 'startPreflight' | 'stopPreflight' | 'onPreflightProgress'> = {
    listNotepads: (project, conversation, mode) => preflight.list(project + ':' + conversation, mode),
    startPreflight: (project, conversation, id, mode) => preflight.start(project + ':' + conversation, id, mode),
    stopPreflight: async id => preflight.stop(id),
    onPreflightProgress: callback => { report = callback; return () => { report = undefined } },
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
  async function openMenuItem(title: 'practiceTitle' | 'preflightTitle' | 'singleTitle' | 'twoLineTitle') {
    const plus = () => document.querySelector<HTMLButtonElement>('.attachment-menu > button:enabled')
    await until(() => !!plus(), 'composer ready')
    plus()!.click()
    const menuItem = () => [...document.querySelectorAll<HTMLButtonElement>('.attachment-menu-item')]
      .find(item => item.innerText === i18n.t(title))
    await until(() => !!menuItem(), 'practice menu item')
    menuItem()!.click()
  }
  async function openPractice() {
    await openMenuItem('practiceTitle')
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
  button('关闭').click()
  await until(() => !pad.isConnected, 'close practice')
  await openMenuItem('preflightTitle')
  const picker = () => document.querySelector<HTMLSelectElement>('[role="dialog"] select')
  async function startCheck(single = false, twoLine = false) {
    await until(() => picker()?.options.length === 2 && !picker()?.disabled, 'Notepad picker')
    const item = picker()!
    if (item.value || !item.options[1].text.includes('Notepad (42)')) throw new Error('implicit selection or wrong label')
    item.selectedIndex = 1
    item.dispatchEvent(new Event('change', { bubbles: true }))
    await pause(40)
    button(single ? '授权输入一次「验」' : twoLine ? '授权输入两行测试文本' : '授权本次预检').click()
    await until(() => status('30 秒内'), 'waiting for editor')
    if (single !== !!dispatch || twoLine !== !!dispatchStep) throw new Error('wrong input permission')
  }
  await startCheck()
  window.dispatchEvent(new Event('blur'))
  checking()
  await until(() => status('保持焦点'), 'Notepad focus')
  finish('passed')
  await until(() => status('预检通过'), 'passed')
  button('刷新').click()
  await startCheck()
  checking()
  finish('lost')
  await until(() => status('不会自动恢复'), 'Notepad focus lost')
  button('刷新').click()
  await startCheck()
  finish('threadFocus')
  await until(() => status('N03-5') && status('控件线程'), 'specific thread diagnostic')
  button('刷新').click()
  await startCheck()
  finish('uiaFocus')
  await until(() => status('A04') && status('键盘焦点'), 'specific focus diagnostic')
  button('刷新').click()
  await startCheck()
  triggerStop()
  await until(() => status('已停止') && !preflight.active(), 'preflight shortcut')
  button('关闭').click()
  await until(() => !report && !document.querySelector('[role="dialog"]'), 'close preflight')
  await openMenuItem('preflightTitle')
  await startCheck()
  button('Ctrl+Alt+F8').click()
  await until(() => status('已停止') && !preflight.active(), 'preflight stop button')
  button('关闭').click()
  await until(() => !report && !document.querySelector('[role="dialog"]'), 'close before input')
  await openMenuItem('singleTitle')
  await until(() => status('只有一个空白标签页') && status('不保存'), 'input scope')
  await startCheck(true)
  checking()
  await until(() => status('已识别空白正文'), 'ready for single input')
  await dispatch!()
  finish('verified')
  await until(() => status('单字核验通过') && status('光标在字后'), 'single readback')
  if (!picker()?.disabled || sends !== 1) throw new Error('missing selection reset or duplicate dispatch')
  button('刷新').click()
  await startCheck(true)
  finish('notEmpty')
  await until(() => status('正文非空，未执行输入'), 'reject existing text')
  button('刷新').click()
  await startCheck(true)
  checking()
  triggerStop()
  await until(() => status('已停止') && !preflight.active(), 'cancel before input')
  button('刷新').click()
  await startCheck(true)
  checking()
  await dispatch!()
  finish('uncertain')
  await until(() => status('E02') && status('不会重发或撤销'), 'manual inspection')
  if (Number(sends) !== 2) throw new Error('unexpected input or retry')
  button('关闭').click()
  await until(() => !report && !document.querySelector('[role="dialog"]'), 'close input dialog')
  await openMenuItem('twoLineTitle')
  await until(() => status('按固定顺序输入两行') && status('不调用模型'), 'two-line scope')
  await startCheck(false, true)
  checking()
  await until(() => status('已识别空白正文') && status('固定两行'), 'two-line ready')
  await dispatchStep!(1)
  await dispatchStep!(2)
  await dispatchStep!(3)
  finish('verified')
  await until(() => status('两行核验通过') && status('光标在末尾'), 'two-line readback')
  if (sends !== 5) throw new Error('unexpected sequence count')
  button('刷新').click()
  await startCheck(false, true)
  finish('notEmpty')
  await until(() => status('正文非空，未执行输入'), 'two-line nonempty rejection')
  if (sends !== 5) throw new Error('nonempty two-line input was sent')
  button('刷新').click()
  await startCheck(false, true)
  checking()
  await dispatchStep!(1)
  finish('uncertain')
  await until(() => status('E02') && status('不会重发或撤销'), 'partial two-line manual inspection')
  if (sends !== 6) throw new Error('partial sequence was retried')
  button('关闭').click()
  await until(() => !report && !document.querySelector('[role="dialog"]'), 'close two-line dialog')
  root.unmount()
  return { passed: ['local edit', 'ten lines', 'close and reopen', 'stop and take over', 'blur', 'stop callback', 'manual change', 'caret moved', 'wrong readback',
    'Notepad selection and progress', 'focus loss', 'thread diagnostic', 'focus diagnostic', 'preflight shortcut', 'preflight close and reopen', 'preflight stop button',
    'separate input authorization', 'single readback', 'nonempty editor', 'cancel before input', 'uncertain input',
    'fixed two-line sequence', 'two-line nonempty rejection', 'two-line uncertain outcome'] }
}
Object.assign(window, { runTests })
