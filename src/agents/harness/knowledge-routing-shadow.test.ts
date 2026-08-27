import { describe, expect, it, vi } from "vitest";
import { runKnowledgeRoutingShadowComparison } from "./knowledge-routing-shadow.js";

describe("knowledge routing shadow side effect", () => {
  it("skips non-Telegram turns", async () => {
    const fetchFn = vi.fn();
    const result = await runKnowledgeRoutingShadowComparison(
      {
        event: { messages: [], success: true },
        ctx: { runId: "run-1", messageProvider: "discord" },
      },
      { fetchFn, env: { API_KEY: "test-token" } },
    );

    expect(result).toEqual({ status: "skipped", reason: "not_telegram_turn" });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("submits a bounded Telegram turn with redacted request and tool evidence", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const result = await runKnowledgeRoutingShadowComparison(
      {
        event: {
          success: true,
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "Check /api/knowledge-routing/summary with token=abc123 and me@example.com",
                },
              ],
            },
            {
              role: "assistant",
              content: [
                {
                  type: "toolCall",
                  name: "exec_command",
                  arguments: {
                    cmd: "curl http://127.0.0.1:3312/api/knowledge-routing/summary",
                  },
                },
              ],
            },
          ],
        },
        ctx: {
          runId: "run-1",
          sessionKey: "agent:main:main",
          agentId: "main",
          messageProvider: "telegram",
        },
      },
      {
        fetchFn,
        env: {
          API_KEY: "test-token",
          OPENCLAW_KNOWLEDGE_ROUTING_SHADOW_ENDPOINT:
            "http://127.0.0.1:3312/api/knowledge-routing/shadow",
        },
      },
    );

    expect(result).toEqual({ status: "submitted", responseStatus: 200 });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:3312/api/knowledge-routing/shadow");
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer test-token",
      "Content-Type": "application/json",
    });
    const body = JSON.parse(String(init?.body));
    expect(body.requestId).toBe("run-1");
    expect(body.sessionId).toBe("agent:main:main");
    expect(body.informationNeed).toContain("real telegram turn");
    expect(body.informationNeed).toContain("[secret]=[redacted]");
    expect(body.informationNeed).toContain("[email]");
    expect(body.existingSourceUsed).toContain("tools:exec_command@/api/knowledge-routing/summary");
    expect(body.existingSourceUsed).not.toContain("test-token");
  });

  it("uses an active rotation token and reports endpoint failures without throwing", async () => {
    const fetchFn = vi.fn().mockResolvedValue({ ok: false, status: 401 });
    const result = await runKnowledgeRoutingShadowComparison(
      {
        event: {
          success: true,
          messages: [{ role: "user", content: [{ type: "text", text: "What is running?" }] }],
        },
        ctx: { runId: "run-1", messageProvider: "telegram" },
      },
      {
        fetchFn,
        env: {
          API_KEY_ROTATION: JSON.stringify([{ key: "rotation-token", active: true }]),
        },
      },
    );

    expect(result).toEqual({ status: "failed", reason: "shadow_endpoint_status:401" });
    expect(fetchFn.mock.calls[0]?.[1]?.headers).toMatchObject({
      Authorization: "Bearer rotation-token",
    });
  });

  it("skips when no operator token is available", async () => {
    const fetchFn = vi.fn();
    const result = await runKnowledgeRoutingShadowComparison(
      {
        event: {
          success: true,
          messages: [{ role: "user", content: [{ type: "text", text: "What is running?" }] }],
        },
        ctx: { runId: "run-1", messageProvider: "telegram" },
      },
      { fetchFn, env: {} },
    );

    expect(result).toEqual({ status: "skipped", reason: "missing_shadow_token" });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
