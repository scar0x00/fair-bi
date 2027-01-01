import { describe, expect, test } from "bun:test";
import { errorMessage } from "./errors";

describe("errorMessage", () => {
  test("uses a trimmed Error message when present", () => {
    expect(errorMessage(new Error("  Invalid measure expression.  "), "Fallback")).toBe(
      "Invalid measure expression."
    );
  });

  test("falls back for empty errors, non-errors, and blank strings", () => {
    expect(errorMessage(new Error("   "), "Fallback")).toBe("Fallback");
    expect(errorMessage("", "Fallback")).toBe("Fallback");
    expect(errorMessage("   ", "Fallback")).toBe("Fallback");
    expect(errorMessage({ message: "not an error" }, "Fallback")).toBe("Fallback");
    expect(errorMessage(null, "Fallback")).toBe("Fallback");
    expect(errorMessage(undefined, "Fallback")).toBe("Fallback");
  });

  test("accepts non-empty thrown strings", () => {
    expect(errorMessage("  Offline  ", "Fallback")).toBe("Offline");
  });
});
