import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import viteConfig, { shouldInlineAsset } from "../vite.config";

const INLINED_FONT_DATA_URI_PATTERN =
  /data:(?:font\/|application\/(?:x-)?font|application\/vnd\.ms-fontobject)/i;
const FONT_URL_PATTERN = /url\(["']?(\/assets\/[^"')]+\.(?:woff2?|ttf|otf|eot))["']?\)/gi;

function collectBuiltTextFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectBuiltTextFiles(fullPath));
    } else if (/\.(?:css|js|html)$/i.test(entry.name)) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("Vite asset inlining configuration", () => {
  test("wires shouldInlineAsset into build.assetsInlineLimit", () => {
    expect(viteConfig.build?.assetsInlineLimit).toBe(shouldInlineAsset);
  });

  test("never inlines font files as data URIs", () => {
    for (const file of [
      "font.woff2",
      "FONT.WOFF",
      "font.ttf",
      "font.otf",
      "font.eot",
      "font.woff2?v=1",
      "font.woff2#subset",
      "FONT.WOFF2?v=1#hash",
      "path/to/plus-jakarta-sans-latin-wght-normal.woff2",
    ]) {
      expect(shouldInlineAsset(file)).toBe(false);
    }
  });

  test("keeps Vite default inlining behavior for non-font assets", () => {
    for (const file of [
      "icon.png",
      "icon.png?v=1",
      "logo.svg",
      "logo.svg#icon",
      "image.jpg",
      "chunk.js",
      "styles.css",
    ]) {
      expect(shouldInlineAsset(file)).toBeUndefined();
    }
  });

  const distWebDir = path.resolve(__dirname, "../dist/web");
  test.skipIf(!existsSync(distWebDir))(
    "built web assets contain no inlined font data URIs and emit referenced fonts",
    () => {
      const files = collectBuiltTextFiles(distWebDir);
      const cssFiles = files.filter((file) => file.endsWith(".css"));
      expect(cssFiles.length).toBeGreaterThan(0);

      let referencedFontCount = 0;
      for (const file of files) {
        const content = readFileSync(file, "utf8");
        expect(content).not.toMatch(INLINED_FONT_DATA_URI_PATTERN);
        if (file.endsWith(".css")) {
          for (const match of content.matchAll(FONT_URL_PATTERN)) {
            referencedFontCount += 1;
            const assetPath = path.join(distWebDir, match[1].replace(/^\/+/, ""));
            expect(existsSync(assetPath)).toBe(true);
          }
        }
      }
      expect(referencedFontCount).toBeGreaterThan(0);
    }
  );
});
