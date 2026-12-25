import { describe, expect, test, vi } from "vitest";
import { mapConcurrent } from "../map-concurrent.js";

async function* numbers() {
  yield 1;
  yield 2;
  yield 3;
}

describe("mapConcurrent", () => {
  test("reuses a free slot while an earlier operation is still running", async () => {
    const first = Promise.withResolvers<number>();
    const second = Promise.withResolvers<number>();
    const map = vi.fn(async (n: number) =>
      n === 1 ? first.promise : n === 2 ? second.promise : n,
    );
    const results = mapConcurrent(numbers(), 2, map);
    const next = results.next();
    try {
      await vi.waitFor(() => expect(map).toHaveBeenCalledTimes(2));
      second.resolve(2);
      expect(await next).toEqual({ done: false, value: 2 });
      // Don't start more work until the caller asks for another result.
      expect(map).toHaveBeenCalledTimes(2);
      expect(await results.next()).toEqual({ done: false, value: 3 });
      first.resolve(1);
      expect(await results.next()).toEqual({ done: false, value: 1 });
      expect((await results.next()).done).toBe(true);
    } finally {
      first.resolve(1);
      second.resolve(2);
      await results.return();
    }
  });

  test("closing does not wait for a blocked source or map another input", async () => {
    const later = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    async function* items() {
      try {
        yield 1;
        await later.promise;
        yield 2;
      } finally {
        closed.resolve();
      }
    }
    const map = vi.fn(async (n: number) => n);
    const results = mapConcurrent(items(), 2, map);
    try {
      expect((await results.next()).value).toBe(1);
      await results.return();
    } finally {
      later.resolve();
    }
    await closed.promise;
    expect(map).toHaveBeenCalledOnce();
  });

  test("propagates a failed input while work is still pending", async () => {
    const failure = new Error("Source failed");
    const first = Promise.withResolvers<number>();
    async function* items() {
      yield 1;
      throw failure;
    }
    const results = mapConcurrent(items(), 2, () => first.promise);
    try {
      await expect(results.next()).rejects.toBe(failure);
      expect((await results.next()).done).toBe(true);
    } finally {
      // The abandoned operation must not cause an unhandled rejection.
      first.reject(new Error("Late failure"));
    }
  });

  test.each(["resume", "close"])(
    "observes a rejection while paused before %s",
    async (action) => {
      const first = Promise.withResolvers<number>();
      const failure = new Error("Failed operation");
      const results = mapConcurrent(numbers(), 2, async (n) =>
        n === 1 ? first.promise : n,
      );
      expect((await results.next()).value).toBe(2);
      first.reject(failure);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (action === "resume") await expect(results.next()).rejects.toBe(failure);
      await results.return();
    },
  );
});
