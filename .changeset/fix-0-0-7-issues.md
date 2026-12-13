---
'vael-form': patch
---

## Fixes

- **A list's own error on submit:** a failed submit whose first error is a list's own, such as `z.array(...).min(1, 'Add an option')` on an empty list, now focuses the element `attrs.options` is on (a `<fieldset>` or `role="group"` around the rows), so a screen reader reads the error it is described by. Before, an empty list had nothing to focus, so nothing was focused or read. A list with rows still focuses its first enabled control.
- **A reset field is not a change:** a field with no default that is reset, or a value with a key set to `undefined`, now compares equal to one without the key, so the form is clean again.
- **A shorter list forgets its rows:** touched, shown and server state of rows a shorter list no longer has is dropped when the list shrinks through `setValue`, `setValues` or `length`, so a row added later doesn't inherit it.
- **A row's label:** a list's row (`tags.0`) is named after its list in messages, not after its index.
- **A burst that ends where it began:** a `watch` with `debounce` no longer runs its handler when the value is back where it started.
- **Watching after the first watcher goes away:** the shared watcher is detached from the scope of the component that watched first, so other watchers keep running when that component unmounts.
- **Rules on a union branch not picked:** a rule on a field of the branch that isn't active no longer runs or blocks the submit, as the field's value isn't submitted.
- **ArkType 3:** its messages use your catalog again. ArkType 3 dropped the property name from its text and reports a choice between fixed values (`"'a' | 'b'"`) as one issue; both now read as they do in ArkType 2, so `'string >= 3'` gives `tooSmall.string` and an empty choice gives the required message. Before, every ArkType 3 message showed the library's own English text.
- **Vapor on Vue 3.6.0-rc.17 and later:** a form made in a Vapor component takes its ids from `useId()` again, and `useField` in a Vapor child finds the form above it. Vue renamed the call vael-form used to tell it is inside a component, so on those versions a Vapor form acted as if made outside one, and bundlers warned that `useInstanceOption` will always be undefined.
