import { NOT_A_KEY } from './constants'
import type { FormCore } from './core'
import { joinPath, named } from './path'

/**
 * The shape of the form's values with a part of each field in it: a group is a nested tree, anything
 * else (a list too) is a field, whose `part` is read when it is asked for. It follows the values, so
 * `errors.email` stays current when destructured.
 */
export function createTree(core: FormCore, part: 'error' | 'attrs'): object {
  const nodes = new Map<string, object>()
  const node = (path: string): object => {
    let made = nodes.get(path)
    if (!made) {
      made = new Proxy(
        {},
        {
          get: named((key) => {
            if (NOT_A_KEY.has(key)) return undefined
            const field = core.field(joinPath(path, key))
            return core.groupAt(field.segments, field.value) ? node(field.path) : field[part]
          }),
        },
      )
      nodes.set(path, made)
    }
    return made
  }
  return node('')
}
