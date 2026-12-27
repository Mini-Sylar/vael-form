import type { StandardSchemaV1 } from '@standard-schema/spec'
import {
  computed,
  effectScope,
  getCurrentScope,
  isRef,
  nextTick,
  onScopeDispose,
  shallowRef,
  triggerRef,
  toValue,
  unref,
  watch,
} from 'vue'
import type { ComputedRef, ShallowRef } from 'vue'
import { FieldImpl } from './field'
import { humanize, interpolate, parseMessage, translate } from './i18n'
import { toFormData } from './form-data'
import { EMPTY_ISSUES, RULES, SCHEMA, SERVER, groupIssues, joinIssues } from './issues'
import type { IssueMap, RawIssue } from './issues'
import { leaveUnfocused } from './pointer'
import type { RuleEngine } from './rules'
import { DEFAULT_PREFIX } from './constants'
import {
  ancestors,
  covers,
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
import type {
  FieldChange,
  FieldWatchOptions,
  MessageParams,
  FormConfig,
  FormI18n,
  FormError,
  ShowErrors,
  ShowErrorsFor,
  SubmitContext,
  SubmittedContext,
  UseFormOptions,
  ValidateOptions,
} from './types'

interface Outcome {
  valid: boolean
  value?: unknown
  issues: readonly RawIssue[]
}

const EMPTY_SET: ReadonlySet<string> = new Set()

let counter = 0

/** Where each row's key is, for a list's keys. */
const rowsAt = new WeakMap<string[], Map<string, number>>()

/** Each schema's shape, for every form made with it. */
const shapes = new WeakMap<object, Shape | null>()

function issuePath(issue: StandardSchemaV1.Issue): string {
  return (issue.path ?? [])
    .map((part) => String(typeof part === 'object' ? part.key : part))
    .join('.')
}

const isPromise = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | undefined)?.then === 'function'

const isObject = (value: unknown): boolean => value !== null && typeof value === 'object'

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
  const [head, ...rest] = key.slice(prefix.length).split('.')
  if (!isIndex(head!)) return key
  const to = remap(+head!)
  return to === null ? null : prefix + [to, ...rest].join('.')
}

function add(set: ShallowRef<ReadonlySet<string>>, path: string): void {
  if (!set.value.has(path)) set.value = new Set(set.value).add(path)
}

/** Leaves out the keys that don't pass; a set that loses none stays the same one. */
function keep(set: ShallowRef<ReadonlySet<string>>, ok: (key: string) => boolean): void {
  const next = new Set([...set.value].filter(ok))
  if (next.size < set.value.size) set.value = next
}

/** Leaves out `path` and what is under it. */
function drop(set: ShallowRef<ReadonlySet<string>>, path?: string): void {
  const under = within(path)
  keep(set, (key) => !under(key))
}

/** A chunk's module for one form: asked for at the first call, and whoever read it updates when it is here. */
type Chunk<T> = ShallowRef<T | undefined> & { asked?: Promise<unknown> }

function read<T>(chunk: Chunk<T>, load: () => Promise<T>): T | undefined {
  chunk.asked ??= load().then((module) => (chunk.value = module))
  return chunk.value
}

const loadLimits = () => import('./limits')
const loadReaders = () => import('./standard')

function remapSet(
  set: ReadonlySet<string>,
  prefix: string,
  remap: (index: number) => number | null,
) {
  return new Set([...set].flatMap((key) => remapKey(key, prefix, remap) ?? []))
}

type SubmitHandler = (values: any, context: SubmittedContext<StandardSchemaV1>) => unknown

interface Watcher {
  now: () => unknown
  handler: (change: FieldChange<unknown>) => unknown
  debounce?: number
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
  readonly touchedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  readonly #revealedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  /** Paths held back from the last submit or step check (rows added since, fields untouched since): they earn their errors again. */
  readonly #freshSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  /** Paths the user changed (or `setValue` did): what `showErrors: 'edited'` waits for. */
  readonly #editedSet: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)
  readonly submitCountRef = shallowRef(0)
  readonly submittingRef = shallowRef(false)
  readonly #pendingRef = shallowRef(0)
  /** Where one of those checks is waiting or running. */
  readonly #ruleBusy: ShallowRef<ReadonlySet<string>> = shallowRef(EMPTY_SET)

  /** The issues by source, in the order they show: `SCHEMA`, `RULES`, `SERVER`. Fields read them here, and are told. */
  issues: readonly IssueMap[] = [EMPTY_ISSUES, EMPTY_ISSUES, EMPTY_ISSUES]
  /** The same for what is about the whole form (`errors`, `valid`), which follows every change. */
  readonly #allIssues = shallowRef(this.issues)

  /** The state kept by path, which follows a row that moves and goes with one removed. */
  readonly #marks = [this.touchedSet, this.#revealedSet, this.#editedSet, this.#freshSet]

  /** The form `useForm` returned, for the context a submit hands out. */
  owner?: unknown
  /** What was read from it: `form.errors`, `form.valid`... */
  readonly views: Record<string, object> = {}
  /** The values without reading the ref: for decisions that must not become a dependency. */
  latest: unknown
  #keys = new WeakMap<unknown[], string[]>()
  #keyCount = 0
  #fields = new Map<string, FieldImpl>()
  #active = false
  #run_ = 0
  #userEdits = 0
  #seenEdits = 0
  #watchers?: Set<Watcher>
  #stopWatching?: () => void
  readonly #hasRules: boolean
  #engine?: RuleEngine
  /** The catalog readers, a chunk of their own. */
  readonly #readers: Chunk<typeof import('./standard')> = shallowRef()
  #loading?: Promise<RuleEngine>
  /** The values the rules last saw, and the fields left since. */
  #synced: unknown
  #lateBlurs?: Set<string>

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
    if (this.i18n()) read(this.#readers, loadReaders)
    if (getCurrentScope()) onScopeDispose(() => this.#engine?.clear())

    const rerun = () => (this.#active ? this.run() : undefined)
    // Before the render, so a sync schema's errors land in the same pass as the value.
    watch(this.values, rerun, { flush: 'pre' })
    // A schema in a ref is for forms built at runtime: a new one validates the values again.
    if (isRef(options.schema)) watch(options.schema, rerun, { flush: 'pre' })
    watch(() => toValue(this.i18n()?.locale), rerun, { flush: 'post' })
    const source = options.defaultValues
    if (isRef(source) || typeof source === 'function')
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

  readonly #limits: Chunk<typeof import('./limits')> = shallowRef()

  /** The attributes the schema implies for the input at `segments` (`maxlength`, `aria-required`…). */
  schemaAttrs(segments: Segments): Record<string, string | number | boolean> {
    const root = this.shapeAt([])
    if (!root) return {}
    return read(this.#limits, loadLimits)?.limitsAt(root, segments, this, this.#scope) ?? {}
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
    const modes = setting as Record<string, ShowErrors | undefined>
    const nearest = ancestors(path).findLast((key) => key && modes[key])
    return modes[nearest ?? 'default'] ?? 'edited'
  }

  #label(path: string): string {
    const label = (this.#options.labels as Record<string, string | undefined> | undefined)?.[path]
    if (label) return translate(this.i18n(), [label], {}) ?? label
    // A list's row (`tags.0`) is named after its list, not its index.
    const named = path.replace(/(\.\d+)+$/, '')
    return humanize(named.slice(named.lastIndexOf('.') + 1))
  }

  /** What a message can name: its field, its path, and values of its own. */
  #params({ path }: RawIssue, { params }: { params?: MessageParams }): MessageParams {
    return { field: this.#label(path), path, ...params }
  }

  /** What the app's catalog says for an issue the schema library raised on its own. */
  #fromCatalog(issue: RawIssue): string {
    const i18n = this.i18n()
    if (!i18n || !issue.source) return issue.message
    // Until the readers are here the library's own text shows.
    const found = read(this.#readers, loadReaders)?.describeIssue(
      issue.vendor,
      issue.source,
      this.#config()?.keyPrefix ?? DEFAULT_PREFIX,
      getIn(this.latest, toSegments(issue.path)),
    )
    if (!found) return issue.message
    return translate(i18n, found.keys, this.#params(issue, found)) ?? issue.message
  }

  /** The text to show for an issue, in the current locale. */
  resolve = (issue: RawIssue): string => {
    const tagged = parseMessage(issue.message)
    if (!tagged) return this.#fromCatalog(issue)
    const params = this.#params(issue, tagged)
    return (
      translate(this.i18n(), tagged.keys, params) ??
      (tagged.fallback !== undefined ? interpolate(tagged.fallback, params) : tagged.keys[0]!)
    )
  }

  // ---- values

  /** Triggered by the changes that aren't one plain value's: rows may have moved, so what is dirty may differ. */
  readonly moves = shallowRef()

  /**
   * Stores the values and tells the fields they are for: the one at `path` and the groups above it,
   * or all of them without one. A field doesn't follow `values`: a keystroke would wake every row.
   */
  #commit(next: unknown, path?: string): void {
    this.latest = next
    this.values.value = next
    if (path === undefined) {
      triggerRef(this.moves)
      this.#fields.forEach(FieldImpl.sync)
    } else for (const above of ancestors(path)) FieldImpl.sync(this.#fields.get(above))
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
      keys = array.map((_, i) => old?.[i] ?? this.#newKey())
      this.#keys.set(array, keys)
    }
    return keys
  }

  /** The default at `segments` in `values`, boxed; none for a row added since, as a row's is found by its key. */
  defaultAt(segments: Segments, values: unknown = this.latest): [unknown] | undefined {
    let base = this.initial.value
    for (const key of segments) {
      if (Array.isArray(values) && Array.isArray(base) && isIndex(key)) {
        const keys = this.keysOf(base)
        let rows = rowsAt.get(keys)
        if (!rows) rowsAt.set(keys, (rows = new Map(keys.map((row, i) => [row, i]))))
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
    const plain =
      segments.at(-1) !== 'length' && !isObject(value) && !isObject(getIn(this.latest, segments))
    if (user) {
      // A write that changes nothing is not an edit a watcher will be told about.
      if (next !== this.latest) this.#userEdits++
      add(this.#editedSet, path)
      this.#lateBlurs?.delete(path)
      leaveUnfocused(this, path)
    }
    this.#commit(next, plain ? path : undefined)
    this.#dropServer(path)
    if (!plain) this.#prune()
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
    for (const set of this.#marks) keep(set, there)
    this.#keepServer(there)
  }

  #keepServer(ok: (key: string) => boolean): void {
    const map = this.issues[SERVER]!
    const gone = [...map.keys()].filter((key) => !ok(key))
    if (!gone.length) return
    const next = new Map(map)
    for (const key of gone) next.delete(key)
    this.putIssues(SERVER, next)
  }

  isGroup(segments: Segments): boolean {
    return isPlainObject(getIn(this.latest, segments))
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
    const now = () => getIn(this.latest, segments)
    const watcher: Watcher = { now, handler, debounce: options.debounce, last: now() }
    const watchers = (this.#watchers ??= new Set()).add(watcher)
    // One watcher for all of them, made with the first: a form that never watches pays nothing.
    // Detached: the scope of the first `watch` call stopping must not stop the others.
    this.#stopWatching ??= effectScope(true).run(() =>
      watch(this.values, () => this.#notify(), { flush: 'pre' }),
    )!
    if (options.immediate) handler({ value: watcher.last, oldValue: undefined })
    const stop = () => {
      clearTimeout(watcher.timer)
      watchers.delete(watcher)
      if (!watchers.size) {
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
    for (const watcher of this.#watchers!) {
      const value = watcher.now()
      if (isEqual(value, watcher.last)) continue
      const old = (watcher.before ?? [watcher.last]) as readonly [unknown]
      watcher.last = value
      watcher.before = undefined
      clearTimeout(watcher.timer)
      // A reset or a load: the watcher follows the value without being told.
      if (!user) continue
      const tell = () => {
        watcher.before = undefined
        const next = watcher.now()
        // A burst that ended where it began changed nothing.
        if (isEqual(next, old[0])) return
        watcher.handler({ value: next, oldValue: old[0] })
        // What the handler wrote to its own field is not a change to report.
        watcher.last = watcher.now()
      }
      if (watcher.debounce) {
        watcher.before = old
        watcher.timer = setTimeout(tell, watcher.debounce)
      } else tell()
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
      order.map((from) => (from < 0 ? this.#newKey() : keys[from]!)),
    )
    this.#commit(setIn(this.latest, segments, next, this.#inheritKeys))

    // Where each old row went, for the state that follows it.
    const moved: (number | null)[] = array.map(() => null)
    order.forEach((from, to) => from >= 0 && (moved[from] = to))
    const prefix = `${path}.`
    const remap = (i: number) => moved[i] ?? null
    if (moved.some((to, from) => to !== from)) {
      for (const set of this.#marks) set.value = remapSet(set.value, prefix, remap)
      if (this.issues[SERVER]!.size) {
        const shifted = new Map<string, readonly RawIssue[]>()
        for (const [key, list] of this.issues[SERVER]!) {
          const to = remapKey(key, prefix, remap)
          // The issue's own path moves too: `allErrors` and a later `setErrors` read it.
          if (to !== null)
            shifted.set(to, to === key ? list : list.map((i) => ({ ...i, path: to })))
        }
        this.putIssues(SERVER, shifted)
      }
    }
    // A rule's answer follows its row; a failing row is asked again, as its error may be about another.
    this.#engine?.move(path, (key) => remapKey(key, prefix, remap))
    if (fresh) {
      const added = order.flatMap((from, to) => (from < 0 ? prefix + to : []))
      this.#freshSet.value = new Set([...this.#freshSet.value, ...added])
    }
    // The rows' server errors moved with them; a list change clears the list's own and its groups'.
    this.#dropServer(path, false)
    add(this.#editedSet, path)
    this.touch(path)
  }

  #newKey(): string {
    return `${this.id}-${++this.#keyCount}`
  }

  // ---- touched, revealed, visible

  touch(path: string): void {
    add(this.touchedSet, path)
    keep(this.#freshSet, (key) => !within(key)(path))
    if (!this.#hasRules) return
    // Left before its value was checked (an async schema, the rules still loading): run after.
    if (this.#synced === this.latest) this.#engine?.blur(path)
    else (this.#lateBlurs ??= new Set()).add(path)
  }

  /** Touches `path` when called, unless the form was reset since: the click it waited for did that. */
  leaving(path: string): () => void {
    const resets = this.#resets
    return () => void (resets === this.#resets && this.touch(path))
  }

  /** Counts resets, so a touch that waited for a click can tell the click reset the form. */
  #resets = 0

  /** Forgets that `path` was touched (and shown); `edits` also forgets that it was changed. */
  untouch(path: string, edits = false): void {
    this.#resets++
    drop(this.touchedSet, path)
    drop(this.#revealedSet, path)
    // Held back from a submit or step check already made, so its errors wait until it is left again.
    add(this.#freshSet, path)
    if (edits) drop(this.#editedSet, path)
  }

  /** Whether the schema's issues at `path` are to be shown. Server issues always are. */
  #isVisible(path: string): boolean {
    const inside = (set: ReadonlySet<string>) =>
      set.size > 0 && ancestors(path).some((key) => set.has(key))
    // A row added after the submit wasn't part of it: it earns its errors like any other.
    if (
      !inside(this.#freshSet.value) &&
      (this.submitCountRef.value > 0 || inside(this.#revealedSet.value))
    )
      return true
    const mode = this.showErrors(path)
    if (mode === 'submit') return false
    // The form's own errors aren't shown because some field was left.
    const under = (set: ReadonlySet<string>) => (path ? covers(set, path) : set.has(path))
    const touched = under(this.touchedSet.value)
    if (mode === 'blur') return touched
    if (mode === 'edited') return touched && under(this.#editedSet.value)
    return touched || this.field(path).dirty
  }

  // ---- issues

  rawIssuesAt(path: string): readonly RawIssue[] {
    return joinIssues(this.#issuesAt(path))
  }

  #issuesAt(path: string): (readonly RawIssue[] | undefined)[] {
    this.#activate()
    return this.issues.map((map) => map.get(path))
  }

  /** Any error at `path` or under it, shown or not. */
  hasIssuesUnder(path: string): boolean {
    this.#activate()
    return this.issues.some((map) => covers(map, path))
  }

  /** The errors to show at `path`: the schema's and the rules' once visible, the server's always. */
  shownAt(path: string): readonly RawIssue[] {
    const found = this.#issuesAt(path)
    // Asked only with something to show: a valid field doesn't follow what is touched or edited.
    const hidden = (found[0] || found[1]) && !this.#isVisible(path)
    return joinIssues(hidden ? found.slice(2) : found)
  }

  idOf(path: string): string {
    return `${this.id}-${path.replaceAll('.', '-')}`
  }

  /** Once rendered, focuses the first invalid input: in the submitted `<form>`, or under `path` on the page. */
  async #focusInvalid(host?: HTMLElement | null, under?: string): Promise<void> {
    await nextTick()
    if (host) return focus(host.querySelector<HTMLElement>('[aria-invalid="true"]'))
    if (typeof document === 'undefined') return
    const inside = within(under)
    let first: HTMLElement | null = null
    // By its id or, where a component library gives it its own id, by the error id it is described by.
    for (const { path } of this.errors(true)) {
      if (!path || !inside(path)) continue
      const id = this.idOf(path)
      const el =
        document.getElementById(id) ??
        document.querySelector<HTMLElement>(`[aria-describedby~="${CSS.escape(`${id}-error`)}"]`)
      if (el && (!first || el.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING))
        first = el
    }
    focus(first)
  }

  /** Every issue, resolved, in order; `shown` leaves out those not to be shown yet. */
  errors(shown: boolean): FormError[] {
    this.#activate()
    return this.#allIssues.value.flatMap((map, i) =>
      [...map].flatMap(([path, list]) =>
        // The server's are always shown.
        !shown || i === SERVER || this.#isVisible(path)
          ? list.map((issue) => ({ path, message: this.resolve(issue) }))
          : [],
      ),
    )
  }

  get valid(): boolean {
    this.#activate()
    return this.#allIssues.value.every((map) => !map.size)
  }

  /** An async schema or a rule is still running. */
  get pending(): boolean {
    return this.#pendingRef.value > 0 || this.#ruleBusy.value.size > 0
  }

  /** Whether a rule for `path`, or under it, is waiting or running. */
  pendingAt(path: string): boolean {
    return [...this.#ruleBusy.value]
      .map((key) => key.slice(key.indexOf('|') + 1))
      .some(within(path))
  }

  #loadRules(): Promise<RuleEngine> {
    return (this.#loading ??= import('./rules').then(({ RuleEngine }) => {
      return (this.#engine = new RuleEngine(
        this.#options.rules as never,
        this.#options.debounce ?? 0,
        this,
        this.#ruleBusy,
      ))
    }))
  }

  setErrors = (input: unknown): void => {
    const list: RawIssue[] = Array.isArray(input)
      ? input.map((item) => ({ path: item.path ?? '', message: item.message }))
      : Object.entries(input as Record<string, string | string[] | undefined>).flatMap(
          ([path, value]) => [value ?? []].flat().map((message) => ({ path, message })),
        )
    const map = this.issues[SERVER]!
    this.putIssues(SERVER, groupIssues([...map.values(), list].flat(), map))
  }

  clearErrors = (): void => {
    this.putIssues(SERVER, EMPTY_ISSUES)
  }

  /** A change at `path` clears the server's errors there, on the groups above it and (`below`) under it; the form's own stays. */
  #dropServer(path: string, below = true): void {
    if (!this.issues[SERVER]!.size) return
    const under = within(path)
    this.#keepServer((key) => !key || !(within(key)(path) || (below && under(key))))
  }

  // ---- validation

  /** Starts keeping the issues current: reading them is what asks for them. */
  #activate(): void {
    if (this.#active) return
    this.#active = true
    queueMicrotask(() => {
      if (this.issues[SCHEMA] === EMPTY_ISSUES) void this.run()
    })
  }

  /** Stores one source's issues, and tells the fields whose own changed and the groups above them. */
  putIssues(source: number, next: IssueMap): void {
    const before = this.issues[source]!
    if (next === before) return
    this.#allIssues.value = this.issues = this.issues.with(source, next)
    const changed = new Set<string>()
    const compare = (a: IssueMap, b: IssueMap) => {
      for (const [path, list] of a)
        if (b.get(path) !== list) for (const above of ancestors(path)) changed.add(above)
    }
    compare(before, next)
    compare(next, before)
    for (const path of changed) FieldImpl.hear(this.#fields.get(path))
  }

  /** Validates the current values. Only the newest run writes the issues. */
  run(): Promise<Outcome> | Outcome {
    const id = ++this.#run_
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
        this.putIssues(SCHEMA, groupIssues(issues, this.issues[SCHEMA]!))
        if (this.#hasRules)
          void this.#loadRules().then((engine) => {
            if (id !== this.#run_) return
            engine.sync(issues)
            this.#synced = this.latest
            for (const path of this.#lateBlurs ?? []) engine.blur(path)
            this.#lateBlurs = undefined
          })
      }
      return result.issues ? { valid: false, issues } : { valid: true, value: result.value, issues }
    }
    const result = this.schema['~standard'].validate(withGroups(this.shapeAt([]), this.latest))
    if (!isPromise(result)) return done(result)
    this.#pendingRef.value++
    return Promise.resolve(result).then(
      (r) => {
        this.#pendingRef.value--
        return done(r as StandardSchemaV1.Result<unknown>)
      },
      (error) => {
        this.#pendingRef.value--
        throw error
      },
    )
  }

  validate = async (path?: string, options?: ValidateOptions): Promise<boolean> => {
    this.#active = true
    // Rows added since the last check are part of this one.
    drop(this.#freshSet, path)
    const outcome = await this.run()
    if (this.#hasRules) await (await this.#loadRules()).settle(path)
    add(this.#revealedSet, path ?? '')
    const valid =
      !outcome.issues.map((issue) => issue.path).some(within(path)) &&
      !covers(this.issues[RULES]!, path)
    if (!valid && options?.focus) await this.#focusInvalid(null, path)
    return valid
  }

  /** `handleSubmit(event)` submits now; `handleSubmit(fn)` returns the handler for `@submit`. */
  handleSubmit = (arg?: Event | SubmitHandler): any =>
    typeof arg === 'function'
      ? (event?: Event) => this.#submit(event, arg)
      : this.#submit(arg, this.#options.onSubmit as SubmitHandler | undefined)

  async #submit(event: Event | undefined, onSubmit?: SubmitHandler): Promise<boolean> {
    event?.preventDefault?.()
    if (this.submittingRef.value) return false
    const target = event?.currentTarget as ParentNode | null | undefined
    const host = target?.querySelector ? (target as HTMLFormElement) : null
    const context: SubmitContext<StandardSchemaV1> = {
      form: this.owner as never,
      event,
      element: host,
      submitter: (event as SubmitEvent | undefined)?.submitter ?? null,
    }
    this.submittingRef.value = true
    let sentFrom: Element | null = null
    try {
      this.submitCountRef.value++
      drop(this.#freshSet)
      this.clearErrors()
      this.#active = true
      const outcome = await this.run()
      if (this.#hasRules) await (await this.#loadRules()).settle()
      if (!outcome.valid || this.issues[RULES]!.size) {
        await this.#focusInvalid(host)
        await this.#options.onInvalid?.(this.errors(true), context)
        return false
      }
      sentFrom = globalThis.document?.activeElement
      await onSubmit?.(outcome.value, {
        ...context,
        get formData() {
          return toFormData(outcome.value, context.submitter)
        },
      })
      return true
    } finally {
      this.submittingRef.value = false
      // The server's errors, thrown after or not: to the first field, unless the user has gone elsewhere.
      const now = globalThis.document?.activeElement
      if (this.issues[SERVER]!.size && now && (now === sentFrom || now === document.body))
        await this.#focusInvalid(host)
    }
  }

  reset = (values?: unknown): void => {
    if (values !== undefined) this.initial.value = snapshot(values)
    this.#resets++
    this.#seenEdits = this.#userEdits
    this.#commit(this.initial.value)
    for (const set of this.#marks) set.value = EMPTY_SET
    this.submitCountRef.value = 0
    this.clearErrors()
    this.#engine?.clear()
    this.#lateBlurs = undefined
  }

  // ---- fields

  field(path: string): FieldImpl {
    let field = this.#fields.get(path)
    if (!field) this.#fields.set(path, (field = new FieldImpl(this, path)))
    return field
  }
}
