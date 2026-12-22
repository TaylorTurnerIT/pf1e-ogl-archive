import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PreservationCatalog } from "../src/core/catalog.ts";
import type { FetchLike } from "../src/core/http.ts";
import { pullMediaWikiPages } from "../src/tracks/mediawiki.ts";
import {
  discoverWikidotSitemapUrls,
  extractWikidotPageMetadata,
} from "../src/tracks/wikidot.ts";

describe("Track B: Wikidot & MediaWiki adapters", () => {
  test("expands sharded Wikidot sitemap, deduplicates root URL, and drops system:/thread shards", async () => {
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.endsWith("/sitemap.xml")) {
        return new Response(
          `<sitemapindex>
            <sitemap><loc>https://porphyrarpg.wikidot.com/sitemap_page_1.xml</loc></sitemap>
            <sitemap><loc>https://porphyrarpg.wikidot.com/sitemap_thread_1.xml</loc></sitemap>
          </sitemapindex>`,
        );
      }
      return new Response(
        `<urlset>
          <url><loc>https://porphyrarpg.wikidot.com/</loc></url>
          <url><loc>https://porphyrarpg.wikidot.com/</loc></url>
          <url><loc>https://porphyrarpg.wikidot.com/system:list-all-pages</loc></url>
          <url><loc>https://porphyrarpg.wikidot.com/classes:elementalist</loc></url>
        </urlset>`,
      );
    };

    const urls = await discoverWikidotSitemapUrls({
      sitemapUrl: "https://porphyrarpg.wikidot.com/sitemap.xml",
      delayMs: 0,
      fetchImpl: mockFetch,
    });
    expect(urls).toEqual([
      "https://porphyrarpg.wikidot.com/",
      "https://porphyrarpg.wikidot.com/classes:elementalist",
    ]);

    const meta = extractWikidotPageMetadata(
      `<div id="page-title">Elementalist</div>
       <div id="page-content">Rules</div>
       <div id="license-area">OPEN GAME LICENSE Version 1.0a - All text is Open Game Content.</div>`,
    );
    expect(meta.title).toBe("Elementalist");
    expect(meta.hasPageContent).toBe(true);
    expect(meta.licenseText).toContain("OPEN GAME LICENSE Version 1.0a");
  });

  test("MediaWiki adapter skips unchanged revid snapshots on re-pull", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf1e-mw-"));
    const catalog = new PreservationCatalog(":memory:", {
      allowOutsidePrivate: true,
    });
    try {
      catalog.upsertSource({
        sourceId: "metzo-miraheze",
        name: "Metzo",
        sourceKind: "wiki",
        url: "https://metzo.miraheze.org/",
        systemScope: "pf1e",
        defaultLicenseState: "QUARANTINE_AUDIT",
      });

      const mockFetch: FetchLike = async () =>
        new Response(
          JSON.stringify({
            query: {
              pages: [
                {
                  title: "Hand Cannons",
                  categories: [{ title: "Category:Veils" }],
                  revisions: [
                    {
                      revid: 9911,
                      slots: { main: { content: "== Effect ==\nTest veil" } },
                    },
                  ],
                },
              ],
            },
          }),
          { headers: { "content-type": "application/json" } },
        );

      const first = await pullMediaWikiPages({
        sourceId: "metzo-miraheze",
        apiUrl: "https://metzo.miraheze.org/w/api.php",
        namespace: "veils",
        titles: ["Hand Cannons"],
        catalog,
        rawRoot: tmp,
        delayMs: 0,
        fetchImpl: mockFetch,
        allowOutsidePrivate: true,
      });
      expect(first.fetched).toBe(1);
      expect(first.skipped).toBe(0);

      const second = await pullMediaWikiPages({
        sourceId: "metzo-miraheze",
        apiUrl: "https://metzo.miraheze.org/w/api.php",
        namespace: "veils",
        titles: ["Hand Cannons"],
        catalog,
        rawRoot: tmp,
        delayMs: 0,
        fetchImpl: mockFetch,
        allowOutsidePrivate: true,
      });
      expect(second.fetched).toBe(0);
      expect(second.skipped).toBe(1);
    } finally {
      catalog.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
