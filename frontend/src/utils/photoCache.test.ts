import { describe, expect, it, vi } from "vitest";

vi.mock("../api/client", () => ({
  ApiError: class extends Error {
    constructor(
      public status: number,
      message: string
    ) {
      super(message);
    }
  },
}));

import { ApiError } from "../api/client";
import { PhotoCache, type ChartNode } from "./photoCache";

const chart = (...ids: string[]): ChartNode => ({
  id: "root",
  unions: [{ spouse: null, children: ids.map((id) => ({ id, unions: [] })) }],
});
const photoOf = (root: ChartNode, i = 0) => root.unions![0].children[i].photo_url;

describe("PhotoCache", () => {
  it("asks once per person, with or without a photo", async () => {
    const fetch = vi.fn(async () => ({ a: "A" }) as Record<string, string>);
    const cache = new PhotoCache(fetch);
    const first = chart("a", "b");
    expect(await cache.load(first)).toBe(true);
    expect(photoOf(first)).toBe("A");
    const second = chart("a", "b");
    expect(await cache.load(second)).toBe(false);
    expect(photoOf(second)).toBe("A");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("picks up photos added, replaced and removed on people who changed", async () => {
    let server: Record<string, string> = { a: "A1" };
    const cache = new PhotoCache(async () => server);
    const people = (v: string) => [{ id: "a", updated_at: v }, { id: "b", updated_at: "1" }];
    cache.sync(people("1"));
    await cache.load(chart("a", "b"));
    for (const [version, photo] of [["2", "A2"], ["3", undefined], ["4", "A4"]] as const) {
      server = photo ? { a: photo } : {};
      cache.sync(people(version));
      const root = chart("a", "b");
      await cache.load(root);
      expect(photoOf(root) ?? undefined).toBe(photo);
    }
  });

  it("doesn't keep an answer that was overtaken by a change", async () => {
    let answer!: (v: Record<string, string>) => void;
    const fetch = vi
      .fn<(ids: string[]) => Promise<Record<string, string>>>()
      .mockImplementationOnce(() => new Promise((r) => (answer = r)))
      .mockResolvedValue({ a: "new" });
    const cache = new PhotoCache(fetch);
    cache.sync([{ id: "a", updated_at: "1" }]);
    const pending = cache.load(chart("a"));
    cache.sync([{ id: "a", updated_at: "2" }]);
    answer({ a: "old" });
    await pending;
    const root = chart("a");
    await cache.load(root);
    expect(photoOf(root)).toBe("new");
  });

  it("survives a failed batch and asks again next time", async () => {
    const fetch = vi
      .fn<(ids: string[]) => Promise<Record<string, string>>>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValue({ a: "A" });
    const cache = new PhotoCache(fetch);
    expect(await cache.load(chart("a"))).toBe(false);
    expect(await cache.load(chart("a"))).toBe(true);
  });

  it("asks for fewer at a time when the server says it's too much", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `p${i}`);
    let active = 0;
    let peak = 0;
    const cache = new PhotoCache(async (batch) => {
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (batch.length > 100) throw new ApiError(413, "too big");
      return Object.fromEntries(batch.map((id) => [id, id]));
    });
    const root = chart(...ids);
    expect(await cache.load(root)).toBe(true);
    expect(root.unions![0].children.every((c) => c.photo_url === c.id)).toBe(true);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
