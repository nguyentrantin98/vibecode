import { create } from 'zustand'
import type { AgentId } from '../../shared/agents'
import type { AgentInfo, AppSettings, ClaudeInfo, CodexAccount, GitState, Lang, ProjectGroup, WindowState } from '../../shared/types'

export type ChatStatus = 'starting' | 'working' | 'idle' | 'exited'

export interface Chat {
  id: string
  title: string
  /** true once the user renamed it — stop following the terminal title */
  pinnedTitle: boolean
  cwd: string
  status: ChatStatus
  /** finished work while you were looking elsewhere */
  attention: boolean
  /** waiting on your answer: a numbered choice is up (permission prompt, plan approval…) */
  asking: boolean
  /** the last turn ended on a failed request to Claude (`API Error: Connection error.`…): the column offers to reconnect */
  error?: string
  createdAt: number
  /** coding agent this chat runs — undefined = Claude Code */
  agent?: AgentId
  claudeArgs?: string[]
  /** Claude Code session id — links this chat to its entry in ~/.claude/projects */
  sessionId?: string
  model?: string
  effort?: string
  permissionMode?: string
  /** Claude may see and drive the other apps on the desktop (vibe-desktop); new chats keep the last choice */
  desktop?: boolean
  /** the machine the agent runs on, over SSH (`user@server`): `cwd` is a folder there */
  host?: string
  /** Codex chats: the added Codex account it runs on (its id); undefined = Codex's own login */
  codexAccount?: string
  /** a shell split under the agent in the chat's column: its terminal id */
  split?: string
  /** the column fills the whole chat area (the others are hidden) */
  zoomed?: boolean
}

export interface ShellTab {
  id: string
  title: string
  cwd: string
  exited: boolean
}

export type EditorTab =
  | { id: string; kind: 'file'; path: string; title: string; dirty: boolean }
  /** commit set: that commit vs its parent; otherwise working tree vs HEAD */
  | { id: string; kind: 'diff'; path: string; rel: string; title: string; commit?: { hash: string; short: string; subject: string } }

export type SidebarView = 'chats' | 'explorer' | 'changes'

interface State {
  root: string | null
  recent: string[]
  claude: ClaudeInfo | null
  /** which coding agents (Claude, Codex, Grok…) are installed */
  agents: AgentInfo[]
  /** Codex's own login first, then the Codex accounts added in the app */
  codexAccounts: CodexAccount[]
  /** repairing a Codex an update left half installed: waiting for its chats to finish, running, done or failed */
  codexRepair: { state: 'waiting' | 'running' | 'done' | 'failed'; msg?: string } | null
  /** AI picked as "in use" — a plain New chat starts with it */
  preferredAgent: AgentId | null
  git: GitState
  fsTick: number
  /** every project + session Claude Code knows about (shared with the Claude app) */
  projects: ProjectGroup[]
  win: WindowState | null
  settings: AppSettings | null
  /** theme actually showing (system preference resolved) */
  themeResolved: 'light' | 'dark' | 'blue'
  /** UI language (see i18n.ts) */
  lang: Lang

  sidebarView: SidebarView
  sidebarOpen: boolean
  bottomOpen: boolean
  quickOpen: boolean
  /** what the palette starts with: '' files, '>' commands (Ctrl+Shift+P) */
  quickOpenQuery: string
  /** Source code's left column (and This PC's) folded to a strip of icons */
  sourceFolded: boolean

  chats: Chat[]
  activeChatId: string | null

  shells: ShellTab[]
  activeShellId: string | null

  tabs: EditorTab[]
  activeTabId: string | null
  diffSideBySide: boolean

  /** middle area: the code editor or the built-in browser */
  centerView: 'code' | 'web' | 'files' | 'db' | 'zalo' | 'gmail' | 'office'
  /** each chat has its own browser tabs: chat id ('_' with no chat open) → its tabs */
  browsers: Record<string, ChatBrowser>
  /** project folder (lower-cased, no trailing slash) → Claude runs it in bypass-permissions mode */
  projectBypass: Record<string, boolean>
  /** code editor theme from an installed VS Code extension ('' = the app's own) */
  editorTheme: string
  /** that theme, once Monaco has it */
  editorThemeLoaded: string
  /** VS Code extensions installed for the code editor (see editorExtensions.ts) */
  editorExts: EditorExtInfo[]

  set: (p: Partial<State>) => void
  patchChat: (id: string, p: Partial<Chat>) => void
  patchShell: (id: string, p: Partial<ShellTab>) => void
}

/** One tab of the built-in browser. */
export interface WebTab {
  id: string
  url: string
  title: string
}
export interface ChatBrowser {
  tabs: WebTab[]
  active: string
}

/** A VS Code extension of the code editor, and what of it the editor can use. */
export interface EditorExtInfo {
  id: string
  name: string
  publisher: string
  version: string
  description: string
  themes: { id: string; label: string }[]
  /** languages it adds (syntax colours, brackets, comments) */
  languages: string[]
  snippets: number
}

export const useStore = create<State>((set) => ({
  root: null,
  recent: [],
  claude: null,
  agents: [],
  preferredAgent: (() => {
    try {
      return (localStorage.getItem('vibe.newChatAgent') as AgentId | null) ?? null
    } catch {
      return null
    }
  })(),
  codexAccounts: [],
  codexRepair: null,
  git: { isRepo: false, root: null, branch: null, files: [] },
  fsTick: 0,
  projects: [],
  win: null,
  settings: null,
  themeResolved: 'dark',
  // cached so the first frame is already in the right language (settings.json is the source of truth)
  lang: (() => {
    const v = localStorage.getItem('vibe.lang')
    if (v === 'en' || v === 'vi') return v
    return navigator.language.toLowerCase().startsWith('vi') ? 'vi' : 'en'
  })(),

  sidebarView: 'chats',
  sidebarOpen: localStorage.getItem('vibe.sidebarOpen') !== '0',
  bottomOpen: false,
  quickOpen: false,
  quickOpenQuery: '',
  sourceFolded: localStorage.getItem('vibe.sourceFolded') === '1',

  chats: [],
  activeChatId: null,

  shells: [],
  activeShellId: null,

  tabs: [],
  activeTabId: null,
  diffSideBySide: true,

  centerView: 'code',
  browsers: {},
  projectBypass: {},
  editorTheme: localStorage.getItem('vibe.editorTheme') ?? '',
  editorThemeLoaded: '',
  editorExts: [],

  set: (p) => set(p),
  // a patch that changes nothing keeps the same array: the terminal title (Claude's spinner) and
  // status checks patch many times a second, and each new array re-rendered every chat list
  patchChat: (id, p) =>
    set((s) => {
      const c = s.chats.find((x) => x.id === id)
      if (!c || (Object.keys(p) as (keyof Chat)[]).every((k) => c[k] === p[k])) return s
      return { chats: s.chats.map((x) => (x.id === id ? { ...x, ...p } : x)) }
    }),
  patchShell: (id, p) =>
    set((s) => {
      const c = s.shells.find((x) => x.id === id)
      if (!c || (Object.keys(p) as (keyof ShellTab)[]).every((k) => c[k] === p[k])) return s
      return { shells: s.shells.map((x) => (x.id === id ? { ...x, ...p } : x)) }
    })
}))

// a hidden chats sidebar stays hidden after a restart
useStore.subscribe((s, prev) => {
  if (s.sidebarOpen !== prev.sidebarOpen) localStorage.setItem('vibe.sidebarOpen', s.sidebarOpen ? '1' : '0')
  if (s.editorTheme !== prev.editorTheme) localStorage.setItem('vibe.editorTheme', s.editorTheme)
})

export const uid = (): string => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4)

export const basename = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? p

export const fileUri = (p: string): string => 'file:///' + p.replace(/\\/g, '/').replace(/^\/+/, '')
