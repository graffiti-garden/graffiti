# Graffiti Files

Store files as Graffiti objects.

```ts
import { postFile, getFile, sizeOfFile } from "@graffiti-garden/helper-files";

const input = { file: photo };
const maxSize = await sizeOfFile(graffiti, input, session);
const url = await postFile(graffiti, input, session);
const { file, actor, allowed } = await getFile(
  graffiti, url, ["image/*"], { session, maxSize },
);

// Later, when the file is no longer needed
await graffiti.delete(url, session);
```

| Call | Result |
| --- | --- |
| `postFile(graffiti, { file, allowed? }, session)` | A URL you can include in another post. Accepts a `Blob` or `File`. |
| `getFile(graffiti, url, types?, options?)` | `{ file: Blob, actor, allowed }`. The final argument accepts `{ session?, refresh?, maxSize? }` or a session directly. |
| `sizeOfFile(graffiti, { file, allowed? }, session?)` | An upper bound in bytes on the size of the object `postFile` would post. Pass the posting session for a tighter bound. |

Each file is one object with `{ value: { file, type: file.type }, channels: [], allowed }`.
`File` extends `Blob`, so you can pass a file straight from a file picker.
`getFile` returns a `Blob` with the original MIME type. File names and modification
times stay local.

Omit `types`, pass `undefined` or pass `[]` to accept any file, including one
without a MIME type. For example, `getFile(graffiti, url, [], { session })`
reads a private file of any type. If you supply a nonempty list and none
of the types match, `getFile` throws `GraffitiErrorNotAcceptable`.

## Flushing

Like `graffiti.post`, `postFile` does not flush automatically. Use
`await graffiti.flush(url, session)` as usual to confirm a write.
For example, to make sure a file is available before sharing its URL,
flush the file before posting the link.

```ts
const url = await postFile(graffiti, { file: photo }, session);
await graffiti.flush(url, session);
await graffiti.post({ value: { photo: url }, channels: ["photos"] }, session);
```

## Display a file

The helper comes with a web component to make it easy to display Graffiti files in HTML.
Register it like this:

```js
import { defineGraffitiFile } from "@graffiti-garden/helper-files";
defineGraffitiFile(graffiti);
```

Then use it in your HTML with the Graffiti object URL of some posted file:

```html
<graffiti-file
  url="…"
  accept="image/*, video/mp4, audio/*"
  max-size="1000000"
  alt="A heron in the reeds"
  width="320"
></graffiti-file>
```

The element renders images, audio, video, HTML, and PDFs.
Other types are rendered with a download link.
You can use the arguments `url`, `accept`, `max-size`, and `refresh`,
corresponding to their arguments in `getFile`.
Omit `accept` or use `accept=""` to accept any file.

Most other attributes, like `alt` and `width`, pass through to the native element, with some exceptions.
The ID and inline event handlers stay on `<graffiti-file>`. The file itself
determines the source and MIME type, so `src`, `srcset`, `srcdoc`, `href`,
`data` and `type` stay on `<graffiti-file>` too.

HTML files open in an iframe with `sandbox=""` by default.
Set `sandbox` on `<graffiti-file>` to choose the
permissions. Changing them reloads the iframe using the same file.

`el.session` can be set in JavaScript for private files, and
`el.accept` can be given an actual list as with `getFile` rather than
just a comma-separated string.
Read failures dispatch an `error` event with the exception in `event.detail`.
