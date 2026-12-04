import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AbortedError, EventQueue, TimeoutError } from "../src/util/event-queue.js";

describe("EventQueue", () => {
  it("returns queued items in order", async () => {
    const q = new EventQueue<number>();
    q.push(1);
    q.push(2);
    assert.equal(await q.take(100), 1);
    assert.equal(await q.take(100), 2);
  });

  it("waits for items pushed later", async () => {
    const q = new EventQueue<string>();
    setTimeout(() => q.push("late"), 10);
    assert.equal(await q.take(1000), "late");
  });

  it("times out with a descriptive error", async () => {
    const q = new EventQueue<string>();
    await assert.rejects(q.take(20, undefined, "the reply"), (err: Error) => {
      assert.ok(err instanceof TimeoutError);
      assert.match(err.message, /waiting for the reply/);
      return true;
    });
  });

  it("rejects when aborted, before or while waiting", async () => {
    const q = new EventQueue<string>();
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(q.take(1000, pre.signal), AbortedError);

    const during = new AbortController();
    setTimeout(() => during.abort(), 10);
    await assert.rejects(q.take(1000, during.signal), AbortedError);
  });
});
