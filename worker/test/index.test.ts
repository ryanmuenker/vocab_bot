import { env, exports } from "cloudflare:workers";
import { createScheduledController } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { AdminEnv } from "../src/index";
import { canonicalizeJcs, type SnapshotV3 } from "../src/domain/snapshot";
import { MAX_IMPORT_BYTES } from "../src/domain/snapshot-stream";

function update(overrides: Record<string, unknown> = {}) {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      text: "word",
      chat: { id: 123456, type: "private" },
      from: { id: 123456 },
      ...overrides,
    },
  };
}

function webhook(body: unknown, secret = "test-webhook-secret", headers: HeadersInit = {}) {
  return exports.default.fetch(new Request("https://example.test/telegram/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": secret,
      ...headers,
    },
    body: JSON.stringify(body),
  }));
}

describe("Worker HTTP and cron surface", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("serves stateless health and rejects an invalid webhook secret", async () => {
    expect(await (await exports.default.fetch(new Request("https://example.test/healthz"))).json())
      .toEqual({ ok: true });
    expect((await webhook(update(), "wrong")).status).toBe(401);
  });

  it("silently ignores unsupported updates, wrong identities, topics, and unknown commands", async () => {
    expect((await webhook({ edited_message: update().message })).status).toBe(200);
    expect((await webhook(update({ chat: { id: 999, type: "private" } }))).status).toBe(200);
    expect((await webhook(update({ message_thread_id: 3 }))).status).toBe(200);
    expect((await webhook(update({ text: "/other" }))).status).toBe(200);
    expect(await env.VOCABULARY.getByName("123456").summary()).toMatchObject({ pendingInbox: 0 });
  });

  it("acknowledges stale buttons only for the allowed private chat and callback sender", async () => {
    const query = {
      id: "tap", from: { id: 123456 }, data: "study:10:easy",
      message: { ...update().message, from: { id: 987, is_bot: true } },
    };
    const callback = (overrides = {}) => ({ update_id: 51, callback_query: { ...query, ...overrides } });
    expect((await webhook(callback(), "wrong")).status).toBe(401);
    for (const invalid of [
      { from: { id: 987 } },
      { message: update({ chat: { id: 42, type: "private" } }).message },
      { message: update({ chat: { id: 123456, type: "group" } }).message },
      { message: update({ message_thread_id: 5 }).message },
      { data: null },
    ]) {
      expect(await (await webhook(callback(invalid))).text()).toBe("");
    }
    expect(await (await webhook(callback())).json()).toMatchObject({
      method: "answerCallbackQuery", callback_query_id: "tap", text: expect.stringContaining("latest"),
    });
    expect(await env.VOCABULARY.getByName("123456").summary()).toMatchObject({ pendingInbox: 0 });
  });

  it("admits every study command and keeps slash-containing paths capturable", async () => {
    vi.setSystemTime(Date.now() + 3_600_000);
    expect((await webhook(update({ text: "/test forward" }))).status).toBe(200);
    expect((await webhook({ ...update({ text: "/review" }), update_id: 2 })).status).toBe(200);
    expect((await webhook({ ...update({ text: "/endstudy" }), update_id: 3 })).status).toBe(200);
    expect((await webhook({ ...update({ text: "/pause" }), update_id: 4 })).status).toBe(200);
    expect((await webhook({ ...update({ text: "/unpause" }), update_id: 5 })).status).toBe(200);
    expect((await webhook({ ...update({ text: "/tmp/vocabulary" }), update_id: 6 })).status).toBe(200);
    expect(await env.VOCABULARY.getByName("123456").summary()).toMatchObject({ pendingInbox: 6 });
    const blockedExport = await exports.default.fetch(new Request("https://example.test/admin/export", {
      headers: { Authorization: "Bearer test-admin-token" },
    }));
    expect(blockedExport.status).toBe(409);
    expect(await blockedExport.json()).toEqual({ error: "inbox work is unfinished" });
  });

  it("rejects oversized or malformed webhook JSON generically", async () => {
    const oversized = await exports.default.fetch(new Request("https://example.test/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": "65537",
        "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret",
      },
      body: "{}",
    }));
    expect(oversized.status).toBe(413);
    const malformed = await exports.default.fetch(new Request("https://example.test/telegram/webhook", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Bot-Api-Secret-Token": "test-webhook-secret",
      },
      body: "{",
    }));
    expect(malformed.status).toBe(400);
  });

  it("rejects oversized admin imports separately from webhook limits", async () => {
    const oversized = await exports.default.fetch(new Request("https://example.test/admin/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(MAX_IMPORT_BYTES + 1),
        "Authorization": "Bearer test-admin-token",
      },
      body: "{}",
    }));
    expect(oversized.status).toBe(413);
  });

  it("round-trips a multi-megabyte authenticated backup and rejects a conflicting retry", async () => {
    const chat = `restore-${crypto.randomUUID()}`;
    const target = new Proxy(env, {
      get(target, key, receiver) {
        return key === "TELEGRAM_ALLOWED_CHAT_ID" ? chat : Reflect.get(target, key, receiver);
      },
    });
    const dateAdded = "2026-07-20T00:00:00Z";
    const snapshot: SnapshotV3 = {
      formatVersion: 3,
      entries: [{
        id: 1, displayText: "test", normalizedText: "test", dateAdded,
        lastReviewed: null, reviewStatus: "new",
      }],
      senses: Array.from({ length: 512 }, (_, i) => ({
        id: i + 1, entryId: 1, dateAdded, definition: `meaning ${i}`,
        exampleSentence: `quotes: \"]},[{\\\" and café’s ${i} ${"x".repeat(4096)}`,
        sourceContext: null, partOfSpeech: "noun",
      })),
      cards: [], studySessions: [], studyQueue: [], studyPrompts: [], reviewAttempts: [],
      deliveryAttempts: [], answerDrafts: [], vocabularyEntryImages: [], imageBackfillAttempts: [],
      reviewEvents: [], testSessions: [], testQuestions: [],
    };
    const digest = await crypto.subtle.digest(
      "SHA-256", new TextEncoder().encode(canonicalizeJcs(snapshot)),
    );
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
    const post = (body: string) => worker.fetch(new Request("https://example.test/admin/import", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", Authorization: "Bearer test-admin-token" },
      body,
    }), target);
    const original = JSON.stringify({ snapshot, sha256 });
    const tampered = original.replace("meaning 511", "tampered");
    expect((await post(tampered)).status).toBe(400);
    const restored = await post(original);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toMatchObject({ sha256, entries: 1, senses: 512 });
    expect((await post(original)).status).toBe(409);
    expect(await env.VOCABULARY.getByName(chat).summary()).toMatchObject({ sha256, senses: 512 });
    const url = "https://example.test/admin/export";
    expect((await worker.fetch(new Request(url), target)).status).toBe(401);
    const exported = await worker.fetch(new Request(url, {
      headers: { Authorization: "Bearer test-admin-token" },
    }), target);
    expect(exported.status).toBe(200);
    expect(exported.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(await exported.json()).toEqual({ snapshot, sha256 });
  });

  it("rejects an admin import whose digest does not match its snapshot", async () => {
    const snapshot = {
      formatVersion: 2,
      entries: [],
      senses: [],
      reviewEvents: [],
      testSessions: [],
      testQuestions: [],
      cards: [],
      studySessions: [],
      studyQueue: [],
      studyPrompts: [],
      deliveryAttempts: [],
      answerDrafts: [],
      reviewAttempts: [],
    };
    const rejected = await exports.default.fetch(new Request("https://example.test/admin/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer test-admin-token",
      },
      body: JSON.stringify({ sha256: "0".repeat(64), snapshot }),
    }));
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: "invalid request" });
  });

  it("protects admin routes and keeps the cron tick silent with nothing due", async () => {
    expect((await exports.default.fetch(new Request("https://example.test/admin/summary"))).status)
      .toBe(401);
    const summary = await exports.default.fetch(new Request("https://example.test/admin/summary", {
      headers: { Authorization: "Bearer test-admin-token" },
    }));
    expect(summary.status).toBe(200);
    const before = await env.VOCABULARY.getByName("123456").summary();
    const controller = createScheduledController({ scheduledTime: Date.parse("2026-07-23T04:00:00Z") });
    await worker.scheduled(controller, env);
    await worker.scheduled(controller, env);
    // An empty library has nothing to ask about, so the tick enqueues nothing.
    expect((await env.VOCABULARY.getByName("123456").summary()).pendingInbox)
      .toBe(before.pendingInbox);
  });

  it("serves the vocabulary inspector and protects its live data", async () => {
    const shell = await exports.default.fetch(new Request("https://example.test/inspector"));
    expect(shell.status).toBe(200);
    expect(shell.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(shell.headers.get("Cache-Control")).toBe("no-store");
    expect(shell.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    const html = await shell.text();
    expect(html).toContain('data-inspector');
    expect(html).toContain('id="token-form"');
    expect(html).toContain('id="atlas-view"');
    expect(html).toContain('id="table-view"');
    expect(html).toContain("Delete entry");
    expect(html).toContain("/admin/delete-entries");
    expect(html).toContain("This cannot be undone.");
    expect(html).not.toMatch(/<script[^>]+src=/u);
    expect(html).not.toMatch(/<link[^>]+href=/u);

    const missingAdminEnv = new Proxy(env, {
      get(target, property, receiver) {
        return property === "ADMIN_TOKEN" ? undefined : Reflect.get(target, property, receiver);
      },
    }) as AdminEnv;
    expect((await worker.fetch(
      new Request("https://example.test/inspector"),
      missingAdminEnv,
    )).status).toBe(404);
    expect((await exports.default.fetch(new Request("https://example.test/inspector", {
      method: "POST",
    }))).status).toBe(404);

    expect((await exports.default.fetch(
      new Request("https://example.test/admin/inspector-data"),
    )).status).toBe(401);
    const dataResponse = await exports.default.fetch(
      new Request("https://example.test/admin/inspector-data", {
        headers: { Authorization: "Bearer test-admin-token" },
      }),
    );
    expect(dataResponse.status).toBe(200);
    expect(dataResponse.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(dataResponse.headers.get("Cache-Control")).toBe("no-store");
    expect(await dataResponse.json()).toMatchObject({
      generatedAt: expect.any(String),
      memorizedStabilityDays: 30,
      summary: { total: 0, unseen: 0, learning: 0, memorized: 0, due: 0 },
      entries: [],
    });
  });
});
