import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlobStore, packLooseRawDirectory } from "../src/core/blobStore.ts";
import { writeRawArtifact } from "../src/core/snapshotStore.ts";

describe("Content-addressed SQLite + Zstd BlobStore", () => {
  test("compresses HTML with zstd, stores PDFs raw, deduplicates identical payloads, and supports FTS5 search", () => {
    const store = new BlobStore(":memory:", { allowOutsidePrivate: true });
    try {
      const html = `<html><body><h1>Mind Blade</h1><p>${"Psionic energy weapon ".repeat(60)}</p></body></html>`;
      const r1 = store.putArtifact({
        source: "d20pfsrd-3pp",
        namespace: "pages",
        slug: "mind-blade",
        title: "Mind Blade",
        url: "https://www.d20pfsrd.com/alternative-rule-systems/psionics-unleashed/classes/soulknife/",
        rawFormat: "html",
        payload: html,
        contentType: "text/html",
      });
      expect(r1.codec).toBe("zstd");
      expect(r1.storedBytes).toBeLessThan(r1.rawBytes);
      expect(store.verifyBlobIntegrity(r1.sha256)).toBe(true);

      // Duplicate payload under a second ref reuses same blob row
      store.putArtifact({
        source: "metzo-miraheze",
        namespace: "pages",
        slug: "mind-blade-copy",
        title: "Mind Blade Copy",
        url: "https://metzo.miraheze.org/wiki/Mind_Blade",
        rawFormat: "html",
        payload: html,
        contentType: "text/html",
      });

      const pdfBytes = new TextEncoder().encode("%PDF-1.5\nbinary-pdf-body");
      const rPdf = store.putArtifact({
        source: "p6codex-wayback",
        namespace: "pdf",
        slug: "p6-codex",
        title: "P6 Codex",
        url: "http://p6codex.com/AbridgedP6CodexV0p2.pdf",
        rawFormat: "pdf",
        payload: pdfBytes,
        contentType: "application/pdf",
      });
      expect(rPdf.codec).toBe("none");
      expect(store.verifyBlobIntegrity(rPdf.sha256)).toBe(true);

      const stats = store.getStats();
      expect(stats.distinctBlobs).toBe(2);
      expect(stats.totalRefs).toBe(3);

      const hits = store.searchText("psionic weapon");
      expect(hits.length).toBeGreaterThanOrEqual(1);
      expect(hits[0]?.title).toContain("Mind Blade");
    } finally {
      store.close();
    }
  });

  test("packs loose private-staging/raw artifacts into blobs.sqlite and safely prunes verified files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf1e-blobs-"));
    const store = new BlobStore(":memory:", { allowOutsidePrivate: true });
    try {
      writeRawArtifact(
        {
          source: "d20modernpf-wayback",
          namespace: "html",
          slug: "modern-hero",
          title: "Modern Hero",
          url: "http://d20modernpf.com/characters/modern-hero-base-class",
          rawFormat: "html",
          payload: "<html><body><h1>Modern Hero Base Class</h1></body></html>",
          contentType: "text/html",
        },
        tmp,
        { allowOutsidePrivate: true },
      );

      const res = packLooseRawDirectory({
        blobStore: store,
        rawRoot: tmp,
        prune: true,
      });
      expect(res.packed).toBe(1);
      expect(res.verified).toBe(1);
      expect(res.pruned).toBe(2);
      expect(res.errors).toEqual([]);
      expect(store.hasRef("d20modernpf-wayback", "html", "modern-hero")).toBe(
        true,
      );
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
