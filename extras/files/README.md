# Graffiti Files

Store a Blob as an ordinary Graffiti object and share its URL.

```ts
import { postFile, getFile, deleteFile } from "@graffiti-garden/files";

const url = await postFile(graffiti, { file: photo }, session);
const { file, actor, allowed } = await getFile(graffiti, url, {
  types: ["image/*"],
  maxBytes: 24_000,
});

// Later, when the file is no longer needed
await deleteFile(graffiti, url, session);
```

To migrate from `postMedia`, `getMedia` and `deleteMedia`, pass `graffiti` first
and rename `data` to `file` on input and output. Existing media URLs still need
the original API.

| Call | Result |
| --- | --- |
| `postFile(graffiti, { file, allowed? }, session)` | A URL you can immediately include in another post. Accepts a `Blob` or `File`. |
| `getFile(graffiti, url, accept, options?)` | `{ file: Blob, actor, allowed }`. Pass `{}` to accept any file. The final argument accepts `{ session?, refresh?, maxSize? }` or a session directly. |
| `deleteFile(graffiti, url, session)` | Checks the file schema before deleting the object. Resolves to `void`. |

Each file is one object with `{ value: { file, type: file.type }, channels: [], allowed }`.
`File` extends `Blob`, so you can pass a file straight from a file picker.
`getFile` returns a `Blob` with the original MIME type. File names and modification
times stay local. Both writes await `graffiti.flush`.

`GraffitiFileAccept` supports `types` and `maxBytes`. The byte limit checks the
file after reading it. Use `options.maxSize` to limit the entire Graffiti object,
including metadata. Import `GraffitiErrorNotAcceptable` and `GraffitiErrorTooLarge`
from `@graffiti-garden/files` when checking these errors with `instanceof`.

**Current limit** — Decentralized caps the encoded object at 32 KiB, including
metadata. Larger files work with Local.

## Display a file

Register the element once per page.

```js
import { defineGraffitiGetFile } from "@graffiti-garden/files";
defineGraffitiGetFile(graffiti);
```

Use the URL returned by `postFile` in place of `…`.

```html
<graffiti-get-file
  url="…"
  accept="image/*, video/mp4, audio/*"
  max-bytes="1000000"
  alt="A heron in the reeds"
  width="320"
></graffiti-get-file>
```

The element renders images, audio, video, HTML and PDFs, with a download link
for other types. It uses `url`, `accept`, `max-bytes` and `refresh` to read the
file. All other attributes pass through to the native element. Use `alt=""`
for a decorative image. HTML files open in an iframe with `sandbox=""` by
default. Set `sandbox` on `<graffiti-get-file>` to choose the permissions.

In JavaScript, set `element.url` and, for private files, `element.session`.
`element.accept` takes the same object as `getFile`. Use the boolean `refresh`
attribute to request a fresh read. Read failures dispatch an `error` event
with the exception in `event.detail`.
