import { describe, expect, test } from "bun:test";
import {
  EMPTY_SHA1_BASE32,
  hasWaybackToolbarInjection,
  isPdfMagicBytes,
  parseCdxPayload,
  rowsToWaybackCaptures,
} from "../src/tracks/wayback.ts";

describe("Track A: Wayback CDX parser & filters", () => {
  test("parses JSON CDX with resumeKey and deduplicates non-adjacent digests while dropping noise", () => {
    const payload = JSON.stringify([
      [
        "urlkey",
        "timestamp",
        "original",
        "mimetype",
        "statuscode",
        "digest",
        "length",
      ],
      [
        "com,p6codex)/p6codexalpha.pdf",
        "20150316173723",
        "http://p6codex.com/P6CodexAlpha.pdf",
        "application/pdf",
        "200",
        "U3ZRSXJIZL224O6LV3YVZANCYXS5E5Q5",
        "1468550",
      ],
      [
        "com,p6codex)/p6codexalpha.pdf",
        "20220814224243",
        "http://p6codex.com/P6CodexAlpha.pdf",
        "application/pdf",
        "200",
        "SFS2K6BN3HAACX3NYZQFYHTU4H5BSLQR",
        "749831",
      ],
      // Non-adjacent duplicate digest should be removed globally
      [
        "com,p6codex)/p6codexalpha.pdf",
        "20240612235555",
        "http://p6codex.com/P6CodexAlpha.pdf",
        "application/pdf",
        "200",
        "U3ZRSXJIZL224O6LV3YVZANCYXS5E5Q5",
        "1443095",
      ],
      // Noise URL and empty SHA-1 should be dropped
      [
        "com,d20modernpf)/?wordfence_lh=1&hid=abc",
        "20190101000000",
        "http://d20modernpf.com/?wordfence_lh=1&hid=abc",
        "text/html",
        "200",
        "ABCDEFGH12345678ABCDEFGH12345678",
        "500",
      ],
      [
        "com,p6codex)/favicon.ico",
        "20141224091357",
        "http://p6codex.com/favicon.ico",
        "image/x-icon",
        "200",
        EMPTY_SHA1_BASE32,
        "420",
      ],
      [],
      ["next-page-token"],
    ]);

    const parsed = parseCdxPayload(payload);
    expect(parsed.resumeKey).toBe("next-page-token");

    const captures = rowsToWaybackCaptures(parsed.rows);
    expect(captures).toHaveLength(2);
    expect(captures[0]?.playbackUrl).toBe(
      "https://web.archive.org/web/20150316173723id_/http://p6codex.com/P6CodexAlpha.pdf",
    );
    expect(captures[1]?.digest).toBe("SFS2K6BN3HAACX3NYZQFYHTU4H5BSLQR");
  });

  test("verifies PDF magic bytes and rejects Wayback toolbar-injected HTML", () => {
    expect(isPdfMagicBytes(new TextEncoder().encode("%PDF-1.5\n"))).toBe(true);
    expect(isPdfMagicBytes(new TextEncoder().encode("<html>"))).toBe(false);
    expect(hasWaybackToolbarInjection('<script src="/static/wombat.js">')).toBe(
      true,
    );
    expect(hasWaybackToolbarInjection("<html><body>Clean</body></html>")).toBe(
      false,
    );
  });
});
