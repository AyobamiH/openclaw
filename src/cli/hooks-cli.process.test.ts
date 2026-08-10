// Hooks CLI process tests cover timeout ownership and handles that outlive output.
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { buildNativeHookRelayCommand } from "../agents/harness/native-hook-relay.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const activeChildren = new Set<ChildProcess>();
const processTimeoutMs = 45_000;

afterEach(async () => {
  await Promise.all(Array.from(activeChildren, terminateChild));
});

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    activeChildren.delete(child);
    return;
  }
  child.kill("SIGKILL");
  await once(child, "close");
  activeChildren.delete(child);
}

async function createLingeringPluginFixture(): Promise<{
  configPath: string;
  markerPath: string;
  stateDir: string;
}> {
  const root = tempDirs.make("openclaw-hooks-cli-");
  const stateDir = path.join(root, "state");
  const pluginDir = path.join(root, "linger-plugin");
  const markerPath = path.join(root, "registered");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(pluginDir, { recursive: true });
  await fs.writeFile(
    path.join(pluginDir, "package.json"),
    JSON.stringify({
      name: "linger-plugin",
      version: "1.0.0",
      type: "module",
      openclaw: { extensions: ["./index.js"] },
    }),
  );
  await fs.writeFile(
    path.join(pluginDir, "openclaw.plugin.json"),
    JSON.stringify({
      id: "linger",
      name: "Linger",
      configSchema: { type: "object", additionalProperties: false, properties: {} },
    }),
  );
  await fs.writeFile(
    path.join(pluginDir, "index.js"),
    [
      'import fs from "node:fs";',
      "export default {",
      '  id: "linger",',
      '  name: "Linger",',
      "  register() {",
      '    fs.writeFileSync(process.env.LINGER_MARKER, "registered\\n");',
      "    setInterval(() => {}, 60_000);",
      "  },",
      "};",
      "",
    ].join("\n"),
  );
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      plugins: {
        load: { paths: [pluginDir] },
        entries: { linger: { enabled: true } },
      },
    }),
  );
  return { configPath, markerPath, stateDir };
}

async function createLingeringPreloadFixture(): Promise<{
  markerPath: string;
  preloadPath: string;
  stateDir: string;
}> {
  const root = tempDirs.make("openclaw-hooks-relay-");
  const markerPath = path.join(root, "loaded");
  const preloadPath = path.join(root, "linger.mjs");
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    preloadPath,
    [
      'import fs from "node:fs";',
      'fs.writeFileSync(process.env.LINGER_MARKER, "loaded\\n");',
      "setInterval(() => {}, 60_000);",
      "",
    ].join("\n"),
  );
  return { markerPath, preloadPath, stateDir };
}

async function createOwnershipFixture(): Promise<{
  childPidPath: string;
  nodeWrapperPath: string;
  pidLogPath: string;
  preloadPath: string;
  readyMarkerPath: string;
  stateDir: string;
}> {
  const root = tempDirs.make("openclaw-hooks-owner-");
  const childPidPath = path.join(root, "owner-child-pid");
  const nodeWrapperPath = path.join(root, "node-with-tsx");
  const pidLogPath = path.join(root, "pids");
  const preloadPath = path.join(root, "track-relay-pid.mjs");
  const readyMarkerPath = path.join(root, "ready");
  const stateDir = path.join(root, "state");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(
    preloadPath,
    [
      'import fs from "node:fs";',
      "fs.appendFileSync(process.env.RELAY_PID_LOG, `${process.pid}\\n`);",
      "const originalAsyncIterator = process.stdin[Symbol.asyncIterator].bind(process.stdin);",
      "process.stdin[Symbol.asyncIterator] = function () {",
      "  fs.writeFileSync(process.env.RELAY_READY_MARKER, `${process.pid}\\n`);",
      "  return originalAsyncIterator();",
      "};",
      "",
    ].join("\n"),
  );
  await fs.writeFile(
    nodeWrapperPath,
    ["#!/bin/sh", 'exec "$OPENCLAW_TEST_NODE" --import tsx "$@"', ""].join("\n"),
  );
  await fs.chmod(nodeWrapperPath, 0o755);
  return {
    childPidPath,
    nodeWrapperPath,
    pidLogPath,
    preloadPath,
    readyMarkerPath,
    stateDir,
  };
}

async function readPidFile(filePath: string): Promise<number[]> {
  try {
    return (await fs.readFile(filePath, "utf8"))
      .split(/\s+/u)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
  } catch {
    return [];
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function ownershipCommand(
  fixture: Awaited<ReturnType<typeof createOwnershipFixture>>,
  timeoutMs: number,
): string {
  return buildNativeHookRelayCommand({
    provider: "codex",
    relayId: "ownership-test",
    event: "post_tool_use",
    executable: path.resolve("src/entry.ts"),
    nodeExecutable: fixture.nodeWrapperPath,
    timeoutMs,
  });
}

function ownershipEnv(
  fixture: Awaited<ReturnType<typeof createOwnershipFixture>>,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    NODE_COMPILE_CACHE: path.join(fixture.stateDir, "node-compile-cache"),
    NODE_ENV: undefined,
    NODE_OPTIONS: `--import=${pathToFileURL(fixture.preloadPath).href}`,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    OPENCLAW_STATE_DIR: fixture.stateDir,
    OPENCLAW_TEST_NODE: process.execPath,
    RELAY_PID_LOG: fixture.pidLogPath,
    RELAY_READY_MARKER: fixture.readyMarkerPath,
    VITEST: undefined,
  };
}

async function spawnOwnedRelay(
  fixture: Awaited<ReturnType<typeof createOwnershipFixture>>,
): Promise<ChildProcessWithoutNullStreams> {
  const child = spawn("/bin/sh", ["-lc", ownershipCommand(fixture, 60_000)], {
    cwd: path.resolve("."),
    env: ownershipEnv(fixture),
    stdio: ["pipe", "pipe", "pipe"],
  });
  activeChildren.add(child);
  child.once("close", () => activeChildren.delete(child));
  const timeoutOwnedPid = child.pid;
  if (!timeoutOwnedPid) {
    throw new Error("Expected native hook relay timeout-owned PID");
  }
  await expect
    .poll(async () => (await readPidFile(fixture.readyMarkerPath))[0], {
      interval: 100,
      timeout: processTimeoutMs,
    })
    .toBe(timeoutOwnedPid);
  expect(new Set(await readPidFile(fixture.pidLogPath))).toEqual(new Set([timeoutOwnedPid]));
  return child;
}

async function runHooksCli(params: {
  args: string[];
  env?: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMessage: string;
}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/entry.ts", ...params.args], {
    cwd: path.resolve("."),
    env: {
      ...process.env,
      NODE_ENV: undefined,
      VITEST: undefined,
      ...params.env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  activeChildren.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(params.stdin ?? "");

  return await new Promise<{
    code: number | null;
    signal: NodeJS.Signals | null;
    stderr: string;
    stdout: string;
  }>((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, processTimeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      reject(error);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (timedOut) {
        reject(new Error(`${params.timeoutMessage}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
        return;
      }
      resolve({ code, signal, stderr, stdout });
    });
  });
}

async function runHooksRelay(params: { event: "post_tool_use" | "pre_tool_use"; stdin: string }) {
  const fixture = await createLingeringPreloadFixture();
  const result = await runHooksCli({
    args: [
      "hooks",
      "relay",
      "--provider",
      "codex",
      "--relay-id",
      "missing-relay",
      "--event",
      params.event,
      "--timeout",
      "50",
    ],
    env: {
      LINGER_MARKER: fixture.markerPath,
      NODE_OPTIONS: `--import=${pathToFileURL(fixture.preloadPath).href}`,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_STATE_DIR: fixture.stateDir,
    },
    stdin: params.stdin,
    timeoutMessage: `hooks relay ${params.event} did not exit after emitting output`,
  });
  await expect(fs.readFile(fixture.markerPath, "utf8")).resolves.toBe("loaded\n");
  return result;
}

describe("hooks CLI process lifecycle", () => {
  it("exits after JSON output when plugin registration leaves a ref'd handle", async () => {
    const fixture = await createLingeringPluginFixture();
    const result = await runHooksCli({
      args: ["hooks", "list", "--json"],
      env: {
        LINGER_MARKER: fixture.markerPath,
        OPENCLAW_CONFIG_PATH: fixture.configPath,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
        OPENCLAW_STATE_DIR: fixture.stateDir,
      },
      timeoutMessage: "hooks list did not exit after emitting output",
    });

    expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
    expect(result.stderr).not.toContain("Error:");
    expect(JSON.parse(result.stdout)).toMatchObject({ hooks: expect.any(Array) });
    await expect(fs.readFile(fixture.markerPath, "utf8")).resolves.toBe("registered\n");
  }, 60_000);

  it("exits after a timed-out observational relay despite a ref'd handle", async () => {
    const result = await runHooksRelay({ event: "post_tool_use", stdin: "{}" });

    expect(result, result.stderr).toMatchObject({ code: 0, signal: null, stdout: "" });
    expect(result.stderr).toMatch(/native hook relay (timed out|unavailable)/);
  }, 60_000);

  it("flushes fail-closed PreToolUse JSON before exiting with a ref'd handle", async () => {
    const result = await runHooksRelay({ event: "pre_tool_use", stdin: "{}" });

    expect(result, result.stderr).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: expect.any(String),
      },
    });
  }, 60_000);

  it("preserves malformed-input failure while forcing one-shot exit", async () => {
    const result = await runHooksRelay({ event: "post_tool_use", stdin: "{nope" });

    expect(result).toMatchObject({ code: 1, signal: null, stdout: "" });
    expect(result.stderr).toContain("failed to read native hook input");
  }, 60_000);

  it.runIf(process.platform !== "win32")(
    "cancels the actual relay PID without leaving descendants",
    async () => {
      const fixture = await createOwnershipFixture();
      const child = await spawnOwnedRelay(fixture);
      const timeoutOwnedPid = child.pid!;
      const closed = once(child, "close");

      expect(child.kill("SIGTERM")).toBe(true);
      await closed;
      await expect
        .poll(async () => (await readPidFile(fixture.pidLogPath)).filter(isProcessAlive), {
          interval: 50,
          timeout: 5_000,
        })
        .toEqual([]);
      expect(isProcessAlive(timeoutOwnedPid)).toBe(false);
    },
    90_000,
  );

  it.runIf(process.platform !== "win32")(
    "kills the timeout-owned relay without creating an orphan",
    async () => {
      const fixture = await createOwnershipFixture();
      const child = await spawnOwnedRelay(fixture);
      const timeoutOwnedPid = child.pid!;
      const closed = once(child, "close");

      expect(child.kill("SIGKILL")).toBe(true);
      await closed;
      await expect
        .poll(async () => (await readPidFile(fixture.pidLogPath)).filter(isProcessAlive), {
          interval: 50,
          timeout: 5_000,
        })
        .toEqual([]);
      expect(isProcessAlive(timeoutOwnedPid)).toBe(false);
    },
    90_000,
  );

  it.runIf(process.platform !== "win32")(
    "bounds a relay after owner death and allows the next relay to start cleanly",
    async () => {
      const fixture = await createOwnershipFixture();
      const command = ownershipCommand(fixture, 2_000);
      const ownerScript = [
        'const { spawn } = require("node:child_process");',
        'const fs = require("node:fs");',
        "const childEnv = { ...process.env, NODE_OPTIONS: process.env.RELAY_NODE_OPTIONS };",
        "delete childEnv.RELAY_NODE_OPTIONS;",
        'const child = spawn("/bin/sh", ["-lc", process.env.RELAY_COMMAND], {',
        '  cwd: process.env.RELAY_CWD, env: childEnv, stdio: ["pipe", "ignore", "ignore"]',
        "});",
        "fs.writeFileSync(process.env.OWNER_CHILD_PID, `${child.pid}\\n`);",
        "setInterval(() => {}, 60_000);",
      ].join("\n");
      const env = ownershipEnv(fixture);
      const owner = spawn(process.execPath, ["-e", ownerScript], {
        cwd: path.resolve("."),
        env: {
          ...env,
          NODE_OPTIONS: undefined,
          OWNER_CHILD_PID: fixture.childPidPath,
          RELAY_COMMAND: command,
          RELAY_CWD: path.resolve("."),
          RELAY_NODE_OPTIONS: env.NODE_OPTIONS,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      activeChildren.add(owner);
      owner.once("close", () => activeChildren.delete(owner));

      await expect
        .poll(async () => (await readPidFile(fixture.readyMarkerPath))[0], {
          interval: 100,
          timeout: processTimeoutMs,
        })
        .toBeTypeOf("number");
      const relayPid = (await readPidFile(fixture.readyMarkerPath))[0]!;
      expect((await readPidFile(fixture.childPidPath))[0]).toBe(relayPid);

      const ownerClosed = once(owner, "close");
      expect(owner.kill("SIGKILL")).toBe(true);
      await ownerClosed;
      await expect
        .poll(() => isProcessAlive(relayPid), { interval: 100, timeout: 10_000 })
        .toBe(false);

      const next = await runHooksRelay({ event: "post_tool_use", stdin: "{}" });
      expect(next, next.stderr).toMatchObject({ code: 0, signal: null });
      expect((await readPidFile(fixture.pidLogPath)).filter(isProcessAlive)).toEqual([]);
    },
    120_000,
  );
});
