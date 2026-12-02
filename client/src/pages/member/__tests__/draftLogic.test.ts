import { describe, it, expect, beforeEach } from "vitest";

/**
 * 2026-12-02 W18: FNOL draft save/restore logic tests.
 * Pure localStorage boundary — no React render cycle or IndexedDB.
 * localStorage is mocked because the unit harness runs in node (not jsdom).
 */

const DRAFT_KEY = "fnol_draft_v2";

interface DraftPayload {
  policyId: string;
  claimType: string;
  incidentDate: string;
  claimedAmount: string;
  description: string;
}

const store: Record<string, string> = {};

beforeEach(() => {
  Object.keys(store).forEach((k) => delete store[k]);
});

(globalThis as Record<string, unknown>).localStorage = {
  getItem: (key: string) => store[key] ?? null,
  setItem: (key: string, value: string) => { store[key] = value; },
  removeItem: (key: string) => { delete store[key]; },
  get length() { return Object.keys(store).length; },
  key: (index: number) => Object.keys(store)[index] ?? null,
  clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
};

function saveDraft(draft: DraftPayload): "saved" | "evicted-and-saved" | "failed" {
  const payload = JSON.stringify({ ...draft, savedAt: Date.now() });
  try {
    localStorage.setItem(DRAFT_KEY, payload);
    return "saved";
  } catch (err) {
    const isQuota =
      err instanceof DOMException &&
      (err.name === "QuotaExceededError" || err.name === "NS_ERROR_DOM_QUOTA_REACHED");
    if (!isQuota) return "failed";

    const draftKeys: Array<{ key: string; savedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith("fnol_draft")) {
        try {
          const raw = localStorage.getItem(key);
          if (raw) {
            const parsed = JSON.parse(raw) as { savedAt?: number };
            if (parsed.savedAt) draftKeys.push({ key, savedAt: parsed.savedAt });
          }
        } catch {
          // ignore malformed
        }
      }
    }
    draftKeys.sort((a, b) => a.savedAt - b.savedAt);
    const oldestOther = draftKeys.find((d) => d.key !== DRAFT_KEY);
    if (oldestOther) {
      localStorage.removeItem(oldestOther.key);
    } else if (draftKeys.length > 0) {
      localStorage.removeItem(draftKeys[0].key);
    }

    try {
      localStorage.setItem(DRAFT_KEY, payload);
      return "evicted-and-saved";
    } catch {
      return "failed";
    }
  }
}

function loadDraft(): DraftPayload | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DraftPayload & { savedAt?: number };
    return {
      policyId: parsed.policyId ?? "",
      claimType: parsed.claimType ?? "",
      incidentDate: parsed.incidentDate ?? "",
      claimedAmount: parsed.claimedAmount ?? "",
      description: parsed.description ?? "",
    };
  } catch {
    return null;
  }
}

function clearDraft() {
  localStorage.removeItem(DRAFT_KEY);
}

describe("FNOL draft persistence", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("should save and restore a complete draft", () => {
    const draft: DraftPayload = {
      policyId: "42",
      claimType: "Motor Accident",
      incidentDate: "2026-12-01",
      claimedAmount: "50000",
      description: "Rear collision on Third Mainland Bridge",
    };
    expect(saveDraft(draft)).toBe("saved");
    expect(loadDraft()).toEqual(draft);
  });

  it("should return null when no draft exists", () => {
    expect(loadDraft()).toBeNull();
  });

  it("should clear draft successfully", () => {
    saveDraft({ policyId: "1", claimType: "Test", incidentDate: "", claimedAmount: "", description: "" });
    clearDraft();
    expect(loadDraft()).toBeNull();
  });

  it("should handle partial drafts gracefully", () => {
    saveDraft({ policyId: "", claimType: "Fire", incidentDate: "", claimedAmount: "", description: "" });
    const restored = loadDraft();
    expect(restored).not.toBeNull();
    expect(restored?.claimType).toBe("Fire");
    expect(restored?.policyId).toBe("");
  });

  it("should survive malformed localStorage content", () => {
    localStorage.setItem(DRAFT_KEY, "not-json");
    expect(loadDraft()).toBeNull();
  });

  it("should include savedAt timestamp", () => {
    const before = Date.now();
    saveDraft({ policyId: "7", claimType: "Theft", incidentDate: "", claimedAmount: "", description: "" });
    const raw = localStorage.getItem(DRAFT_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed.savedAt).toBeGreaterThanOrEqual(before);
    expect(parsed.savedAt).toBeLessThanOrEqual(Date.now());
  });
});

describe("FNOL draft quota handling", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("should evict oldest draft and retry on QuotaExceededError", () => {
    // Seed an older draft under a different key
    localStorage.setItem(
      "fnol_draft_v2_old",
      JSON.stringify({ policyId: "99", claimType: "Old", incidentDate: "", claimedAmount: "", description: "", savedAt: 1000 })
    );

    let callCount = 0;
    const originalSetItem = localStorage.setItem.bind(localStorage);
    (globalThis as Record<string, unknown>).localStorage = {
      ...localStorage,
      setItem: (key: string, value: string) => {
        callCount++;
        if (key === DRAFT_KEY && callCount <= 1) {
          throw new DOMException("Quota exceeded", "QuotaExceededError");
        }
        originalSetItem(key, value);
      },
    };

    const result = saveDraft({
      policyId: "42",
      claimType: "Motor Accident",
      incidentDate: "2026-12-01",
      claimedAmount: "50000",
      description: "Rear collision",
    });

    expect(result).toBe("evicted-and-saved");
    expect(localStorage.getItem("fnol_draft_v2_old")).toBeNull();
    expect(loadDraft()?.policyId).toBe("42");

    // Restore
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value; },
      removeItem: (key: string) => { delete store[key]; },
      get length() { return Object.keys(store).length; },
      key: (index: number) => Object.keys(store)[index] ?? null,
      clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
    };
  });

  it("should return failed when quota persists after eviction", () => {
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
      removeItem: () => {},
      get length() { return 0; },
      key: () => null,
      clear: () => {},
    };

    const result = saveDraft({
      policyId: "42",
      claimType: "Motor Accident",
      incidentDate: "2026-12-01",
      claimedAmount: "50000",
      description: "Rear collision",
    });

    expect(result).toBe("failed");

    // Restore
    (globalThis as Record<string, unknown>).localStorage = {
      getItem: (key: string) => store[key] ?? null,
      setItem: (key: string, value: string) => { store[key] = value; },
      removeItem: (key: string) => { delete store[key]; },
      get length() { return Object.keys(store).length; },
      key: (index: number) => Object.keys(store)[index] ?? null,
      clear: () => { Object.keys(store).forEach((k) => delete store[k]); },
    };
  });
});
