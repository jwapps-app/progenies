import { afterEach, describe, expect, it, vi } from "vitest";
import { storage } from "./storage";

afterEach(() => vi.unstubAllGlobals());

describe("storage", () => {
  it("falls back to memory when the browser blocks site data", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
      removeItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    expect(storage.get("k")).toBeNull();
    storage.set("k", "v");
    expect(storage.get("k")).toBe("v");
    storage.remove("k");
    expect(storage.get("k")).toBeNull();
  });
});
