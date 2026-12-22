import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { PreservationCatalog } from "../src/core/catalog.ts";
import { PrivateOutreachDb } from "../src/core/outreachDb.ts";
import { assertInsidePrivateStaging, REPO_ROOT } from "../src/core/paths.ts";
import { sha256Hex } from "../src/core/slug.ts";

describe("Source registry YAML", () => {
  test("parses docs/source-registry.yaml cleanly with valid PF1e & blocked entries", () => {
    const raw = parseYaml(
      fs.readFileSync(
        path.join(REPO_ROOT, "docs/source-registry.yaml"),
        "utf8",
      ),
    ) as { sources: Array<{ id: string; default_license_state: string }> };
    expect(raw.sources.length).toBeGreaterThanOrEqual(15);
    const ids = new Set(raw.sources.map((s) => s.id));
    expect(ids.has("p6codex-wayback")).toBe(true);
    expect(ids.has("porphyrarpg-wikidot")).toBe(true);
    expect(ids.has("pcgen-pf1e-3pp")).toBe(true);
    expect(ids.has("reddit-pathfinder-rpg")).toBe(true);
    expect(ids.has("blocked-wotc-eberron")).toBe(true);
  });
});

describe("SQLite preservation catalog & outreach DB", () => {
  test("enforces export_ready_entries VIEW and logs license transitions", () => {
    const catalog = new PreservationCatalog(":memory:", {
      allowOutsidePrivate: true,
    });
    try {
      catalog.upsertSource({
        sourceId: "porphyrarpg-wikidot",
        name: "Porphyra RPG",
        sourceKind: "wiki",
        url: "https://porphyrarpg.wikidot.com/",
        systemScope: "pf1e",
        defaultLicenseState: "QUARANTINE_AUDIT",
      });

      const s15Hash = catalog.upsertSection15Notice(
        "Porphyra RPG © 2016 Purple Duck Games",
        { verifiedBy: "auditor" },
      );

      // Quarantined entry must NOT appear in export_ready_entries even if exportEligible=true is passed
      catalog.upsertEntry(
        {
          entryId: "porphyra:feat-1",
          sourceId: "porphyrarpg-wikidot",
          entryType: "feat",
          title: "Quarantined Feat",
          licenseState: "QUARANTINE_AUDIT",
          piAuditStatus: "UNREVIEWED",
          exportEligible: true,
          contentSha256: sha256Hex("feat-1"),
        },
        { actor: "test", reason: "initial ingest" },
      );
      expect(catalog.getExportReadyEntries()).toHaveLength(0);

      // Promote to VERIFIED_OGL + CLEARED + Section 15
      catalog.upsertEntry(
        {
          entryId: "porphyra:feat-1",
          sourceId: "porphyrarpg-wikidot",
          entryType: "feat",
          title: "Quarantined Feat",
          licenseState: "VERIFIED_OGL",
          piAuditStatus: "CLEARED",
          section15Hash: s15Hash,
          allowsDerivatives: true,
          allowsCommercial: true,
          exportEligible: true,
          contentSha256: sha256Hex("feat-1"),
        },
        { actor: "auditor", reason: "verified OGC and cleared PI" },
      );

      const ready = catalog.getExportReadyEntries();
      expect(ready).toHaveLength(1);
      expect(ready[0]?.section15_hash).toBe(s15Hash);

      const logs = catalog.db
        .query<{ prev_state: string | null; next_state: string }, []>(
          `SELECT prev_state, next_state FROM license_audit_log ORDER BY audit_id`,
        )
        .all();
      expect(logs).toEqual([
        { prev_state: null, next_state: "QUARANTINE_AUDIT" },
        { prev_state: "QUARANTINE_AUDIT", next_state: "VERIFIED_OGL" },
      ]);
    } finally {
      catalog.close();
    }
  });

  test("rejects writes escaping private-staging and isolates outreach DB", () => {
    expect(() => assertInsidePrivateStaging("/tmp/outside.sqlite")).toThrow();
    const outreach = new PrivateOutreachDb(":memory:", {
      allowOutsidePrivate: true,
    });
    try {
      outreach.upsertAuthor({
        authorKey: "reddit:example",
        handle: "u/example",
        platform: "reddit",
      });
      outreach.upsertThread({
        threadId: "reddit:abc",
        sourceId: "reddit-pathfinder-rpg",
        canonicalUrl: "https://www.reddit.com/r/Pathfinder_RPG/comments/abc/",
        title: "Playtest Class",
        authorHandle: "u/example",
        crawlMethod: "reddit_dump",
        category: "3pp_playtest",
      });
      outreach.upsertExternalLink({
        linkId: "link-1",
        threadId: "reddit:abc",
        url: "https://docs.google.com/document/d/1234567890abcdef/edit",
        host: "docs.google.com",
        linkKind: "gdoc",
        gdocId: "1234567890abcdef",
      });
      expect(outreach.getSummary()).toEqual({
        threads: 1,
        externalLinks: 1,
        authors: 1,
        gdocs: 1,
      });
    } finally {
      outreach.close();
    }
  });
});
