import { test } from "node:test";
import assert from "node:assert/strict";
import { computeRetryDelayMs, DEFAULT_RETRY_DELAYS_MS } from "./scheduler.js";

test("computeRetryDelayMs schedules retries before the next regular digest", () => {
  const now = new Date("2026-12-08T18:00:10Z");
  const nextRegular = new Date("2026-12-09T09:00:00Z");

  assert.equal(computeRetryDelayMs(0, nextRegular, now), DEFAULT_RETRY_DELAYS_MS[0]);
  assert.equal(computeRetryDelayMs(1, nextRegular, now), DEFAULT_RETRY_DELAYS_MS[1]);
  assert.equal(computeRetryDelayMs(2, nextRegular, now), DEFAULT_RETRY_DELAYS_MS[2]);
  assert.equal(computeRetryDelayMs(3, nextRegular, now), null);
});

test("computeRetryDelayMs returns null if the retry would land at or after the next regular digest", () => {
  const now = new Date("2026-12-09T08:56:00Z");
  const nextRegular = new Date("2026-12-09T09:00:00Z");

  // 5 minutes > 4 minutes remaining -> skip retry and wait for the regular digest
  assert.equal(computeRetryDelayMs(0, nextRegular, now), null);
});
