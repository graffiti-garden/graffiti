# Graffiti Files

Read and display files stored as ordinary Graffiti objects.

## Post a file

Use `graffiti.post` with a `Blob` or a `File` from a file picker. Graffiti stores
only the bytes, so include the MIME type alongside them. File names and
modification times stay local.

```ts
const post = { value: { file, type: file.type }, channels: [] };
const { url } = await graffiti.post(post, session);

// Make sure the file is available before sharing its URL.
await graffiti.flush(url, session);
await graffiti.post({ value: { photo: url }, channels: ["photos"] }, session);
```

For a private file, set `allowed` on both the file and the post that links to it.
Use `await graffiti.sizeOf(post, session)` for an upper bound in bytes before
posting and `await graffiti.delete(url, session)` to delete the file.

## Read a file

`fileSchema(types?)` returns a JSON Schema that requires the file bytes in
`value.file` and the MIME type in `value.type`.

```ts
import { fileSchema } from "@graffiti-garden/helper-files";

const object = await graffiti.get(url, fileSchema(["image/*"]), { session });
const { value } = object;
```

Use exact MIME types or wildcards, e.g. `fileSchema(["image/*", "application/pdf"])`.
Matching ignores case and parameters such as `charset=utf-8`. Omit the list
or pass `[]` to accept any file, including one without a MIME type.
If the object doesn't match, `graffiti.get` throws `GraffitiErrorSchemaMismatch`.

`value.file` is a `Blob`. You can read it directly with `await value.file.text()`
or `await value.file.arrayBuffer()`. If you need a `Blob` with its original MIME
type, use `value.file.slice(0, value.file.size, value.type)`.

Use `graffiti.discover(channels, fileSchema(["image/*"]))` to find images
posted directly to those channels. In the posting example above, only the
link was posted to `"photos"`. Read the image using the URL in `value.photo`.

## Display a file

Put the elements that display the file inside `<graffiti-file>`. Set attributes,
styles and event listeners directly on those elements.

```html
<graffiti-file id="photo">
  <img alt="A heron in the reeds" width="320">
  <a download="heron.jpg">Download photo</a>
</graffiti-file>
```

Register the web component and set its `object` property to the object
you got from `graffiti.get` or from a `graffiti.discover` result. The component
displays that object without fetching it again.

```js
import { defineGraffitiFile } from "@graffiti-garden/helper-files";

defineGraffitiFile();
document.querySelector("#photo").object = object;
```

The component restores the MIME type and creates one browser URL for all
its children. It releases the URL when you replace the object, clear it
with `null` or `undefined`, or remove the component.

| Child | Attribute set by `<graffiti-file>` |
| --- | --- |
| `<img>`, `<audio>`, `<video>` | `src` |
| `<a download>` | `href` |
| `<iframe sandbox>` | `src` |
| `<object type="application/pdf">` | `data` for PDF files |

An iframe must have a `sandbox` attribute. Leave it empty for untrusted HTML.
The helper won't set `src` if both `allow-scripts` and `allow-same-origin` are enabled.

### Video with a poster

Nest two components to supply different files to the same element. The outer
component sets the video's `src`. The inner one sets its `poster`.

```html
<graffiti-file id="movie">
  <graffiti-file id="cover" attribute="poster">
    <video controls playsinline></video>
  </graffiti-file>
</graffiti-file>
```

```js
const [movie, cover] = await Promise.all([
  graffiti.get(movieUrl, fileSchema(["video/*"])),
  graffiti.get(coverUrl, fileSchema(["image/*"])),
]);
document.querySelector("#movie").object = movie;
document.querySelector("#cover").object = cover;
```

### With Vue

Register `<graffiti-file>` before mounting your app. With the
[Graffiti Vue plugin](../../plugins/vue), pass it the object from `<graffiti-get>`.

```html
<graffiti-get :url="url" :schema="fileSchema(['image/*'])" v-slot="{ object }">
  <graffiti-file :object="object">
    <img alt="A heron in the reeds" loading="lazy">
  </graffiti-file>
</graffiti-get>
```
