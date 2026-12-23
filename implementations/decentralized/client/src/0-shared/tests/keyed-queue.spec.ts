import { expect, test, vi } from "vitest";
import { KeyedQueue } from "../keyed-queue.js";

test("a busy key holds up only its own tasks, even if the first one fails", async () => {
  const queue = new KeyedQueue<string>();
  const first = Promise.withResolvers<void>();
  const failure = queue.run("a", () => first.promise);
  const next = vi.fn(async () => 2);
  const second = queue.run("a", next);

  expect(await queue.run("b", async () => 3)).toBe(3);
  expect(next).not.toHaveBeenCalled();
  first.reject(new Error("failed"));
  await expect(failure).rejects.toThrow("failed");
  expect(await second).toBe(2);
});

test("every task for the same key runs in order, including repeats", async () => {
  const queue = new KeyedQueue<string>();
  const order: number[] = [];
  const add = (n: number) => queue.run("a", async () => order.push(n));

  await Promise.all([add(1), add(2), add(2), add(3)]);
  expect(order).toEqual([1, 2, 2, 3]);
});

test("closing skips waiting tasks and lets the current task finish", async () => {
  const queue = new KeyedQueue<string>();
  const first = Promise.withResolvers<number>();
  const running = queue.run("a", () => first.promise);
  const next = vi.fn(async () => 2);
  const waiting = queue.run("a", next);
  await queue.run("b", async () => queue.close());
  first.resolve(1);
  expect(await running).toBe(1);
  expect(await waiting).toBeUndefined();
  expect(next).not.toHaveBeenCalled();
});
