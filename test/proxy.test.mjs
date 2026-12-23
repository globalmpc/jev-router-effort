import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  createCatalog,
  sanitizeSchema,
  newTurnPrompt,
  applyTier,
  claudeModels,
  conversationKey,
  sessionOf,
  startProxy,
  claudeEffort,
  routingNotice,
  prependRoutingNotice,
  stripClaudeNotes,
} from "../src/proxy.mjs";

test("only the sentinel model is routed", () => {
  assert.equal(isAuto("jev-router"), true);
  assert.equal(isAuto("claude-opus-4-6"), false, "a model the user picked is theirs");
  assert.equal(isAuto("claude-haiku-4-5-20251001"), false, "internal Haiku calls pass through");
  assert.equal(isAuto(undefined), false);
});

test("the sentinel is not mistaken for a real tier", () => {
  assert.equal(tierOf("jev-router"), null);
});
import { tierOf, isAuto } from "../src/config.mjs";
import { writeDecision, writeStatus, readStatus, pruneStale, writeStatusFile, STATUS_DIR } from "../src/status.mjs";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { taskProfile } from "../src/evidence-policy.mjs";
import { formatExplanation } from "../src/explain.mjs";

test("reads the session id out of Claude Code's metadata", () => {
  const sid = "11111111-2222-4333-8444-555555555555";
  assert.equal(sessionOf({ metadata: { user_id: JSON.stringify({ session_id: sid }) } }), sid);
  assert.equal(sessionOf({ metadata: { user_id: "not-json" } }), "");
  assert.equal(sessionOf({}), "");
});

test("status round-trips per session and misses cleanly", () => {
  const sid = `test-${process.pid}`;
  writeStatus(sid, { tier: "opus", confidence: 0.87, reason: "jev" });
  assert.deepEqual(readStatus(sid), { tier: "opus", confidence: 0.87, reason: "jev" });
  assert.equal(readStatus("no-such-session"), null);
  assert.doesNotThrow(() => writeStatus("", { tier: "opus" }));
});

test("status files are private to their owner", { skip: process.platform === "win32" }, () => {
  const sid = `perm-${process.pid}`;
  writeStatus(sid, { tier: "opus" });
  assert.equal(statSync(STATUS_DIR).mode & 0o777, 0o700);
  assert.equal(statSync(join(STATUS_DIR, `${sid}.json`)).mode & 0o777, 0o600);
});

test("stale status files are pruned and fresh ones kept", () => {
  mkdirSync(STATUS_DIR, { recursive: true });
  const stale = join(STATUS_DIR, `stale-${process.pid}.json`);
  const fresh = join(STATUS_DIR, `fresh-${process.pid}.json`);
  writeFileSync(stale, "{}");
  writeFileSync(fresh, "{}");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  utimesSync(stale, old, old);
  assert.ok(pruneStale() >= 1);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
});

test("routing status retains the exact recent Jev exchanges", () => {
  const sid = `history-${process.pid}`;
  writeDecision(sid, { prompt: "first", jev: { request: { id: 1 }, response: { confidence: 0.6 } } });
  writeDecision(sid, { prompt: "second", jev: { request: { id: 2 }, response: { confidence: 0.8 } } });
  const status = readStatus(sid);
  assert.equal(status.prompt, "second");
  assert.deepEqual(status.history.map(({ prompt }) => prompt), ["first", "second"]);
  assert.equal(status.history[0].jev.response.confidence, 0.6);
});

test("recognises older model versions within a tier", () => {
  assert.equal(tierOf("claude-sonnet-4-6"), "sonnet");
  assert.equal(tierOf("claude-sonnet-5-5"), "sonnet");
  assert.equal(tierOf("claude-haiku-4-5-20251001"), "haiku");
  assert.equal(tierOf("claude-opus-4-1"), "opus");
  assert.equal(tierOf("claude-fable-5-1[1m]"), "fable");
  assert.equal(tierOf("gpt-9"), null);
  assert.equal(tierOf(undefined), null);
});

test("keeps available Claude model versions as separate Jev choices", () => {
  assert.deepEqual(
    claudeModels([
      { id: "claude-opus-5-5", display_name: "Claude Opus 5" },
      { id: "claude-opus-4-8", display_name: "Claude Opus 4.8" },
    ]).map(({ id, tier }) => ({ id, tier })),
    [
      { id: "claude-opus-5-5", tier: "opus" },
      { id: "claude-opus-4-8", tier: "opus" },
    ],
  );
});

test("Claude proxy sends exact account models to Jev and routes the chosen version", async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url.startsWith("/v1/models")) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({
          data: [
            { id: "claude-opus-5-5", display_name: "Claude Opus 5" },
            { id: "claude-opus-4-8", display_name: "Claude Opus 4.8" },
            { id: "claude-sonnet-5-5", display_name: "Claude Sonnet 5" },
          ],
        }));
      }
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.setHeader("content-type", "application/json");
      res.end('{"id":"msg_1","type":"message","model":"claude-opus-4-8"}');
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());

  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async ({ models }) => {
      assert.deepEqual(models.map((model) => model.id), [
        "claude-opus-5-5",
        "claude-opus-4-8",
        "claude-sonnet-5-5",
      ]);
      return { choice: "claude-opus-4-8", confidence: 0.91, ms: 1 };
    },
  });
  t.after(close);

  await fetch(`http://127.0.0.1:${port}/v1/models`).then((response) => response.json());
  await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "jev-router",
      tools: [{ name: "Bash" }],
      messages: [{ role: "user", content: "debug this race" }],
    }),
  });

  assert.equal(seen[0].model, "claude-opus-4-8");
});

test("Claude routes effort with the model and pins it across tool continuations", async (t) => {
  const sent = [];
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    sent.push(JSON.parse(raw));
    res.setHeader("content-type", "application/json");
    res.end('{"id":"msg_1","type":"message","model":"claude-sonnet-5-5"}');
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  let calls = 0;
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async ({ efforts, currentEffort }) => {
      calls++;
      assert.deepEqual(efforts, ["low", "medium", "high"]);
      assert.equal(currentEffort, "high");
      return { choice: "claude-sonnet-5-5", confidence: 0.8, effort: "low", effortConfidence: 0.9 };
    },
  });
  t.after(close);
  const post = (messages, model = "jev-router") => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, tools: [{ name: "Bash" }], output_config: { effort: "high" }, messages }),
  });
  const first = [{ role: "user", content: "fix this" }];
  await (await post(first)).text();
  await (await post([...first, { role: "assistant", content: [{ type: "tool_use", id: "t", name: "Bash" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "done" }] }])).text();
  await (await post(first, "claude-opus-5-5")).text();
  assert.equal(calls, 1);
  assert.deepEqual(sent.map((body) => body.output_config.effort), ["low", "low", "high"]);
  assert.deepEqual(sent.map((body) => body.model), ["claude-sonnet-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
});

test("Claude effort falls back to the client setting and omits effort for Haiku", () => {
  assert.equal(claudeEffort("sonnet", "unknown", "medium"), "medium");
  assert.equal(claudeEffort("opus", null, "max"), "max");
  assert.equal(claudeEffort("opus", null, "unsupported"), null);
  assert.equal(claudeEffort("haiku", "low", "high"), null);
  assert.match(routingNotice({ model: "claude-haiku-4-5-20251001", effort: null, confidence: 0.65, reason: "jev" }), /effort n\/a/);
  assert.match(routingNotice({ model: "claude-sonnet-5-5", effort: null, confidence: 0.65, reason: "jev" }), /effort unset/);
});

test("routing notice prefixes the first real text without corrupting tool blocks", async () => {
  const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const input = [
    frame("message_start", { message: { id: "msg_1" } }),
    frame("content_block_start", { index: 0, content_block: { type: "tool_use", id: "tool_1" } }),
    frame("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } }),
    frame("content_block_stop", { index: 0 }),
    frame("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
    frame("content_block_delta", { index: 1, delta: { type: "text_delta", text: "Done." } }),
    frame("content_block_stop", { index: 1 }),
    frame("message_stop", {}),
  ].join("");
  const stream = prependRoutingNotice("[Jev] routed this turn to claude-sonnet-5-5 (effort auto → low).");
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  stream.write(Buffer.from(input.slice(0, 23)));
  stream.end(Buffer.from(input.slice(23)));
  await new Promise((resolve) => stream.on("end", resolve));
  const events = Buffer.concat(chunks).toString().trim().split(/\n\n/)
    .map((part) => JSON.parse(part.split("\n").find((line) => line.startsWith("data: ")).slice(6)));
  assert.deepEqual(events.map((event) => event.type), [
    "message_start", "content_block_start", "content_block_delta", "content_block_stop",
    "content_block_start", "content_block_delta", "content_block_stop", "message_stop",
  ]);
  assert.equal(events[2].delta.partial_json, "{}");
  assert.equal(events[5].delta.text, "[Jev] routed this turn to claude-sonnet-5-5 (effort auto → low).\nDone.");
  assert.deepEqual(events.slice(1, 4).map((event) => event.index), [0, 0, 0]);
  assert.deepEqual(events.slice(4, 7).map((event) => event.index), [1, 1, 1]);
});

test("Claude proxy shows the routing decision before the model's first streamed block", async (t) => {
  const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const upstream = http.createServer(async (req, res) => {
    assert.equal(req.headers["accept-encoding"], undefined, "routed SSE must remain uncompressed");
    for await (const _chunk of req) { /* Drain request. */ }
    res.setHeader("content-type", "text/event-stream");
    res.write(frame("message_start", { message: { id: "msg_1", model: "claude-sonnet-5-5" } }));
    res.write(frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
    res.write(frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done." } }));
    res.write(frame("content_block_stop", { index: 0 }));
    res.end(frame("message_stop", {}));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-sonnet-5-5", effort: "low", confidence: 0.91 }),
  });
  t.after(close);
  const response = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", "accept-encoding": "gzip, br" },
    body: JSON.stringify({ model: "jev-router", stream: true, tools: [{ name: "Bash" }],
      messages: [{ role: "user", content: "hello" }] }),
  });
  const data = await response.text();
  const deltas = [...data.matchAll(/^data: (\{.*\})$/gm)]
    .map(([, json]) => JSON.parse(json)).filter((event) => event.type === "content_block_delta");
  assert.equal(response.status, 200);
  assert.match(deltas[0].delta.text, /^\[Jev\] routed this turn to claude-sonnet-5/);
  assert.match(deltas[0].delta.text, /\nDone\.$/);
  assert.equal(deltas[0].index, 0);
});

test("history loses stacked Jev notes but keeps real content, tool blocks and user text", () => {
  const notice = routingNotice({ model: "claude-opus-5-5", effort: "high", confidence: 0.83, reason: "jev", capabilities: "skill docs (recommended)" });
  const fake = "[Jev] routed this turn to claude-opus-5-5 (jev, confidence 0.41, effort auto → high).";
  const thinking = { type: "thinking", thinking: "plan", signature: "sig" };
  const tool = { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } };
  const body = {
    messages: [
      { role: "user", content: "[Jev] routed this turn to x (quoted by the user)." },
      { role: "assistant", content: [thinking, { type: "text", text: `${notice}\n${fake}\n${fake}\n\n    indented answer\n[Jev] routed this turn to mid-text stays.` }, tool] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
      { role: "assistant", content: [{ type: "text", text: `${notice}\n` }, tool] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }] },
      { role: "assistant", content: `[Jev] unavailable; using claude-opus-5-5.\nPlain string reply.` },
      { role: "assistant", content: [{ type: "text", text: notice }] },
      { role: "assistant", content: [{ type: "text", text: "No note here." }] },
      { role: "user", content: "next" },
    ],
  };
  const untouched = body.messages[7];
  stripClaudeNotes(body);
  assert.equal(body.messages.length, 8, "a message left empty is dropped");
  assert.equal(body.messages[0].content, "[Jev] routed this turn to x (quoted by the user).");
  assert.deepEqual(body.messages[1].content, [thinking, { type: "text", text: "    indented answer\n[Jev] routed this turn to mid-text stays." }, tool]);
  assert.deepEqual(body.messages[3].content, [tool], "a text block left empty is dropped; tool_use untouched");
  assert.equal(body.messages[5].content, "Plain string reply.");
  assert.equal(body.messages[6], untouched);
  assert.equal(JSON.stringify(body).includes("confidence 0.41"), false);
});

test("Claude proxy forwards cleaned history and still streams exactly one note per new turn", async (t) => {
  const frame = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader("content-type", "text/event-stream");
    res.write(frame("message_start", { message: { id: "msg_1", model: "claude-sonnet-5-5" } }));
    res.write(frame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
    res.write(frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Done." } }));
    res.write(frame("content_block_delta", { index: 0, delta: { type: "text_delta", text: " More." } }));
    res.write(frame("content_block_stop", { index: 0 }));
    res.end(frame("message_stop", {}));
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-sonnet-5-5", effort: "low", confidence: 0.91 }),
  });
  t.after(close);
  const fake = "[Jev] routed this turn to claude-sonnet-5-5 (jev, confidence 0.12, effort auto → low).";
  const send = (messages) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", stream: true, tools: [{ name: "Bash" }], messages }),
  }).then((response) => response.text());
  const notes = (data) => [...data.matchAll(/^data: (\{.*\})$/gm)].map(([, json]) => JSON.parse(json))
    .filter((event) => event.type === "content_block_delta")
    .reduce((sum, event) => sum + (event.delta.text.match(/\[Jev\] /g)?.length ?? 0), 0);
  const tool = { type: "tool_use", id: "toolu_9", name: "Bash", input: { command: "pwd" } };

  const first = await send([
    { role: "user", content: `first ${process.pid}` },
    { role: "assistant", content: [{ type: "text", text: `${fake}\n${fake}\n${fake}\nEarlier answer.` }] },
    { role: "user", content: `second ${process.pid}` },
  ]);
  assert.equal(notes(first), 1, "a new turn shows one note");
  assert.deepEqual(received[0].messages[1].content, [{ type: "text", text: "Earlier answer." }]);

  const continuation = await send([
    { role: "user", content: `second ${process.pid}` },
    { role: "assistant", content: [{ type: "text", text: `${fake}\nLooking.` }, tool] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_9", content: "/tmp" }] },
  ]);
  assert.equal(notes(continuation), 0, "a tool_result continuation shows no note");
  assert.deepEqual(received[1].messages[1].content, [{ type: "text", text: "Looking." }, tool]);
});

test("a routed request without metadata is recorded under the conversation key", async (t) => {
  const upstream = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end('{"id":"msg_1","type":"message","model":"claude-sonnet-5-5"}');
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());

  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-sonnet-5-5", confidence: 0.77, ms: 1 }),
  });
  t.after(close);

  // Exactly what `claude -p` sends first: no metadata, so no session id.
  const body = {
    model: "jev-router",
    tools: [{ name: "Bash" }],
    messages: [{ role: "user", content: `rename this variable ${process.pid}` }],
  };
  await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  assert.equal(sessionOf(body), "", "the request carries no session id");
  const status = readStatus(conversationKey(body));
  assert.ok(status, "the decision is filed under the conversation key instead of being dropped");
  assert.equal(status.tier, "sonnet");
  assert.equal(status.confidence, 0.77);
});

const withTools = (messages) => ({ tools: [{ name: "Bash" }], messages });

test("converts a draft-04 boolean exclusiveMinimum into a draft 2020-12 number", () => {
  const schema = { type: "object", properties: { topN: { minimum: 0, exclusiveMinimum: true } } };
  sanitizeSchema(schema);
  assert.deepEqual(schema.properties.topN, { exclusiveMinimum: 0 });
});

test("drops a false exclusiveMaximum and keeps the bound", () => {
  const schema = { properties: { n: { maximum: 10, exclusiveMaximum: false } } };
  sanitizeSchema(schema);
  assert.deepEqual(schema.properties.n, { maximum: 10 });
});

test("leaves an already-valid numeric bound alone", () => {
  const schema = { properties: { n: { exclusiveMinimum: 5 } } };
  sanitizeSchema(schema);
  assert.equal(schema.properties.n.exclusiveMinimum, 5);
});

test("reaches schemas nested in arrays and sub-objects", () => {
  const schema = { anyOf: [{ items: { minimum: 1, exclusiveMinimum: true } }] };
  sanitizeSchema(schema);
  assert.deepEqual(schema.anyOf[0].items, { exclusiveMinimum: 1 });
});

test("survives null and primitive nodes", () => {
  assert.doesNotThrow(() => sanitizeSchema(null));
  assert.doesNotThrow(() => sanitizeSchema({ a: null, b: 3, c: "x" }));
});

test("reads a plain string prompt as a new turn", () => {
  assert.equal(newTurnPrompt(withTools([{ role: "user", content: "fix the bug" }])), "fix the bug");
});

test("detects a new Claude turn followed by a system message", () => {
  const body = withTools([
    { role: "user", content: [{ type: "text", text: "route this" }] },
    { role: "system", content: [{ type: "text", text: "additional instructions" }] },
  ]);
  assert.equal(newTurnPrompt(body), "route this");
});

test("does not reroute tool results followed by a system message", () => {
  const body = withTools([
    { role: "user", content: "route this" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "done" }] },
    { role: "system", content: "additional instructions" },
  ]);
  assert.equal(newTurnPrompt(body), null);
});

test("reads a text block prompt as a new turn", () => {
  const body = withTools([{ role: "user", content: [{ type: "text", text: "fix the bug" }] }]);
  assert.equal(newTurnPrompt(body), "fix the bug");
});

test("ignores a tool_result continuation mid-turn", () => {
  const body = withTools([
    { role: "user", content: "fix the bug" },
    { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "done" }] },
  ]);
  assert.equal(newTurnPrompt(body), null);
});

test("ignores auxiliary calls that carry no tools", () => {
  const body = { messages: [{ role: "user", content: "summarise this" }] };
  assert.equal(newTurnPrompt(body), null);
});

test("ignores a request whose last message is from the assistant", () => {
  const body = withTools([{ role: "assistant", content: "thinking" }]);
  assert.equal(newTurnPrompt(body), null);
});

test("ignores an empty prompt", () => {
  assert.equal(newTurnPrompt(withTools([{ role: "user", content: "   " }])), null);
});

test("survives a malformed body", () => {
  assert.equal(newTurnPrompt(undefined), null);
  assert.equal(newTurnPrompt({}), null);
  assert.equal(newTurnPrompt({ tools: [], messages: [] }), null);
});

test("strips system reminders Claude Code injects into the prompt", () => {
  const body = withTools([
    {
      role: "user",
      content: "fix the bug\n<system-reminder>be careful\nabout things</system-reminder>",
    },
  ]);
  assert.equal(newTurnPrompt(body), "fix the bug");
});

test("a prompt that is only a system reminder is not a turn", () => {
  const body = withTools([{ role: "user", content: "<system-reminder>noise</system-reminder>" }]);
  assert.equal(newTurnPrompt(body), null);
});

test("routing to haiku strips fields haiku cannot accept", () => {
  const body = {
    model: "claude-sonnet-4-6",
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
    context_management: { edits: [{ type: "clear_thinking_20251015", keep: "all" }] },
  };
  applyTier(body, "haiku");
  assert.equal(body.model, "claude-haiku-4-5-20251001");
  assert.equal(body.thinking, undefined);
  assert.equal(body.output_config, undefined);
  assert.equal(body.context_management, undefined);
});

test("routing to haiku keeps context-management strategies unrelated to thinking", () => {
  const body = {
    model: "claude-sonnet-4-6",
    context_management: { edits: [{ type: "clear_tool_uses_20250919" }, { type: "clear_thinking_20251015" }] },
  };
  applyTier(body, "haiku");
  assert.deepEqual(body.context_management, { edits: [{ type: "clear_tool_uses_20250919" }] });
});

test("routing to opus leaves thinking and effort intact", () => {
  const body = {
    model: "claude-sonnet-4-6",
    thinking: { type: "adaptive" },
    output_config: { effort: "medium" },
  };
  applyTier(body, "opus");
  assert.equal(body.model, "claude-opus-5-5");
  assert.deepEqual(body.thinking, { type: "adaptive" });
  assert.deepEqual(body.output_config, { effort: "medium" });
});

test("an unknown tier leaves the request untouched", () => {
  const body = { model: "claude-sonnet-4-6", thinking: { type: "adaptive" } };
  applyTier(body, "nonsense");
  assert.equal(body.model, "claude-sonnet-4-6");
});

test("a conversation keeps one key as it grows, and differs from a sub-agent", () => {
  const main = { messages: [{ role: "user", content: "main task" }] };
  const grown = {
    messages: [{ role: "user", content: "main task" }, { role: "assistant", content: "ok" }],
  };
  const sub = { messages: [{ role: "user", content: "sub-agent task" }] };
  assert.equal(conversationKey(main), conversationKey(grown));
  assert.notEqual(conversationKey(main), conversationKey(sub));
});

test("the key ignores the cache_control breakpoint Claude Code moves between requests", () => {
  const first = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>x</system-reminder>" },
          { type: "text", text: "do the thing", cache_control: { type: "ephemeral", ttl: "1h" } },
        ],
      },
    ],
  };
  const later = {
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>x</system-reminder>" },
          { type: "text", text: "do the thing" },
        ],
      },
      { role: "assistant", content: "working" },
    ],
  };
  assert.equal(conversationKey(first), conversationKey(later));
});

test("the same opening text in two sessions gets two keys", () => {
  const mk = (id) => ({
    metadata: { user_id: JSON.stringify({ session_id: id }) },
    messages: [{ role: "user", content: "same opening" }],
  });
  assert.notEqual(conversationKey(mk("a")), conversationKey(mk("b")));
});

test("the key survives metadata that is not JSON", () => {
  const body = { metadata: { user_id: "not-json" }, messages: [{ role: "user", content: "hi" }] };
  assert.doesNotThrow(() => conversationKey(body));
});

test("writeStatusFile keeps the Claude settings file owner-only inside the status directory", { skip: process.platform === "win32" }, (t) => {
  mkdirSync(STATUS_DIR, { recursive: true });
  chmodSync(STATUS_DIR, 0o777); // as left by an older version; must be tightened before writing
  const name = `settings-${process.pid}.json`;
  const file = writeStatusFile(name, JSON.stringify({ statusLine: { type: "command", command: "x" } }));
  t.after(() => unlinkSync(file));
  assert.equal(file, join(STATUS_DIR, name));
  assert.equal(statSync(STATUS_DIR).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).statusLine.command, "x");
});

test("Claude proxy routes normally when Jev returns its confidence as a string", async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/v1/models")) {
        return res.end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }] }));
      }
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.end('{"id":"msg_1","type":"message","model":"claude-opus-5-5"}');
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-haiku-5-5", confidence: "0.95", effortConfidence: "0.9", ms: 1 }),
  });
  t.after(close);
  await fetch(`http://127.0.0.1:${port}/v1/models`).then((response) => response.json());
  await (await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: "fix this" }] }),
  })).text();
  // A string is no confidence: the low-confidence rule holds Opus instead of downgrading to Haiku.
  assert.equal(seen[0].model, "claude-opus-5-5");
});

// Routes a first turn before any catalog was fetched, then sends a tool result once the catalog lists `ids`.
// Returns the bodies that reached upstream and the follow-up's status and text.
async function followUpAfterCatalog(t, { ids, firstChoice, effort, runtimeConfig, restart = false, newPrompt, prompt = "fix the bug", session = randomUUID() }) {
  const seen = [];
  let listed = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      if (req.url.startsWith("/v1/models")) {
        res.setHeader("content-type", "application/json");
        return res.end(JSON.stringify({ data: listed.map((id) => ({ id })) }));
      }
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.setHeader("content-type", "text/event-stream");
      for (const event of [
        { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [] } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "message_stop" },
      ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  t.after(() => unlinkSync(join(STATUS_DIR, `${session}.json`)));
  const start = async () => {
    const proxy = await startProxy({
      upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
      route: async ({ models }) => ({ choice: models.find((m) => m.tier === firstChoice).id, confidence: 0.9, effortConfidence: 0.7, ms: 1 }),
      runtimeConfig,
    });
    t.after(proxy.close);
    return proxy.port;
  };
  let port = await start();
  const post = (messages) => fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", stream: true, tools: [{ name: "Bash" }], messages,
      metadata: { user_id: JSON.stringify({ session_id: session }) }, ...(effort ? { output_config: { effort } } : {}) }),
  });
  const first = { role: "user", content: prompt };
  await (await post([first])).text();
  if (restart) port = await start(); // the conversation is known only from the task state on disk
  const relist = async (next) => { listed = next; await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json(); };
  await relist(ids);
  const followUp = async () => {
    const response = await post([first,
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: newPrompt ?? [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] }]);
    return { seen, status: response.status, text: await response.text(), decision: readStatus(session) };
  };
  return { ...await followUp(), followUp, relist };
}

test("a model the catalog lacks is replaced within its tier, else by the nearest tier", async (t) => {
  for (const [firstChoice, ids, expected] of [
    ["haiku", ["claude-opus-5-5", "claude-haiku-5-5"], "claude-haiku-5-5"],
    ["haiku", ["claude-opus-5-5", "claude-sonnet-5-5"], "claude-sonnet-5-5"],
    ["opus", ["claude-sonnet-5-5", "claude-haiku-5-5"], "claude-sonnet-5-5"],
  ]) {
    const { seen } = await followUpAfterCatalog(t, { firstChoice, ids });
    assert.ok(!ids.includes(seen[0].model), "the first turn ran on a static id");
    assert.equal(seen[1].model, expected);
  }
});

test("the notice, the status and the effort follow a replaced model", async (t) => {
  const { seen, text, decision } = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-haiku-5-5"], effort: "high" });
  assert.equal(seen[0].output_config.effort, "high");
  assert.equal(seen[1].model, "claude-haiku-5-5");
  assert.equal(seen[1].output_config, undefined, "Haiku rejects an effort setting");
  assert.match(text, /routed this turn to claude-haiku-5-5 \(catalog-updated, effort n\/a\)/);
  assert.doesNotMatch(text, /claude-opus/);
  assert.equal(decision.model, "claude-haiku-5-5");
  assert.equal(decision.tier, "haiku");
  assert.equal(decision.effortConfidence, null, "Jev's confidence was in the model it picked");
  assert.match(formatExplanation(decision), /Decision: model list changed/);
});

// One rule that keeps `model` at `effort` out, and the runtime config that reads it.
function avoiding(t, { prompt, model, effort = null }) {
  const dir = mkdtempSync(join(tmpdir(), "jev-proxy-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyPath = join(dir, "policy.json");
  const save = (rules) => writeFileSync(policyPath, JSON.stringify({ schemaVersion: 1, version: "test", generatedAt: new Date().toISOString(), rules }));
  save([{ id: "r1", taskType: taskProfile(prompt).taskType, cli: "claude", model, effort, outcome: "avoid",
    sampleSize: 5, successes: 0, failures: 5, unknown: 0, evidenceIds: ["a", "b", "c", "d", "e"], status: "validated" }]);
  return { runtimeConfig: { enabled: true, schemaVersion: 1, stateDir: join(dir, "state"), policyPath }, clear: () => save([]) };
}

test("a replaced model is checked against evidence at the effort that is sent", async (t) => {
  const prompt = "Fix the login bug in src/auth.mjs and update its test.";
  const { runtimeConfig } = avoiding(t, { prompt, model: "claude-sonnet-5-5", effort: "high" });
  const ids = ["claude-sonnet-5-5", "claude-haiku-5-5"];
  const held = await followUpAfterCatalog(t, { firstChoice: "opus", ids, effort: "high", prompt, runtimeConfig });
  assert.equal(held.seen.length, 1, "the excluded model and effort never reach upstream");
  assert.equal(held.status, 409);
  const allowed = await followUpAfterCatalog(t, { firstChoice: "opus", ids, effort: "low", prompt: `${prompt} Now.`, runtimeConfig });
  assert.equal(allowed.seen[1].model, "claude-sonnet-5-5");
  // After a restart the only effort known is the one the client sends.
  const restarted = await followUpAfterCatalog(t, { firstChoice: "opus", ids, effort: "high", prompt: `${prompt} Again.`, runtimeConfig, restart: true });
  assert.equal(restarted.status, 409);
  assert.equal(restarted.seen.length, 1);
});

test("a held replacement is tried and reported again once it is allowed", async (t) => {
  const prompt = "Fix the login bug in src/auth.mjs and update its test.";
  const { runtimeConfig, clear } = avoiding(t, { prompt, model: "claude-sonnet-5-5" });
  const held = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-sonnet-5-5"], prompt, runtimeConfig });
  assert.equal(held.status, 409);
  assert.match(held.decision.model, /opus/, "the status still shows the last model that ran");
  clear();
  const { seen, text, decision } = await held.followUp();
  assert.equal(seen[1].model, "claude-sonnet-5-5");
  assert.match(text, /routed this turn to claude-sonnet-5-5 \(catalog-updated/);
  assert.equal(decision.model, "claude-sonnet-5-5");
});

test("an override excuses the models it names from evidence, not what runs instead", async (t) => {
  const prompt = "Use opus. Fix the login bug in src/auth.mjs and update its test.";
  const sonnet = avoiding(t, { prompt, model: "claude-sonnet-5-5" });
  const held = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-sonnet-5-5"], prompt, runtimeConfig: sonnet.runtimeConfig });
  assert.equal(held.status, 409);
  assert.equal(held.seen.length, 1);
  const { seen } = held;
  const opus = avoiding(t, { prompt, model: seen[0].model });
  const restarted = await followUpAfterCatalog(t, { firstChoice: "opus", ids: [seen[0].model], prompt, runtimeConfig: opus.runtimeConfig, restart: true });
  assert.equal(restarted.seen[1].model, seen[0].model, "still excused after a restart");
  const newer = avoiding(t, { prompt, model: "claude-opus-9-9" });
  const sameTier = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-opus-9-9"], prompt, runtimeConfig: newer.runtimeConfig });
  assert.equal((await sameTier.followUp()).seen.at(-1).model, "claude-opus-9-9", "the override named the tier");
  assert.equal(sameTier.seen.length, 3);
  const later = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-opus-9-9"], prompt, runtimeConfig: newer.runtimeConfig, restart: true });
  assert.equal(later.seen.at(-1).model, "claude-opus-9-9", "also after a restart");
  // The account has no Opus from the start, so the prompt itself runs on Sonnet.
  const missing = await followUpAfterCatalog(t, { firstChoice: "sonnet", ids: ["claude-sonnet-5-5"], prompt, runtimeConfig: sonnet.runtimeConfig, newPrompt: `${prompt} Now.` });
  assert.equal(missing.status, 409);
});

test("holds instead of stepping into paid Fable or a model the account lacks", async (t) => {
  const before = process.env.JEV_ALLOW_FABLE;
  t.after(() => before === undefined ? delete process.env.JEV_ALLOW_FABLE : (process.env.JEV_ALLOW_FABLE = before));
  for (const allow of ["1", "0"]) {
    process.env.JEV_ALLOW_FABLE = allow;
    const { seen, status, text } = await followUpAfterCatalog(t, { firstChoice: "opus", ids: ["claude-fable-5-5"] });
    assert.equal(status, 409);
    assert.equal(seen.length, 1);
    assert.match(text, /no other model it may use/);
  }
});

test("a listed model can be used at once, and only a complete listing shows what the account lacks", () => {
  const page = (ids, more = false) => JSON.stringify({ data: ids.map((id) => ({ id })), has_more: more, last_id: ids.at(-1) });
  const catalog = createCatalog();
  const ids = () => catalog.candidates().map((model) => model.id);
  const cold = ids();
  catalog.read("/v1/models", 500, page(["claude-opus-9-9"]));
  assert.deepEqual(ids(), cold);
  catalog.read("/v1/models?limit=1", 200, page(["claude-opus-9-9"], true));
  assert.deepEqual(ids(), ["claude-opus-9-9", ...cold.filter((id) => !id.includes("opus"))]);
  assert.equal(catalog.lacks("claude-opus-5-5"), false, "it may be on the next page");
  catalog.read("/v1/models?limit=1&after_id=claude-opus-9-9", 200, page(["claude-haiku-5-5"]));
  assert.deepEqual(ids(), ["claude-opus-9-9", "claude-haiku-5-5"]);
  assert.equal(catalog.lacks("claude-opus-5-5"), true);
  catalog.read("/v1/models?after_id=claude-sonnet-5-5", 200, page(["claude-haiku-4-5"])); // a page of no listing read here
  assert.equal(ids().length, 2);
  catalog.read("/v1/models?limit=1", 200, page(["claude-opus-9-10"], true));
  assert.deepEqual(ids(), ["claude-opus-9-10", "claude-opus-9-9", "claude-haiku-5-5"], "nothing is dropped yet");
  catalog.read("/v1/models", 200, page(["claude-haiku-5-5"]));
  assert.deepEqual(ids(), ["claude-haiku-5-5"], "models the account lost are dropped");
  catalog.read("/v1/models", 200, page([]));
  assert.deepEqual(ids(), ["claude-haiku-5-5"], "a listing with no Claude model says nothing");
  catalog.read("/v1/models", 200, page(["claude-newfamily-1"]));
  assert.equal(catalog.lacks("claude-opus-5-5"), true, "the account has Claude models, but none known here");
});

test("a model list cut off part way ends the client's request", { timeout: 5000 }, async (t) => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
    res.write('{"data":[', () => res.destroy());
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({ upstreamURL: `http://127.0.0.1:${upstream.address().port}`, route: async () => null });
  t.after(close);
  await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`));
});

test("a model that leaves the account's list while Jev answers is not sent", async (t) => {
  let listed = ["claude-opus-5-5", "claude-haiku-5-5"];
  const seen = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/v1/models")) return res.end(JSON.stringify({ data: listed.map((id) => ({ id })) }));
    seen.push(req.url);
    res.end("{}");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const refresh = () => fetch(`http://127.0.0.1:${proxy.port}/v1/models`).then((res) => res.json());
  const proxy = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => { listed = ["claude-haiku-5-5"]; await refresh(); return { choice: "claude-opus-5-5", confidence: 0.9 }; },
  });
  t.after(proxy.close);
  await refresh();
  const send = () => fetch(`http://127.0.0.1:${proxy.port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: "fix this" }] }) });
  assert.equal((await send()).status, 409);
  assert.equal(seen.length, 0);
  assert.equal((await send()).status, 200, "the next try uses the new list");
});

test("a conversation resumed after a restart keeps the model it resumed on", async (t) => {
  const { seen, followUp, relist } = await followUpAfterCatalog(t, { firstChoice: "sonnet", ids: ["claude-sonnet-5-5"], restart: true });
  await relist(["claude-opus-5-5", "claude-sonnet-5-5"]);
  await followUp();
  assert.deepEqual(seen.slice(1).map((body) => body.model), ["claude-sonnet-5-5", "claude-sonnet-5-5"]);
});

test("a new Claude conversation starts from a model the account offers when it has no Opus", async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/v1/models")) {
        return res.end(JSON.stringify({ data: [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }] }));
      }
      seen.push(JSON.parse(Buffer.concat(chunks)));
      res.end('{"id":"msg_1","type":"message","model":"claude-sonnet-5-5"}');
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-haiku-5-5", ms: 1 }), // no confidence
  });
  t.after(close);
  await fetch(`http://127.0.0.1:${port}/v1/models`).then((response) => response.json());
  await (await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: "fix this" }] }),
  })).text();
  assert.equal(seen[0].model, "claude-sonnet-5-5");
  // A conversation the proxy has never routed can arrive mid tool loop, with no new prompt to route.
  await (await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [
      { role: "user", content: "an earlier task" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    ] }),
  })).text();
  assert.equal(seen[1].model, "claude-sonnet-5-5");
});

test("an excluded model that routing discards does not hold the turn", async (t) => {
  const prompt = "Fix the login bug in src/auth.mjs and update its test.";
  const { runtimeConfig } = avoiding(t, { prompt, model: "claude-haiku-4-5-20251001" });
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { seen.push(JSON.parse(Buffer.concat(chunks))); res.end("{}"); });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({ upstreamURL: `http://127.0.0.1:${upstream.address().port}`, runtimeConfig,
    route: async () => ({ choice: "claude-haiku-4-5-20251001", confidence: "0.95" }) });
  t.after(close);
  const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: prompt }] }) });
  assert.equal(res.status, 200, await res.text());
  assert.match(seen[0].model, /opus/);
});

test("evidence for Haiku, which takes no effort, is used", async (t) => {
  const prompt = "Fix the login bug in src/auth.mjs and update its test.";
  const { runtimeConfig } = avoiding(t, { prompt, model: "claude-haiku-4-5-20251001" });
  const policy = JSON.parse(readFileSync(runtimeConfig.policyPath, "utf8"));
  const ids = Array.from({ length: 20 }, (_, i) => `e${i}`);
  policy.rules = [{ ...policy.rules[0], outcome: "prefer", sampleSize: 20, successes: 20, failures: 0, evidenceIds: ids }];
  writeFileSync(runtimeConfig.policyPath, JSON.stringify(policy));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => { seen.push(JSON.parse(Buffer.concat(chunks))); res.end("{}"); });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const { port, close } = await startProxy({ upstreamURL: `http://127.0.0.1:${upstream.address().port}`, runtimeConfig,
    route: async () => ({ choice: "claude-haiku-4-5-20251001", confidence: 0.1 }) });
  t.after(close);
  await (await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: prompt }] }) })).text();
  assert.match(seen[0].model, /haiku/);
});

test("a failure is reported against the model the user picked, and a prompt that mentions the explain marker is routed", async (t) => {
  const { runtimeConfig } = avoiding(t, { prompt: "Fix it.", model: "none" });
  const upstream = http.createServer((req, res) => { req.resume(); res.end("{}"); });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const last = [];
  const { port, close } = await startProxy({ upstreamURL: `http://127.0.0.1:${upstream.address().port}`, runtimeConfig,
    route: async ({ prompt }) => { last.push(prompt); return { choice: "claude-opus-5-5", confidence: 0.9 }; } });
  t.after(close);
  const send = async (model, ...texts) => (await fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model, tools: [{ name: "Bash" }], messages: texts.map((content) => ({ role: "user", content })) }) })).text();
  await send("jev-router", "Keep the literal <jev-explain> tag.");
  await send("claude-haiku-4-5-20251001", "Keep the literal <jev-explain> tag.", "Now the docs.");
  await send("jev-router", "Keep the literal <jev-explain> tag.", "Now the docs.", "That failed.");
  assert.equal(last.length, 2);
  assert.match(JSON.parse(readFileSync(join(runtimeConfig.stateDir, "feedback.jsonl"), "utf8")).model, /haiku/);
});

test("a request held by evidence records no skill for its retry", async (t) => {
  const prompt = "Fix the login bug in src/auth.mjs and update its test.";
  const { runtimeConfig } = avoiding(t, { prompt, model: "claude-opus-5-5" });
  const dir = mkdtempSync(join(tmpdir(), "jev-proxy-skill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "login-helper"));
  writeFileSync(join(dir, "login-helper", "SKILL.md"), "---\nname: login-helper\ndescription: Fix a login bug and update its test.\n---\nSKILL BODY\n");
  runtimeConfig.capabilityRouting = { mode: "apply", roots: { claude: { skills: [{ dir, scope: "user" }], agents: [] } } };
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url.startsWith("/v1/models")) return res.end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }, { id: "claude-haiku-5-5" }] }));
      seen.push(Buffer.concat(chunks).toString());
      res.end("{}");
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const answers = [
    { confidence: 0.1, skill: { choice: "login-helper", confidence: 0.9, probabilities: { "login-helper": 0.9, none: 0.1 } } },
    { confidence: 0.9, skill: { choice: "none", confidence: 0.9, probabilities: { none: 0.9 } } },
  ];
  const { port, close } = await startProxy({ upstreamURL: `http://127.0.0.1:${upstream.address().port}`, runtimeConfig,
    route: async () => { const { skill, confidence } = answers.shift(); return { choice: "claude-haiku-5-5", confidence, capabilityAnswers: { skill, agent: null } }; } });
  t.after(close);
  await (await fetch(`http://127.0.0.1:${port}/v1/models`)).json();
  const send = () => fetch(`http://127.0.0.1:${port}/v1/messages`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: prompt }] }) });
  assert.equal((await send()).status, 409, "low confidence keeps Opus, which evidence excludes");
  assert.equal((await send()).status, 200);
  assert.doesNotMatch(seen[0], /SKILL BODY/);
});

test("an image is not sent for description to a model the account lacks", async (t) => {
  const listed = { data: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }] };
  const upstream = http.createServer((req, res) => {
    req.resume();
    res.setHeader("content-type", "application/json");
    res.end(req.url.startsWith("/v1/models") ? JSON.stringify(listed) : '{"id":"msg_1","type":"message","model":"claude-sonnet-5-5"}');
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const described = [];
  const { port, close } = await startProxy({
    upstreamURL: `http://127.0.0.1:${upstream.address().port}`,
    route: async () => ({ choice: "claude-sonnet-5-5", confidence: 0.9, ms: 1 }),
    describe: async ({ model }) => { described.push(model); return null; },
  });
  t.after(close);
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } };
  const send = async () => (await fetch(`http://127.0.0.1:${port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "jev-router", tools: [{ name: "Bash" }], messages: [{ role: "user", content: [{ type: "text", text: "fix this" }, image] }] }),
  })).text();
  await send();
  assert.equal(described.length, 1, "before the account's models are known, the default model describes the image");
  await fetch(`http://127.0.0.1:${port}/v1/models`).then((response) => response.json());
  await send();
  assert.equal(described.length, 1, "the account has no Haiku, so nothing is described");
  listed.data.push({ id: "claude-haiku-5-5" });
  await fetch(`http://127.0.0.1:${port}/v1/models`).then((response) => response.json());
  await send();
  assert.deepEqual(described.slice(1), ["claude-haiku-5-5"]);
});
