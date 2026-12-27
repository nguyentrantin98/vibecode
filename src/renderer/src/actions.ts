// window.api must exist before this module's top-level listeners run (it may land in another chunk)
import './api'
import { clearAttachments } from './attachments'
import { basename, uid, useStore, type Chat, type EditorTab, type WebTab } from './store'
import { createTerm, disposeTerm, focusTerm, menuShown, onTerminalEvents, readScreen, restartTerm, setTerminalClear, setTerminalTheme, writeToTerm, readScreenTail } from './terminals'
import { disposeModel, hasUnsaved } from './fileModelsLite'
import type { ClaudeApiKey, CodexAccount, SessionInfo } from '../../shared/types'
import { AGENTS, agentDef, type AgentId } from '../../shared/agents'
import { tr } from './i18n'

const st = useStore.getState
const lastData = new Map<string, number>()

/* ---------------- Activity tracking: infer chat status from PTY output ---------------- */

/**
 * Claude Code redraws its screen even while idle (cursor, hints, focus), so "output arrived" isn't
 * "working". It shows "esc to interrupt" in its footer exactly while it is busy — use that. The
 * other agents show the same kind of hint while they work: Codex "esc to interrupt", Gemini / Qwen /
 * Copilot "esc to cancel", OpenCode "esc interrupt".
 */
const BUSY = /esc (to )?(interrupt|cancel)/i
/**
 * Chats whose output changed since their status was last read. One shared ticker looks at them
 * once output has settled for 200 ms — instead of a timer per chat re-armed on every chunk, which
 * with many busy chats meant thousands of timers a second.
 */
const statusDirty = new Set<string>()

function readStatus(id: string): void {
  const chat = st().chats.find((c) => c.id === id)
  if (!chat || chat.status === 'exited') return
  const busy = BUSY.test(readScreenTail(id, 8))
  if (busy) blankChats.delete(id)
  if (busy && chat.status !== 'working') st().patchChat(id, { status: 'working', error: undefined })
  if (!busy && chat.status !== 'idle') {
    // finished work while you were looking elsewhere → needs a look; a turn that ended on a failed
    // request to Claude says so, with a Reconnect button
    const error = chat.status === 'working' && agentDef(chat.agent).id === 'claude' ? turnError(id) : ''
    st().patchChat(id, { status: 'idle', attention: chat.status === 'working' && id !== st().activeChatId, error: error || undefined })
    // a turn just ended (maybe with a commit or checkout): the Changes panel catches up even if a
    // file event went missing
    if (chat.status === 'working') refreshGit()
    // (stopped on a question: the "needs you" card below says so instead)
    if (chat.status === 'working' && !menuShown(id)) notifyChat(chat, false)
  }
}

/** How Claude Code shows a turn that ended on a failed request: `⎿  API Error: Connection error.`, `⎿  Unable to connect to API…` */
const API_ERROR = /⎿\s+((?:API Error|Unable to connect|Failed to connect|Request timed out|Connection error)[^\n]*)/i

/** The error the last turn ended on: Claude's last output, right above its input box ('' when it ended fine). */
function turnError(id: string): string {
  const lines = readScreenTail(id, 24).split('\n')
  // the input box sits between two ─── rules
  const rules = lines.flatMap((l, i) => (/^─{8,}\s*$/.test(l) ? [i] : []))
  if (rules.length < 2) return ''
  const above = lines
    .slice(0, rules[rules.length - 2])
    .filter((l) => l.trim())
    .slice(-3)
    .join('\n')
  return API_ERROR.exec(above)?.[1].trim() ?? ''
}

function checkStatus(id: string): void {
  statusDirty.add(id)
}

/* ---------------- Notifications: a chat finished or waits on you ---------------- */

const NOTIFY_KEY = 'vibe.notify'
/** Cards for chats that finish or wait on you while you look elsewhere (on unless turned off). */
export const notifyOn = (): boolean => remembered(NOTIFY_KEY, '1') === '1'
export function toggleNotify(): void {
  remember(NOTIFY_KEY, notifyOn() ? '0' : '1')
}

/** A card (and a blinking taskbar button) — unless you are looking at that chat right now. */
function notifyChat(chat: Chat, asking: boolean): void {
  if (!notifyOn() || (chat.id === st().activeChatId && document.hasFocus())) return
  window.api.chats.notify({
    id: chat.id,
    agent: agentDef(chat.agent).label,
    title: chat.title,
    body: asking ? tr('Waiting on your answer', 'Đang chờ bạn trả lời') : tr('Finished — your turn', 'Đã xong — tới lượt bạn'),
    project: basename(chat.cwd),
    asking
  })
}

window.api.chats.onFocus((id) => {
  if (st().chats.some((c) => c.id === id)) selectChat(id)
})

setInterval(() => {
  if (!statusDirty.size) return
  const now = Date.now()
  for (const id of statusDirty) {
    if (now - (lastData.get(id) ?? 0) < 200) continue
    statusDirty.delete(id)
    readStatus(id)
  }
}, 100)

/** Which chats wait on your answer: one look at every chat's screen, instead of a timer in each column. */
setInterval(() => {
  for (const c of st().chats) {
    const asking = c.status !== 'exited' && menuShown(c.id)
    // (not Claude's own startup questions — trust this folder… — which are answered for you)
    if (asking && !c.asking && (agentDef(c.agent).id !== 'claude' || settled.has(c.id))) notifyChat(c, true)
    st().patchChat(c.id, { asking })
  }
}, 700)

/** Chats past Claude Code's startup prompts: their output is no longer scanned for them. */
const settled = new Set<string>()

onTerminalEvents({
  activity: (id) => {
    if (!st().chats.some((c) => c.id === id)) return
    lastData.set(id, Date.now())
    checkStatus(id)
  },
  title: (id, raw) => {
    // Claude Code sets the terminal title to a short task summary, often prefixed by a spinner glyph.
    const title = raw.replace(/^[\s✳✶✻✽✢·*⠀-⣿]+/u, '').trim()
    if (!title || /^(claude|claude code|codex|grok|gemini|qwen|copilot|opencode|powershell|pwsh|windows powershell)$/i.test(title) || /\.exe$/i.test(title)) return
    const chat = st().chats.find((c) => c.id === id)
    // the agent names its task once you've sent something: the chat is no longer blank
    blankChats.delete(id)
    // once the session store has a title for this chat, that one wins (see loadSessions)
    const known = chat?.sessionId && st().projects.some((g) => g.sessions.some((s) => s.id === chat.sessionId))
    if (chat && !chat.pinnedTitle && !known) st().patchChat(id, { title })
    const shell = st().shells.find((s) => s.id === id)
    if (shell) st().patchShell(id, { title })
  },
  exit: (id, code) => {
    // the shell split under a chat ended (`exit`): the split closes
    const host = st().chats.find((c) => c.split === id)
    if (host) return toggleSplit(host.id)
    const chat = st().chats.find((c) => c.id === id)
    // -1: you typed into a chat whose process had already died; bring it straight back
    if (chat && code === -1) {
      if (chat.status !== 'starting') restartChat(id)
      return
    }
    if (chat) st().patchChat(id, { status: 'exited' })
    if (st().shells.some((s) => s.id === id)) st().patchShell(id, { exited: true })
  },
  // Typing into an ended chat brings it back (resumes the same conversation) instead of doing nothing.
  input: (id, data) => {
    const chat = st().chats.find((c) => c.id === id)
    if (!chat || chat.status !== 'exited') return false
    // ignore focus/mouse reports the terminal sends on its own
    if (data.startsWith('\x1b[I') || data.startsWith('\x1b[O') || data.startsWith('\x1b[<')) return true
    restartChat(id)
    return true
  },
  // A link clicked in a chat opens in that chat's Web tab (from a shell: the current chat's).
  link: (id, url) => {
    const chatId = st().chats.some((c) => c.id === id) ? id : st().activeChatId
    newBrowserTab(browserKey(chatId), url)
  },
  // A file or folder path clicked in a terminal opens in This PC.
  reveal: (path, isDir) => revealInApp(path, isDir),
  // A local dev server showing up in a chat's output becomes that chat's Web page.
  data: (id, data) => {
    // Codex failing to start after one of its updates went wrong: it is put back by itself
    if (CODEX_BROKEN_RE.test(data)) void checkCodex()
    const chat = st().chats.find((c) => c.id === id)
    if (!chat) return
    // Startup prompts: the trust-folder question is always answered "Yes" (you only open your own
    // projects here); the bypass warning too when the chat or its project runs in bypass mode.
    const bypass = !!st().projectBypass[folderKey(chat.cwd)] || chat.permissionMode === 'bypassPermissions'
    if (agentDef(chat.agent).id === 'claude' && !settled.has(id)) answerStartupDialog(id, bypass)
    if (pendingDraft.has(id)) typeDraftWhenReady(id)
    const text = ((outTail.get(id) ?? '') + data.replace(ANSI, '')).slice(-400)
    outTail.set(id, text)
    const seen = seenLocal.get(id) ?? new Set<string>()
    for (const m of text.matchAll(LOCAL_URL)) {
      const url = m[0].replace(/[.,;:]+$/, '').replace('://0.0.0.0', '://localhost')
      if (seen.has(url)) continue
      seen.add(url)
      seenLocal.set(id, seen)
      setBrowserUrl(browserKey(id), url)
    }
  }
})

/* ---------------- Bypass permissions for a whole project ---------------- */

export const folderKey = (p: string): string => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()

export async function loadProjectBypass(folder: string): Promise<void> {
  const on = await window.api.claude.getProjectBypass(folder).catch(() => false)
  useStore.setState((s) => ({ projectBypass: { ...s.projectBypass, [folderKey(folder)]: on } }))
}

/**
 * Turn bypass on/off for the chat's project: Claude Code's own per-project setting, then restart
 * that project's open chats so they pick it up.
 */
export async function toggleProjectBypass(chatId: string): Promise<void> {
  const chat = st().chats.find((c) => c.id === chatId)
  if (!chat) return
  const key = folderKey(chat.cwd)
  const on = !st().projectBypass[key]
  const msg = on
    ? tr(
        `Bypass permissions for the whole project?\n\n${chat.cwd}\n\nClaude will run commands and edit files here without asking. The trust-folder and bypass warnings are answered "Yes" for you. Saved in .claude/settings.local.json, so it also applies when you run claude from a terminal.\n\nOpen chats in this project restart.`,
        `Bỏ qua quyền cho toàn bộ dự án?\n\n${chat.cwd}\n\nClaude sẽ chạy lệnh và sửa tệp ở đây mà không hỏi. Cảnh báo tin cậy thư mục và cảnh báo bypass được tự động trả lời "Yes". Lưu trong .claude/settings.local.json, nên cũng áp dụng khi bạn chạy claude từ terminal.\n\nCác chat đang mở trong dự án này sẽ khởi động lại.`
      )
    : tr(
        `Turn off bypass for ${chat.cwd}?\n\nClaude asks for permission again. Open chats in this project restart.`,
        `Tắt bypass cho ${chat.cwd}?\n\nClaude sẽ lại hỏi quyền. Các chat đang mở trong dự án này sẽ khởi động lại.`
      )
  if (!(await window.api.ask(msg))) return
  try {
    await window.api.claude.setProjectBypass(chat.cwd, on)
  } catch (e) {
    window.alert(tr(`Couldn't update .claude/settings.local.json in this project:\n${(e as Error).message}`, `Không cập nhật được .claude/settings.local.json trong dự án này:\n${(e as Error).message}`))
    return
  }
  useStore.setState((s) => ({ projectBypass: { ...s.projectBypass, [key]: on } }))
  for (const c of st().chats.filter((x) => folderKey(x.cwd) === key)) {
    st().patchChat(c.id, { permissionMode: on ? 'bypassPermissions' : undefined })
    restartChat(c.id)
  }
}

const dialogTimer = new Map<string, ReturnType<typeof setTimeout>>()
/**
 * On a bypassed project, say "Yes" to Claude Code's trust-folder / bypass-warning prompts.
 * xterm draws asynchronously, so look at the screen a moment after output settles (not inside
 * the data event), and look again after each key we send — the prompt may not redraw otherwise.
 */
function answerStartupDialog(id: string, acceptBypass: boolean, tries = 0): void {
  clearTimeout(dialogTimer.get(id))
  dialogTimer.set(
    id,
    setTimeout(() => {
      dialogTimer.delete(id)
      if (!st().chats.some((c) => c.id === id)) return
      const screen = readScreen(id)
      // the input box is up and no prompt is waiting: startup is over for this process
      if (!/Enter to confirm/i.test(screen) && /for shortcuts|shift\+tab|─{10,}/i.test(screen)) {
        settled.add(id)
        return
      }
      const yes = acceptBypass ? /Yes, I trust this folder|Yes, I accept/i : /Yes, I trust this folder/i
      if (!/Enter to confirm/i.test(screen) || !yes.test(screen)) return
      // Look only at the two option lines — other lines (your own "> message" echoes) can carry a
      // ">" too, and pressing Enter while "No, exit" is highlighted would quit Claude.
      const lines = screen.split('\n')
      const pointer = /^\s*[❯>›▶]\s/
      const yesLine = [...lines].reverse().find((l) => /Yes, I (trust this folder|accept)/i.test(l)) ?? ''
      const noLine = [...lines].reverse().find((l) => /No, exit/i.test(l)) ?? ''
      if (pointer.test(yesLine) && !pointer.test(noLine)) writeToTerm(id, '\r')
      else if (pointer.test(noLine)) writeToTerm(id, '\x1b[B')
      else return // can't tell which option is selected: leave it to you
      if (tries < 6) answerStartupDialog(id, acceptBypass, tries + 1)
    }, tries ? 450 : 250)
  )
}

/** text to type into a new chat's input box (not sent) once Claude is ready for it */
const pendingDraft = new Map<string, string>()
const draftTimer = new Map<string, ReturnType<typeof setTimeout>>()
function typeDraftWhenReady(id: string): void {
  clearTimeout(draftTimer.get(id))
  draftTimer.set(
    id,
    setTimeout(() => {
      draftTimer.delete(id)
      const text = pendingDraft.get(id)
      if (!text || !st().chats.some((c) => c.id === id)) return pendingDraft.delete(id)
      const screen = readScreen(id)
      // still on a startup dialog, or the input box isn't drawn yet
      if (/Enter to confirm/i.test(screen) || !/for shortcuts|shift\+tab|bypass permissions|─{10,}/i.test(screen)) return
      pendingDraft.delete(id)
      writeToTerm(id, text)
      focusTerm(id)
    }, 600)
  )
}

/* eslint-disable no-control-regex */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-_]/g
const LOCAL_URL = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|[\w-]+\.localhost)(?::\d{2,5})(?:\/[^\s'"<>)\]]*)?/g
/** last bit of each chat's output (URLs can arrive split across chunks) and local URLs already used */
const outTail = new Map<string, string>()
const seenLocal = new Map<string, Set<string>>()

setInterval(() => {
  const now = Date.now()
  for (const c of st().chats) {
    if (c.status !== 'working') continue
    // quiet for a while: look at the footer again (it decides, not the silence)
    if (now - (lastData.get(c.id) ?? 0) > 1600) checkStatus(c.id)
  }
}, 500)

/* ---------------- Theme ---------------- */

/** Dark (slate-blue, the default) or light; pushes it to the page, terminals, editor and see-through. */
export function applyTheme(): void {
  const light = st().settings?.theme === 'light'
  document.documentElement.dataset.theme = light ? 'light' : 'dark'
  setTerminalTheme(light)
  if (st().themeResolved !== (light ? 'light' : 'dark')) useStore.setState({ themeResolved: light ? 'light' : 'dark' })
  applyGlass()
}

export async function toggleTheme(): Promise<void> {
  const next = st().themeResolved === 'light' ? 'dark' : 'light'
  const settings = await window.api.app.setSettings({ theme: next }).catch(() => null)
  if (settings) useStore.setState({ settings })
}

/* ---------------- See-through (Linux-style overlay) ---------------- */

const GLASS_VARS = ['--bg-0', '--bg-1', '--bg-2', '--bg-term', '--frame', '--band', '--band-2']

/**
 * In see-through mode the window itself is transparent; fade the page's backgrounds so the
 * desktop shows through while text stays fully solid. The base layer gets the chosen opacity,
 * panels on top only a tint so stacked layers don't add back up to solid. Below 50% the text
 * gets a heavier halo (data-glass-low) so it stays readable over any wallpaper.
 */
export function applyGlass(): void {
  const root = document.documentElement
  for (const v of GLASS_VARS) root.style.removeProperty(v)
  document.body.style.removeProperty('background')
  const s = st().settings
  const on = !!s?.seeThrough
  const light = root.dataset.theme === 'light'
  setTerminalClear(on)
  // a soft halo keeps text readable whatever shows through (light halo for dark text, and vice versa)
  if (on) root.dataset.glass = light ? 'light' : 'dark'
  else delete root.dataset.glass
  if (!on || !s) {
    delete root.dataset.glassLow
    return
  }
  const a = Math.min(1, Math.max(0.05, s.dropOpacity))
  if (a < 0.5) root.dataset.glassLow = ''
  else delete root.dataset.glassLow
  const cs = getComputedStyle(root)
  const read = (v: string): string => cs.getPropertyValue(v).trim()
  const base = read('--frame') || read('--bg-0')
  const mix = (c: string, k: number): string => `color-mix(in srgb, ${c} ${Math.round(Math.min(1, k) * 100)}%, transparent)`
  document.body.style.background = mix(base, a)
  // light panels need a bit more body than dark ones: dark text over a dark desktop is the hard case
  const panel = light ? 0.6 : 0.45
  // the terminal and editor are dense text drawn on a canvas (no halo possible): keep a floor
  // under them so they stay readable however see-through the rest of the window is
  const floor: Record<string, number> = light ? { '--bg-term': 0.5, '--bg-2': 0.45 } : { '--bg-term': 0.35, '--bg-2': 0.3 }
  for (const v of GLASS_VARS) {
    const c = read(v)
    if (c) root.style.setProperty(v, mix(c, Math.max(a * panel, floor[v] ?? 0)))
  }
}

useStore.subscribe((s, prev) => {
  if (s.settings !== prev.settings) applyTheme()
})

/* ---------------- Folder ---------------- */

export const samePath = (a: string, b: string): boolean =>
  a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase()

let openSeq = 0
export async function openFolder(folder?: string | null, opts: { autoChat?: boolean } = {}): Promise<void> {
  // clicking through chats of different projects fires several of these: only the last one may win,
  // or the root and the file watcher could end up on a project you already left
  const seq = ++openSeq
  const f = folder ?? (await window.api.app.pickFolder())
  if (!f || seq !== openSeq) return
  const s = await window.api.app.rememberFolder(f)
  if (seq !== openSeq) return
  const same = st().root && samePath(st().root!, f)
  let tabs = st().tabs
  let activeTabId: string | null = null
  if (!same) {
    // the old project's tabs close (their editor models freed), except files with unsaved edits
    const kept = tabs.filter((t) => t.kind === 'file' && hasUnsaved(t.path))
    for (const t of st().tabs) if (t.kind === 'file' && !kept.includes(t)) disposeModel(t.path)
    // and the tabs this project had open last time come back
    const saved = savedTabs(f)
    tabs = [...saved.tabs, ...kept.filter((t) => !saved.tabs.some((x) => x.id === t.id))]
    activeTabId = tabs.some((t) => t.id === saved.active) ? saved.active : (tabs[0]?.id ?? null)
  }
  useStore.setState({ root: f, recent: s.recentFolders, ...(same ? {} : { tabs, activeTabId, git: { isRepo: false, root: null, branch: null, files: [] } }) })
  await window.api.fs.watch(f)
  if (seq !== openSeq) return
  refreshGit()
  const autoChat = opts.autoChat ?? true
  if (autoChat && installedAgents().length && !st().chats.some((c) => samePath(c.cwd, f))) newChat()
}

/* ---------------- Claude session store (shared with the Claude app) ---------------- */

let sessTimer: ReturnType<typeof setTimeout> | null = null
let lastProjects = ''
export function loadSessions(): void {
  if (sessTimer) clearTimeout(sessTimer)
  sessTimer = setTimeout(async () => {
    const projects = await window.api.sessions.list().catch(() => null)
    if (!projects) return
    // Claude writes its transcripts all the time; most pings change nothing in the list
    const json = JSON.stringify(projects)
    if (json === lastProjects) return
    lastProjects = json
    // a working chat changes only its own session: the others keep their objects, so their
    // (memoized) sidebar rows don't re-render
    const prev = new Map(st().projects.flatMap((g) => g.sessions.map((s) => [s.id, s] as const)))
    const same = (a: SessionInfo, b: SessionInfo): boolean => (Object.keys(b) as (keyof SessionInfo)[]).every((k) => a[k] === b[k])
    for (const g of projects) g.sessions = g.sessions.map((s) => (prev.has(s.id) && same(prev.get(s.id)!, s) ? prev.get(s.id)! : s))
    useStore.setState({ projects })
    // Titles Claude generates (or that were renamed in the Claude app) flow into open chats.
    const byId = new Map(projects.flatMap((g) => g.sessions.map((s) => [s.id, s] as const)))
    for (const c of st().chats) {
      const s = c.sessionId ? byId.get(c.sessionId) : undefined
      if (s && !c.pinnedTitle && s.title && s.title !== c.title) st().patchChat(c.id, { title: s.title })
    }
  }, 50)
}

/** Open a session from ~/.claude/projects: jump to its live chat, or resume it in a new one. */
export async function openSession(s: SessionInfo): Promise<void> {
  const live = st().chats.find((c) => c.sessionId === s.id)
  if (live) return selectChat(live.id)
  if (!s.cwdExists) {
    window.alert(tr(`The folder for this chat no longer exists:\n${s.cwd}`, `Thư mục của chat này không còn tồn tại:\n${s.cwd}`))
    return
  }
  const agent = s.agent && s.agent !== 'claude' ? s.agent : undefined
  if (agent && !installedAgents().includes(agent)) {
    const a = agentDef(agent)
    window.alert(tr(`${a.label} is not installed on this machine:\n${a.install}`, `Chưa cài ${a.label} trên máy này:\n${a.install}`))
    return
  }
  if (!st().root || !samePath(st().root!, s.projectCwd)) await openFolder(s.projectCwd, { autoChat: false })
  // another agent's chat: that agent picks it back up by its id (`codex resume <id>`)
  if (agent) newChat({ cwd: s.cwd, agent, args: ['resume', s.id], title: s.title, sessionId: s.id, pinnedTitle: true, codexAccount: s.codexAccount ?? '' })
  else newChat({ cwd: s.cwd, args: ['--resume', s.id], title: s.title, sessionId: s.id, pinnedTitle: true })
}

/** New chat inside a project from the sidebar tree. */
export async function newChatIn(projectCwd: string, agent: AgentId, codexAccount?: string): Promise<void> {
  if (!st().root || !samePath(st().root!, projectCwd)) await openFolder(projectCwd, { autoChat: false })
  newChatWith(agent, codexAccount)
}

/** Coding agents found on this machine, in menu order (Claude Code first). */
export function installedAgents(): AgentId[] {
  const { claude, agents } = st()
  return AGENTS.filter((a) => (a.id === 'claude' ? !!claude?.found : agents.some((x) => x.id === a.id && x.found))).map((a) => a.id)
}

const AGENT_KEY = 'vibe.newChatAgent'

/** What a plain "New chat" runs: the agent picked as "in use" while it's still installed, else the first installed. */
export function defaultAgent(): AgentId | undefined {
  const ok = installedAgents()
  const last = st().preferredAgent
  return ok.find((id) => id === last) ?? ok[0]
}

/** Mark an agent as the one in use: plain "New chat" starts with it from now on. */
export function setDefaultAgent(agent: AgentId): void {
  try {
    localStorage.setItem(AGENT_KEY, agent)
  } catch {
    /* storage unavailable */
  }
  useStore.setState({ preferredAgent: agent })
}

/**
 * New chat with an agent picked from a menu; that agent becomes the default for the next plain "New
 * chat". `codexAccount`: a Codex chat on that account (else the least busy one).
 */
export function newChatWith(agent: AgentId, codexAccount?: string): void {
  setDefaultAgent(agent)
  newChat({ agent, codexAccount })
}

/** agents being installed from the terminal: looked for until they show up */
const installing = new Set<AgentId>()

/**
 * Installs an agent from a terminal in the bottom panel (its npm command; first removing the
 * other program of the same name when that one is in the way). As soon as it is found it starts a
 * chat with it, or with `then: 'use'` only becomes the agent in use. False when no folder is open
 * (the terminal needs one).
 */
export function installAgent(id: AgentId, then: 'chat' | 'use' = 'chat'): boolean {
  if (!st().root) return false
  const a = agentDef(id)
  const wrong = !!st().agents.find((x) => x.id === id)?.wrong
  const cmd = wrong && a.clash ? `npm uninstall -g ${a.clash}; ${a.install}` : a.install
  newShell()
  const sh = st().activeShellId
  // (the same pause the shell needs before it takes typing, as the Claude install card does)
  if (sh) setTimeout(() => writeToTerm(sh, cmd + '\r'), 900)
  if (installing.has(id)) return true
  installing.add(id)
  const until = Date.now() + 10 * 60_000
  const look = async (): Promise<void> => {
    await detectClaude().catch(() => {})
    if (installedAgents().includes(id)) {
      installing.delete(id)
      return then === 'chat' ? newChatWith(id) : setDefaultAgent(id)
    }
    if (Date.now() < until) setTimeout(look, 4000)
    else installing.delete(id)
  }
  setTimeout(look, 4000)
  return true
}

export async function detectClaude(): Promise<void> {
  const [claude, agents] = await Promise.all([window.api.claude.detect(), window.api.claude.agents().catch(() => []), loadCodexAccounts()])
  useStore.setState({ claude, agents })
  if (!st().codexRepair && agents.some((a) => a.id === 'codex' && a.broken)) void repairCodex()
}

/* ---------------- a Codex update that went wrong ---------------- */

/** What a terminal shows when Codex cannot start because an update of it stopped half way. */
const CODEX_BROKEN_RE = /'codex' is not recognized|codex: (?:command )?not found|Missing optional dependency @openai\/codex/

let codexChecking = false
/** Looks whether Codex is half installed (after a terminal said it would not start), and repairs it. */
async function checkCodex(): Promise<void> {
  if (codexChecking || st().codexRepair?.state === 'waiting' || st().codexRepair?.state === 'running') return
  codexChecking = true
  try {
    const agents = await window.api.claude.agents().catch(() => null)
    if (!agents) return
    useStore.setState({ agents })
    if (agents.some((a) => a.id === 'codex' && a.broken)) await repairCodex()
  } finally {
    codexChecking = false
  }
}

/** shells running `codex login` for an added account (shell id → account id) */
const loginShells = new Map<string, string>()
let repairFailedAt = 0

/**
 * Puts back a Codex its own update left half installed (on Windows a running Codex cannot be
 * replaced, so updating it while a chat had it open leaves no `codex` command, or no codex.exe).
 * Waits until no Codex chat here is working, stops the open ones (their programs hold the files),
 * installs Codex again, then brings the chats back (same conversations) and retypes a failed
 * `codex login`. Automatic attempts stop for 10 minutes after one fails; `force` (a click) retries.
 */
export async function repairCodex(force = false): Promise<void> {
  const now = st().codexRepair?.state
  if (now === 'waiting' || now === 'running' || (!force && Date.now() - repairFailedAt < 10 * 60_000)) return
  const local = (): Chat[] => st().chats.filter((c) => c.agent === 'codex' && !c.host && c.status !== 'exited')
  useStore.setState({ codexRepair: { state: 'waiting' } })
  while (local().some((c) => c.status === 'working')) await new Promise((r) => setTimeout(r, 5000))
  useStore.setState({ codexRepair: { state: 'running' } })
  // the ones that never got Codex started start fresh (unless opened from its history); the others pick their conversation back up
  const stopped = st()
    .chats.filter((c) => c.agent === 'codex' && !c.host)
    .map((c) => ({ id: c.id, failed: CODEX_BROKEN_RE.test(readScreen(c.id)), wasLive: c.status !== 'exited' }))
  for (const c of stopped) if (c.wasLive) window.api.pty.kill(c.id)
  try {
    await window.api.claude.repairAgent('codex')
  } catch (e) {
    repairFailedAt = Date.now()
    useStore.setState({ codexRepair: { state: 'failed', msg: String((e as Error)?.message ?? e) } })
    return
  }
  repairFailedAt = 0
  useStore.setState({ codexRepair: { state: 'done' } })
  await detectClaude()
  for (const c of stopped) {
    const chat = st().chats.find((x) => x.id === c.id)
    if (!chat || !(c.wasLive || c.failed)) continue
    if (c.failed && !chat.sessionId) {
      st().patchChat(c.id, { status: 'starting', error: undefined })
      restartTerm(c.id, { claudeArgs: agentFlags(chat.agent, chat.permissionMode) })
    } else restartChat(c.id)
  }
  for (const [sh, acc] of loginShells) {
    if (!st().shells.some((s) => s.id === sh && !s.exited)) loginShells.delete(sh)
    else if (CODEX_BROKEN_RE.test(readScreen(sh)) && !st().codexAccounts.find((a) => a.id === acc)?.signedIn) writeToTerm(sh, 'codex login\r')
  }
  setTimeout(() => {
    if (st().codexRepair?.state === 'done') useStore.setState({ codexRepair: null })
  }, 8000)
}

/* ---------------- Codex accounts ---------------- */

/** Codex accounts that hit their usage limit: id → until when new chats leave them out (ms) */
const codexResting = new Map<string, number>()

export async function loadCodexAccounts(): Promise<CodexAccount[]> {
  const codexAccounts = await window.api.codex.accounts().catch(() => null)
  if (codexAccounts) useStore.setState({ codexAccounts })
  return codexAccounts ?? st().codexAccounts
}

/** How a Codex account is shown: its email, else its number. */
export const codexAccountName = (acc: CodexAccount | undefined): string =>
  acc?.email || (acc?.id ? tr(`Codex account ${acc.id}`, `Tài khoản Codex ${acc.id}`) : tr('Codex (own login)', 'Codex (đăng nhập sẵn)'))

/** The account a Codex chat runs on ('' = Codex's own login). */
export const codexAccountOf = (c: Chat): CodexAccount | undefined => st().codexAccounts.find((a) => a.id === (c.codexAccount ?? ''))

/** A Codex account named by its id ("own": Codex's own login), its email or the part of it before "@". */
export function findCodexAccount(ref: string): CodexAccount | undefined {
  const q = ref.trim().toLowerCase()
  return st().codexAccounts.find((a) => (a.id ? a.id === q : q === 'own' || q === 'default') || a.email?.toLowerCase() === q || a.email?.toLowerCase().split('@')[0] === q)
}

/** Codex chats running on each account (by id, '' = own login). */
export function codexLoad(): Map<string, number> {
  const load = new Map<string, number>()
  for (const c of st().chats) if (c.agent === 'codex' && !c.host && c.status !== 'exited') load.set(c.codexAccount ?? '', (load.get(c.codexAccount ?? '') ?? 0) + 1)
  return load
}

/** Until when an account sits out after hitting its usage limit (0: it does not). */
export const codexRestingUntil = (id: string): number => ((codexResting.get(id) ?? 0) > Date.now() ? codexResting.get(id)! : 0)

/** A Codex chat said its account hit the usage limit: new chats leave that account out until it resets. */
export function codexHitLimit(id: string, forMs: number): void {
  codexResting.set(id, Date.now() + forMs)
}

/**
 * The account a new Codex chat goes on: of the signed-in ones not sitting out a usage limit, the one
 * running the fewest Codex chats (the own login first on a tie). '' = the own login.
 */
export function pickCodexAccount(): string {
  const signed = st().codexAccounts.filter((a) => a.signedIn)
  const fresh = signed.filter((a) => !codexRestingUntil(a.id))
  const pool = fresh.length ? fresh : signed
  if (pool.length < 2) return pool[0]?.id ?? ''
  const load = codexLoad()
  return pool.reduce((best, a) => ((load.get(a.id) ?? 0) < (load.get(best.id) ?? 0) ? a : best)).id
}

/**
 * Adds a Codex account: a folder of its own, signed in with `codex login` from a terminal below.
 * Once it is signed in, new Codex chats spread over it too.
 */
export async function addCodexAccount(): Promise<void> {
  if (!st().root) {
    window.alert(tr('Open a project folder first: the sign-in runs in a terminal of it.', 'Hãy mở một thư mục project trước: việc đăng nhập chạy trong terminal của nó.'))
    return
  }
  const yes = await window.api.ask(
    tr(
      'Add a Codex account?\n\nA terminal below runs "codex login" for the new account and opens the sign-in page in your browser. Sign in there with ANOTHER ChatGPT account (sign out of the first one there, or open the link in a private window).\n\nNew Codex chats (yours and the ones Claude starts) then spread over the accounts.',
      'Thêm tài khoản Codex?\n\nTerminal bên dưới sẽ chạy "codex login" cho tài khoản mới và mở trang đăng nhập trên trình duyệt. Hãy đăng nhập bằng một tài khoản ChatGPT KHÁC (đăng xuất tài khoản cũ trên trình duyệt, hoặc mở link trong cửa sổ ẩn danh).\n\nSau đó các chat Codex mới (của bạn và do Claude mở) sẽ được chia đều cho các tài khoản.'
    )
  )
  if (!yes) return
  const acc = await window.api.codex.addAccount()
  await loadCodexAccounts()
  signInCodexAccount(acc.id)
}

/** Runs `codex login` for an added account in a terminal below; the account list follows until it is signed in. */
export function signInCodexAccount(id: string): void {
  const sh = newShell({ codexAccount: id })
  if (!sh) return
  loginShells.set(sh, id)
  // (the same pause the shell needs before it takes typing, as installing an agent does)
  setTimeout(() => writeToTerm(sh, 'codex login\r'), 900)
  const until = Date.now() + 10 * 60_000
  const look = async (): Promise<void> => {
    const list = await loadCodexAccounts()
    if (list.find((a) => a.id === id)?.signedIn || !list.some((a) => a.id === id)) return
    if (Date.now() < until) setTimeout(look, 3000)
  }
  setTimeout(look, 3000)
}

/** Forgets an added Codex account (its login and the chats in its folder). */
export async function removeCodexAccount(id: string): Promise<void> {
  const acc = st().codexAccounts.find((a) => a.id === id)
  if (!id || !acc) return
  if (codexLoad().get(id)) {
    window.alert(tr(`Close the Codex chats running on ${codexAccountName(acc)} first.`, `Hãy đóng các chat Codex đang chạy trên ${codexAccountName(acc)} trước.`))
    return
  }
  const yes = await window.api.ask(
    tr(
      `Remove the Codex account ${codexAccountName(acc)}?\n\nIts sign-in and the Codex chats kept in its folder are deleted (the ChatGPT account itself is not touched).`,
      `Xoá tài khoản Codex ${codexAccountName(acc)}?\n\nThông tin đăng nhập và các chat Codex lưu trong thư mục của nó sẽ bị xoá (bản thân tài khoản ChatGPT không bị ảnh hưởng).`
    )
  )
  if (!yes) return
  await window.api.codex.removeAccount(id).catch((e: unknown) => window.alert(String((e as Error)?.message ?? e)))
  codexResting.delete(id)
  await loadCodexAccounts()
  loadSessions()
}

// Throttled, not debounced: with several chats editing, file events never pause for long, and a
// timer reset on each one held the Changes panel back until they all stopped.
let gitTimer: ReturnType<typeof setTimeout> | null = null
let gitBusy = false
let gitAgain = false
export function refreshGit(): void {
  if (gitTimer) return // the pending run starts after this change, so it sees it
  gitTimer = setTimeout(async () => {
    gitTimer = null
    // one `git status` at a time; a change during it gets one more run afterwards
    if (gitBusy) {
      gitAgain = true
      return
    }
    gitBusy = true
    try {
      const root = st().root
      if (!root) return
      const git = await window.api.git.state(root).catch(() => null)
      // unchanged status (most file events): keep the same object, so nothing re-renders or re-fetches
      if (!git || st().root !== root || JSON.stringify(git) === JSON.stringify(st().git)) return
      useStore.setState({ git })
    } finally {
      gitBusy = false
      if (gitAgain) {
        gitAgain = false
        refreshGit()
      }
    }
  }, 150)
}

/* ---------------- Chats ---------------- */

interface NewChatOpts {
  cwd?: string
  args?: string[]
  title?: string
  sessionId?: string
  pinnedTitle?: boolean
  /** coding agent to run — default Claude Code */
  agent?: AgentId
  /** first message, sent as soon as Claude starts (one line) */
  prompt?: string
  /** first message typed into the input box but not sent: you finish and send it yourself */
  draft?: string
  /** a chat reopened after a restart keeps its own model / effort / permission mode instead of the last picked */
  launch?: Pick<Chat, 'model' | 'effort' | 'permissionMode'>
  /** false: leave Explorer / Changes where they are (reopening chats after a restart selects one at the end) */
  follow?: boolean
  /** opened by another chat's agent (vibe-chats): the chat you are in stays the open one */
  background?: boolean
  /** on another machine over SSH (`user@server`); `cwd` is a folder there */
  host?: string
  /** Codex: the account to run on ('' = Codex's own login); left out, the least busy signed-in one */
  codexAccount?: string
  /** reopening after a restart: the chat keeps its id and takes its terminal back up in the PTY host when it is still running there */
  id?: string
  reattach?: boolean
}

/**
 * Plain new chats nothing has been sent in yet. Another plain "New chat" in the same folder with the
 * same agent goes back to one of these instead of piling up empty "Chat 1, Chat 2…".
 */
const blankChats = new Set<string>()

/** (`codexAccount`: a Codex chat asked for on that account is not answered with one on another) */
function findBlankChat(cwd: string, agentId: AgentId, codexAccount?: string): Chat | undefined {
  const known = new Set(st().projects.flatMap((g) => g.sessions.map((s) => s.id)))
  return st().chats.find(
    (c) =>
      blankChats.has(c.id) &&
      c.status !== 'exited' &&
      c.status !== 'working' &&
      (c.agent ?? 'claude') === agentId &&
      (codexAccount === undefined || (c.codexAccount ?? '') === codexAccount) &&
      samePath(c.cwd, cwd) &&
      !(c.sessionId && known.has(c.sessionId))
  )
}

/** Opens a chat; its id (a blank one already open is reused). */
export function newChat(opts: NewChatOpts = {}): string | undefined {
  const cwd = opts.cwd ?? st().root
  if (!cwd) return
  // a plain new chat (not a resume / continue) runs the default installed agent
  const fresh = !opts.args?.length && !opts.sessionId
  const agent = agentDef(opts.agent ?? (fresh ? defaultAgent() : undefined))
  const blank = fresh && !opts.prompt && !opts.draft && !opts.title
  if (blank) {
    const reuse = findBlankChat(cwd, agent.id, opts.codexAccount)
    if (reuse) {
      selectChat(reuse.id)
      return reuse.id
    }
  }
  if (agent.id !== 'claude') return newAgentChat(cwd, agent.id, opts, blank)
  let args = opts.args ?? []
  let sessionId = opts.sessionId
  // "Continue" = the newest session of this folder: resume it by id, so the sidebar can match the chat
  if (!sessionId && args.includes('--continue')) {
    const last = st()
      .projects.flatMap((g) => g.sessions)
      .filter((s) => !s.agent && samePath(s.cwd, cwd))
      .sort((a, b) => b.updated - a.updated)[0]
    if (last) {
      sessionId = last.id
      args = args.map((a) => (a === '--continue' ? '--resume' : a))
      args.splice(args.indexOf('--resume') + 1, 0, last.id)
    }
  }
  // Fresh chats get an id we choose, so the sidebar can match them to the session store.
  if (!sessionId && !args.some((a) => a === '--resume' || a === '--continue' || a === '-r' || a === '-c')) {
    sessionId = crypto.randomUUID()
    args = [...args, '--session-id', sessionId]
  }
  // New chats start with the model last picked in this project (else in any chat), and the effort and
  // permission mode last picked in any chat.
  const { model, effort, permissionMode } = opts.launch ?? {
    model: rememberedModel(cwd),
    effort: remembered(EFFORT_KEY, NEW_CHAT_DEFAULTS.effort),
    permissionMode: remembered(PERMISSION_KEY, NEW_CHAT_DEFAULTS.permissionMode)
  }
  args = [...args, ...launchFlags({ model, effort, permissionMode })]
  if (opts.prompt) args = [...args, opts.prompt]
  const n = st().chats.length + 1
  const chat: Chat = {
    id: opts.id ?? 'chat-' + uid(),
    title: opts.title ?? `${basename(cwd)} : Chat ${n}`,
    pinnedTitle: opts.pinnedTitle ?? false,
    cwd,
    status: 'starting',
    attention: false,
    asking: false,
    createdAt: Date.now(),
    claudeArgs: args,
    host: opts.host,
    sessionId,
    model,
    effort,
    permissionMode
  }
  if (opts.draft) pendingDraft.set(chat.id, opts.draft)
  if (blank) blankChats.add(chat.id)
  // desktop control stays on for new chats once turned on; set before the chat launches, which reads it
  if (window.api.platform === 'win32' && remembered(DESKTOP_KEY, '')) {
    chat.desktop = true
    void window.api.desktop.set(chat.id, true)
  }
  createTerm({ id: chat.id, cwd: chat.cwd, kind: 'claude', claudeArgs: args, host: opts.host, reattach: opts.reattach })
  addChat(chat, opts)
  return chat.id
}

/**
 * A chat running another coding agent (Codex, Grok, Gemini…). It has no Claude session id, model
 * or effort; it only starts in bypass mode like Claude chats do, when the agent has such a flag.
 */
function newAgentChat(cwd: string, agentId: AgentId, opts: NewChatOpts, blank: boolean): string {
  const agent = agentDef(agentId)
  // Other agents only know default or bypass, so a Claude-only mode (plan, accept edits…) falls back to default.
  const last = remembered(PERMISSION_KEY, NEW_CHAT_DEFAULTS.permissionMode)
  const permissionMode = agent.yolo.length && last === 'bypassPermissions' ? last : undefined
  const args = [...(opts.args ?? []), ...agentFlags(agentId, permissionMode)]
  const n = st().chats.filter((c) => c.agent === agentId).length + 1
  // (on another machine Codex signs in there)
  const codexAccount = agentId === 'codex' && !opts.host ? (opts.codexAccount ?? pickCodexAccount()) || undefined : undefined
  const chat: Chat = {
    id: opts.id ?? 'chat-' + uid(),
    title: opts.title ?? `${basename(cwd)} : ${agent.label} ${n}`,
    pinnedTitle: opts.pinnedTitle ?? false,
    cwd,
    status: 'starting',
    attention: false,
    asking: false,
    createdAt: Date.now(),
    agent: agentId,
    // set when the chat was opened from the agent's own history: the sidebar matches it by this id
    sessionId: opts.sessionId,
    claudeArgs: args,
    host: opts.host,
    codexAccount,
    permissionMode
  }
  if (blank) blankChats.add(chat.id)
  createTerm({ id: chat.id, cwd, kind: 'claude', agent: agentId, claudeArgs: args, host: opts.host, codexAccount, reattach: opts.reattach })
  addChat(chat, opts)
  return chat.id
}

/** The new chat's column; it becomes the open chat unless another chat's agent opened it. */
function addChat(chat: Chat, opts: NewChatOpts): void {
  if (opts.background) {
    useStore.setState((s) => ({ chats: [...s.chats, chat] }))
    return
  }
  useStore.setState((s) => ({ chats: [...s.chats, chat], activeChatId: chat.id, ...browserForNewChat(s, chat.id) }))
  if (opts.follow !== false) followChat(chat)
}

const agentFlags = (agentId: AgentId | undefined, permissionMode?: string): string[] =>
  permissionMode === 'bypassPermissions' ? agentDef(agentId).yolo : []

/** What every new chat starts with, unless another value was picked last: Opus 5.6, medium effort, bypass permissions. */
const NEW_CHAT_DEFAULTS = { model: 'claude-opus-5-6', effort: 'medium', permissionMode: 'bypassPermissions' }

const MODEL_KEY = 'vibe.newChatModel'
const projectModelKey = (cwd: string): string => `${MODEL_KEY}:${folderKey(cwd)}`
/** The model last picked in this project, else the one last picked anywhere, else Opus 5.6. */
const rememberedModel = (cwd: string): string | undefined =>
  remembered(projectModelKey(cwd), remembered(MODEL_KEY, NEW_CHAT_DEFAULTS.model) ?? '')
const EFFORT_KEY = 'vibe.newChatEffort'
/** '1': new Claude chats start with desktop control on (the Desktop control button's last choice) */
const DESKTOP_KEY = 'vibe.desktopControl'
const PERMISSION_KEY = 'vibe.newChatPermission'
/** The value last picked in a chat's menu ('' = Claude Code's default), else the fallback. */
function remembered(key: string, fallback: string): string | undefined {
  try {
    const m = localStorage.getItem(key)
    if (m !== null) return m || undefined
  } catch {
    /* storage unavailable */
  }
  return fallback || undefined
}

/** New chats start with what was just picked. */
function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* they keep the default */
  }
}

/** CLI flags that carry a chat's model, effort, permission mode and turned-off tools across (re)starts. */
function launchFlags(c: { model?: string; effort?: string; permissionMode?: string }): string[] {
  const out: string[] = []
  if (c.model) out.push('--model', c.model)
  if (c.effort) out.push('--effort', c.effort)
  if (c.permissionMode) out.push('--permission-mode', c.permissionMode)
  const off = disabledTools()
  // one "=" argument: the spaced form would also swallow a prompt that follows it
  if (off.length) out.push(`--disallowedTools=${off.join(',')}`)
  return out
}

const DISABLED_TOOLS_KEY = 'vibe.disabledTools'
/** Tools taken out of every Claude chat (their definitions no longer fill the context). */
export function disabledTools(): string[] {
  return (remembered(DISABLED_TOOLS_KEY, '') ?? '').split(',').filter(Boolean)
}

/** Save which tools are off, then restart the chat so it starts without them (same conversation). */
export async function setDisabledTools(id: string, tools: string[]): Promise<void> {
  const c = st().chats.find((x) => x.id === id)
  if (c?.status === 'working' && !(await window.api.ask(tr('Claude is still working. Restart this chat with the new tool set?', 'Claude vẫn đang làm việc. Khởi động lại chat này với bộ công cụ mới?')))) return
  remember(DISABLED_TOOLS_KEY, tools.join(','))
  if (c) restartChat(id)
}

/** Give this chat's Claude the vibe-desktop tools (or take them away) right away, then restart it (same conversation). New chats keep the choice. */
export async function toggleDesktop(id: string): Promise<void> {
  const c = st().chats.find((x) => x.id === id)
  if (!c) return
  const on = !c.desktop
  if (c.status === 'working' && !(await window.api.ask(tr('Claude is still working. Restart this chat to switch desktop control?', 'Claude vẫn đang làm việc. Khởi động lại chat này để bật/tắt điều khiển desktop?')))) return
  await window.api.desktop.set(id, on)
  st().patchChat(id, { desktop: on || undefined })
  remember(DESKTOP_KEY, on ? '1' : '')
  restartChat(id)
}

/**
 * Save / remove the Anthropic API key or switch it on / off (all Claude chats: for when the plan's
 * usage limit is reached), then restart the open Claude chats — same conversations — so they
 * run on the key, or back on the plan's login.
 */
export async function setClaudeApiKey(o: { key?: string; on?: boolean }): Promise<ClaudeApiKey> {
  const before = await window.api.claude.apiKey().catch(() => null)
  const after = await window.api.claude.setApiKey(o)
  const changed = (before?.on ?? false) !== after.on || (after.on && o.key !== undefined)
  const open = st().chats.filter((c) => agentDef(c.agent).id === 'claude' && c.status !== 'exited')
  if (!changed || !open.length) return after
  const busy = open.some((c) => c.status === 'working')
  if (
    busy &&
    !(await window.api.ask(
      tr('Some Claude chats are still working. Restart the open Claude chats now to switch?', 'Một số chat Claude vẫn đang làm việc. Khởi động lại các chat Claude đang mở ngay để chuyển?')
    ))
  )
    return after
  for (const c of open) restartChat(c.id)
  return after
}

/** Switch model live (`/model`) for this chat. */
export function setChatModel(id: string, model: string): void {
  writeToTerm(id, `/model ${model || 'default'}\r`)
  st().patchChat(id, { model: model || undefined })
  const c = st().chats.find((x) => x.id === id)
  if (c) remember(projectModelKey(c.cwd), model)
  remember(MODEL_KEY, model)
  focusTerm(id)
}

/** Switch reasoning effort live (`/effort`) for this chat. */
export function setChatEffort(id: string, effort: string): void {
  writeToTerm(id, `/effort ${effort || 'auto'}\r`)
  st().patchChat(id, { effort: effort || undefined })
  remember(EFFORT_KEY, effort)
  focusTerm(id)
}

/** Permission mode is a launch flag: resume the same conversation with the new mode. */
export async function setChatPermission(id: string, mode: string): Promise<void> {
  const c = st().chats.find((x) => x.id === id)
  if (!c) return
  if (c.status === 'working' && !(await window.api.ask(tr(`${agentDef(c.agent).label} is still working. Restart this chat with the new permission mode?`, `${agentDef(c.agent).label} vẫn đang làm việc. Khởi động lại chat này với chế độ quyền mới?`)))) return
  st().patchChat(id, { permissionMode: mode || undefined })
  remember(PERMISSION_KEY, mode)
  restartChat(id)
}

export function selectChat(id: string, focus = true): void {
  const chat = st().chats.find((c) => c.id === id)
  useStore.setState({ activeChatId: id })
  if (chat?.attention) st().patchChat(id, { attention: false })
  if (chat) followChat(chat)
  if (focus) setTimeout(() => focusTerm(id), 0)
}

/** Explorer / Changes follow the chat you're looking at: open its project unless it's the one already showing. */
function followChat(chat: Chat): void {
  // (a folder on another machine: nothing to show here)
  if (chat.host) return
  const proj = st().projects.find((g) => g.sessions.some((s) => s.id === chat.sessionId))
  const folder = proj?.cwd ?? chat.cwd
  const root = st().root
  if (!root || (!samePath(root, folder) && !samePath(root, chat.cwd))) void openFolder(folder, { autoChat: false })
}

/**
 * A new Claude chat in `projectCwd` that starts by reading a Zalo task: the conversation, its photos and
 * files are saved to disk first, and the chat's first message points Claude at them.
 */
export async function newChatFromZaloTask(taskId: string, title: string, projectCwd?: string | null): Promise<void> {
  const cwd = projectCwd ?? (await window.api.app.pickFolder())
  if (!cwd) return
  if (!st().claude?.found) {
    window.alert(tr('Claude Code is not installed on this machine.', 'Chưa cài Claude Code trên máy này.'))
    return
  }
  const ctx = await window.api.zalo.taskContext(taskId)
  if (!st().root || !samePath(st().root!, cwd)) await openFolder(cwd, { autoChat: false })
  const extra =
    ctx.images.length || ctx.files.length
      ? tr(
          ` (${ctx.images.length} image${ctx.images.length === 1 ? '' : 's'}, ${ctx.files.length} file${ctx.files.length === 1 ? '' : 's'} attached)`,
          ` (kèm ${ctx.images.length} ảnh, ${ctx.files.length} tệp)`
        )
      : ''
  newChat({
    cwd,
    agent: 'claude',
    // --name saves the task's title in the session (custom-title), so the chat history keeps it after the chat closes
    args: ['--name', title.slice(0, 60)],
    title: title.slice(0, 60),
    pinnedTitle: true,
    // typed into the input box, not sent: you add your own notes and press Enter yourself
    draft: tr(
      `Read the Zalo task context file ${ctx.file}${extra} and follow the instructions at its top. `,
      `Đọc tệp ngữ cảnh công việc Zalo ${ctx.file}${extra} và làm theo hướng dẫn ở đầu tệp. `
    )
  })
}

/** Like newChatFromZaloTask, for one email of the Gmail tab. */
export async function newChatFromMail(uid: number, subject: string, projectCwd?: string | null): Promise<void> {
  const cwd = projectCwd ?? (await window.api.app.pickFolder())
  if (!cwd) return
  if (!st().claude?.found) {
    window.alert(tr('Claude Code is not installed on this machine.', 'Chưa cài Claude Code trên máy này.'))
    return
  }
  const ctx = await window.api.gmail.taskContext(uid)
  if (!st().root || !samePath(st().root!, cwd)) await openFolder(cwd, { autoChat: false })
  const extra = ctx.files.length ? tr(` (${ctx.files.length} file${ctx.files.length === 1 ? '' : 's'} attached)`, ` (kèm ${ctx.files.length} tệp)`) : ''
  newChat({
    cwd,
    agent: 'claude',
    title: (subject || 'Email').slice(0, 60),
    pinnedTitle: true,
    draft: tr(
      `Read the email task context file ${ctx.file}${extra} and follow the instructions at its top. `,
      `Đọc tệp ngữ cảnh email ${ctx.file}${extra} và làm theo hướng dẫn ở đầu tệp. `
    )
  })
}

/** Office tab "Giao cho AI": a new chat that works on an open document / spreadsheet / PDF through the vibe-office tools. */
export async function newChatFromOfficeFile(path: string): Promise<void> {
  const cwd = st().root ?? (await window.api.app.pickFolder())
  if (!cwd) return
  if (!st().claude?.found) {
    window.alert(tr('Claude Code is not installed on this machine.', 'Chưa cài Claude Code trên máy này.'))
    return
  }
  const name = path.split(/[\\/]/).pop() ?? path
  newChat({
    cwd,
    agent: 'claude',
    title: name.slice(0, 60),
    pinnedTitle: true,
    draft: tr(
      `Use the vibe-office tools to work with the file open in the Office tab (${path}). `,
      `Dùng các công cụ vibe-office để làm việc với tệp đang mở trong tab Office (${path}). `
    )
  })
}

export function closeChat(id: string): void {
  const before = st().activeChatId
  const split = st().chats.find((c) => c.id === id)?.split
  if (split) {
    disposeTerm(split)
    forgetTerm(split)
  }
  disposeTerm(id)
  clearAttachments(id)
  forgetTerm(id)
  settled.delete(id)
  pendingDraft.delete(id)
  seenLocal.delete(id)
  clearTimeout(dialogTimer.get(id))
  dialogTimer.delete(id)
  clearTimeout(draftTimer.get(id))
  draftTimer.delete(id)
  useStore.setState((s) => {
    const idx = s.chats.findIndex((c) => c.id === id)
    const chats = s.chats.filter((c) => c.id !== id)
    const activeChatId =
      s.activeChatId === id ? (chats[Math.min(idx, chats.length - 1)]?.id ?? null) : s.activeChatId
    // the chat's browser page goes with it
    const browsers = { ...s.browsers }
    delete browsers[id]
    return { chats, activeChatId, browsers }
  })
  // the chat on screen closed: the one taking its place gets the focus; either way Explorer / Changes
  // go back to the chat left on screen (even when it is the only one)
  const next = st().chats.find((c) => c.id === st().activeChatId)
  if (next && next.id !== before) selectChat(next.id)
  else if (next) followChat(next)
}

export function restartChat(id: string): void {
  const c = st().chats.find((x) => x.id === id)
  if (!c) return
  st().patchChat(id, { status: 'starting', error: undefined })
  settled.delete(id)
  if (agentDef(c.agent).id !== 'claude') {
    // other agents: pick their last conversation back up where they can, else start fresh
    // (a chat opened from the agent's history goes back to that conversation, not to the last one)
    const resume = c.agent === 'codex' && c.sessionId ? ['resume', c.sessionId] : agentDef(c.agent).resume
    restartTerm(id, { claudeArgs: [...resume, ...agentFlags(c.agent, c.permissionMode)] })
    return
  }
  // a chat that never got past startup has nothing to resume: start that same session fresh
  // (on another machine its sessions aren't listed here: anything sent in it was saved there)
  const saved = !!c.sessionId && (c.host ? !blankChats.has(id) : st().projects.some((g) => g.sessions.some((s) => s.id === c.sessionId)))
  const base = c.sessionId ? (saved ? ['--resume', c.sessionId] : ['--session-id', c.sessionId]) : ['--continue']
  restartTerm(id, { claudeArgs: [...base, ...launchFlags(c)] })
}

/** A shell under the agent in the chat's own column (same folder), or that shell closed again. */
export function toggleSplit(id: string): void {
  const c = st().chats.find((x) => x.id === id)
  if (!c) return
  if (c.split) {
    disposeTerm(c.split)
    forgetTerm(c.split)
    st().patchChat(id, { split: undefined })
    return
  }
  const shell = 'sh-' + uid()
  createTerm({ id: shell, cwd: c.cwd, kind: 'shell' })
  st().patchChat(id, { split: shell })
}

/** The chat's column alone fills the chat area; again: every column back. */
export function toggleZoom(id: string): void {
  const zoomed = !st().chats.find((x) => x.id === id)?.zoomed
  useStore.setState((s) => ({ chats: s.chats.map((c) => (c.id === id ? { ...c, zoomed: zoomed || undefined } : c.zoomed ? { ...c, zoomed: undefined } : c)) }))
  if (zoomed) selectChat(id)
}

export function renameChat(id: string, title: string): void {
  const t = title.trim()
  if (t) st().patchChat(id, { title: t, pinnedTitle: true })
}

/* ---------------- Chats on another machine (SSH) ---------------- */

const HOST_KEY = 'vibe.sshHost'
const remoteFolderKey = (host: string): string => `vibe.sshFolder:${host}`

/**
 * A chat whose agent runs on another machine: `ssh -t <host>`, then the agent in a folder there. The
 * machine needs the agent installed and signed in, and key-based SSH (or the password is typed into
 * the chat). The app's own tools (Web tab, dbX…) and the Chat view are for chats on this computer.
 */
export function newRemoteChat(agent = defaultAgent()): void {
  if (!agent) return
  const host = window
    .prompt(tr('Machine to run the chat on, as for ssh (user@server, or a Host from ~/.ssh/config):', 'Máy chạy chat, như với ssh (user@server, hoặc một Host trong ~/.ssh/config):'), remembered(HOST_KEY, '') ?? '')
    ?.trim()
  if (!host) return
  const cwd = window.prompt(tr(`Folder on ${host}:`, `Thư mục trên ${host}:`), remembered(remoteFolderKey(host), '~') ?? '~')?.trim()
  if (!cwd) return
  remember(HOST_KEY, host)
  remember(remoteFolderKey(host), cwd)
  newChat({ cwd, agent, host, title: `${host} : ${basename(cwd) || cwd}` })
}

/* ---------------- Git worktrees: a chat with a checkout of its own ---------------- */

/** A worktree folder made here or by Claude Code's --worktree: <repo>/.claude/worktrees/<name>. */
export const isWorktree = (cwd: string): boolean => /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+[\\/]?$/i.test(cwd)

/**
 * A new chat in a git worktree of `cwd`'s repo, on a branch you name: it edits its own copy of the
 * files, so it can't step on the chats working in the main checkout.
 */
export async function newWorktreeChat(cwd: string, agent = defaultAgent()): Promise<void> {
  if (!agent) return
  const d = new Date()
  const two = (n: number): string => String(n).padStart(2, '0')
  const suggested = `wt-${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`
  const branch = window
    .prompt(
      tr('Branch for the new worktree (made from the current commit when it does not exist yet):', 'Nhánh cho worktree mới (tạo từ commit hiện tại nếu chưa có):'),
      suggested
    )
    ?.trim()
  if (!branch) return
  try {
    const path = await window.api.git.worktreeAdd(cwd, branch)
    newChat({ cwd: path, agent })
  } catch (e) {
    window.alert(tr(`Could not make the worktree:\n${(e as Error).message ?? e}`, `Không tạo được worktree:\n${(e as Error).message ?? e}`))
  }
}

/** Closes the chats in a worktree and deletes its folder; its branch and commits stay in the repo. */
export async function removeWorktree(chatId: string): Promise<void> {
  const chat = st().chats.find((c) => c.id === chatId)
  if (!chat || !isWorktree(chat.cwd)) return
  const path = chat.cwd
  if (
    !(await window.api.ask(
      tr(
        `Remove the worktree?\n\n${path}\n\nIts chats close and the folder is deleted. The branch and its commits stay in the repo.`,
        `Xoá worktree?\n\n${path}\n\nCác chat trong đó sẽ đóng và thư mục bị xoá. Nhánh và các commit của nó vẫn còn trong kho.`
      )
    ))
  )
    return
  for (const c of st().chats.filter((x) => samePath(x.cwd, path))) closeChat(c.id)
  // the agents let go of the folder first
  await new Promise((r) => setTimeout(r, 800))
  try {
    await window.api.git.worktreeRemove(path)
  } catch (e) {
    const msg = (e as Error).message ?? String(e)
    if (!(await window.api.ask(tr(`Git did not remove it:\n${msg}\n\nRemove it anyway? Changes not committed in it are lost.`, `Git không xoá:\n${msg}\n\nVẫn xoá? Các thay đổi chưa commit trong đó sẽ mất.`)))) return
    await window.api.git.worktreeRemove(path, true).catch((e2) => window.alert(String((e2 as Error).message ?? e2)))
  }
  loadSessions()
}

/* The open chats are remembered: after a restart they come back, each picking its conversation back up. */
const OPEN_CHATS_KEY = 'vibe.openChats'
type SavedChat = Pick<Chat, 'id' | 'cwd' | 'title' | 'pinnedTitle' | 'agent' | 'sessionId' | 'model' | 'effort' | 'permissionMode' | 'desktop' | 'host' | 'codexAccount'> & { active?: boolean }

let savedChatsJson = ''
useStore.subscribe((s, prev) => {
  if (s.chats === prev.chats && s.activeChatId === prev.activeChatId) return
  const list: SavedChat[] = s.chats.map((c) => ({
    id: c.id,
    cwd: c.cwd,
    title: c.title,
    pinnedTitle: c.pinnedTitle,
    agent: c.agent,
    sessionId: c.sessionId,
    model: c.model,
    effort: c.effort,
    permissionMode: c.permissionMode,
    desktop: c.desktop,
    host: c.host,
    codexAccount: c.codexAccount,
    active: c.id === s.activeChatId || undefined
  }))
  const json = JSON.stringify(list)
  if (json === savedChatsJson) return
  savedChatsJson = json
  try {
    localStorage.setItem(OPEN_CHATS_KEY, json)
  } catch {
    /* storage unavailable */
  }
})

/**
 * Reopen the chats that were open when the app closed, in the same order; returns how many came back.
 * A chat whose terminal is still running in the PTY host (the app restarted, the chat did not) is taken
 * back up there, screen and all; the others pick their conversation back up.
 */
export async function restoreChats(): Promise<number> {
  let saved: SavedChat[] = []
  try {
    saved = JSON.parse(localStorage.getItem(OPEN_CHATS_KEY) ?? '[]')
  } catch {
    /* storage unavailable or corrupt */
  }
  if (!Array.isArray(saved) || !saved.length) return 0
  const [projects, running] = await Promise.all([window.api.sessions.list().catch(() => []), window.api.pty.alive().catch(() => [])])
  const sessions = new Map(projects.flatMap((g) => g.sessions.map((s) => [s.id, s] as const)))
  const alive = new Set(running)
  const ok = installedAgents()
  let active: string | null = null
  for (const c of saved) {
    const agent = c.agent ?? 'claude'
    const s = c.sessionId ? sessions.get(c.sessionId) : undefined
    const live = !!c.id && alive.has(c.id) && !st().chats.some((x) => x.id === c.id)
    const base = { cwd: c.cwd, title: c.title, pinnedTitle: c.pinnedTitle, sessionId: c.sessionId, agent, host: c.host, codexAccount: c.codexAccount ?? '', ...(live ? { id: c.id, reattach: true } : {}) }
    if (c.host && !live) {
      // on another machine: its conversations are listed there, not here; pick it back up the way a restart does
      const args = agent === 'claude' ? (c.sessionId ? ['--resume', c.sessionId] : ['--continue']) : agent === 'codex' && c.sessionId ? ['resume', c.sessionId] : agentDef(agent).resume
      newChat({ ...base, args, launch: { model: c.model, effort: c.effort, permissionMode: c.permissionMode }, follow: false })
      if (c.active) active = st().activeChatId
      continue
    }
    if (!ok.includes(agent) || (s && !s.cwdExists && !live)) continue
    // turned on before the chat starts (or is taken back up): its tools check it
    if (c.desktop && live) void window.api.desktop.set(c.id, true)
    if (agent === 'claude') {
      // nothing was ever sent in it: there is no conversation to bring back (unless it is still running)
      if (!s && !live) continue
      // (if it ended after all, it starts again as it would have)
      const args = s ? ['--resume', s.id] : c.sessionId ? ['--session-id', c.sessionId] : []
      newChat({ ...base, args, launch: { model: c.model, effort: c.effort, permissionMode: c.permissionMode }, follow: false })
    } else {
      // other agents pick their conversation back up the way a restart does
      newChat({ ...base, args: agent === 'codex' && c.sessionId ? ['resume', c.sessionId] : agentDef(agent).resume, follow: false })
    }
    if (live && c.desktop) st().patchChat(c.id, { desktop: true })
    if (c.active) active = st().activeChatId
  }
  if (active) selectChat(active)
  return st().chats.length
}

/** Per-terminal bookkeeping of the output handlers, dropped when a chat / shell closes. */
function forgetTerm(id: string): void {
  lastData.delete(id)
  statusDirty.delete(id)
  outTail.delete(id)
}

/* ---------------- Shells (bottom panel) ---------------- */

/** A terminal in the bottom panel (`codexAccount`: Codex in it uses that account); its id. */
export function newShell(opts: { codexAccount?: string } = {}): string | undefined {
  const root = st().root
  if (!root) return
  const id = 'sh-' + uid()
  createTerm({ id, cwd: root, kind: 'shell', codexAccount: opts.codexAccount })
  useStore.setState((s) => ({
    shells: [...s.shells, { id, title: 'terminal', cwd: root, exited: false }],
    activeShellId: id,
    bottomOpen: true
  }))
  return id
}

export function closeShell(id: string): void {
  disposeTerm(id)
  forgetTerm(id)
  useStore.setState((s) => {
    const shells = s.shells.filter((x) => x.id !== id)
    return {
      shells,
      activeShellId: s.activeShellId === id ? (shells[shells.length - 1]?.id ?? null) : s.activeShellId,
      bottomOpen: shells.length > 0 && s.bottomOpen
    }
  })
}

export function toggleBottom(): void {
  const s = st()
  if (!s.bottomOpen && s.shells.length === 0) {
    newShell()
    return
  }
  useStore.setState({ bottomOpen: !s.bottomOpen })
}

/* ---------------- Editor tabs ---------------- */

/** At most this many editor tabs stay open: past it, the one used longest ago closes (never one with unsaved edits). */
const MAX_TABS = 5
/** editor tab id → when it was last shown (a counter) */
const tabUsed = new Map<string, number>()
let tabClock = 0
useStore.subscribe((s, prev) => {
  if (s.activeTabId && s.activeTabId !== prev.activeTabId) tabUsed.set(s.activeTabId, ++tabClock)
})

/* Each project's open editor tabs are remembered: they open again after a restart, or when you come back to the project. */
const tabsKey = (root: string): string => 'vibe.tabs:' + folderKey(root)

function savedTabs(root: string): { tabs: EditorTab[]; active: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(tabsKey(root)) ?? 'null')
    if (v && Array.isArray(v.tabs)) return { tabs: v.tabs, active: v.active ?? null }
  } catch {
    /* storage unavailable or corrupt */
  }
  return { tabs: [], active: null }
}

useStore.subscribe((s, prev) => {
  if (!s.root || (s.tabs === prev.tabs && s.activeTabId === prev.activeTabId && s.root === prev.root)) return
  try {
    // unsaved edits aren't kept, so a restored tab opens clean
    const tabs = s.tabs.map((t) => (t.kind === 'file' ? { ...t, dirty: false } : t))
    localStorage.setItem(tabsKey(s.root), JSON.stringify({ tabs, active: s.activeTabId }))
  } catch {
    /* storage unavailable */
  }
})

function pushTab(tab: EditorTab): void {
  useStore.setState((s) => {
    if (s.tabs.some((t) => t.id === tab.id)) return { activeTabId: tab.id, centerView: 'code' }
    return { tabs: [...s.tabs, tab], activeTabId: tab.id, centerView: 'code' }
  })
  trimTabs()
}

/** Closes the least recently used tabs beyond MAX_TABS; Ctrl+Shift+T brings them back. */
function trimTabs(): void {
  const { tabs, activeTabId } = st()
  const spare = tabs
    .filter((t) => t.id !== activeTabId && !(t.kind === 'file' && hasUnsaved(t.path)))
    .sort((a, b) => (tabUsed.get(a.id) ?? 0) - (tabUsed.get(b.id) ?? 0))
    .slice(0, Math.max(0, tabs.length - MAX_TABS))
  if (!spare.length) return
  for (const t of spare) {
    if (t.kind === 'file') disposeModel(t.path)
    tabUsed.delete(t.id)
    closedTabs.push(t.kind === 'file' ? { ...t, dirty: false } : t)
  }
  closedTabs.splice(0, Math.max(0, closedTabs.length - 30))
  useStore.setState((s) => ({ tabs: s.tabs.filter((t) => !spare.includes(t)) }))
}

export function openFile(path: string): void {
  pushTab({ id: 'f:' + path.toLowerCase(), kind: 'file', path, title: basename(path), dirty: false })
}

/* Opening a .docx / .xlsx / .csv / .pdf in the Office tab from elsewhere (Source code › This PC).
   The Office tab mounts on its first visit: paths asked for before it's ready wait here. */
let officeOpener: ((path: string) => void) | null = null
const officeWaiting: string[] = []

export function openInOffice(path: string): void {
  useStore.setState({ centerView: 'office' })
  if (officeOpener) officeOpener(path)
  else officeWaiting.push(path)
}

/** The Office tab says how it opens files; returns the undo. */
export function setOfficeOpener(fn: (path: string) => void): () => void {
  officeOpener = fn
  officeWaiting.splice(0).forEach(fn)
  return () => {
    if (officeOpener === fn) officeOpener = null
  }
}

/* Showing a file or folder in Source code › This PC from elsewhere (a path clicked in a terminal, a
   "Reveal" menu): a folder opens, a file is selected in its folder. This PC mounts on its first
   visit: the path asked for before it's ready waits here. */
let pcRevealer: ((path: string, isDir: boolean) => void) | null = null
let pcWaiting: [string, boolean] | null = null

export function revealInApp(path: string, isDir: boolean): void {
  useStore.setState({ centerView: 'files' })
  if (pcRevealer) pcRevealer(path, isDir)
  else pcWaiting = [path, isDir]
}

/** This PC says how it shows a path; returns the undo. */
export function setPcRevealer(fn: (path: string, isDir: boolean) => void): () => void {
  pcRevealer = fn
  if (pcWaiting) fn(...pcWaiting)
  pcWaiting = null
  return () => {
    if (pcRevealer === fn) pcRevealer = null
  }
}

export const HOME_URL = 'about:blank'

/** Browser key for the chat you're looking at — every chat keeps its own page. */
export const browserKey = (activeChatId: string | null): string => activeChatId ?? '_'

const blankTab = (url = HOME_URL): WebTab => ({ id: 'w-' + uid(), url, title: '' })

/**
 * A chat opened while the Web tab is showing gets its browser in the same state update, so the
 * Web pane never renders a frame with no page in it (that empty frame made the layout jump).
 */
function browserForNewChat(s: ReturnType<typeof st>, chatId: string): Partial<ReturnType<typeof st>> {
  if (s.centerView !== 'web' || s.browsers[chatId]) return {}
  const t = blankTab()
  return { browsers: { ...s.browsers, [chatId]: { tabs: [t], active: t.id } } }
}

/** Show the Web tab for the current chat (optionally at a URL, in the tab you're on). */
export function openBrowser(url?: string): void {
  const key = browserKey(st().activeChatId)
  if (!st().browsers[key]) newBrowserTab(key, url)
  else if (url) setBrowserUrl(key, url)
  useStore.setState({ centerView: 'web' })
}

/** A new tab in a chat's browser (reuses the open tab when it's still blank), and show it. */
export function newBrowserTab(key: string, url?: string): void {
  useStore.setState((s) => {
    const b = s.browsers[key]
    const cur = b?.tabs.find((t) => t.id === b.active)
    if (b && cur && cur.url === HOME_URL) {
      if (!url) return { centerView: 'web' }
      return { centerView: 'web', browsers: { ...s.browsers, [key]: { ...b, tabs: b.tabs.map((t) => (t === cur ? { ...t, url } : t)) } } }
    }
    const tab = blankTab(url)
    return { centerView: 'web', browsers: { ...s.browsers, [key]: { tabs: [...(b?.tabs ?? []), tab], active: tab.id } } }
  })
}

export function selectBrowserTab(key: string, id: string): void {
  useStore.setState((s) => {
    const b = s.browsers[key]
    return b && b.active !== id ? { browsers: { ...s.browsers, [key]: { ...b, active: id } } } : s
  })
}

/** Close one tab; closing the last one leaves a blank tab. */
export function closeBrowserTab(key: string, id: string): void {
  useStore.setState((s) => {
    const b = s.browsers[key]
    if (!b) return s
    const idx = b.tabs.findIndex((t) => t.id === id)
    let tabs = b.tabs.filter((t) => t.id !== id)
    if (tabs.length === 0) tabs = [blankTab()]
    const active = b.active === id ? tabs[Math.min(idx, tabs.length - 1)].id : b.active
    return { browsers: { ...s.browsers, [key]: { tabs, active } } }
  })
}

/** A chat's Claude used its browser tools: give that chat a Web tab, and show it if it's the open chat. */
export function showChatBrowser(chatId: string): void {
  useStore.setState((s) => {
    const browsers = s.browsers[chatId] ? s.browsers : { ...s.browsers, [chatId]: (() => { const t = blankTab(); return { tabs: [t], active: t.id } })() }
    return { browsers, centerView: chatId === s.activeChatId ? 'web' : s.centerView }
  })
}

/** Point a tab (default: the chat's open tab) at a URL / record its title. */
export function setBrowserUrl(key: string, url: string, tabId?: string, title?: string): void {
  useStore.setState((s) => {
    const b = s.browsers[key]
    if (!b) {
      const t = blankTab(url)
      return { browsers: { ...s.browsers, [key]: { tabs: [t], active: t.id } } }
    }
    const id = tabId ?? b.active
    const cur = b.tabs.find((t) => t.id === id)
    if (!cur || (cur.url === url && (title === undefined || cur.title === title))) return s
    const tabs = b.tabs.map((t) => (t === cur ? { ...t, url, title: title ?? t.title } : t))
    return { browsers: { ...s.browsers, [key]: { ...b, tabs } } }
  })
}

export function openDiff(abs: string, rel: string): void {
  pushTab({ id: 'd:' + abs.toLowerCase(), kind: 'diff', path: abs, rel, title: basename(abs) })
}

/** A file as one commit changed it (commit vs its parent). */
export function openCommitDiff(gitRoot: string, commit: { hash: string; short: string; subject: string }, rel: string): void {
  const abs = gitRoot.replace(/[\\/]+$/, '') + '/' + rel
  pushTab({ id: `c:${commit.hash}:${rel}`, kind: 'diff', path: abs, rel, title: `${basename(rel)} @${commit.short}`, commit })
}

/** recently closed editor tabs, newest last (Ctrl+Shift+T brings them back) */
const closedTabs: EditorTab[] = []

export async function closeTab(id: string): Promise<void> {
  const tab = st().tabs.find((t) => t.id === id)
  if (tab?.kind === 'file') {
    if (hasUnsaved(tab.path) && !(await window.api.ask(tr(`Discard unsaved changes to ${tab.title}?`, `Bỏ các thay đổi chưa lưu trong ${tab.title}?`)))) return
    disposeModel(tab.path)
  }
  tabUsed.delete(id)
  if (tab) {
    closedTabs.push(tab.kind === 'file' ? { ...tab, dirty: false } : tab)
    if (closedTabs.length > 30) closedTabs.shift()
  }
  useStore.setState((s) => {
    const idx = s.tabs.findIndex((t) => t.id === id)
    const tabs = s.tabs.filter((t) => t.id !== id)
    const activeTabId = s.activeTabId === id ? (tabs[Math.min(idx, tabs.length - 1)]?.id ?? null) : s.activeTabId
    return { tabs, activeTabId }
  })
}

/** Ctrl+Shift+T: the last closed editor tab again. */
export function reopenClosedTab(): void {
  while (closedTabs.length) {
    const t = closedTabs.pop()!
    if (st().tabs.some((x) => x.id === t.id)) continue
    return pushTab(t)
  }
}

/** Ctrl+Tab / Ctrl+PageDown (+1) and Ctrl+Shift+Tab / Ctrl+PageUp (−1) through the editor tabs. */
export function cycleTab(step: 1 | -1): void {
  const { tabs, activeTabId } = st()
  if (!tabs.length) return
  const i = tabs.findIndex((t) => t.id === activeTabId)
  const next = tabs[(i + step + tabs.length) % tabs.length]
  useStore.setState({ activeTabId: next.id, centerView: 'code' })
}

/** Next / previous chat in the sidebar's order. */
export function cycleChat(step: 1 | -1): void {
  const { chats, activeChatId } = st()
  if (!chats.length) return
  const i = chats.findIndex((c) => c.id === activeChatId)
  selectChat(chats[(i + step + chats.length) % chats.length].id)
}
