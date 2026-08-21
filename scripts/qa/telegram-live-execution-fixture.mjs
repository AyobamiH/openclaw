#!/usr/bin/env node

const runId = process.argv[2]?.trim() || `telegram-live-${Date.now()}`;
const delayMs = Number.parseInt(process.argv[3] ?? "4000", 10);
if (!Number.isSafeInteger(delayMs) || delayMs < 250) {
  process.stderr.write("delay must be an integer >= 250ms\n");
  process.exit(2);
}

const startedAt = Date.now();
const emit = (stage, state) => {
  process.stdout.write(
    `${JSON.stringify({
      fixture: "telegram-live-execution",
      runId,
      pid: process.pid,
      stage,
      state,
      elapsedMs: Date.now() - startedAt,
      emittedAt: new Date().toISOString(),
    })}\n`,
  );
};

emit(0, "started");
for (const [stage, state] of [
  [1, "inspecting"],
  [2, "executing"],
  [3, "verifying"],
]) {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  emit(stage, state);
}
await new Promise((resolve) => setTimeout(resolve, delayMs));
emit(4, "completed");
