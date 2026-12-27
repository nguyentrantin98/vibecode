import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Plus, X } from 'lucide-react'
import { AGENTS, type AgentDef, type AgentId } from '../../../shared/agents'
import type { CodexAccount } from '../../../shared/types'
import { useStore } from '../store'
import { addCodexAccount, codexAccountName, codexLoad, codexRestingUntil, defaultAgent, installAgent, loadCodexAccounts, newRemoteChat, removeCodexAccount, repairCodex, signInCodexAccount } from '../actions'
import { useT, type T } from '../i18n'

/**
 * Click on an agent that isn't installed (or whose command is another program of the same name).
 * With a folder open it installs it from a terminal below, and once it is found a chat with it
 * opens (`then: 'chat'`) or it becomes the agent in use (`'use'`). With no folder open, its install
 * command goes to the clipboard.
 */
export async function installMissing(a: AgentDef, t: T, then: 'chat' | 'use'): Promise<void> {
  const wrong = !!useStore.getState().agents.find((x) => x.id === a.id)?.wrong
  const fix = a.clash ? `npm uninstall -g ${a.clash}\n${a.install}` : a.install
  if (useStore.getState().root) {
    const cmd = wrong ? fix.replace(/\n/g, '; ') : a.install
    const yes = await window.api.ask(
      then === 'chat'
        ? t(
            `Install ${a.label}?\n\nA terminal below runs:\n${cmd}\n\nA ${a.label} chat opens as soon as it is installed (sign in there if it asks).`,
            `Cài ${a.label}?\n\nTerminal bên dưới sẽ chạy:\n${cmd}\n\nChat ${a.label} sẽ mở ngay khi cài xong (đăng nhập trong đó nếu được hỏi).`
          )
        : t(
            `Install ${a.label}?\n\nA terminal below runs:\n${cmd}\n\nIt becomes the agent in use as soon as it is installed.`,
            `Cài ${a.label}?\n\nTerminal bên dưới sẽ chạy:\n${cmd}\n\n${a.label} sẽ thành agent đang dùng ngay khi cài xong.`
          )
    )
    if (yes) installAgent(a.id, then)
    return
  }
  if (wrong) {
    navigator.clipboard.writeText(fix.replace(/\n/g, '; ')).catch(() => {})
    window.alert(
      t(
        `The "${a.cmd}" command on this PC is not ${a.label}: "${a.cmd} --version" does not answer like ${a.label}, so another program with the same name is installed and a chat would close right away.\n\nRun these in a terminal (copied to the clipboard), then reopen VIBE CODE:\n${fix}`,
        `Lệnh "${a.cmd}" trên máy này không phải ${a.label}: "${a.cmd} --version" không trả lời như ${a.label}, tức là đang cài một chương trình khác trùng tên và chat sẽ tắt ngay khi mở.\n\nHãy chạy các lệnh sau trong terminal (đã sao chép vào clipboard), rồi mở lại VIBE CODE:\n${fix}`
      )
    )
    return
  }
  navigator.clipboard.writeText(a.install).catch(() => {})
  window.alert(
    t(
      `${a.label} isn't installed.\n\nInstall it from a terminal (copied to the clipboard):\n${a.install}\n\nSign in once by running "${a.cmd}", then reopen VIBE CODE.`,
      `Chưa cài ${a.label}.\n\nHãy cài từ terminal (lệnh đã được sao chép vào clipboard):\n${a.install}\n\nĐăng nhập một lần bằng cách chạy "${a.cmd}", rồi mở lại VIBE CODE.`
    )
  )
}

/**
 * The Codex accounts in the new-chat menu: a Codex chat on one of them, sign one in again, remove an
 * added one, add another. New Codex chats otherwise go on the least busy one by themselves.
 */
function CodexAccounts(props: { accounts: CodexAccount[]; onPick: (id: string) => void; onDone: () => void }): React.JSX.Element {
  const { accounts, onPick, onDone } = props
  const t = useT()
  const load = codexLoad()
  return (
    <>
      <div className="menu-sep">{t('Codex accounts', 'Tài khoản Codex')}</div>
      {accounts.length > 1 &&
        accounts.map((acc) => {
          const n = load.get(acc.id) ?? 0
          const resting = codexRestingUntil(acc.id)
          const sub = !acc.signedIn
            ? t('not signed in · sign in', 'chưa đăng nhập · đăng nhập')
            : resting
              ? t(`usage limit · until ${new Date(resting).toLocaleTimeString()}`, `hết lượt · đến ${new Date(resting).toLocaleTimeString()}`)
              : t(`${n} chat${n === 1 ? '' : 's'}`, `${n} chat`) + (acc.plan ? ` · ${acc.plan}` : '')
          return (
            <div key={acc.id || '_'} className="menu-row">
              <button
                className={`menu-item${acc.signedIn ? '' : ' missing'}`}
                title={
                  acc.signedIn
                    ? t(`Start a Codex chat on ${codexAccountName(acc)}\n${acc.home}`, `Bắt đầu chat Codex trên ${codexAccountName(acc)}\n${acc.home}`)
                    : t('Sign this account in (codex login in a terminal below)', 'Đăng nhập tài khoản này (codex login trong terminal bên dưới)')
                }
                onClick={() => {
                  if (acc.signedIn) return onPick(acc.id)
                  onDone()
                  if (acc.id) signInCodexAccount(acc.id)
                }}
              >
                <span className="menu-item-main">{codexAccountName(acc)}</span>
                <span className="menu-item-sub">{sub}</span>
              </button>
              {acc.id && (
                <button
                  className="icon-btn tiny"
                  title={t('Remove this Codex account', 'Xoá tài khoản Codex này')}
                  onClick={() => {
                    onDone()
                    void removeCodexAccount(acc.id)
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          )
        })}
      <button
        className="menu-item"
        title={t(
          'Sign in one more ChatGPT account for Codex: new Codex chats (yours and the ones Claude starts) spread over the accounts, and one that hits its usage limit is left out',
          'Đăng nhập thêm một tài khoản ChatGPT cho Codex: các chat Codex mới (của bạn và do Claude mở) được chia đều cho các tài khoản, tài khoản nào hết lượt sẽ được bỏ qua'
        )}
        onClick={() => {
          onDone()
          void addCodexAccount()
        }}
      >
        <span className="menu-item-main">{t('Add Codex account…', 'Thêm tài khoản Codex…')}</span>
      </button>
    </>
  )
}

/**
 * "+" that starts a chat right away with the default agent (picked in the status bar).
 * Right-click opens the agent list: Claude Code, Codex, Grok, Gemini… — clicking one that isn't
 * installed installs it from a terminal (no folder open: copies its install command). With no agent installed, click opens the list too.
 * With Codex installed it also lists the Codex accounts (a chat on one of them) and adds one.
 */
export function NewChatMenu(props: {
  title: string
  className?: string
  size?: number
  disabled?: boolean
  /** `codexAccount`: a Codex chat on that account (left out: the least busy one) */
  onPick: (agent: AgentId, codexAccount?: string) => void
}): React.JSX.Element {
  const { title, className = 'icon-btn accent', size = 16, disabled, onPick } = props
  const t = useT()
  const agents = useStore((s) => s.agents)
  const claudeFound = useStore((s) => !!s.claude?.found)
  const codexAccounts = useStore((s) => s.codexAccounts)
  // (re-rendered as chats come and go: how many each account runs)
  useStore((s) => s.chats)
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<React.CSSProperties>({ visibility: 'hidden' })
  const found = (id: AgentId): boolean => (id === 'claude' ? claudeFound : !!agents.find((a) => a.id === id)?.found)
  const def = at ? defaultAgent() : undefined

  const openMenu = (): void => {
    const r = btn.current!.getBoundingClientRect()
    setPos({ visibility: 'hidden' })
    setAt({ x: r.right, y: r.bottom + 4 })
  }

  useLayoutEffect(() => {
    if (!at) return
    const r = menu.current?.getBoundingClientRect()
    if (!r) return
    setPos({
      left: Math.max(4, Math.min(at.x - r.width, window.innerWidth - r.width - 4)),
      top: at.y + r.height > window.innerHeight - 4 ? Math.max(4, at.y - r.height - 30) : at.y
    })
  }, [at])

  useEffect(() => {
    if (at) void loadCodexAccounts()
  }, [at])

  useEffect(() => {
    if (!at) return
    const close = (e: MouseEvent): void => {
      if (!menu.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setAt(null)
    }
    const esc = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setAt(null)
    }
    const blur = (): void => setAt(null)
    window.addEventListener('mousedown', close, true)
    window.addEventListener('keydown', esc, true)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('mousedown', close, true)
      window.removeEventListener('keydown', esc, true)
      window.removeEventListener('blur', blur)
    }
  }, [at])

  return (
    <>
      <button
        ref={btn}
        className={className}
        title={title}
        disabled={disabled}
        onClick={(e) => {
          e.stopPropagation()
          if (at) return setAt(null)
          const agent = defaultAgent()
          if (agent) return onPick(agent)
          openMenu()
        }}
        onContextMenu={(e) => {
          e.preventDefault()
          e.stopPropagation()
          openMenu()
        }}
      >
        <Plus size={size} />
      </button>
      {at &&
        createPortal(
          <div ref={menu} className="menu ctx-menu agent-menu" style={pos} onClick={(e) => e.stopPropagation()}>
            <div className="menu-sep">{t('New chat with', 'Chat mới với')}</div>
            {[...AGENTS.filter((a) => found(a.id)), ...AGENTS.filter((a) => !found(a.id))].map((a) => {
              const ok = found(a.id)
              // the command is there, but it is another program of the same name
              const wrong = !ok && !!agents.find((x) => x.id === a.id)?.wrong
              // an update of it stopped half way
              const broken = !ok && !!agents.find((x) => x.id === a.id)?.broken
              const fix = a.clash ? `npm uninstall -g ${a.clash}\n${a.install}` : a.install
              return (
                <button
                  key={a.id}
                  className={`menu-item${ok ? '' : ' missing'}`}
                  title={
                    ok
                      ? t(`Start a ${a.label} chat in this folder`, `Bắt đầu chat ${a.label} trong thư mục này`)
                      : broken
                        ? t(`An update of ${a.label} stopped half way: click to repair it`, `Bản cập nhật ${a.label} bị dở dang: bấm để sửa`)
                        : wrong
                          ? t(`The "${a.cmd}" command on this PC is not ${a.label} — click to fix it:\n${fix}`, `Lệnh "${a.cmd}" trên máy này không phải ${a.label} — bấm để sửa:\n${fix}`)
                          : t(`${a.label} isn't installed — click to install it:\n${a.install}`, `Chưa cài ${a.label} — bấm để cài:\n${a.install}`)
                  }
                  onClick={() => {
                    setAt(null)
                    if (ok) return onPick(a.id)
                    if (broken) return void repairCodex(true)
                    void installMissing(a, t, 'chat')
                  }}
                >
                  <span className="menu-item-main">{a.label}</span>
                  <span className="menu-item-sub">{broken ? t('broken update · repair', 'cập nhật hỏng · sửa') : wrong ? t('wrong program · fix', 'sai chương trình · sửa') : !ok ? t('not installed · install', 'chưa cài · cài đặt') :a.id === def ? t('default', 'mặc định') : a.cmd}</span>
                </button>
              )
            })}
            {found('codex') && <CodexAccounts accounts={codexAccounts} onPick={(id) => (setAt(null), onPick('codex', id))} onDone={() => setAt(null)} />}
            {def && (
              <>
                <div className="menu-sep">{t('Elsewhere', 'Nơi khác')}</div>
                <button
                  className="menu-item"
                  title={t('Run the default agent on another machine over SSH (it must be installed and signed in there)', 'Chạy agent mặc định trên máy khác qua SSH (máy đó phải cài và đăng nhập sẵn)')}
                  onClick={() => {
                    setAt(null)
                    newRemoteChat(def)
                  }}
                >
                  <span className="menu-item-main">{t('On another machine (SSH)…', 'Trên máy khác (SSH)…')}</span>
                </button>
              </>
            )}
          </div>,
          document.body
        )}
    </>
  )
}
