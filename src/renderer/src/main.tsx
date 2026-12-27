import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './i18n'
import { MessageNavigationApp } from './MessageNavigationApp'
import { CodeReadingApp } from './CodeReadingApp'
import { ParallelAgentsApp } from './ParallelAgentsApp'
import { App } from './App'
import { ContextDebugApp } from './ContextDebugApp'
import { PerformanceTraceApp } from './PerformanceTraceApp'
import { QueuePreviewApp } from './QueuePreviewApp'
import { ScreenshotOverlay } from './ScreenshotOverlay'
import './styles.css'

const root = document.querySelector<HTMLDivElement>('#root')
if (!root) throw new Error('Application root was not found')

const params = new URLSearchParams(window.location.search)
const content = params.get('view') === 'message-navigation'
  ? <MessageNavigationApp />
  : params.get('view') === 'parallel-agents'
  ? <ParallelAgentsApp />
  : params.get('view') === 'coderead'
  ? <CodeReadingApp />
  : params.get('view') === 'context-debug'
  ? <ContextDebugApp
      projectId={params.get('projectId') ?? ''}
      conversationId={params.get('conversationId') ?? ''}
    />
  : params.get('view') === 'screenshot-overlay'
    ? <ScreenshotOverlay />
    : params.get('view') === 'performance-trace'
      ? <PerformanceTraceApp fileName={params.get('file') ?? ''} />
        : params.get('view') === 'queue-preview'
          ? <QueuePreviewApp />
      : <App />

createRoot(root).render(<StrictMode>{content}</StrictMode>)
