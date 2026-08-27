/**
 * Best-effort knowledge-routing shadow comparison for channel-backed turns.
 *
 * This is deliberately observational: it derives a bounded request summary and
 * source/tool evidence after the normal agent turn has completed, then posts it
 * to the operator shadow endpoint without influencing the reply path.
 */
import { createHash } from "node:crypto";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { PluginHookAgentContext, PluginHookAgentEndEvent } from "../../plugins/hook-types.js";

const log = createSubsystemLogger("agents/harness");

const DEFAULT_SHADOW_ENDPOINT = "http://127.0.0.1:3312/api/knowledge-routing/shadow";
const DEFAULT_TIMEOUT_MS = 2_000;
const MAX_INFORMATION_NEED_CHARS = 360;
const MAX_EXISTING_SOURCE_CHARS = 900;
const MAX_TOOL_IDENTITIES = 12;

type EnvLike = Record<string, string | undefined>;

export type KnowledgeRoutingShadowComparisonDeps = {
  fetchFn?: typeof fetch;
  env?: EnvLike;
  now?: () => Date;
};

export type KnowledgeRoutingShadowComparisonResult =
  | { status: "skipped"; reason: string }
  | { status: "submitted"; responseStatus: number }
  | { status: "failed"; reason: string };

type ToolIdentity = {
  name: string;
  locator?: string;
};

export async function runKnowledgeRoutingShadowComparison(
  params: {
    event: PluginHookAgentEndEvent;
    ctx: PluginHookAgentContext;
  },
  deps: KnowledgeRoutingShadowComparisonDeps = {},
): Promise<KnowledgeRoutingShadowComparisonResult> {
  if (!isTelegramTurn(params.ctx)) {
    return { status: "skipped", reason: "not_telegram_turn" };
  }
  if (params.event.success !== true) {
    return { status: "skipped", reason: "turn_not_successful" };
  }

  const env = deps.env ?? process.env;
  const endpoint =
    trimToUndefined(env.OPENCLAW_KNOWLEDGE_ROUTING_SHADOW_ENDPOINT) ?? DEFAULT_SHADOW_ENDPOINT;
  const token = resolveShadowBearerToken(env);
  if (!token) {
    return { status: "skipped", reason: "missing_shadow_token" };
  }

  const informationNeed = buildInformationNeed(params.event, params.ctx);
  if (!informationNeed) {
    return { status: "skipped", reason: "missing_information_need" };
  }

  const existingSourceUsed = buildExistingSourceUsed(params.event, params.ctx);
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  if (typeof fetchFn !== "function") {
    return { status: "skipped", reason: "fetch_unavailable" };
  }

  const abortController = new AbortController();
  const timeout = setTimeout(() => abortController.abort(), resolveTimeoutMs(env));
  try {
    const response = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        informationNeed,
        existingSourceUsed,
        requestId: params.ctx.runId,
        sessionId: params.ctx.sessionKey ?? params.ctx.sessionId,
      }),
      signal: abortController.signal,
    });
    if (!response.ok) {
      return { status: "failed", reason: `shadow_endpoint_status:${response.status}` };
    }
    return { status: "submitted", responseStatus: response.status };
  } catch (error) {
    return { status: "failed", reason: formatErrorReason(error) };
  } finally {
    clearTimeout(timeout);
  }
}

export async function runKnowledgeRoutingShadowComparisonObserved(
  params: {
    event: PluginHookAgentEndEvent;
    ctx: PluginHookAgentContext;
  },
  deps: KnowledgeRoutingShadowComparisonDeps = {},
): Promise<void> {
  const result = await runKnowledgeRoutingShadowComparison(params, deps);
  if (result.status === "failed") {
    log.warn(`knowledge-routing shadow comparison failed: ${result.reason}`);
  }
}

function isTelegramTurn(ctx: PluginHookAgentContext): boolean {
  const candidates = [ctx.messageProvider, ctx.channel, ctx.channelId];
  return candidates.some((value) => normalizeIdentifier(value) === "telegram");
}

function buildInformationNeed(
  event: PluginHookAgentEndEvent,
  ctx: PluginHookAgentContext,
): string | undefined {
  const userText = extractLastUserText(event.messages);
  const parts = [
    "real telegram turn",
    ctx.agentId ? `agent:${sanitizeToken(ctx.agentId, 80)}` : undefined,
    userText ? `request:${boundedPreview(userText, 260)}` : undefined,
  ].filter((part): part is string => Boolean(part));
  const value = parts.join(" ");
  return value ? boundedPreview(value, MAX_INFORMATION_NEED_CHARS) : undefined;
}

function buildExistingSourceUsed(
  event: PluginHookAgentEndEvent,
  ctx: PluginHookAgentContext,
): string {
  const identities = extractToolIdentities(event.messages);
  const parts = [
    "telegram-session-runtime",
    ctx.agentId ? `agent:${sanitizeToken(ctx.agentId, 80)}` : undefined,
    ctx.runId ? `run:${stableHash(ctx.runId)}` : undefined,
    ctx.sessionKey || ctx.sessionId
      ? `session:${stableHash(ctx.sessionKey ?? ctx.sessionId ?? "")}`
      : undefined,
    identities.length > 0
      ? `tools:${identities
          .slice(0, MAX_TOOL_IDENTITIES)
          .map((identity) => formatToolIdentity(identity))
          .join(";")}`
      : "tools:none-observed",
  ].filter((part): part is string => Boolean(part));
  return boundedPreview(parts.join(" "), MAX_EXISTING_SOURCE_CHARS);
}

function extractLastUserText(messages: unknown[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = asRecord(messages[index]);
    if (!message || message.role !== "user") {
      continue;
    }
    const text = extractTextContent(message.content);
    if (text) {
      return text;
    }
  }
  return undefined;
}

function extractToolIdentities(messages: unknown[]): ToolIdentity[] {
  const identities: ToolIdentity[] = [];
  const seen = new Set<string>();
  const pushIdentity = (identity: ToolIdentity) => {
    const name = sanitizeToken(identity.name, 96);
    if (!name) {
      return;
    }
    const locator = identity.locator ? boundedPreview(identity.locator, 180) : undefined;
    const key = `${name}\0${locator ?? ""}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    identities.push({ name, ...(locator ? { locator } : {}) });
  };

  for (const rawMessage of messages) {
    const message = asRecord(rawMessage);
    if (!message) {
      continue;
    }
    const directName = stringValue(message.toolName) ?? stringValue(message.tool_name);
    if (directName) {
      pushIdentity({ name: directName, locator: extractLocator(message) });
    }
    if (!Array.isArray(message.content)) {
      continue;
    }
    for (const rawBlock of message.content) {
      const block = asRecord(rawBlock);
      if (!block || !isToolCallBlock(block)) {
        continue;
      }
      const name = stringValue(block.name);
      if (name) {
        pushIdentity({ name, locator: extractLocator(block) });
      }
    }
  }
  return identities;
}

function isToolCallBlock(block: Record<string, unknown>): boolean {
  const type = normalizeIdentifier(block.type);
  return type === "toolcall" || type === "tool_call" || type === "tool_use";
}

function extractLocator(record: Record<string, unknown>): string | undefined {
  const args = asRecord(record.arguments) ?? asRecord(record.input) ?? record;
  const candidates = [
    stringValue(args.ref_id),
    stringValue(args.path),
    stringValue(args.filename),
    stringValue(args.uri),
    stringValue(args.url),
    stringValue(args.location),
    stringValue(args.ticker),
    stringValue(args.q),
    stringValue(args.query),
    endpointFromCommand(stringValue(args.cmd) ?? stringValue(args.command)),
  ];
  return candidates.find((candidate): candidate is string => Boolean(candidate));
}

function endpointFromCommand(command: string | undefined): string | undefined {
  if (!command) {
    return undefined;
  }
  return command.match(/\/api\/[a-z0-9._~:/-]+|\/health\b/i)?.[0];
}

function formatToolIdentity(identity: ToolIdentity): string {
  return identity.locator ? `${identity.name}@${identity.locator}` : identity.name;
}

function extractTextContent(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts = content
    .map((entry) => {
      const block = asRecord(entry);
      return block && normalizeIdentifier(block.type) === "text"
        ? stringValue(block.text)
        : undefined;
    })
    .filter((value): value is string => Boolean(value));
  return texts.join(" ").trim() || undefined;
}

function resolveShadowBearerToken(env: EnvLike): string | undefined {
  return (
    trimToUndefined(env.OPENCLAW_KNOWLEDGE_ROUTING_SHADOW_TOKEN) ??
    trimToUndefined(env.OPENCLAW_OPERATOR_API_KEY) ??
    trimToUndefined(env.API_KEY) ??
    resolveApiKeyRotationToken(env.API_KEY_ROTATION)
  );
}

function resolveApiKeyRotationToken(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    for (const entry of parsed) {
      const record = asRecord(entry);
      const key = record ? trimToUndefined(record.key) : undefined;
      if (key && record?.active !== false) {
        return key;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function resolveTimeoutMs(env: EnvLike): number {
  const parsed = Number.parseInt(env.OPENCLAW_KNOWLEDGE_ROUTING_SHADOW_TIMEOUT_MS ?? "", 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_TIMEOUT_MS;
  }
  return Math.min(10_000, Math.max(250, parsed));
}

function boundedPreview(value: string, maxChars: number): string {
  return value
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [redacted]")
    .replace(/\b(?:api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi, "[secret]=[redacted]")
    .replace(/\b(?:sk|ghp|gho|github_pat)_[A-Za-z0-9_]{12,}\b/g, "[token]")
    .replace(/\b\d{5,}:[A-Za-z0-9_-]{20,}\b/g, "[token]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

function sanitizeToken(value: string, maxChars: number): string {
  return value.replace(/[^a-zA-Z0-9._:@/-]+/g, "-").slice(0, maxChars);
}

function stableHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function normalizeIdentifier(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().toLowerCase() || undefined : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function trimToUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error && error.name) {
    return error.name;
  }
  return typeof error === "string" ? boundedPreview(error, 120) : "unknown_error";
}
