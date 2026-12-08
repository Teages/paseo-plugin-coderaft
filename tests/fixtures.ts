import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A fresh throwaway root for one test, removed by the returned cleanup. */
export function tempRoot(): { root: string, cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'coderaft-test-'))
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  }
}

/** A promise the test settles by hand, for windows that must stay open. */
export function deferred(): { promise: Promise<void>, resolve: () => void } {
  let resolve = (): void => {}
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}
