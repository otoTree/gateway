import { describe, expect, it, vi } from "vitest";
import { ConfigCache } from "../src/redis/config-cache.js";

describe("ConfigCache", () => {
  it("coalesces concurrent cache misses into one database load", async () => {
    const getJson = vi.fn().mockResolvedValue(null);
    const setJson = vi.fn().mockResolvedValue(undefined);
    const redis = { getJson, setJson, cacheTtlSeconds: 60 } as never;
    const cache = new ConfigCache(redis);
    let loads = 0;
    const loader = async () => {
      loads += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { value: "fresh" };
    };

    const values = await Promise.all([cache.load("config:key", loader), cache.load("config:key", loader), cache.load("config:key", loader)]);

    expect(values).toEqual([{ value: "fresh" }, { value: "fresh" }, { value: "fresh" }]);
    expect(loads).toBe(1);
    expect(setJson).toHaveBeenCalledTimes(1);
    expect(setJson.mock.calls[0][2]).toBeGreaterThanOrEqual(54);
    expect(setJson.mock.calls[0][2]).toBeLessThanOrEqual(66);
  });

  it("returns the database value when cache operations fail", async () => {
    const redis = {
      getJson: vi.fn().mockRejectedValue(new Error("redis down")),
      setJson: vi.fn().mockRejectedValue(new Error("redis down")),
      cacheTtlSeconds: 60
    } as never;
    const cache = new ConfigCache(redis);
    await expect(cache.load("config:key", async () => "database")).resolves.toBe("database");
  });
});
