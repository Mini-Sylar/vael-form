---
'vael-form': patch
---

## Fixes

- **Security: a `"__proto__"` key in loaded data stays data.** Values loaded from JSON through `defaultValues`, `reset()`, `setValues()` or a `v-model` write keep a `"__proto__"` key as an ordinary key. Before, it became the prototype of the form's values, so a field the data never had (`values.isAdmin`) could read as set. `Object.prototype` was never changed.
