import { describe, expect, test } from "bun:test";
import {
  createKeyedToast,
  createToast,
  getToastAppearance,
  getToastDurationMs,
  inferToastTone,
} from "./toast";

describe("toast tone & appearance helpers (issue #21)", () => {
  test("uses error icon, alert role, and destructive styling for error toasts", () => {
    const toast = createToast("Query error: TypeError: not a function", "error");
    expect(toast).toEqual({
      message: "Query error: TypeError: not a function",
      tone: "error",
    });

    const appearance = getToastAppearance(toast.tone);
    expect(appearance.role).toBe("alert");
    expect(appearance.icon).toBe("alert");
    expect(appearance.containerClassName).toContain("#FFF5F5");
    expect(appearance.containerClassName).toContain("#B42318");
    expect(appearance.iconClassName).toContain("#D92D20");
    expect(appearance.iconClassName).not.toContain("#9FE870");
  });

  test("uses check icon and dark forest styling for success toasts", () => {
    const toast = createToast('Persisted 12 rows to DuckDB table "sales"', "success");
    expect(toast.tone).toBe("success");

    const appearance = getToastAppearance(toast.tone);
    expect(appearance.role).toBe("status");
    expect(appearance.icon).toBe("check");
    expect(appearance.containerClassName).toContain("#111813");
    expect(appearance.iconClassName).toContain("#9FE870");
  });

  test("uses info icon and neutral surface styling for info toasts", () => {
    const toast = createToast("Viewing data as RLS Role: EU Lead", "info");
    expect(toast.tone).toBe("info");

    const appearance = getToastAppearance(toast.tone);
    expect(appearance.role).toBe("status");
    expect(appearance.icon).toBe("info");
    expect(appearance.containerClassName).toContain("bg-white");
  });

  test("respects explicit tone over message text inference", () => {
    expect(createToast("Saved Error Summary query", "success").tone).toBe("success");
    expect(createToast("Unexpected response", "error").tone).toBe("error");
    expect(createToast("Failed rows preview ready", "info").tone).toBe("info");
  });

  test("infers error tone for legacy single-arg error notifications while keeping successes green", () => {
    expect(inferToastTone("Query error: missing column")).toBe("error");
    expect(inferToastTone("Failed to save report")).toBe("error");
    expect(inferToastTone("Connector sync failed")).toBe("error");
    expect(inferToastTone("Sign-out failed.")).toBe("error");
    expect(inferToastTone("Could not copy to clipboard")).toBe("error");
    expect(inferToastTone("Invalid report JSON")).toBe("error");

    expect(inferToastTone("Saved TypeScript query")).toBe("success");
    expect(inferToastTone('Persisted 4 rows to DuckDB table "summary" in 12 ms')).toBe("success");
    expect(inferToastTone("Copied to clipboard")).toBe("success");
    expect(inferToastTone("Deleted query")).toBe("success");
  });

  test("keys repeated identical messages uniquely and adjusts duration for error and undo actions (issue #2 F20)", () => {
    const first = createKeyedToast(1, "Copied to clipboard", "success");
    const second = createKeyedToast(2, "Copied to clipboard", "success");
    expect(first.id).not.toBe(second.id);
    expect(first.message).toBe(second.message);
    expect(getToastDurationMs(first)).toBe(3600);

    const errToast = createKeyedToast(3, "Failed to save", "error");
    expect(getToastDurationMs(errToast)).toBe(5000);

    const undoToast = createKeyedToast(4, 'Removed "Revenue"', "info", {
      label: "Undo",
      onAction: () => {},
    });
    expect(undoToast.action?.label).toBe("Undo");
    expect(getToastDurationMs(undoToast)).toBe(6500);
  });
});
