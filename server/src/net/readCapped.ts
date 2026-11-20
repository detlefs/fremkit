/** Why `readCapped` gave up: the body grew past its cap, or the stream failed while it was read. */
export type ReadCappedFailure = 'tooLarge' | 'unreachable'

/** The error `readCapped` throws unless its caller names its own. */
export class ReadCappedError extends Error {
  constructor(public code: ReadCappedFailure) {
    super(`read failed: ${code}`)
    this.name = 'ReadCappedError'
  }
}

/**
 * Reads a body, refusing it past `max` bytes without reading the rest. `fail` builds the error
 * thrown for each reason, so a caller keeps its own error type.
 */
export async function readCapped(
  res: Response,
  max: number,
  fail: (code: ReadCappedFailure) => Error = (code) => new ReadCappedError(code),
): Promise<Buffer> {
  const reader = res.body?.getReader()
  if (!reader) return Buffer.alloc(0)
  const chunks: Buffer[] = []
  let total = 0
  for (;;) {
    let step: ReadableStreamReadResult<Uint8Array>
    try { step = await reader.read() } catch { throw fail('unreachable') }
    if (step.done) break
    total += step.value.byteLength
    if (total > max) {
      void reader.cancel().catch(() => {})
      throw fail('tooLarge')
    }
    chunks.push(Buffer.from(step.value))
  }
  return Buffer.concat(chunks)
}
