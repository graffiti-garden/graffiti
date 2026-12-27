# Graffiti Files

Read and display files stored as ordinary Graffiti objects.

## Post a file

Use `graffiti.post` with a `Blob` or a `File` from a file picker. Graffiti stores
only the bytes, so include the MIME type alongside them. File names and
modification times stay local.

```ts
const object = { value: { file, type: file.type }, channels: [] };
const { url } = await graffiti.post(object, session);

// Make sure the file is available before sharing its URL.
await graffiti.flush(url, session);
await graffiti.post({ value: { photo: url }, channels: ["photos"] }, session);
```

For a private file, set `allowed` on both the file and the post that links to it.
Use `await graffiti.sizeOf(object, session)` for an upper bound in bytes before
posting and `await graffiti.delete(url, session)` to delete the file.

## Read a file

```ts
import { getFile } from "@graffiti-garden/helper-files";

const { file, actor, allowed } = await getFile(graffiti, url, ["image/*"], { session });
```

`getFile(graffiti, url, types?, options?)` returns the file as a `Blob` with its
original MIME type, along with the object's `actor` and `allowed` list.
The final argument accepts `{ session?, refresh?, maxSize? }` or a session directly.

Omit `types`, pass `undefined` or pass `[]` to accept any file, including one
without a MIME type. For example, `getFile(graffiti, url, [], { session })`
reads a private file of any type. If you supply a nonempty list and none
of the types match, `getFile` throws `GraffitiErrorNotAcceptable`.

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
