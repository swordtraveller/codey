import { Children, isValidElement, useMemo, useState, type ReactNode } from 'react'
import Markdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { useTranslation } from 'react-i18next'
import { parseCodeReadReference } from '../../../shared/code-reading-reference'
import { splitArchitectureBlocks } from '../../../shared/architecture'
import { ArchitectureBlock, type CodeReadOwner } from './ArchitectureBlock'
import { Button } from '@fluentui/react-components'

const markdownPlugins = [remarkGfm]

function getTextContent(node: ReactNode): string {
  return Children.toArray(node).map((child) => {
    if (typeof child === 'string' || typeof child === 'number') return String(child)
    if (isValidElement<{ children?: ReactNode }>(child)) return getTextContent(child.props.children)
    return ''
  }).join('')
}

function MarkdownCopyButton({ kind, onCopy }: { kind: 'code' | 'table'; onCopy: () => Promise<void> }): React.JSX.Element {
  const { t } = useTranslation()
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle')
  const label = copyStatus === 'copied' ? t(kind === 'code' ? 'codeCopied' : 'tableCopied') : copyStatus === 'failed' ? t(kind === 'code' ? 'codeCopyFailed' : 'tableCopyFailed') : t(kind === 'code' ? 'copyCode' : 'copyTable')

  async function copyContent(): Promise<void> {
    try {
      await onCopy()
      setCopyStatus('copied')
    } catch {
      setCopyStatus('failed')
    }
  }

  return <Button
      className={`markdown-copy-button markdown-${kind}-copy`}
      appearance="subtle"
      size="small"
      aria-label={label}
      title={label}
      onClick={() => void copyContent()}
    >{copyStatus === 'copied' ? (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="markdown-copy-icon"><path d="m3 8 3.2 3.2L13 4.5" /></svg>
    ) : copyStatus === 'failed' ? (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="markdown-copy-icon"><path d="M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11Z" /><path d="M8 5v3.5M8 10.8v.1" /></svg>
    ) : (
      <svg aria-hidden="true" viewBox="0 0 16 16" className="markdown-copy-icon"><rect x="5.5" y="5.5" width="8" height="9" rx="1.5" /><path d="M10.5 3.5v-1A1.5 1.5 0 0 0 9 1H3A1.5 1.5 0 0 0 1.5 2.5v8A1.5 1.5 0 0 0 3 12h1" /></svg>
    )}</Button>
}

function MarkdownCodeBlock({ children }: { children?: ReactNode }): React.JSX.Element {
  return <div className="markdown-code-block">
    <pre>{children}</pre>
    <MarkdownCopyButton kind="code" onCopy={() => navigator.clipboard.writeText(getTextContent(children))} />
  </div>
}

function MarkdownTable({ children, markdown }: { children?: ReactNode; markdown: string }): React.JSX.Element {
  return <div className="markdown-table-block">
    <table>{children}</table>
    <MarkdownCopyButton kind="table" onCopy={() => navigator.clipboard.writeText(markdown)} />
  </div>
}

function CodeReadLink({
  href,
  children,
  projectId,
  conversationId,
  messageId,
}: {
  href?: string
  children?: ReactNode
  projectId?: string
  conversationId?: string
  messageId?: string
}): React.JSX.Element {
  const codeReference = href && parseCodeReadReference(href)
  if (!codeReference || !projectId || !conversationId || !messageId) return <a href={href}>{children}</a>
  return <a href={href} onClick={(event) => {
    event.preventDefault()
    void window.codey.openCodeRead(projectId, conversationId, messageId, href).catch((error) => {
      window.alert(`Unable to open code snapshot: ${String(error)}`)
    })
  }}>{children}</a>
}


export function CodeReadMarkdown({ content, projectId, conversationId, messageId }: { content: string } & CodeReadOwner): React.JSX.Element {
  const contentBlocks = useMemo(() => splitArchitectureBlocks(content), [content])
  return <div className="markdown-content">
    {contentBlocks.map((block, index) => block.kind === 'architecture'
      ? <ArchitectureBlock key={index} content={block.content} projectId={projectId} conversationId={conversationId} messageId={messageId} />
      : <Markdown key={index} remarkPlugins={markdownPlugins} urlTransform={(url) => parseCodeReadReference(url) ? url : defaultUrlTransform(url)} components={{
        a: ({ href, children }) => <CodeReadLink href={href} projectId={projectId} conversationId={conversationId} messageId={messageId}>{children}</CodeReadLink>,
        pre: ({ children }) => <MarkdownCodeBlock>{children}</MarkdownCodeBlock>,
        table: ({ children, node }) => {
          const start = node?.position?.start.offset
          const end = node?.position?.end.offset
          // Copy the original source so alignment, escaping and inline Markdown remain intact.
          if (start === undefined || end === undefined) return <table>{children}</table>
          return <MarkdownTable markdown={block.content.slice(start, end)}>{children}</MarkdownTable>
        },
      }}>{block.content}</Markdown>)}
  </div>
}
