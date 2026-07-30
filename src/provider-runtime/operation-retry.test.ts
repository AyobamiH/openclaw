// Provider operation retry tests cover retry timing and abort behavior.
import { describe, expect, it, vi } from "vitest";
import {
  executeProviderOperationWithRetry,
  resolveTransientProviderAttempts,
} from "./operation-retry.js";

describe("resolveTransientProviderAttempts", () => {
  it("does not round malformed attempt counts", () => {
    expect(resolveTransientProviderAttempts({ attempts: 1.5 })).toBe(1);
    expect(resolveTransientProviderAttempts({ attempts: Number.NaN })).toBe(1);
    expect(resolveTransientProviderAttempts({ attempts: Number.POSITIVE_INFINITY })).toBe(1);
    expect(resolveTransientProviderAttempts({ attempts: Number.MAX_SAFE_INTEGER + 1 })).toBe(1);
  });

  it("keeps valid attempt counts as integers", () => {
    expect(resolveTransientProviderAttempts({ attempts: 0 })).toBe(1);
    expect(resolveTransientProviderAttempts({ attempts: 3 })).toBe(3);
  });
});

describe("executeProviderOperationWithRetry", () => {
  it.each([
    ["plain fetch failure", new TypeError("fetch failed")],
    [
      "Undici connect timeout",
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error"), {
          code: "UND_ERR_CONNECT_TIMEOUT",
        }),
      }),
    ],
  ])("retries transient %s during idempotent provider stages", async (_label, firstError) => {
    const operation = vi.fn().mockRejectedValueOnce(firstError).mockResolvedValueOnce("ok");

    await expect(
      executeProviderOperationWithRetry({
        provider: "test",
        stage: "download",
        operation,
        retry: {
          attempts: 2,
          baseDelayMs: 0,
          maxDelayMs: 0,
        },
      }),
    ).resolves.toBe("ok");

    expect(operation).toHaveBeenCalledTimes(2);
  });

  it("does not retry a billable create after a bare fetch failure", async () => {
    const operation = vi.fn().mockRejectedValue(new TypeError("fetch failed"));

    await expect(
      executeProviderOperationWithRetry({
        provider: "test",
        stage: "create",
        operation,
      }),
    ).rejects.toThrow("fetch failed");

    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("does not turn fractional attempts into an extra execution", async () => {
    const operation = vi.fn(async () => {
      const error = new Error("HTTP 503");
      Object.assign(error, { status: 503 });
      throw error;
    });

    await expect(
      executeProviderOperationWithRetry({
        provider: "test",
        stage: "read",
        operation,
        retry: {
          attempts: 1.5,
          baseDelayMs: 0,
          maxDelayMs: 0,
        },
      }),
    ).rejects.toThrow("HTTP 503");

    expect(operation).toHaveBeenCalledTimes(1);
  });
});
