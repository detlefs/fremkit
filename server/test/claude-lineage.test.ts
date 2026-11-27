import { describe, it, expect, beforeEach } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLineage, findContinuation } from '../src/claude/lineage.js'

/**
 * Which session a new one continues, read from what Claude Code writes in both transcripts when it
 * moves a session to the background: the new one starts with a `derived-from` record naming the
 * old one `via: resume`, and the old one ends with `continued-in` naming the new one.
 */

const OLD = 'd2cbb04b-8d44-4d20-a7c4-83ed941f1ff0'
const NEW = 'e598ca02-8cec-43d6-a25f-0d7cf5d976e5'
const line = (o: unknown) => JSON.stringify(o) + '\n'
const derived = (id: string, via = 'resume') => line({ type: 'derived-from', v: 1, sessionId: NEW, sessions: [{ type: 'claude_code_session', id, via }] })
const continuedIn = (id: string) => line({ type: 'continued-in', timestamp: '2026-11-26T17:16:39.822Z', sessionId: OLD, continuedInSessionId: id })
const preamble = line({ type: 'custom-title', sessionId: NEW }) + line({ type: 'mode', sessionId: NEW })
const conversation = line({ type: 'user', sessionId: NEW, message: { role: 'user', content: 'hello' } })

let projects: string
let folder: string
beforeEach(async () => {
  projects = join(await mkdtemp(join(tmpdir(), 'claude-lineage-')), 'projects')
  folder = join(projects, '-Users-alice-p')
  await mkdir(folder, { recursive: true })
})
const write = (id: string, text: string) => writeFile(join(folder, `${id}.jsonl`), text)
const path = (id: string) => join(folder, `${id}.jsonl`)

describe('findContinuation', () => {
  it('names the session the new one continues, once both transcripts say so', async () => {
    await write(OLD, line({ type: 'user', sessionId: OLD }).repeat(3000) + continuedIn(NEW))
    await write(NEW, preamble + derived(OLD) + conversation)
    expect(await findContinuation(path(NEW), NEW)).toEqual({ from: OLD })
  })

  it('waits while the old transcript does not say it went on in this one', async () => {
    // Resumed elsewhere while it carries on in its own pane, or not written yet.
    await write(OLD, line({ type: 'user', sessionId: OLD }))
    await write(NEW, preamble + derived(OLD) + conversation)
    expect(await findContinuation(path(NEW), NEW)).toBe('later')
    await write(OLD, continuedIn('11111111-2222-3333-4444-555555555555'))
    expect(await findContinuation(path(NEW), NEW)).toBe('later')
  })

  it('is nothing for a fork, or for a session that started its conversation without one', async () => {
    await write(OLD, continuedIn(NEW))
    await write(NEW, preamble + derived(OLD, 'fork') + conversation)
    expect(await findContinuation(path(NEW), NEW)).toBe('none')
    await write(NEW, preamble + conversation)
    expect(await findContinuation(path(NEW), NEW)).toBe('none')
  })

  it('waits while the transcript is missing or holds only its first records', async () => {
    expect(await findContinuation(path(NEW), NEW)).toBe('later')
    await write(NEW, preamble)
    expect(await findContinuation(path(NEW), NEW)).toBe('later')
  })

  it('reads only a transcript named after the session, under a projects folder', async () => {
    await write(OLD, continuedIn(NEW))
    await write(NEW, preamble + derived(OLD) + conversation)
    // Another session's transcript, a relative path, a climb, a session id that is not one.
    expect(await findContinuation(path(NEW), OLD)).toBe('none')
    expect(await findContinuation(`projects/-Users-alice-p/${NEW}.jsonl`, NEW)).toBe('none')
    expect(await findContinuation(`${folder}/../-Users-alice-p/${NEW}.jsonl`, NEW)).toBe('none')
    expect(await findContinuation(join(folder, 'x.jsonl'), 'x')).toBe('none')
    // And never a predecessor whose id is not one: it becomes a file name.
    await write(NEW, preamble + derived('../../etc/passwd') + conversation)
    expect(await findContinuation(path(NEW), NEW)).toBe('none')
  })
})

describe('createLineage', () => {
  const event = (extra: Record<string, unknown> = {}) => ({ hook_event_name: 'UserPromptSubmit', session_id: NEW, transcript_path: path(NEW), ...extra })

  it('tells the tracker once, and reads nothing more for that session', async () => {
    const calls: [string, string][] = []
    let reads = 0
    const lineage = createLineage({ continued: (from, to) => { calls.push([from, to]); return true } },
      async () => { reads++; return { from: OLD } })
    await lineage.check(event())
    await lineage.check(event())
    expect(calls).toEqual([[OLD, NEW]])
    expect(reads).toBe(1)
  })

  it('gives up on a session after a few tries', async () => {
    let reads = 0
    const lineage = createLineage({ continued: () => true }, async () => { reads++; return 'later' })
    for (let i = 0; i < 20; i++) await lineage.check(event())
    expect(reads).toBe(5)
  })

  it('reads nothing for an event with no transcript, or for a session that ends', async () => {
    let reads = 0
    const lineage = createLineage({ continued: () => true }, async () => { reads++; return 'none' })
    await lineage.check(event({ transcript_path: undefined }))
    await lineage.check(event({ hook_event_name: 'SessionEnd' }))
    await lineage.check({ hook_event_name: 'Stop', transcript_path: path(NEW) })
    expect(reads).toBe(0)
  })
})
