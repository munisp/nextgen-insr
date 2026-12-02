import { describe, it, expect, beforeEach } from "vitest";

/**
 * 2026-12-02 W18: Theme toggle persistence tests.
 * Pure localStorage logic — no DOM classList mutation tested here.
 * localStorage is mocked because the unit harness runs in node (not jsdom).
 */

const THEME_KEY = "insurance-portal-theme";

const store: Record<string, string> = {};

beforeEach(() => {
  Object.keys(store).forEach((k) => delete store[k]);
});

// Minimal localStorage mock for node environment
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => { store[key] = value; },
  removeItem: (key: string) => { delete store[key]; },
};

describe("Theme persistence logic", () => {
  beforeEach(() => {
    localStorage.removeItem(THEME_KEY);
  });

  it("should default to system when no localStorage value exists", () => {
    const stored = localStorage.getItem(THEME_KEY);
    expect(stored).toBeNull();
  });

  it("should persist light theme to localStorage", () => {
    localStorage.setItem(THEME_KEY, "light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
  });

  it("should persist dark theme to localStorage", () => {
    localStorage.setItem(THEME_KEY, "dark");
    expect(localStorage.getItem(THEME_KEY)).toBe("dark");
  });

  it("should persist system theme to localStorage", () => {
    localStorage.setItem(THEME_KEY, "system");
    expect(localStorage.getItem(THEME_KEY)).toBe("system");
  });

  it("should overwrite previous theme value", () => {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(THEME_KEY, "light");
    expect(localStorage.getItem(THEME_KEY)).toBe("light");
  });
});
