import { open } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { configDirOf } from './configDirs.js'
import type { ClaudeTracker, HookEvent } from './tracker.js'

/**
 * Which session a new one carries on, when Claude Code moved a session to the background.
 *
 * A daemon then runs the conversation under a new session id and a new process, and the old
 * session hears nothing more — no SessionEnd — while its `claude` stays open in the pane to show
 * the new one. Nothing in the hooks links the two. The transcripts do, and both sides of it:
 * the new one starts with `{"type":"derived-from","sessions":[{"id":<old>,"via":"resume"}]}`
 * and the old one ends with `{"type":"continued-in","continuedInSessionId":<new>}`. Both have to
 * say so: a `resume` alone is also what opening a session in a second terminal looks like, and the
 * first one may well be carrying on in its own pane.
 *
 * Only a transcript named after the session that sent the event is read, under a `projects`
 * folder, and only its first and last bytes; the predecessor's id is checked before it becomes a
 * file name. Nothing read here leaves the server but the two session ids handed to the tracker.
 */

const SESSION_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** The new transcript's `derived-from` is among its first records. */
const HEAD_BYTES = 64 * 1024
/** The old transcript's `continued-in` is its last record, give or take what was appended since. */
const TAIL_BYTES = 64 * 1024
/** Events of one session that may read its transcript before it is taken as no continuation. */
const MAX_TRIES = 5
/** Sessions remembered as settled, so a long-lived one is read once per server run. */
const MAX_SETTLED = 512

/** `{ from }` when both transcripts agree, `none` when this session continues nothing, `later` when it cannot tell yet. */
export type Continuation = { from: string } | 'none' | 'later'

/** The complete records in a slice of a JSONL file; a line the slice cut is skipped. */
function records(text: string, cutFirst: boolean, cutLast: boolean): Record<string, unknown>[] {
  const lines = text.split('\n')
  if (cutFirst) lines.shift()
  if (cutLast) lines.pop()
  const out: Record<string, unknown>[] = []
  for (const l of lines) {
    if (!l) continue
    try { const o = JSON.parse(l); if (o && typeof o === 'object') out.push(o) } catch { /* a line being written */ }
  }
  return out
}

async function slice(path: string, end: 'head' | 'tail', bytes: number): Promise<Record<string, unknown>[] | null> {
  let fh
  try { fh = await open(path, 'r') } catch { return null }
  try {
    const { size } = await fh.stat()
    const length = Math.min(bytes, size)
    const position = end === 'head' ? 0 : size - length
    const buf = Buffer.alloc(length)
    const { bytesRead } = await fh.read(buf, 0, length, position)
    const text = buf.subarray(0, bytesRead).toString('utf8')
    // The head's last line is whole only when it ends the slice with a newline; the tail's first
    // only when the slice starts the file.
    return records(text, end === 'tail' && position > 0, end === 'head' && !text.endsWith('\n'))
  } catch { return null } finally { await fh.close().catch(() => { /* already closed */ }) }
}

export async function findContinuation(transcriptPath: unknown, sessionId: string): Promise<Continuation> {
  if (!SESSION_RE.test(sessionId) || typeof transcriptPath !== 'string') return 'none'
  if (!configDirOf(transcriptPath) || basename(transcriptPath) !== `${sessionId}.jsonl`) return 'none'
  const head = await slice(transcriptPath, 'head', HEAD_BYTES)
  if (!head) return 'later'
  let from: string | undefined
  let talking = false
  for (const r of head) {
    if (r.type === 'derived-from') {
      const sessions = Array.isArray(r.sessions) ? r.sessions as Record<string, unknown>[] : []
      const resumed = sessions.find((x) => x?.type === 'claude_code_session' && x.via === 'resume' &&
        typeof x.id === 'string' && SESSION_RE.test(x.id) && x.id !== sessionId)
      if (!resumed) return 'none'
      from = resumed.id as string
      break
    }
    if (r.type === 'user' || r.type === 'assistant') talking = true
  }
  // A conversation under way with no `derived-from` before it started anew.
  if (!from) return talking ? 'none' : 'later'
  const tail = await slice(join(dirname(transcriptPath), `${from}.jsonl`), 'tail', TAIL_BYTES)
  if (!tail) return 'none'
  return tail.some((r) => r.type === 'continued-in' && r.continuedInSessionId === sessionId) ? { from } : 'later'
}

export interface Lineage {
  /** Looks at the session an event comes from, until it is settled; tells the tracker when it continues another. */
  check(event: HookEvent): Promise<void>
}

/**
 * The hook route's side of it: each session is looked at on its own events, a few times at most
 * (its first hooks may come before Claude Code wrote both records), then never again.
 */
export function createLineage(
  tracker: Pick<ClaudeTracker, 'continued'>,
  find: (transcriptPath: unknown, sessionId: string) => Promise<Continuation> = findContinuation,
): Lineage {
  const tries = new Map<string, number>()
  const settled = new Set<string>()
  const settle = (id: string): void => {
    tries.delete(id)
    settled.add(id)
    if (settled.size > MAX_SETTLED) settled.delete(settled.values().next().value!)
  }
  return {
    async check(event) {
      const id = event.session_id
      if (!id || typeof event.transcript_path !== 'string' || event.hook_event_name === 'SessionEnd' || settled.has(id)) return
      const n = (tries.get(id) ?? 0) + 1
      const found = await find(event.transcript_path, id)
      if (found === 'later' && n < MAX_TRIES) {
        tries.set(id, n)
        if (tries.size > MAX_SETTLED) tries.delete(tries.keys().next().value!)
        return
      }
      settle(id)
      if (typeof found === 'object') tracker.continued(found.from, id)
    },
  }
}
