import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readJsoncFile, stripJsoncComments } from "../../../local/scripts/read-jsonc.mjs";

describe("read-jsonc", () => {
  it("strips line comments, block comments, and trailing commas while preserving strings", () => {
    const input = `{
      // line comment
      "url": "https://subboost.yaemiko.lol/sub/*keep*/a",
      "quote": "say \\"hello // world\\" \\\\",
      "commaString": "a, } , ]",
      /* block comment
         spanning multiple lines */
      "tags": ["one", "two", ],
      "nested": { "enabled": true, },
    }`;

    const parsed = JSON.parse(stripJsoncComments(input));
    expect(parsed).toEqual({
      url: "https://subboost.yaemiko.lol/sub/*keep*/a",
      quote: 'say "hello // world" \\',
      commaString: "a, } , ]",
      tags: ["one", "two"],
      nested: { enabled: true },
    });
  });

  it("handles EOF line comments without a trailing newline and throws on unterminated block comments", () => {
    expect(JSON.parse(stripJsoncComments('{"ok": true} // eof comment'))).toEqual({ ok: true });
    expect(() => stripJsoncComments('{"ok": /* missing close')).toThrow(SyntaxError);
  });

  it("rejects tokens separated by a block comment instead of merging them", () => {
    expect(() => JSON.parse(stripJsoncComments('{"delay": 1/* comment */2}'))).toThrow(SyntaxError);
    expect(() => JSON.parse(stripJsoncComments('{"enabled": tr/* comment */ue}'))).toThrow(SyntaxError);
  });

  it("reads and parses a JSONC file from disk", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "subboost-jsonc-"));
    try {
      const target = path.join(dir, "wrangler.test.jsonc");
      writeFileSync(
        target,
        `{\n  // sample wrangler config\n  "name": "subboost-personal",\n  "routes": ["a", ],\n}\n`,
        "utf8"
      );
      expect(readJsoncFile(target)).toEqual({ name: "subboost-personal", routes: ["a"] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
