import { test } from "node:test";
import assert from "node:assert/strict";
import { chatCompletion } from "./llmClient.js";

test("chatCompletion sends per-model max_tokens, optional reasoning_effort, and system message", async () => {
  const originalFetch = globalThis.fetch;
  const capturedBodies: Array<Record<string, unknown>> = [];

  globalThis.fetch = (async (_input, init) => {
    capturedBodies.push(JSON.parse(String(init?.body || "{}")));
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  try {
    await chatCompletion(
      "user payload",
      {
        llmApiUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        llmModel: "gemini-3.5-flash",
        llmApiKey: "test-key",
        maxTokens: 16000,
        reasoningEffort: "low",
      },
      { systemPrompt: "system instructions" },
    );

    await chatCompletion("vision payload", {
      llmApiUrl: "https://example.test/v1/chat/completions",
      llmModel: "flash-lite",
      llmApiKey: "test-key",
      maxTokens: 4096,
      reasoningEffort: "",
    });
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(capturedBodies.length, 2);
  assert.equal(capturedBodies[0]?.max_tokens, 16000);
  assert.equal(capturedBodies[0]?.reasoning_effort, "low");
  assert.deepEqual(capturedBodies[0]?.messages, [
    { role: "system", content: "system instructions" },
    { role: "user", content: "user payload" },
  ]);

  assert.equal(capturedBodies[1]?.max_tokens, 4096);
  assert.equal("reasoning_effort" in capturedBodies[1]!, false);
  assert.deepEqual(capturedBodies[1]?.messages, [{ role: "user", content: "vision payload" }]);
});
