# Graffiti Files

Store files as ordinary Graffiti objects.

```ts
import { postFile, getFile, sizeOfFile } from "@graffiti-garden/files";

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
of the types match, `getFile` throws `GraffitiErrorNotAcceptable` from
`@graffiti-garden/files`.

`sizeOfFile` calls `graffiti.sizeOf` before posting. Without a session the
bound may be `Infinity`. As with `graffiti.get`, `maxSize` limits the whole
object visible to the reader, including metadata. If the object exceeds
the limit, `getFile` throws `GraffitiErrorNotFound` from `@graffiti-garden/api`.

## Flushing

`postFile` and `graffiti.delete` do not flush automatically. To wait for storage
to confirm either write, call `await graffiti.flush(url, session)` afterward.

For example, to make sure a file is available before sharing its URL,
flush the file before posting the link.

```ts
const url = await postFile(graffiti, { file: photo }, session);
await graffiti.flush(url, session);
await graffiti.post({ value: { photo: url }, channels: ["photos"] }, session);
```

## Display a file

Register the element once per page.

```js
import { defineGraffitiFile } from "@graffiti-garden/files";
defineGraffitiFile(graffiti);
```

Use the URL returned by `postFile` in place of `…`.

```html
<graffiti-file
  url="…"
  accept="image/*, video/mp4, audio/*"
  max-size="1000000"
  alt="A heron in the reeds"
  width="320"
></graffiti-file>
```

The element renders images, audio, video, HTML and PDFs, with a download link
for other types. It uses `url`, `accept`, `max-size` and `refresh` to read the
file. Omit `accept` or use `accept=""` to accept any file.

Other attributes pass through to the native element, with two exceptions.
The ID and inline event handlers stay on `<graffiti-file>`. The file itself
determines the source and MIME type, so `src`, `srcset`, `srcdoc`, `href`,
`data` and `type` stay on `<graffiti-file>` too.

Use `alt=""` for a decorative image. HTML files open in an iframe with
`sandbox=""` by default. Set `sandbox` on `<graffiti-file>` to choose the
permissions. Changing them reloads the iframe using the same file.

In JavaScript, set `element.url` and, for private files, `element.session`.
`element.accept` takes the same list of MIME types as `getFile` or a
comma-separated string. Set `element.maxSize` to limit the object size in
bytes. Use the boolean `refresh` attribute to request a fresh read. Read
failures dispatch an `error` event with the exception in `event.detail`.
