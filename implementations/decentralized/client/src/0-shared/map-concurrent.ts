/**
 * Run up to `limit` operations and yield each result as soon as it is ready.
 * A slow input or operation never holds up a completed result. A paused
 * consumer bounds the work too, since completed results still occupy a slot.
 */
export async function* mapConcurrent<T, U>(
  items: AsyncIterable<T> | Iterable<T>,
  limit: number,
  map: (item: T) => Promise<U>,
) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Invalid limit");

  const source =
    Symbol.asyncIterator in items
      ? items[Symbol.asyncIterator]()
      : items[Symbol.iterator]();
  // Wait for either another input or a finished operation. Each promise
  // reports once, even when another operation stays pending for a long time.
  type Event = { input: IteratorResult<T> } | { output: U } | { error: unknown };
  const ready: Event[] = [];
  let wake: (() => void) | undefined;
  function enqueue(event: Event) {
    ready.push(event);
    wake?.();
  }
  const failed = (error: unknown) => enqueue({ error });

  let reading = false;
  let exhausted = false;
  let running = 0;
  try {
    while (!exhausted || running) {
      if (!exhausted && !reading && running < limit && !ready.length) {
        reading = true;
        Promise.resolve(source.next()).then((input) => enqueue({ input }), failed);
      }
      if (!ready.length)
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      const event = ready.shift()!;
      if ("error" in event) throw event.error;
      if ("input" in event) {
        reading = false;
        if (event.input.done) {
          exhausted = true;
          continue;
        }
        running++;
        map(event.input.value).then((output) => enqueue({ output }), failed);
      } else {
        running--;
        yield event.output;
      }
    }
  } finally {
    if (!exhausted) {
      const closing = Promise.resolve(source.return?.());
      // Async generators queue return() behind a pending next(). The caller
      // can stop without waiting for a slow source to produce another item.
      if (reading) void closing.catch(() => {});
      else await closing;
    }
  }
}
