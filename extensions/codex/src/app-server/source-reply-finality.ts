import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "openclaw/plugin-sdk/agent-harness-runtime";

type SourceReplyDeliveryIntent = {
  record: MessagingToolSend | MessagingToolSourceReplyPayload;
  final: boolean | undefined;
};

const sourceReplyDeliveryIntents = new WeakMap<object, SourceReplyDeliveryIntent[]>();

/** Retain source-reply intent until the owning Codex turn has an authoritative outcome. */
export function recordCodexSourceReplyDeliveryIntent(
  owner: object,
  intent: SourceReplyDeliveryIntent,
): void {
  const intents = sourceReplyDeliveryIntents.get(owner);
  if (intents) {
    intents.push(intent);
    return;
  }
  sourceReplyDeliveryIntents.set(owner, [intent]);
}

/** Resolve omitted finality without changing explicit progress or final markers. */
export function settleCodexSourceReplyFinality(owner: object, turnSucceeded: boolean): boolean {
  const intents = sourceReplyDeliveryIntents.get(owner);
  if (!intents) {
    return false;
  }
  const lastIntent = intents.at(-1);
  for (const intent of intents) {
    if (intent.final !== undefined) {
      continue;
    }
    // Omitted finality is progress while the turn is active. Only the latest
    // omitted source reply becomes final after authoritative turn success.
    intent.record.sourceReplyFinal = turnSucceeded && intent === lastIntent;
  }
  sourceReplyDeliveryIntents.delete(owner);
  return turnSucceeded && intents.some((intent) => intent.record.sourceReplyFinal === true);
}
