import { afterEach, expect, test, vi } from "vitest";
import { notAuthenticatedError, offlineError } from "@silverbulletmd/silverbullet/constants";
import { loadWithRetry } from "./vault_web_boot.ts";

afterEach(() => {
  vi.useRealTimers();
});

test("a failed load is tried again and the later result is used", async () => {
  const load = vi.fn().mockRejectedValueOnce(offlineError).mockResolvedValue("config");
  await expect(loadWithRetry(load, [0, 0])).resolves.toBe("config");
  expect(load).toHaveBeenCalledTimes(2);
});

test("the retries stop after the last delay and the last failure is thrown", async () => {
  vi.useFakeTimers();
  const load = vi.fn().mockRejectedValue(offlineError);
  const result = expect(loadWithRetry(load)).rejects.toBe(offlineError);
  await vi.advanceTimersByTimeAsync(4000);
  await result;
  expect(load).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(load).toHaveBeenCalledTimes(3);
});

test("a redirect to sign-in is not retried", async () => {
  const load = vi.fn().mockRejectedValue(notAuthenticatedError);
  await expect(loadWithRetry(load, [0, 0])).rejects.toBe(notAuthenticatedError);
  expect(load).toHaveBeenCalledTimes(1);
});
