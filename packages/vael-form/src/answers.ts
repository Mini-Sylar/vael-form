// What `rules` and `validate` share: a module of its own, so a form with neither doesn't load it.
import { joinPath } from './path'

/** A rule's error: its text, or a schema's issue kept whole so the app's catalog can name it. */
export type Message = string | { message: string; source: object; vendor: string }

/** The messages a rule's result stands for: `true`, `false` and nothing are a pass. */
export function messagesOf(result: unknown): Message[] {
  const list =
    typeof result === 'string' ? [result] : Array.isArray(result) ? (result as unknown[]) : []
  return list.filter(
    (message): message is Message =>
      (typeof message === 'string' && message !== '') ||
      (typeof message === 'object' && message !== null && 'source' in message),
  )
}

/** `members.*.email` against the values: every path it stands for now. */
export function expand(values: unknown, segments: readonly string[]): string[] {
  let paths = ['']
  let nodes: unknown[] = [values]
  for (const segment of segments) {
    const nextPaths: string[] = []
    const nextNodes: unknown[] = []
    paths.forEach((path, i) => {
      const node = nodes[i]
      if (segment === '*') {
        if (Array.isArray(node))
          node.forEach((child, index) => {
            nextPaths.push(joinPath(path, String(index)))
            nextNodes.push(child)
          })
      } else {
        nextPaths.push(joinPath(path, segment))
        nextNodes.push(
          node !== null && typeof node === 'object'
            ? (node as Record<string, unknown>)[segment]
            : undefined,
        )
      }
    })
    paths = nextPaths
    nodes = nextNodes
  }
  return paths
}
