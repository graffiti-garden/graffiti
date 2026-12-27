# Graffiti Helpers

Graffiti helpers build on top of the [Graffiti API](../api/) to make common
tasks easier. They use the same API across Graffiti implementations.

- [Files](./files/) — Post, retrieve and display files.
- [Streams](./streams/) — Publish and discover live audio and video. The implementation must deliver objects before the publisher deletes them, typically within 250 ms.
