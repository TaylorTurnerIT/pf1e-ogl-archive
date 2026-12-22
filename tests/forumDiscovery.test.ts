import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FetchLike } from "../src/core/http.ts";
import { PrivateOutreachDb } from "../src/core/outreachDb.ts";
import {
  extractRelevantLinksFromText,
  ingestRedditJsonlDump,
  probeGoogleDocExport,
} from "../src/tracks/forumDiscovery.ts";

describe("Track D: Forum, Reddit dump & Google Docs discovery", () => {
  test("detects Google Docs login redirect and MIME mismatch vs clean public OGL export", async () => {
    const loginFetch: FetchLike = async () =>
      ({
        ok: true,
        status: 200,
        url: "https://accounts.google.com/ServiceLogin?continue=...",
        headers: new Headers({ "content-type": "text/html; charset=utf-8" }),
        text: async () => "<html>Sign in</html>",
      }) as Response;

    const loginRes = await probeGoogleDocExport({
      urlOrId:
        "https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUv/edit",
      fetchImpl: loginFetch,
    });
    expect(loginRes.isAccessible).toBe(false);
    expect(loginRes.failureReason).toBe("login_redirect");

    const okFetch: FetchLike = async () =>
      ({
        ok: true,
        status: 200,
        url: "https://doc-00-00-docs.googleusercontent.com/docs/securesc/export",
        headers: new Headers({
          "content-type": "text/markdown; charset=utf-8",
        }),
        text: async () =>
          "# Playtest Class\nOPEN GAME LICENSE Version 1.0a\nSection 15 Copyright Notice",
      }) as Response;

    const okRes = await probeGoogleDocExport({
      urlOrId: "1AbCdEfGhIjKlMnOpQrStUv",
      fetchImpl: okFetch,
    });
    expect(okRes.isAccessible).toBe(true);
    expect(okRes.hasOglBlock).toBe(true);
  });

  test("ingests offline r/Pathfinder_RPG JSONL dump and extracts Google Docs & itch.io links", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf1e-reddit-"));
    const outreach = new PrivateOutreachDb(":memory:", {
      allowOutsidePrivate: true,
    });
    try {
      const dumpPath = path.join(tmp, "submissions.jsonl");
      fs.writeFileSync(
        dumpPath,
        [
          JSON.stringify({
            id: "1wqd4bb",
            title: "EP 6 or 8 rules playtest",
            author: "DrDirtPhD",
            selftext:
              "Check https://docs.google.com/document/d/1234567890abcdef123/edit and https://mammothisland.itch.io/hearth-and-blade",
            permalink: "/r/Pathfinder_RPG/comments/1wqd4bb/ep_6_or_8_rules/",
            created_utc: 1789000000,
            num_comments: 14,
          }),
          JSON.stringify({
            id: "unrelated",
            title: "Nice dice tray photo",
            author: "someone",
            selftext: "Just showing off wood",
            num_comments: 2,
          }),
        ].join("\n"),
      );

      const links = extractRelevantLinksFromText(
        "https://docs.google.com/document/d/1234567890abcdef123/edit",
      );
      expect(links[0]?.gdocId).toBe("1234567890abcdef123");

      const res = ingestRedditJsonlDump({
        sourceId: "reddit-pathfinder-rpg",
        jsonlPath: dumpPath,
        outreachDb: outreach,
      });
      expect(res.scanned).toBe(2);
      expect(res.indexedThreads).toBe(1);
      expect(res.indexedLinks).toBe(2);
      expect(outreach.getSummary().gdocs).toBe(1);
    } finally {
      outreach.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
