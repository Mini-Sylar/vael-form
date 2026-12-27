import { computed, shallowRef, triggerRef } from 'vue'
import type { ComputedRef, ShallowRef } from 'vue'
import type { FormCore } from './core'
import type { RawIssue } from './issues'
import { NOT_A_KEY } from './constants'
import { getIn, isEqual, named, snapshot, toSegments } from './path'
import { isAutofilled } from './autofill'
import { afterPointer, holdsFocus, trackPointer } from './pointer'
import type { Segments } from './path'
import type { ArrayItem, FieldAttrs, FormError } from './types'

const NO_ITEMS: readonly ArrayItem<unknown>[] = []

type Method = (...args: any[]) => any

/** Every method of a field. A list change says which old row each new row is (-1 for a new one). */
const METHODS = {
  touch: ({ core, path }) => core.touch(path),
  untouch: ({ core, path }) => core.untouch(path),
  watch: ({ core, path }, handler, options) => core.watchField(path, handler, options),
  validate: ({ core, path }, options) => core.validate(path, options),
  reset({ core, path, segments }, ...value) {
    // The defaults themselves (never changed in place): a list keeps its rows' keys.
    const to = value.length ? value : core.defaultAt(segments)
    // A row added since the defaults has none, so it keeps its value.
    if (to) core.setValue(path, to[0], false)
    core.untouch(path, true)
  },
  push: ({ core, path }, value) => core.arrayOp(path, (rows) => [...rows, -1], [value]),
  insert: ({ core, path }, index, value) =>
    core.arrayOp(path, (rows) => rows.toSpliced(Math.max(0, index), 0, -1), [value]),
  remove: ({ core, path }, index) => core.arrayOp(path, (rows) => rows.filter((i) => i !== index)),
  move: ({ core, path }, from, to) =>
    core.arrayOp(path, (rows) => {
      if (from in rows) rows.splice(Math.max(0, to), 0, ...rows.splice(from, 1))
      return rows
    }),
  swap: ({ core, path }, a, b) =>
    core.arrayOp(path, (rows) => {
      if (a in rows && b in rows) [rows[a], rows[b]] = [b, a]
      return rows
    }),
  clear: ({ core, path }) => core.arrayOp(path, () => []),
  replace: ({ core, path }, values: unknown[]) =>
    core.arrayOp(path, () => values.map(() => -1), snapshot(values), false),
} satisfies Record<string, (field: FieldImpl, ...args: any[]) => unknown>

export type FieldMethod = keyof typeof METHODS

/**
 * One field's view of the form: reads and writes the value at its path. A form has one per input, so
 * each part of it is made when it is first read.
 */
export class FieldImpl {
  readonly core: FormCore
  readonly path: string
  readonly segments: Segments

  #methods?: Record<string, Method>
  #children?: Map<string, unknown>
  #seen?: ShallowRef<unknown>
  #heard?: ShallowRef<unknown>
  #touchedRef?: ComputedRef<boolean>
  #dirtyRef?: ComputedRef<boolean>
  #validRef?: ComputedRef<boolean>
  #pendingRef?: ComputedRef<boolean>
  #shownRef?: ComputedRef<readonly RawIssue[]>
  #attrsRef?: ComputedRef<FieldAttrs>
  #itemsRef?: ComputedRef<readonly ArrayItem<unknown>[]>

  constructor(core: FormCore, path: string) {
    this.core = core
    this.path = path
    this.segments = toSegments(path)
  }

  /** Vue must not wrap a field (in a store, a reactive object): it reads its own state. */
  get __v_skip(): boolean {
    return true
  }

  /** Its value may have changed: whoever reads it hears of it only when it did. */
  static sync(field?: FieldImpl): void {
    if (field && field.#seen) field.#seen.value = getIn(field.core.latest, field.segments)
  }

  /** Its issues changed, or those of a field under it. */
  static hear(field?: FieldImpl): void {
    if (field && field.#heard) triggerRef(field.#heard)
  }

  /** Follows its own issues: another field's error is no reason to look again. */
  #follow(): void {
    void (this.#heard ??= shallowRef()).value
  }

  /** What `form.field('a').b` is: kept here, so finding it again takes no path. */
  #child(key: string): unknown {
    const children = (this.#children ??= new Map())
    let child = children.get(key)
    if (!child)
      children.set(
        key,
        (child = new Proxy(this.core.field(`${this.path}.${key}`), FieldImpl.#node)),
      )
    return child
  }

  /**
   * Behind each `item.field.a`: a Field for a value, children for a group. What a key means is
   * decided by the value at that moment (a group never answers to `value`), so a schema can have a
   * field called `value` or `id`. One for every field, as a long list has thousands.
   */
  static readonly #node: ProxyHandler<FieldImpl> = {
    get: named((key, field: FieldImpl) =>
      field.#answers(key)
        ? Reflect.get(field, key, field)
        : NOT_A_KEY.has(key)
          ? undefined
          : field.#child(key),
    ),
    set: (field, key, value) =>
      key === 'value' && field.#answers(key) && Reflect.set(field, key, value),
    has: (_, key) => typeof key === 'string' && !key.startsWith('__v_'),
  }

  #answers(key: string): boolean {
    return FIELD_KEYS.has(key) && !this.core.isGroup(this.segments)
  }

  /** A method that keeps its field when destructured, and stays the same function. */
  #method(name: FieldMethod): Method {
    return ((this.#methods ??= {})[name] ??= (METHODS[name] as Method).bind(null, this))
  }

  // One getter for all of them: written out, twelve cost every form 76 bytes.
  static {
    for (const name in METHODS)
      Object.defineProperty(this.prototype, name, {
        get(this: FieldImpl) {
          return this.#method(name as FieldMethod)
        },
      })
  }

  get id(): string {
    return this.core.idOf(this.path)
  }
  get errorId(): string {
    return `${this.id}-error`
  }

  #makeAttrs(): ComputedRef<FieldAttrs> {
    const { core, path, segments, id } = this
    const errorId = `${id}-error`
    // Leaving the element the attrs are on: an input, or a whole fieldset or component (`focusout`
    // bubbles, `blur` doesn't), so moving between its own parts is not leaving it.
    // Leaving with a mouse press waits for the release, so the click isn't lost to its error.
    // A browser's autofill sends one too; a field still holding what it filled wasn't left by the user.
    const onFocusout = (event?: FocusEvent) => {
      const from = event?.currentTarget as Element | null | undefined
      const to = event?.relatedTarget
      if (to instanceof Node && from?.contains?.(to)) return
      // The window lost focus, not the field: another tab, or the popup Safari fills a form from.
      const field = from ?? (event?.target as Element | null | undefined)
      if (event?.isTrusted && field && holdsFocus(field)) return
      if (isAutofilled(event?.target)) return
      afterPointer(core.leaving(path))
    }
    return computed(() => {
      trackPointer()
      const invalid = this.#shown().length > 0
      const attrs = {
        ...core.schemaAttrs(segments),
        id,
        name: path,
        'aria-invalid': invalid ? true : undefined,
        'aria-describedby': invalid ? errorId : undefined,
        onFocusout,
      }
      // Not an attribute: the id for the error's own element, so it isn't spread onto the input.
      return Object.defineProperty(attrs, 'errorId', { value: errorId }) as FieldAttrs
    })
  }

  #makeItems(): ComputedRef<readonly ArrayItem<unknown>[]> {
    let items: readonly ArrayItem<unknown>[] = NO_ITEMS
    let last: string[] | undefined
    return computed(() => {
      const array = this.value
      if (!Array.isArray(array)) return NO_ITEMS
      const keys = this.core.keysOf(array)
      // An edit inside a row keeps the list's keys, the same array of them.
      if (keys === last) return items
      last = keys
      // A row still where it was keeps its item, so its component doesn't render for another's.
      return (items = keys.map((key, index) =>
        items[index]?.key === key
          ? items[index]
          : { key, index, field: this.#child(`${index}`) as never },
      ))
    })
  }

  /** The errors to show for this path. The same list until they change, so no other field's error is followed. */
  #shown(): readonly RawIssue[] {
    return (this.#shownRef ??= computed(() => {
      this.#follow()
      return this.core.shownAt(this.path)
    })).value
  }

  get value(): unknown {
    const now = getIn(this.core.latest, this.segments)
    // Read to be followed; the value itself is always the form's own, never one behind.
    void (this.#seen ??= shallowRef(now)).value
    return now
  }
  set value(value: unknown) {
    this.core.setValue(this.path, value)
  }

  get error(): string | undefined {
    const first = this.#shown()[0]
    return first && this.core.resolve(first)
  }

  get errors(): string[] {
    return this.#shown().map(this.core.resolve)
  }

  get allErrors(): FormError[] {
    this.#follow()
    return this.core.rawIssuesAt(this.path).map((issue) => ({
      path: issue.path,
      message: this.core.resolve(issue),
    }))
  }

  get touched(): boolean {
    return (this.#touchedRef ??= computed(() => this.core.touchedSet.value.has(this.path))).value
  }
  get dirty(): boolean {
    return (this.#dirtyRef ??= computed(() => {
      void this.core.moves.value
      return !isEqual(this.value, this.core.defaultAt(this.segments)?.[0])
    })).value
  }
  get valid(): boolean {
    return (this.#validRef ??= computed(() => {
      this.#follow()
      return !this.core.hasIssuesUnder(this.path)
    })).value
  }
  get pending(): boolean {
    return (this.#pendingRef ??= computed(() => this.core.pendingAt(this.path))).value
  }
  get attrs(): FieldAttrs {
    return (this.#attrsRef ??= this.#makeAttrs()).value
  }
  get items(): readonly ArrayItem<unknown>[] {
    return (this.#itemsRef ??= this.#makeItems()).value
  }
}

/** What a Field answers to, `path` in the place of `constructor`: every other key is a child. */
const FIELD_KEYS: ReadonlySet<string> = /* @__PURE__ */ new Set(
  /* @__PURE__ */ Object.getOwnPropertyNames(FieldImpl.prototype).with(0, 'path'),
)
