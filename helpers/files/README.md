# Graffiti Files

Read and display files stored as Graffiti objects.

## Post a file

By convention, a file is a Graffiti object with value `{ file, type }`, where `file`
is a [`Blob`](https://developer.mozilla.org/en-US/docs/Web/API/Blob) or a
[`File`](https://developer.mozilla.org/en-US/docs/Web/API/File), which might be received from a file picker.

```js
const file = input.files[0]; // Get file from <input type="file">

// Graffiti only maintains bytes in a Blob/File, so type must be kept explicitly
const post = { value: { file, type: file.type }, channels: [] };
const { url } = await graffiti.post(post, session);

// Flush so the file is available before sharing its URL.
await graffiti.flush(url, session);

// Another smaller object points to the file by its URL
await graffiti.post({ value: { photo: url, alt: "A picture of..." }, channels: ["photos"] }, session);
```

## Read a file

`fileSchema(types?)` returns a JSON Schema for Graffiti files.
The file type is matched against the list of MIME types, if provided, otherwise any file is accepted.

```ts
import { fileSchema } from "@graffiti-garden/helper-files";

const object = await graffiti.get(url, fileSchema(["image/*", "application/pdf"]), { session });
const { value } = object;
```

## Display a file

`fileBlobUrl(object)` returns a temporary browser URL for the file, or
`undefined` if the object is `null` or `undefined`.

```js
import { fileBlobUrl } from "@graffiti-garden/helper-files";

const link = document.querySelector("a[download]");
link.graffitiFile = object.value.file; // Keep the Blob alive with the link.
link.href = fileBlobUrl(object);
```

Keep the object or its original `Blob` for as long as you use the browser URL,
otherwise the URL will be revoked by the garbage collector.

### With Vue

With the [Graffiti Vue plugin](../../plugins/vue), simply do:

```html
<graffiti-get :url="url" :schema="fileSchema(['image/*'])" v-slot="{ object }">
  <img :src="fileBlobUrl(object)" alt="A heron in the reeds" loading="lazy">
</graffiti-get>
```

Vue handles the lifecycle work of keeping the object alive itself.

With `v-if` you can display multiple file types:

```html
<graffiti-get
  :url="url"
  :schema="fileSchema(['image/*', 'application/pdf'])"
  v-slot="{ object }"
>
  <template v-if="object">
    <img
      v-if="object.value.type.trimStart().toLowerCase().startsWith('image/')"
      :src="fileBlobUrl(object)"
      alt="Preview"
    >
    <object v-else :data="fileBlobUrl(object)" type="application/pdf"></object>
    <a :href="fileBlobUrl(object)" download>Download</a>
  </template>
</graffiti-get>
```

And you can bind to multiple properties to different file URLs:

```html
<video :src="fileBlobUrl(movie)" :poster="fileBlobUrl(cover)" controls></video>
```
