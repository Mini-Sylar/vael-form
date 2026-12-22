---
'vael-form': patch
---

## Fixes

- **A tap on Submit is no longer lost on a phone:** leaving a field with a tap now waits for the tap to land before its error shows, as it already did with a mouse. Before, the error could move the button in the middle of the tap, so the form wasn't submitted.
- **Switching tab or window isn't leaving a field:** a field that still has focus when the window loses it no longer counts as left, so its error waits until focus really moves on. Safari's AutoFill popup can take focus the same way, one letter into an email.
- **Checkboxes, radios and switches in Safari:** Safari gives them no focus when they are clicked, so a field or group changed with the mouse never counted as left and showed its error only on submit. It is now left when something else is pressed or focused, and moving between the boxes of one group isn't leaving it.
- **An error after a native select or a context menu:** those keep the mouse release to themselves, so a field left with Tab afterwards showed its error only at the next click. It now shows at once.
- **`on: 'blur'` rules with an async schema:** a rule on a field left while the schema was still checking it, or before the rules had loaded, was skipped until the next blur or the submit. It now runs as soon as the schema is done.
- **`oldValue` in a debounced `watch`:** a burst of changes that starts from `undefined` or `null` now reports that as `oldValue`, and one that ends back there doesn't run the handler. Before, `oldValue` was a value from the middle of the burst.
- **`msg()` with a sentence as its key:** `msg('Email is required')` now looks up the whole key. Before, only the text up to the first space was used.

## Faster and lighter

- **Less memory per field:** a field makes its parts when they are first read. A form of 20 inputs takes about a quarter less memory.
- **Less work per keystroke and per blur:** a keystroke no longer looks for missing groups in a schema's plain fields, and leaving a field no longer makes every valid field check its errors again.
- **Long lists full of errors:** whether a field is `valid`, and whether its error shows, is now one lookup instead of a look through every error in the form. With 1000 errors it is 3 to 4 times faster.
- **Long lists mount faster:** rows of plain fields are no longer searched for missing groups, and fields share what they were each given a copy of. A list of 1000 rows is ready about a quarter sooner and takes about a quarter less memory.
- **Quicker lists:** a row's fields are kept with the row, so finding `item.field.name` again takes no path. With 1000 rows, typing is about 18% faster, and adding or removing a row about 20%.
- **One reading per schema:** forms made with the same schema, such as a dialog opened again, share what was read from it.
- **A smaller core:** under 10,000 bytes gzipped, and the library's private members now minify in your app.
