import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { shouldInlineAsset } from "../vite.config";

describe("Vite asset inlining configuration", () => {
  test("never inlines font files as data URIs", () => {
    for (const file of [
      "font.woff2",
      "FONT.WOFF",
      "font.ttf",
      "font.otf",
      "font.eot",
      "path/to/plus-jakarta-sans-latin-wght-normal.woff2",
    ]) {
      expect(shouldInlineAsset(file)).toBe(false);
    }
  });

  test("keeps Vite default inlining behavior for non-font assets", () => {
    for (const file of ["icon.png", "logo.svg", "image.jpg", "chunk.js", "styles.css"]) {
      expect(shouldInlineAsset(file)).toBeUndefined();
    }
  });

  test("built stylesheets contain no data:font/ URIs when dist/web exists", () => {
    const assetsDir = path.resolve(__dirname, "../dist/web/assets");
    if (!existsSync(assetsDir)) return;
    const cssFiles = readdirSync(assetsDir).filter((file) => file.endsWith(".css"));
    for (const file of cssFiles) {
      const css = readFileSync(path.join(assetsDir, file), "utf8");
      expect(css).not.toContain("data:font/");
    }
  });
});
