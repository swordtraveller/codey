import { session, WebContentsView, type Session } from 'electron'
import { abortable } from './abortable'

const searchOrigins = ['https://www.bing.com', 'https://cn.bing.com']
const assetOrigins = [...searchOrigins, 'https://r.bing.com', 'https://th.bing.com']
let partition: Session | undefined
let searchOrigin: string | undefined

function isSearch(url: URL): boolean {
  return searchOrigins.includes(url.origin) && url.pathname === '/search' && !url.username && !url.password
}

function bingSession(): Session {
  if (partition) return partition
  // A partition without the 'persist:' prefix lives only in memory, separate from the app.
  const isolated = session.fromPartition('codey-bing-search', { cache: false })
  isolated.setPermissionRequestHandler((_contents, _permission, respond) => respond(false))
  isolated.setPermissionCheckHandler(() => false)
  isolated.on('will-download', event => event.preventDefault())
  isolated.webRequest.onBeforeRequest(({ url, method, resourceType }, respond) => {
    const target = URL.parse(url)
    const allowed = target && target.protocol === 'https:' && method === 'GET' && (
      ((resourceType === 'mainFrame' || resourceType === 'other') && isSearch(target)) ||
      ((resourceType === 'script' || resourceType === 'stylesheet') &&
        !target.username && !target.password && assetOrigins.includes(target.origin))
    )
    respond({ cancel: !allowed })
  })
  partition = isolated
  return isolated
}

// A stateless first response can have the full query in its title but results for
// just the first word. Load the normal results page once before reading its HTML.
async function openSearchPage(isolated: Session, url: URL, signal: AbortSignal): Promise<string> {
  const view = new WebContentsView({ webPreferences: {
    session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, disableDialogs: true,
  } })
  const page = view.webContents
  const query = url.searchParams.get('q')
  let status = 0
  let redirects = 0
  try {
    page.setWindowOpenHandler(() => ({ action: 'deny' }))
    page.on('will-navigate', event => event.preventDefault())
    page.on('will-redirect', event => {
      const next = new URL(event.url)
      if (++redirects > 3 || !isSearch(next) || next.searchParams.get('q') !== query) event.preventDefault()
    })
    page.on('did-navigate', (_event, _url, code) => { status = code })
    await abortable(page.loadURL(url.href), signal)
    if (status !== 200) throw new Error(`Search unavailable (HTTP ${status})`)
    const final = new URL(page.getURL())
    if (!isSearch(final) || final.searchParams.get('q') !== query) throw new Error('Unexpected Bing redirect')
    const readable = await abortable(page.executeJavaScript(`!!document.querySelector('li.b_algo h2 a, .b_no')`), signal)
    if (!readable) throw new Error('No readable results (verification page or unexpected markup)')
    return final.origin
  } finally {
    if (!page.isDestroyed()) page.close()
  }
}

export async function fetchBingSearch(input: string, signal?: AbortSignal): Promise<Response> {
  signal?.throwIfAborted()
  const url = new URL(input)
  if (!isSearch(url)) throw new Error('Invalid Bing search URL')
  const isolated = bingSession()
  const timeout = AbortSignal.timeout(15_000)
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    searchOrigin ??= await openSearchPage(isolated, url, requestSignal)
    requestSignal.throwIfAborted()
    const target = new URL('/search', searchOrigin)
    target.search = url.search
    return await isolated.fetch(target.href, { credentials: 'include', redirect: 'error', signal: requestSignal })
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw new Error('Bing search timed out after 15 seconds')
    throw error
  }
}
