// @env browser
let down = false
let listening = false
const waiting = new Set<() => void>()

function release(): void {
  down = false
  if (!waiting.size) return
  // After the click this release belongs to: `click` is dispatched right after it.
  setTimeout(flush)
}

function flush(): void {
  const run = [...waiting]
  waiting.clear()
  for (const fn of run) fn()
}

// Safari gives a checkbox, a radio or a button no focus when it is clicked, so it is never left.
const CHOICE = '[type=checkbox],[type=radio],[role=checkbox],[role=radio],[role=switch]'

interface Edit {
  /** The group the choice is in, or the choice itself. */
  field: Element
  leave: () => void
}

/** The choice being clicked without taking focus: the next edit is its own. */
let clicked: Element | undefined
/** Each field edited that way, until something else is pressed or focused. */
const edits = new Map<string, Edit>()

/** Whether focus is on `element` or inside it, in its own document or shadow root. */
export function holdsFocus(element: Element): boolean {
  const active = (element.getRootNode() as Document | ShadowRoot).activeElement
  return !!active && element.contains(active)
}

function onClick(event: Event): void {
  const target = event.composedPath()[0]
  const control = target instanceof Element ? target.closest(CHOICE) : null
  if (!control || holdsFocus(control)) return
  clicked = control
  setTimeout(() => (clicked = undefined))
}

/** `path` was edited: when a click did it without giving focus, it is left once the user moves on. */
export function leaveUnfocused(
  form: { id: string; idOf: (path: string) => string; leaving: (path: string) => () => void },
  path: string,
): void {
  if (!clicked) return
  const field = clicked.closest(`#${CSS.escape(form.idOf(path))}`) ?? clicked
  edits.set(`${form.id} ${path}`, { field, leave: form.leaving(path) })
  clicked = undefined
}

function moveOn(event: Event): void {
  if (!edits.size) return
  // Focused after all: its own `focusout` says when it is left.
  if (event.type === 'focusin')
    for (const [key, { field }] of edits)
      if (field.contains(event.composedPath()[0] as Node)) edits.delete(key)
  const left = [...edits]
  // After the click, which may be on the same field: another box of the group, or its label.
  afterPointer(() => {
    for (const [key, edit] of left)
      if (edits.get(key) === edit) {
        edits.delete(key)
        edit.leave()
      }
  })
}

/** Listens for the mouse button or finger, once, in the browser. A form calls it as it makes inputs. */
export function trackPointer(): void {
  if (listening || typeof document === 'undefined') return
  listening = true
  const on = (names: string, listener: (event: Event) => void) => {
    for (const name of names.split(' ')) document.addEventListener(name, listener, true)
  }
  // A tap moves focus after its `pointerup`, between the `mousedown` and `mouseup` made from it.
  on('pointerdown mousedown', () => void (down = true))
  // A drag may end elsewhere, and a native select or a context menu keeps the release to itself:
  // a key says the press is over.
  on('pointerup pointercancel mouseup dragend keydown', release)
  on('click', onClick)
  on('mousedown focusin', moveOn)
  // A release outside the window may never say so.
  window.addEventListener('blur', release)
}

/**
 * Runs `fn` now, or when the pointer button held down at this moment is released and its click has
 * been handled. A field that loses focus to a mouse press shows its error, the error moves the
 * button, and the press no longer lands on it: the click is lost. Waiting makes the click first.
 */
export function afterPointer(fn: () => void): void {
  if (down) waiting.add(fn)
  else fn()
}
