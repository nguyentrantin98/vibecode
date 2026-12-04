/**
 * vibe-chats: the tools Claude in one chat uses to start, prompt, wait on, read and answer the other
 * chats (src-zig/src/chats.zig relays the calls here and carries the answers back).
 */
import './api'
import type { ChatItem } from '../../shared/types'
import { AGENTS, agentDef, type AgentId } from '../../shared/agents'
import { useStore, basename, type Chat } from './store'
import { closeChat, installedAgents, newChat } from './actions'
import { readScreen, sendPrompt, writeToTerm } from './terminals'

const st = useStore.getState
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const chatById = (id: string): Chat | undefined => st().chats.find((c) => c.id === id)

/** chat → the chat whose agent started it through these tools */
const startedBy = new Map<string, string>()

const statusOf = (c: Chat): string => (c.status !== 'exited' && c.asking ? 'needs-you' : c.status)

/** A chat named by its id or its title (exact, else the only title that contains it). */
function find(ref: unknown): Chat {
  const q = typeof ref === 'string' ? ref.trim() : ''
  if (!q) throw new Error('Name the chat: its id or its title (chat_list shows them).')
  const chats = st().chats
  const byId = chats.find((c) => c.id === q)
  if (byId) return byId
  const lower = q.toLowerCase()
  const exact = chats.filter((c) => c.title.toLowerCase() === lower)
  const hits = exact.length ? exact : chats.filter((c) => c.title.toLowerCase().includes(lower))
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) throw new Error(`Several chats match "${q}": ${hits.map((c) => `${c.id} (${c.title})`).join(', ')}. Use the id.`)
  throw new Error(`No open chat "${q}". chat_list shows the open chats.`)
}

/** Seconds to wait: what was asked, 300 by default, at most 600. */
const timeoutOf = (v: unknown): number => Math.min(600, Math.max(1, typeof v === 'number' && v > 0 ? v : 300))

/** The screen with its blank rows dropped, at most the last `n` lines. */
function screenText(id: string, n = 60): string {
  return readScreen(id)
    .split('\n')
    .filter((l) => l.trim())
    .slice(-n)
    .join('\n')
}

/**
 * Until the chat is ready for a message: its screen has stopped changing for a moment, and (Claude
 * Code) its input box is up past the startup questions.
 */
async function whenReady(id: string, timeoutMs = 60_000): Promise<void> {
  const end = Date.now() + timeoutMs
  let last = ''
  let sameSince = Date.now()
  while (Date.now() < end) {
    await sleep(300)
    const c = chatById(id)
    if (!c) throw new Error('The chat closed before it was ready.')
    if (c.status === 'exited') throw new Error(`The chat ended while starting:\n${screenText(id, 20)}`)
    const screen = readScreen(id)
    if (screen !== last) {
      last = screen
      sameSince = Date.now()
      continue
    }
    if (c.status === 'starting' || !screen.trim() || Date.now() - sameSince < 1200) continue
    if (agentDef(c.agent).id === 'claude' && (/Enter to confirm/i.test(screen) || !/for shortcuts|shift\+tab|bypass permissions|─{10,}/i.test(screen))) continue
    return
  }
  throw new Error(`The chat was not ready for a message after ${timeoutMs / 1000}s:\n${screenText(id, 20)}`)
}

/**
 * Until the chat stops working: idle for a moment, stopped on a question, or ended. After a message
 * (`sent`), it first gets a moment to start working on it.
 */
async function waitDone(id: string, timeoutS: number, sent = false): Promise<string> {
  const end = Date.now() + timeoutS * 1000
  if (sent) {
    const started = Date.now() + 15_000
    while (Date.now() < Math.min(end, started)) {
      const c = chatById(id)
      if (!c || c.status === 'working' || c.asking || c.status === 'exited') break
      await sleep(250)
    }
  }
  let idleSince = 0
  while (Date.now() < end) {
    const c = chatById(id)
    if (!c) return 'closed'
    if (c.status === 'exited') return 'exited'
    if (c.asking) return 'needs-you'
    if (c.status === 'idle') {
      idleSince ||= Date.now()
      if (Date.now() - idleSince >= 1500) return 'idle'
    } else idleSince = 0
    await sleep(300)
  }
  return 'timeout'
}

/** One transcript item as a line or two of text. */
function itemText(it: ChatItem): string {
  if (it.kind === 'user') return `[user] ${it.text}`
  if (it.kind === 'text') return it.text
  if (it.kind === 'tool') return `[${it.name}${it.error ? ', failed' : ''}] ${it.label}`
  return '— turn ended —'
}

/** The end of a Claude Code chat's conversation; null when it has none (yet) or is another agent. */
async function transcript(c: Chat, items: number): Promise<string | null> {
  if (agentDef(c.agent).id !== 'claude' || !c.sessionId) return null
  const log = await window.api.sessions.log(c.sessionId).catch(() => null)
  if (!log?.items.length) return null
  return log.items.slice(-items).map(itemText).join('\n\n')
}

/** What the agent said in its last turn (Claude Code), else its screen. */
async function lastAnswer(c: Chat): Promise<string> {
  if (agentDef(c.agent).id === 'claude' && c.sessionId) {
    const log = await window.api.sessions.log(c.sessionId).catch(() => null)
    if (log?.items.length) {
      const from = log.items.map((x) => x.kind).lastIndexOf('user')
      const said = log.items
        .slice(from + 1)
        .filter((x) => x.kind === 'text')
        .map(itemText)
      if (said.length) return said.join('\n\n')
    }
  }
  return `Its screen:\n${screenText(c.id)}`
}

async function report(id: string, state: string): Promise<string> {
  const c = chatById(id)
  if (!c) return `${id}: closed.`
  const head = `${c.title} [${c.id}] — ${state === 'timeout' ? 'still working (the wait timed out; call chat_wait again to keep waiting)' : state}`
  if (state === 'timeout') return head
  if (state === 'needs-you') return `${head}\n\nIt stopped on a question (answer with chat_keys, e.g. "1"):\n${screenText(id, 30)}`
  if (state === 'exited') return `${head}\n\n${screenText(id, 30)}`
  return `${head}\n\n${await lastAnswer(c)}`
}

const KEYS: Record<string, string> = {
  esc: '\x1b',
  escape: '\x1b',
  enter: '\r',
  return: '\r',
  tab: '\t',
  'shift+tab': '\x1b[Z',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  'ctrl+c': '\x03',
  backspace: '\x7f',
  space: ' '
}

async function run(caller: string, tool: string, args: Record<string, unknown>): Promise<string> {
  switch (tool) {
    case 'chat_list': {
      const chats = st().chats
      if (!chats.length) return 'No chats are open.'
      return chats
        .map((c) => {
          const marks = [c.id === caller && 'you', startedBy.get(c.id) === caller && 'started by you'].filter(Boolean)
          return `${c.id} · "${c.title}" · ${agentDef(c.agent).label} · ${statusOf(c)} · ${c.cwd}${marks.length ? ` (${marks.join(', ')})` : ''}`
        })
        .join('\n')
    }

    case 'chat_start': {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!prompt) throw new Error('`prompt` is needed: the task for the new chat.')
      const agent = (typeof args.agent === 'string' && args.agent ? args.agent : 'claude') as AgentId
      if (!AGENTS.some((a) => a.id === agent)) throw new Error(`Unknown agent "${agent}". One of: ${AGENTS.map((a) => a.id).join(', ')}.`)
      if (!installedAgents().includes(agent)) throw new Error(`${agentDef(agent).label} is not installed on this machine (${agentDef(agent).install}). Installed: ${installedAgents().join(', ')}.`)
      let cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : (chatById(caller)?.cwd ?? st().root)
      if (!cwd) throw new Error('No project folder: pass `cwd`.')
      const branch = typeof args.worktree === 'string' ? args.worktree.trim() : ''
      if (branch) cwd = await window.api.git.worktreeAdd(cwd, branch)
      const given = typeof args.title === 'string' ? args.title.trim() : ''
      // (a title also keeps it from reusing a blank chat the user opened)
      const title = given || `${basename(cwd)} : ${agentDef(agent).label} ${st().chats.filter((c) => (c.agent ?? 'claude') === agent).length + 1}`
      const id = newChat({ cwd, agent, title, pinnedTitle: !!given, background: true })
      if (!id) throw new Error('The chat could not be opened.')
      startedBy.set(id, caller)
      await whenReady(id)
      sendPrompt(id, prompt, [])
      const where = branch ? ` in a new worktree on branch ${branch}: ${cwd}` : ` in ${cwd}`
      if (args.wait !== true) return `Started ${id} ("${title}", ${agentDef(agent).label})${where}, and sent it the task. chat_wait waits for its answer.`
      return `Started ${id}${where}.\n\n${await report(id, await waitDone(id, timeoutOf(args.timeout), true))}`
    }

    case 'chat_send': {
      const c = find(args.chat)
      const text = typeof args.text === 'string' ? args.text.trim() : ''
      if (!text) throw new Error('`text` is needed.')
      if (c.id === caller) throw new Error('That is this chat itself.')
      if (c.status === 'exited') throw new Error(`${c.title} has ended. The user can restart it (typing in it brings it back).`)
      if (c.asking) throw new Error(`${c.title} is waiting on a numbered question; answer it with chat_keys first:\n${screenText(c.id, 30)}`)
      if (c.status === 'starting') await whenReady(c.id)
      sendPrompt(c.id, text, [])
      if (args.wait !== true) return `Sent to ${c.title} [${c.id}].`
      return report(c.id, await waitDone(c.id, timeoutOf(args.timeout), true))
    }

    case 'chat_wait': {
      const c = find(args.chat)
      if (c.id === caller) throw new Error('That is this chat itself.')
      return report(c.id, await waitDone(c.id, timeoutOf(args.timeout)))
    }

    case 'chat_read': {
      const c = find(args.chat)
      const items = typeof args.items === 'number' && args.items > 0 ? Math.min(200, Math.round(args.items)) : 20
      const head = `${c.title} [${c.id}] — ${statusOf(c)}`
      if (args.source !== 'screen') {
        const text = await transcript(c, items)
        if (text) return `${head}\n\n${text}`
      }
      return `${head}\n\n${screenText(c.id, 200) || '(the screen is empty)'}`
    }

    case 'chat_keys': {
      const c = find(args.chat)
      if (c.id === caller) throw new Error('That is this chat itself.')
      const keys = typeof args.keys === 'string' ? args.keys.trim() : ''
      if (!keys) throw new Error('`keys` is needed, e.g. "1" or "esc".')
      for (const k of keys.split(/\s+/)) {
        writeToTerm(c.id, KEYS[k.toLowerCase()] ?? k)
        await sleep(120)
      }
      await sleep(600)
      return `Pressed ${keys} in ${c.title}. Now ${statusOf(chatById(c.id) ?? c)}:\n${screenText(c.id, 20)}`
    }

    case 'chat_close': {
      const c = find(args.chat)
      if (startedBy.get(c.id) !== caller) throw new Error(`${c.title} was not started by you: only the user closes it.`)
      closeChat(c.id)
      startedBy.delete(c.id)
      return `Closed ${c.title}.`
    }
  }
  throw new Error(`unknown tool ${tool}`)
}

window.api.chats.onRequest((req) => {
  run(req.chat, req.tool, req.args ?? {}).then(
    (text) => window.api.chats.reply(req.id, true, text),
    (e: unknown) => window.api.chats.reply(req.id, false, e instanceof Error ? e.message : String(e))
  )
})
