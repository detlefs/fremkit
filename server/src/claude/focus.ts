import { execFile } from 'node:child_process'
import type { SessionClient } from './tracker.js'

/**
 * Bringing the window of a Claude session to the front.
 *
 * The card knows a session is waiting for an answer and, until now, that was the end of what it
 * could do: the person read "waiting for you" and then went looking through their windows for
 * which one. The hook already runs inside the session, so the pane it lives in is known; this is
 * the other half, turning that back into a window in front of you.
 *
 * Everything here runs through `execFile` with a fixed argument list — no shell, ever — and every
 * value taken from a session is matched against a pattern first. Not because a shell could eat
 * it (there is none) but because these end up as command-line arguments, and an argument that
 * starts with a dash is a flag. The AppleScripts are constants and take their one variable as
 * `on run argv`, so nothing is ever interpolated into a script.
 */

export type Runner = (cmd: string, args: string[]) => Promise<void>

const run: Runner = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: 5000 }, (err) => (err ? reject(err) : resolve())))

/** `ps -o ppid=,comm= -p <pid>`, as a string; injected by the tests. */
export type Reader = (cmd: string, args: string[]) => Promise<string>
const read: Reader = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: 5000 }, (err, out) => (err ? reject(err) : resolve(String(out)))))

/** The tty a process is attached to, as `ps` prints it (`ttys000`), or undefined when it has none. */
export async function ttyOfProcess(pid: number, reader: Reader = read): Promise<string | undefined> {
  try {
    const tty = (await reader('/bin/ps', ['-o', 'tty=', '-p', String(pid)])).trim()
    return TTY_RE.test(tty) ? tty : undefined
  } catch { return undefined }
}

/**
 * What a process's own environment says about where it lives — the same variables the hook
 * reads from inside the session, read from outside with `ps eww`. That is what makes a session
 * a scan found, or one whose hook reported nothing, as reachable as a reported one: the Orca
 * pane handle, the terminal program, the tty. Only the named variables are kept; the rest of
 * the environment is never looked at, and nothing here is logged.
 */
export async function clientOfProcess(pid: number, reader: Reader = read): Promise<SessionClient | undefined> {
  let out: string
  try { out = await reader('/bin/ps', ['eww', '-o', 'command=', '-p', String(pid)]) } catch { return undefined }
  const pick = (name: string): string | undefined => {
    const m = new RegExp(`(?:^|\\s)${name}=([^\\s]{1,200})`).exec(out)
    return m?.[1]
  }
  const bundleId = pick('__CFBundleIdentifier')
  const program = pick('TERM_PROGRAM')
  const terminal = pick('ORCA_TERMINAL_HANDLE')
  const workspace = pick('CMUX_WORKSPACE_ID')
  const surface = pick('CMUX_SURFACE_ID')
  const tty = await ttyOfProcess(pid, reader)
  if (!bundleId && !program && !terminal && !workspace) return undefined
  return {
    ...(bundleId && BUNDLE_RE.test(bundleId) ? { bundleId } : {}),
    ...(program ? { program } : {}),
    pid,
    ...(workspace && surface && UUID_RE.test(workspace) && UUID_RE.test(surface) ? { cmux: { workspace, surface } } : {}),
    ...(tty ? { tty } : {}),
    ...(terminal && ORCA_TERMINAL_RE.test(terminal) ? { orca: { terminal } } : {}),
  }
}

/**
 * The application a process runs under, found by walking up its parents until one of them is
 * a `.app` bundle: `claude` → `zsh` → `login` → `Orca Helper.app` → the bundle's `Info.plist`.
 *
 * This is what a session found by scanning processes has instead of a hook's report, and what
 * a hooked session falls back to when its hook ran before the report existed. Eight hops is
 * more than any terminal nests; the walk stops at pid 1 or at a parent `ps` will not name.
 */
export async function appOfProcess(pid: number, reader: Reader = read): Promise<string | null> {
  let current = pid
  for (let hop = 0; hop < 8 && current > 1; hop++) {
    let line: string
    try { line = (await reader('/bin/ps', ['-o', 'ppid=,comm=', '-p', String(current)])).trim() } catch { return null }
    const m = /^(\d+)\s+(.*)$/.exec(line)
    if (!m) return null
    const comm = m[2]
    // iTerm2 runs its shells under a server that lives outside the bundle
    // (`~/Library/Application Support/iTerm2/iTermServer-<version>`), so the walk never meets an
    // `.app`; the server's name is the tell.
    if (/\/iTermServer[^/]*$/.test(comm)) return 'com.googlecode.iterm2'
    const app = /^(.*\.app)\/Contents\//.exec(comm)?.[1]
    if (app) {
      // The outermost `.app` on the path is the one the user launched (`Orca.app`, not its helper).
      const outer = /^(.*?\.app)\//.exec(app + '/')?.[1] ?? app
      try {
        const id = (await reader('/usr/bin/defaults', ['read', `${outer}/Contents/Info.plist`, 'CFBundleIdentifier'])).trim()
        return BUNDLE_RE.test(id) ? id : null
      } catch { return null }
    }
    current = Number(m[1])
  }
  return null
}

/** Orca ships its CLI inside the bundle; `orca terminal switch` is what fronts one pane. */
const ORCA_CLI = '/Applications/Orca.app/Contents/Resources/bin/orca'
const ORCA_BUNDLE = 'com.stablyai.orca'
const VSCODE_BUNDLE = 'com.microsoft.VSCode'
const CMUX_BUNDLE = 'com.cmuxterm.app'
const CMUX_CLI = '/Applications/cmux.app/Contents/Resources/bin/cmux'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A bundle id, as `open -b` will take it. */
const BUNDLE_RE = /^[A-Za-z0-9.-]{1,120}$/
/** A tty as `ps` prints it: `ttys028`. The AppleScripts compare against `/dev/` + this. */
const TTY_RE = /^tty[A-Za-z0-9.]{1,12}$/
/** A runtime-issued Orca terminal handle: `term_2e8d4c0c-…`. */
const ORCA_TERMINAL_RE = /^term_[A-Za-z0-9._-]{1,64}$/
/** A path `open` is given as the folder to reuse a window on. Absolute, and not a flag. */
const PATH_RE = /^\/[^\0]{0,1024}$/

/**
 * Terminal.app: pick the tab whose tty is the session's, then raise it.
 *
 * `tty` is the only property that identifies a tab from the outside — `TERM_SESSION_ID`, which
 * the environment does carry, is not exposed to AppleScript at all. Falling through to a plain
 * `activate` is deliberate: the window may have been closed, and fronting the application is
 * still more than the card could do before.
 */
const TERMINAL_SCRIPT = `on run argv
  set wanted to item 1 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        try
          if tty of t is wanted then
            set selected of t to true
            set index of w to 1
            activate
            return "tab"
          end if
        end try
      end repeat
    end repeat
    activate
  end tell
  return "app"
end run`

/** iTerm2: the same walk, one level deeper — a tab holds sessions, and the tty is on a session. */
const ITERM_SCRIPT = `on run argv
  set wanted to item 1 of argv
  tell application "iTerm"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          try
            if tty of s is wanted then
              select w
              select t
              select s
              activate
              return "tab"
            end if
          end try
        end repeat
      end repeat
    end repeat
    activate
  end tell
  return "app"
end run`

export interface FocusResult {
  ok: boolean
  /** What actually happened, so the card can say "its tab" rather than "its application". */
  how?: 'pane' | 'tab' | 'app'
  reason?: 'unknownClient' | 'failed'
}

/**
 * Fronts the window a session lives in.
 *
 * Ordered from the most precise thing the client offers to the least: the exact pane, then the
 * application. An unknown client with no bundle id has nothing to aim at and says so, rather
 * than fronting something arbitrary.
 */
export async function focusClient(
  client: SessionClient | undefined,
  cwd: string,
  runner: Runner = run,
  pid?: number,
  reader: Reader = read,
): Promise<FocusResult> {
  try {
    // Hooks written before cmux support already identify the app. Read the live process once
    // to recover its panel and reuse its client details for the no-hook fallback below.
    const livePid = pid ?? client?.pid
    let live: SessionClient | undefined
    if (livePid && Number.isSafeInteger(livePid) && livePid > 1 &&
        (!client?.bundleId || client.bundleId.toLowerCase() === CMUX_BUNDLE)) {
      live = await clientOfProcess(livePid, reader)
    }
    if (client?.bundleId?.toLowerCase() === CMUX_BUNDLE && live?.bundleId &&
        live.bundleId.toLowerCase() !== CMUX_BUNDLE) {
      client = { ...client, bundleId: live.bundleId, cmux: undefined }
    }
    // A terminal launched from cmux can inherit its bundle id and panel IDs.
    // TERM_PROGRAM identifies the actual host in that case.
    const program = (live?.program ?? client?.program)?.toLowerCase()
    const otherProgramBundle = program === 'vscode' ? VSCODE_BUNDLE
      : program === 'iterm.app' ? 'com.googlecode.iterm2'
      : program === 'apple_terminal' ? 'com.apple.Terminal' : undefined
    if (otherProgramBundle && client?.bundleId?.toLowerCase() === CMUX_BUNDLE) {
      client = { ...client, bundleId: otherProgramBundle, program, cmux: undefined }
    }
    const panel = live?.cmux ?? client?.cmux
    // A shell launched inside cmux may pass CMUX_* to an unrelated client. The bundle must
    // still identify cmux, and an explicit Orca pane takes precedence.
    if (panel && UUID_RE.test(panel.workspace) && UUID_RE.test(panel.surface) &&
        !otherProgramBundle && (live?.bundleId ?? client?.bundleId)?.toLowerCase() === CMUX_BUNDLE &&
        !live?.orca?.terminal && !client?.orca?.terminal) {
      try {
        await runner(CMUX_CLI, ['focus-panel', '--panel', panel.surface, '--workspace', panel.workspace])
        await runner('/usr/bin/open', ['-b', CMUX_BUNDLE])
        return { ok: true, how: 'pane' }
      } catch { return await focusApp(CMUX_BUNDLE, runner) }
    }
    if (!client?.bundleId && pid) {
      // No report from a hook: the process's own environment says the same things the hook
      // would have — the exact Orca pane, the terminal, the tty. Failing that, the process tree
      // still says which application owns it.
      const fromEnv = livePid === pid ? live : await clientOfProcess(pid, reader)
      if (fromEnv && (fromEnv.orca?.terminal || fromEnv.program)) {
        client = fromEnv
      } else {
        const bundleId = await appOfProcess(pid, reader)
        const tty = fromEnv?.tty ?? await ttyOfProcess(pid, reader)
        if (bundleId === 'com.googlecode.iterm2') return await focusTty(ITERM_SCRIPT, tty, bundleId, runner)
        if (bundleId === 'com.apple.Terminal') return await focusTty(TERMINAL_SCRIPT, tty, bundleId, runner)
        return await focusApp(bundleId ?? undefined, runner)
      }
    }
    if (!client) return { ok: false, reason: 'unknownClient' }
    const kind = kindOf(client)
    switch (kind) {
      case 'orca': return await focusOrca(client, runner)
      case 'terminal': return await focusTty(TERMINAL_SCRIPT, client.tty, 'com.apple.Terminal', runner)
      case 'iterm': return await focusTty(ITERM_SCRIPT, client.tty, 'com.googlecode.iterm2', runner)
      case 'vscode': return await focusVscode(cwd, runner)
      default: return await focusApp(client.bundleId, runner)
    }
  } catch {
    // A window that will not come forward is not a reason to log anything with a pane key in it.
    return { ok: false, reason: 'failed' }
  }
}

/** The same table as the tracker's view, kept here as the answer to "how do I raise this one". */
function kindOf(client: SessionClient): string {
  const b = client.bundleId?.toLowerCase()
  const p = client.program?.toLowerCase()
  if (b === ORCA_BUNDLE.toLowerCase() || p === 'orca') return 'orca'
  if (b === 'com.apple.terminal' || p === 'apple_terminal') return 'terminal'
  if (b === 'com.googlecode.iterm2' || p === 'iterm.app') return 'iterm'
  if (b === 'com.microsoft.vscode' || b === 'com.visualstudio.code.oss' || p === 'vscode') return 'vscode'
  // Only Orca sets the handle. A session Claude Code continued in the background runs under its
  // daemon, which drops TERM_PROGRAM and the bundle id but keeps this: the pane is still the one.
  if (!b && !p && client.orca?.terminal && ORCA_TERMINAL_RE.test(client.orca.terminal)) return 'orca'
  return 'other'
}

/**
 * Orca: `orca terminal switch --terminal <handle>` raises the exact pane.
 *
 * Found by reading the CLI its bundle ships (`orca --help`): `terminal switch` is documented as
 * "Switch to a terminal tab in the UI" and takes the runtime handle the session's environment
 * exports as `ORCA_TERMINAL_HANDLE`. The other routes — the `orca://` URL scheme, and the agent
 * hook endpoint the hooks post to — were considered and left alone: the scheme is undocumented,
 * and the endpoint is an inbound receiver guarded by a token this code has no business holding.
 */
async function focusOrca(client: SessionClient, runner: Runner): Promise<FocusResult> {
  const handle = client.orca?.terminal
  if (handle && ORCA_TERMINAL_RE.test(handle)) {
    try {
      // The switch selects the pane inside Orca; it does not bring Orca forward when another
      // application has the focus, which is exactly the moment somebody touches the Edge.
      await runner(ORCA_CLI, ['terminal', 'switch', '--terminal', handle])
      await runner('/usr/bin/open', ['-b', ORCA_BUNDLE])
      return { ok: true, how: 'pane' }
    } catch { /* the CLI is missing, or the pane is gone: front the app instead */ }
  }
  return await focusApp(ORCA_BUNDLE, runner)
}

/** Terminal.app and iTerm2: an AppleScript that walks the tabs, with the tty as its only argument. */
async function focusTty(script: string, tty: string | undefined, bundleId: string, runner: Runner): Promise<FocusResult> {
  if (tty && TTY_RE.test(tty)) {
    try {
      await runner('/usr/bin/osascript', ['-e', script, `/dev/${tty}`])
      return { ok: true, how: 'tab' }
    } catch { /* automation refused, or the window is gone */ }
  }
  return await focusApp(bundleId, runner)
}

/** VS Code: `open -b … <folder>` reuses the window already on that folder rather than opening one. */
async function focusVscode(cwd: string, runner: Runner): Promise<FocusResult> {
  if (PATH_RE.test(cwd)) {
    try {
      await runner('/usr/bin/open', ['-b', VSCODE_BUNDLE, cwd])
      return { ok: true, how: 'app' }
    } catch { /* not installed under that id */ }
  }
  return await focusApp(VSCODE_BUNDLE, runner)
}

/** The last resort everywhere: front the application, if we know which one it is. */
async function focusApp(bundleId: string | undefined, runner: Runner): Promise<FocusResult> {
  if (!bundleId || !BUNDLE_RE.test(bundleId)) return { ok: false, reason: 'unknownClient' }
  await runner('/usr/bin/open', ['-b', bundleId])
  return { ok: true, how: 'app' }
}
