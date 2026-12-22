import type { StandardSchemaV1 } from '@standard-schema/spec'
import {
  computed,
  effectScope,
  getCurrentScope,
  isRef,
  nextTick,
  onScopeDispose,
  shallowRef,
  toValue,
  unref,
  watch,
} from 'vue'
import type { ComputedRef, ShallowRef } from 'vue'
import { FieldImpl, createNode } from './field'
import { humanize, interpolate, parseMessage, translate } from './i18n'
import { toFormData } from './form-data'
import { EMPTY_ISSUES, groupIssues, joinIssues } from './issues'
import type { IssueMap, RawIssue } from './issues'
import { leaveUnfocused } from './pointer'
import type { RuleEngine } from './rules'
import { DEFAULT_PREFIX } from './constants'
import type { describeIssue } from './standard'
import {
  ancestors,
  getIn,
  isEqual,
  isIndex,
  isPlainObject,
  setIn,
  snapshot,
  toSegments,
  within,
} from './path'
import type { Segments } from './path'
import { branchOf, child, isObjectShape, shapeAt, shapeOf, withGroups } from './shape'
import type { Shape } from './shape'
import type { limitsAt } from './limits'
import type {
  FieldChange,
  FieldWatchOptions,
  FormConfig,
  FormI18n,
  FormError,
  ShowErrors,
  ShowErrorsFor,
  SubmitContext,
  SubmittedContext,
  UseFormOptions,
} from './types'

interface Outcome {
  valid: boolean
  value?: unknown
  issues: readonly RawIssue[]
}

const EMPTY_SET: ReadonlySet<string> = new Set()

let counter = 0

/** Each schema's shape, for every form made with it. */
const shapes = new WeakMap<object, Shape | null>()

function issuePath(issue: StandardSchemaV1.Issue): string {
  if (!issue.path?.length) return ''
  return issue.path.map((part) => String(typeof part === 'object' ? part.key : part)).join('.')
}

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  value !== null &&
  typeof value === 'object' &&
  typeof (value as PromiseLike<unknown>).then === 'function'

const enabled = (el: HTMLElement) => el.tabIndex >= 0 && !el.matches(':disabled')

/** Focuses an invalid field; a group that can't take focus passes it to its checked radio, else its first enabled control. */
function focus(el: HTMLElement | null): void {
  if (el && !enabled(el)) {
    const inside = [...el.querySelectorAll<HTMLInputElement>('*')].filter(enabled)
    const to = inside.find((input) => input.type === 'radio' && input.checked) ?? inside[0]
    // Nothing inside (an empty list): the wrapper itself, out of the tab order once left.
    if (!to && !el.hasAttribute('tabindex')) {
      const wrapper = el
      wrapper.tabIndex = -1
      wrapper.addEventListener('blur', () => wrapper.removeAttribute('tabindex'), { once: true })
    }
    el = to ?? el
  }
  el?.focus()
}

function remapKey(key: string, prefix: string, remap: (index: number) => number | null) {
  if (!key.startsWith(prefix)) return key
  const rest = key.slice(prefix.length)
  const dot = rest.indexOf('.')
  const head = dot === -1 ? rest : rest.slice(0, dot)
  if (!isIndex(head)) return key
  const to = remap(Number(head))
  return to === null ? null : prefix + to + (dot === -1 ? '' : rest.slice(dot))
}

function add(set: ShallowRef<ReadonlySet<string>>, path: string): void {
  if (!set.value.has(path)) set.value = new Set(set.value).add(path)
}

/** The keys of `set` that pass, or `set` itself when all do. */
function keep(set: ReadonlySet<string>, ok: (key: string) => boolean): ReadonlySet<string> {
  const next = new Set([...set].filter(ok))
  return next.size === set.size ? set : next
}

function remapSet(
  set: ReadonlySet<string>,
  prefix: string,
  remap: (index: number) => number | null,
) {
  const next = new Set<string>()
  for (const key of set) {
    const moved = remapKey(key, prefix, remap)
    if (moved !== null) next.add(moved)
  }
  return next
}

type SubmitHandler = (values: any, context: SubmittedContext<StandardSchemaV1>) => unknown

interface Watcher {
  segments: Segments
  handler: (change: FieldChange<unknown>) => unknown
  debounce: number
  /** The value as the watcher last saw it. */
  last: unknown
  /** The value before a debounced burst began, boxed: it may be `undefined` or `null`. */
  before?: readonly [unknown]
  timer?: ReturnType<typeof setTimeout>
}

/** The state and the operations behind one `useForm`; `Form` and `Field` are views of it. */
export class FormCore {
  readonly id: string
  readonly values: ShallowRef<unknown>
  /** The scope the form was made in: its own watchers stop with it. */
  readonly #scope = getCurrentScope()
  readonly initial: ShallowRef<unknown>
  readonly issueMap: ShallowRef<IssueMap> = shallowRef(EMPTY_ISSUES)
  readonly serverMap: ShallowRef<IssueMap> = shallowRef(EMPTY_ISSUES)
  readonly touchedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  readonly revealedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  /** Paths held back from the last submit or step check (rows added since, fields untouched since): they earn their errors again. */
  readonly freshSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  /** Paths the user changed (or `setValue` did): what `showErrors: 'edited'` waits for. */
  readonly editedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  readonly submitCountRef = shallowRef(0)
  readonly submittingRef = shallowRef(false)
  readonly pendingRef = shallowRef(0)
  /** The errors of the checks a schema shouldn't hold, beside the schema's. */
  readonly ruleIssues: ShallowRef<IssueMap> = shallowRef(EMPTY_ISSUES)
  /** Where one of those checks is waiting or running. */
  readonly ruleBusy: ShallowRef<ReadonlySet<string>> = shallowRef(new Set())

  /** The state kept by path, which follows a row that moves and goes with one removed. */
  readonly #marks = [this.touchedSet, this.revealedSet, this.editedSet, this.freshSet]

  /** The form `useForm` returned, for the context a submit hands out. */
  owner?: unknown
  /** The values without reading the ref: for decisions that must not become a dependency. */
  latest: unknown
  #keys = new WeakMap<unknown[], string[]>()
  #keyCount = 0
  #fields = new Map<string, FieldImpl>()
  #nodes = new Map<string, unknown>()
  #active = false
  #run_ = 0
  #userEdits = 0
  #seenEdits = 0
  readonly #watchers = new Set<Watcher>()
  #stopWatching?: () => void
  readonly #hasRules: boolean
  #engine?: RuleEngine
  #describe?: typeof describeIssue
  #loadingReaders = false
  /** Turns true once the catalog readers (a chunk of their own) are loaded: errors read it, so they update. */
  readonly #readersReady = shallowRef(false)
  #loading?: Promise<RuleEngine>
  /** The values the rules last saw, and the fields left since. */
  #synced: unknown
  readonly #lateBlurs = new Set<string>()

  readonly #options: UseFormOptions<StandardSchemaV1>
  readonly #config: () => FormConfig | undefined

  #dirtyComputed?: ComputedRef<boolean>

  constructor(
    options: UseFormOptions<StandardSchemaV1>,
    config: () => FormConfig | undefined,
    id: string | undefined,
  ) {
    this.#options = options
    this.#config = config
    this.id = id ?? `vael-form-${++counter}`
    const initial = snapshot(toValue(options.defaultValues) ?? {})
    this.initial = shallowRef(initial)
    this.values = shallowRef(initial)
    this.latest = initial
    // Rules are async by nature, so their code is a chunk that only a form with rules loads.
    this.#hasRules = Object.keys(options.rules ?? {}).length > 0
    if (this.#hasRules) void this.#loadRules()
    // The code that maps a schema library's errors to the app's catalog is only for apps with one.
    if (this.i18n()) this.#loadReaders()
    if (getCurrentScope()) onScopeDispose(() => this.#engine?.clear())

    // Before the render, so a sync schema's errors land in the same pass as the value.
    watch(this.values, () => (this.#active ? this.run() : undefined), { flush: 'pre' })
    // A schema in a ref is for forms built at runtime: a new one validates the values again.
    if (isRef(options.schema))
      watch(options.schema, () => (this.#active ? this.run() : undefined), { flush: 'pre' })
    watch(
      () => toValue(this.i18n()?.locale),
      () => (this.#active ? this.run() : undefined),
      { flush: 'post' },
    )
    const source = options.defaultValues
    if (typeof source === 'function' || (source && typeof source === 'object' && 'value' in source))
      watch(
        () => snapshot(toValue(source)),
        (next) => {
          // The same data again (a refetch) keeps what the user has seen, errors and all.
          if (!this.dirty && !isEqual(next ?? {}, this.initial.value)) this.reset(next ?? {})
        },
      )
  }

  get schema(): StandardSchemaV1 {
    return unref(this.#options.schema)
  }

  /** What the schema says is at `segments`, when its library can say (Zod 4, Valibot, ArkType). */
  shapeAt(segments: Segments): Shape | undefined {
    const schema = this.schema
    let root = shapes.get(schema)
    if (root === undefined) shapes.set(schema, (root = shapeOf(schema) ?? null))
    return root ? shapeAt(root, segments) : undefined
  }

  /** Whether `segments` leads into a union branch other than the one `values` are in. */
  offBranch(segments: Segments, values: unknown): boolean {
    let shape = this.shapeAt([])
    for (const key of segments) {
      const active = branchOf(shape, values)
      if (active !== shape && !child(active, key) && child(shape, key)) return true
      if (!(shape = child(active, key))) return false
      values = getIn(values, [key])
    }
    return false
  }

  /** A group: an object now, or one the schema says belongs here before the data has it. */
  groupAt(segments: Segments, value: unknown): boolean {
    return isPlainObject(value) || (value === undefined && isObjectShape(this.shapeAt(segments)))
  }

  #limits?: typeof limitsAt
  #loadingLimits = false
  /** Turns true once the limits chunk is here: attrs read it, so they update. */
  readonly #limitsReady = shallowRef(false)

  /** The attributes the schema implies for the input at `segments` (`maxlength`, `aria-required`…). */
  schemaAttrs(segments: Segments): Record<string, string | number | boolean> {
    const root = this.shapeAt([])
    if (!root) return {}
    if (!this.#loadingLimits) {
      this.#loadingLimits = true
      void import('./limits').then((module) => {
        this.#limits = module.limitsAt
        this.#limitsReady.value = true
      })
    }
    return this.#limitsReady.value ? this.#limits!(root, segments, this, this.#scope) : {}
  }

  // ---- config

  i18n(): FormI18n | undefined {
    return this.#options.i18n ?? this.#config()?.i18n
  }

  /** The mode for `path`: its own entry, else the nearest group above it, else `default`. */
  showErrors(path: string): ShowErrors {
    const setting: ShowErrorsFor | undefined =
      this.#options.showErrors ?? this.#config()?.showErrors
    if (typeof setting !== 'object') return setting ?? 'edited'
    const above = ancestors(path)
    for (let i = above.length - 1; i > 0; i--) {
      const mode = (setting as Record<string, ShowErrors | undefined>)[above[i]!]
      if (mode) return mode
    }
    return setting.default ?? 'edited'
  }

  #label(path: string): string {
    const label = (this.#options.labels as Record<string, string | undefined> | undefined)?.[path]
    if (label) return translate(this.i18n(), [label], {}) ?? label
    // A list's row (`tags.0`) is named after its list, not its index.
    const named = path.replace(/(\.\d+)+$/, '')
    return humanize(named.slice(named.lastIndexOf('.') + 1))
  }

  #loadReaders(): void {
    if (this.#loadingReaders) return
    this.#loadingReaders = true
    void import('./standard').then((module) => {
      this.#describe = module.describeIssue
      this.#readersReady.value = true
    })
  }

  /** What the app's catalog says for an issue the schema library raised on its own. */
  #fromCatalog(issue: RawIssue): string {
    const i18n = this.i18n()
    if (!i18n || !issue.source) return issue.message
    this.#loadReaders()
    // Until the readers are here the library's own text shows; reading this makes it update after.
    if (!this.#readersReady.value) return issue.message
    const found = this.#describe!(
      issue.vendor,
      issue.source,
      this.#config()?.keyPrefix ?? DEFAULT_PREFIX,
      getIn(this.latest, toSegments(issue.path)),
    )
    if (!found) return issue.message
    const params = { field: this.#label(issue.path), path: issue.path, ...found.params }
    return translate(i18n, found.keys, params) ?? issue.message
  }

  /** The text to show for an issue, in the current locale. */
  resolve = (issue: RawIssue): string => {
    const tagged = parseMessage(issue.message)
    if (!tagged) return this.#fromCatalog(issue)
    const params = { field: this.#label(issue.path), path: issue.path, ...tagged.params }
    return (
      translate(this.i18n(), tagged.keys, params) ??
      (tagged.fallback !== undefined ? interpolate(tagged.fallback, params) : tagged.keys[0]!)
    )
  }

  // ---- values

  #commit(next: unknown): void {
    this.latest = next
    this.values.value = next
  }

  // Made now if not yet, so the copy and the defaults it came from share their rows' keys.
  #inheritKeys = (from: unknown[], to: unknown[]): void =>
    void this.#keys.set(to, this.keysOf(from))

  /** Gives each list in `next` that has no keys yet those of the defaults' list there, by position. */
  #align(next: any, base: any): void {
    if (Array.isArray(next) && Array.isArray(base)) {
      if (!this.#keys.has(next)) this.#inheritKeys(base, next)
    } else if (!isPlainObject(next) || !isPlainObject(base)) return
    for (const key in next) this.#align((next as any)[key], (base as any)[key])
  }

  keysOf(array: unknown[]): string[] {
    let keys = this.#keys.get(array)
    if (keys?.length !== array.length) {
      // A row added or cut at the end (`push`, `length`) leaves the others' keys alone.
      const old = keys
      keys = array.map((_, i) => old?.[i] ?? this.newKey())
      this.#keys.set(array, keys)
    }
    return keys
  }

  #rowsAt = new WeakMap<string[], Map<string, number>>()

  /** The default at `segments` in `values`, boxed; none for a row added since, as a row's is found by its key. */
  defaultAt(segments: Segments, values: unknown = this.latest): [unknown] | undefined {
    let base = this.initial.value
    for (const key of segments) {
      if (Array.isArray(values) && Array.isArray(base) && isIndex(key)) {
        const keys = this.keysOf(base)
        let rows = this.#rowsAt.get(keys)
        if (!rows) this.#rowsAt.set(keys, (rows = new Map(keys.map((row, i) => [row, i]))))
        const at = rows.get(this.keysOf(values)[+key]!)
        if (at === undefined) return
        base = base[at]
      } else base = getIn(base, [key])
      values = getIn(values, [key])
    }
    return [base]
  }

  /** `user` is false for a change the form makes (a reset), which `field.watch` doesn't report. */
  setValue = (path: string, value: unknown, user = true): void => {
    const segments = toSegments(path)
    // A list written whole lines up with the defaults' rows by position, as in setValues.
    this.#align(value, this.defaultAt(segments)?.[0])
    const next = setIn(this.latest, segments, value, this.#inheritKeys)
    if (user) {
      // A write that changes nothing is not an edit a watcher will be told about.
      if (next !== this.latest) this.#userEdits++
      add(this.editedSet, path)
      this.#lateBlurs.delete(path)
      leaveUnfocused(this, path)
    }
    this.#commit(next)
    this.#dropServer(path)
    if (segments.at(-1) === 'length' || (value !== null && typeof value === 'object')) this.#prune()
  }

  setValues = (values: unknown): void => {
    this.#seenEdits = this.#userEdits // an edit made earlier in this tick is overwritten, not reported
    const next = snapshot(values)
    // The new rows line up with the defaults' by position: a rule skips a row still at its default.
    this.#align(next, this.initial.value)
    this.#commit(next)
    this.clearErrors()
    this.#prune()
  }

  /** Forgets the touched, shown and server state of rows a shorter list no longer has. */
  #prune(): void {
    const there = (key: string) =>
      !toSegments(key).some((at, i, all) => {
        const list = getIn(this.latest, all.slice(0, i))
        return Array.isArray(list) && +at >= list.length
      })
    for (const set of this.#marks) set.value = keep(set.value, there)
    const map = this.serverMap.value
    const next = new Map([...map].filter(([key]) => there(key)))
    if (next.size < map.size) this.serverMap.value = next
  }

  read(segments: Segments): unknown {
    return getIn(this.values.value, segments)
  }

  isGroup(segments: Segments): boolean {
    return isPlainObject(getIn(this.latest, segments))
  }

  /** Whether the value at `segments` differs from its default. */
  changedAt(segments: Segments): boolean {
    return !isEqual(this.read(segments), this.defaultAt(segments)?.[0])
  }

  get dirty(): boolean {
    return (this.#dirtyComputed ??= computed(() => !isEqual(this.values.value, this.initial.value)))
      .value
  }

  // ---- watching

  watchField(
    path: string,
    handler: (change: FieldChange<unknown>) => unknown,
    options: FieldWatchOptions = {},
  ): () => void {
    const segments = toSegments(path)
    const watcher: Watcher = {
      segments,
      handler,
      debounce: options.debounce ?? 0,
      last: getIn(this.latest, segments),
    }
    this.#watchers.add(watcher)
    // One watcher for all of them, made with the first: a form that never watches pays nothing.
    // Detached: the scope of the first `watch` call stopping must not stop the others.
    this.#stopWatching ??= effectScope(true).run(() =>
      watch(this.values, () => this.#notify(), { flush: 'pre' }),
    )!
    if (options.immediate) handler({ value: watcher.last, oldValue: undefined })
    const stop = () => {
      clearTimeout(watcher.timer)
      this.#watchers.delete(watcher)
      if (!this.#watchers.size) {
        this.#stopWatching?.()
        this.#stopWatching = undefined
      }
    }
    if (getCurrentScope()) onScopeDispose(stop)
    return stop
  }

  #notify(): void {
    const user = this.#userEdits !== this.#seenEdits
    this.#seenEdits = this.#userEdits
    for (const watcher of this.#watchers) {
      const value = getIn(this.latest, watcher.segments)
      if (isEqual(value, watcher.last)) continue
      const oldValue = watcher.before ? watcher.before[0] : watcher.last
      watcher.last = value
      if (!user) {
        // a reset or a load: the watcher follows the value without being told
        watcher.before = undefined
        clearTimeout(watcher.timer)
        continue
      }
      if (!watcher.debounce) {
        watcher.handler({ value, oldValue })
        // what the handler wrote to its own field is not a change to report
        watcher.last = getIn(this.latest, watcher.segments)
        continue
      }
      watcher.before ??= [oldValue]
      clearTimeout(watcher.timer)
      watcher.timer = setTimeout(() => {
        const old = watcher.before?.[0]
        watcher.before = undefined
        const now = getIn(this.latest, watcher.segments)
        // A burst that ended where it began changed nothing.
        if (isEqual(now, old)) return
        watcher.handler({ value: now, oldValue: old })
        watcher.last = getIn(this.latest, watcher.segments)
      }, watcher.debounce)
    }
  }

  // ---- arrays

  /**
   * Changes a list. `plan` gets its rows' positions and says, for each row of the new list, which old row it
   * is (-1 for a new row, whose value comes from `fill`): that is enough to move the keys, and the
   * touched/shown state with them.
   */
  arrayOp(
    path: string,
    plan: (rows: number[]) => number[],
    fill: unknown[] = [],
    fresh = true,
  ): void {
    const segments = toSegments(path)
    const current = getIn(this.latest, segments)
    const array = Array.isArray(current) ? current : []
    const order = plan([...array.keys()])
    if (order.length === array.length && order.every((from, to) => from === to)) return
    const keys = this.keysOf(array)
    const incoming = [...fill]
    const next = order.map((from) => (from < 0 ? incoming.shift() : array[from]))
    this.#userEdits++
    this.#keys.set(
      next,
      order.map((from) => (from < 0 ? this.newKey() : keys[from]!)),
    )
    this.#commit(setIn(this.latest, segments, next, this.#inheritKeys))

    // Where each old row went, for the state that follows it.
    const moved: (number | null)[] = array.map(() => null)
    order.forEach((from, to) => from >= 0 && (moved[from] = to))
    if (moved.some((to, from) => to !== from)) {
      const prefix = `${path}.`
      const remap = (i: number) => moved[i] ?? null
      for (const set of this.#marks) set.value = remapSet(set.value, prefix, remap)
      if (this.serverMap.value.size) {
        const shifted = new Map<string, readonly RawIssue[]>()
        for (const [key, list] of this.serverMap.value) {
          const to = remapKey(key, prefix, remap)
          // The issue's own path moves too: `allErrors` and a later `setErrors` read it.
          if (to !== null)
            shifted.set(to, to === key ? list : list.map((i) => ({ ...i, path: to })))
        }
        this.serverMap.value = shifted
      }
    }
    // A rule's answer follows its row; a failing row is asked again, as its error may be about another.
    this.#engine?.move(path, (key) => remapKey(key, `${path}.`, (i) => moved[i] ?? null))
    if (fresh) {
      const added = order.flatMap((from, to) => (from < 0 ? `${path}.${to}` : []))
      this.freshSet.value = new Set([...this.freshSet.value, ...added])
    }
    // The rows' server errors moved with them; a list change clears the list's own and its groups'.
    this.#dropServer(path, false)
    add(this.editedSet, path)
    this.touch(path)
  }

  newKey(): string {
    return `${this.id}-${++this.#keyCount}`
  }

  // ---- touched, revealed, visible

  touch = (path: string): void => {
    add(this.touchedSet, path)
    const fresh = this.freshSet.value
    if (fresh.size) {
      const above = ancestors(path)
      this.freshSet.value = keep(fresh, (key) => !above.includes(key))
    }
    if (!this.#hasRules) return
    // Left before its value was checked (an async schema, the rules still loading): run after.
    if (this.#synced === this.latest) this.#engine?.blur(path)
    else this.#lateBlurs.add(path)
  }

  /** Touches `path` when called, unless the form was reset since: the click it waited for did that. */
  leaving(path: string): () => void {
    const resets = this.resets
    return () => void (resets === this.resets && this.touch(path))
  }

  /** Counts resets, so a touch that waited for a click can tell the click reset the form. */
  resets = 0

  /** Forgets that `path` was touched (and shown); `edits` also forgets that it was changed. */
  untouch(path: string, edits = false): void {
    this.resets++
    const under = within(path)
    const drop = (set: ReadonlySet<string>) => keep(set, (key) => !under(key))
    this.touchedSet.value = drop(this.touchedSet.value)
    this.revealedSet.value = drop(this.revealedSet.value)
    // Held back from a submit or step check already made, so its errors wait until it is left again.
    add(this.freshSet, path)
    if (edits) this.editedSet.value = drop(this.editedSet.value)
  }

  /** A submit or step check includes the rows under `path` (all of them without one). */
  #include(path?: string): void {
    const fresh = this.freshSet.value
    const under = within(path)
    if (fresh.size) this.freshSet.value = keep(fresh, (key) => !under(key))
  }

  /** Whether the schema's issues at `path` are to be shown. Server issues always are. */
  isVisible(path: string): boolean {
    const fresh = this.freshSet.value
    // A row added after the submit wasn't part of it: it earns its errors like any other.
    if (!fresh.size || !ancestors(path).some((key) => fresh.has(key))) {
      if (this.submitCountRef.value > 0) return true
      const revealed = this.revealedSet.value
      if (revealed.size) for (const above of ancestors(path)) if (revealed.has(above)) return true
    }
    const mode = this.showErrors(path)
    if (mode === 'submit') return false
    const prefix = `${path}.`
    const under = (set: ReadonlySet<string>) => {
      if (set.has(path)) return true
      for (const key of set) if (key.startsWith(prefix)) return true
      return false
    }
    const touched = under(this.touchedSet.value)
    if (mode === 'blur') return touched
    if (mode === 'edited') return touched && under(this.editedSet.value)
    return touched || this.changedAt(toSegments(path))
  }

  // ---- issues

  rawIssuesAt(path: string): readonly RawIssue[] {
    return joinIssues(...this.#maps().map((map) => map.get(path)))
  }

  /** Any error at `path` or under it, shown or not. */
  hasIssuesUnder(path: string): boolean {
    const under = within(path)
    for (const map of this.#maps()) for (const key of map.keys()) if (under(key)) return true
    return false
  }

  /** The errors to show at `path`: the schema's and the rules' once visible, the server's always. */
  shownAt(path: string): readonly RawIssue[] {
    this.activate()
    let schema = this.issueMap.value.get(path)
    let rules = this.ruleIssues.value.get(path)
    // Asked only with something to show: a valid field doesn't follow what is touched or edited.
    if ((schema || rules) && !this.isVisible(path)) schema = rules = undefined
    return joinIssues(schema, rules, this.serverMap.value.get(path))
  }

  idOf(path: string): string {
    return `${this.id}-${path.replaceAll('.', '-')}`
  }

  // Submitted from code, with no <form> to search: the first invalid input on the page, by its id
  // or, where a component library gives it its own id, by the error id it is described by.
  #focusFirstInvalid(): void {
    if (typeof document === 'undefined') return
    let first: HTMLElement | null = null
    for (const { path } of this.errors(true)) {
      if (!path) continue
      const id = this.idOf(path)
      const el =
        document.getElementById(id) ??
        document.querySelector<HTMLElement>(`[aria-describedby~="${CSS.escape(`${id}-error`)}"]`)
      if (el && (!first || el.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING))
        first = el
    }
    focus(first)
  }

  /** The schema's issues, the rules' and the server's, in the order they show. */
  #maps(): IssueMap[] {
    this.activate()
    return [this.issueMap.value, this.ruleIssues.value, this.serverMap.value]
  }

  /** Every issue, resolved, in order; `shown` leaves out those not to be shown yet. */
  errors(shown: boolean): FormError[] {
    const out: FormError[] = []
    this.#maps().forEach((map, i) => {
      for (const [path, list] of map)
        // The server's are always shown.
        if (!shown || i === 2 || this.isVisible(path))
          for (const issue of list) out.push({ path, message: this.resolve(issue) })
    })
    return out
  }

  get valid(): boolean {
    return !this.hasIssuesUnder('')
  }

  /** An async schema or a rule is still running. */
  get pending(): boolean {
    return this.pendingRef.value > 0 || this.ruleBusy.value.size > 0
  }

  /** Whether a rule for `path`, or under it, is waiting or running. */
  pendingAt(path: string): boolean {
    const under = within(path)
    for (const key of this.ruleBusy.value) if (under(key.slice(key.indexOf('|') + 1))) return true
    return false
  }

  #loadRules(): Promise<RuleEngine> {
    return (this.#loading ??= import('./rules').then(({ RuleEngine }) => {
      return (this.#engine = new RuleEngine(
        this.#options.rules as never,
        this.#options.debounce ?? 0,
        this,
        this.ruleIssues,
        this.ruleBusy,
      ))
    }))
  }

  setErrors = (input: unknown): void => {
    const list: RawIssue[] = []
    if (Array.isArray(input)) {
      for (const item of input as { path?: string; message: string }[])
        list.push({ path: item.path ?? '', message: item.message })
    } else
      for (const [path, value] of Object.entries(
        input as Record<string, string | string[] | undefined>,
      ))
        for (const message of value === undefined ? [] : Array.isArray(value) ? value : [value])
          list.push({ path, message })
    this.serverMap.value = groupIssues(
      [...[...this.serverMap.value.values()].flat(), ...list],
      this.serverMap.value,
    )
  }

  clearErrors = (): void => {
    if (this.serverMap.value.size) this.serverMap.value = EMPTY_ISSUES
  }

  /** A change at `path` clears the server's errors there, on the groups above it and (`below`) under it; the form's own stays. */
  #dropServer(path: string, below = true): void {
    const map = this.serverMap.value
    if (!map.size) return
    const prefix = `${path}.`
    let next: Map<string, readonly RawIssue[]> | undefined
    for (const key of map.keys())
      if (key && (path === key || path.startsWith(`${key}.`) || (below && key.startsWith(prefix))))
        (next ??= new Map(map)).delete(key)
    if (next) this.serverMap.value = next
  }

  // ---- validation

  /** Starts keeping the issues current. Reading issues is what asks for them. */
  activate(): void {
    if (this.#active) return
    this.#active = true
    queueMicrotask(() => {
      if (this.issueMap.value === EMPTY_ISSUES) void this.run()
    })
  }

  /** Validates the current values. Only the newest run writes the issues. */
  run(): Promise<Outcome> | Outcome {
    const id = ++this.#run_
    const snapshotOfValues = this.latest
    const done = (result: StandardSchemaV1.Result<unknown>): Outcome => {
      const vendor = this.schema['~standard'].vendor
      const issues: RawIssue[] = (result.issues ?? []).map((issue) => ({
        path: issuePath(issue),
        message: issue.message,
        source: issue,
        // A rule's own schema (in `validate`) says which library raised it.
        vendor: (issue as { vendor?: string }).vendor ?? vendor,
      }))
      if (id === this.#run_) {
        this.issueMap.value = groupIssues(issues, this.issueMap.value)
        if (this.#hasRules)
          void this.#loadRules().then((engine) => {
            if (id !== this.#run_) return
            engine.sync(issues)
            this.#synced = this.latest
            for (const path of this.#lateBlurs) engine.blur(path)
            this.#lateBlurs.clear()
          })
      }
      return result.issues ? { valid: false, issues } : { valid: true, value: result.value, issues }
    }
    const result = this.schema['~standard'].validate(withGroups(this.shapeAt([]), snapshotOfValues))
    if (!isPromise(result)) return done(result)
    this.pendingRef.value++
    return Promise.resolve(result).then(
      (r) => {
        this.pendingRef.value--
        return done(r as StandardSchemaV1.Result<unknown>)
      },
      (error) => {
        this.pendingRef.value--
        throw error
      },
    )
  }

  validate = async (path?: string): Promise<boolean> => {
    this.#active = true
    this.#include(path)
    const outcome = await this.run()
    if (this.#hasRules) await (await this.#loadRules()).settle(path)
    add(this.revealedSet, path ?? '')
    const under = within(path)
    return (
      !outcome.issues.some((issue) => under(issue.path)) &&
      ![...this.ruleIssues.value.keys()].some(under)
    )
  }

  /** `handleSubmit(event)` submits now; `handleSubmit(fn)` returns the handler for `@submit`. */
  handleSubmit = (arg?: Event | SubmitHandler): any =>
    typeof arg === 'function'
      ? (event?: Event) => this.#submit(event, arg)
      : this.#submit(arg, this.#options.onSubmit as SubmitHandler | undefined)

  #submit = async (event: Event | undefined, onSubmit?: SubmitHandler): Promise<boolean> => {
    event?.preventDefault?.()
    if (this.submittingRef.value) return false
    const target = event?.currentTarget as ParentNode | null | undefined
    const host = typeof target?.querySelector === 'function' ? target : undefined
    const context: SubmitContext<StandardSchemaV1> = {
      form: this.owner as never,
      event,
      element: (host as HTMLFormElement | undefined) ?? null,
      submitter: (event as SubmitEvent | undefined)?.submitter ?? null,
    }
    this.submittingRef.value = true
    try {
      this.submitCountRef.value++
      this.#include()
      this.clearErrors()
      this.#active = true
      const outcome = await this.run()
      if (this.#hasRules) await (await this.#loadRules()).settle()
      if (!outcome.valid || this.ruleIssues.value.size) {
        await nextTick()
        if (host) focus(host.querySelector<HTMLElement>('[aria-invalid="true"]'))
        else this.#focusFirstInvalid()
        await this.#options.onInvalid?.(this.errors(true), context)
        return false
      }
      await onSubmit?.(outcome.value, {
        ...context,
        get formData() {
          return toFormData(outcome.value, context.submitter)
        },
      })
      return true
    } finally {
      this.submittingRef.value = false
    }
  }

  reset = (values?: unknown): void => {
    if (values !== undefined) this.initial.value = snapshot(values)
    this.resets++
    this.#seenEdits = this.#userEdits
    this.#commit(this.initial.value)
    for (const set of this.#marks) set.value = EMPTY_SET
    this.submitCountRef.value = 0
    this.clearErrors()
    this.#engine?.clear()
    this.#lateBlurs.clear()
  }

  // ---- fields

  field(path: string): FieldImpl {
    let field = this.#fields.get(path)
    if (!field) this.#fields.set(path, (field = new FieldImpl(this, path)))
    return field
  }

  node(path: string): unknown {
    let node = this.#nodes.get(path)
    if (!node) this.#nodes.set(path, (node = createNode(this, path)))
    return node
  }
}
