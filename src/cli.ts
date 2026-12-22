#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { BlobStore, packLooseRawDirectory } from "./core/blobStore.ts";
import { PreservationCatalog, type SourceRecord } from "./core/catalog.ts";
import type { LicenseState } from "./core/license.ts";
import { evaluateLicense } from "./core/license.ts";
import { PrivateOutreachDb } from "./core/outreachDb.ts";
import { REPO_ROOT } from "./core/paths.ts";
import { sha256Hex, slugify } from "./core/slug.ts";
import { writeRawArtifact } from "./core/snapshotStore.ts";
import { writeTriageReport } from "./reports/triageReport.ts";
import {
  DEFAULT_DISCOVERY_USER_AGENT,
  extractRelevantLinksFromText,
  ingestRedditJsonlDump,
  probeGoogleDocExport,
  seedGitpThreadsFromWayback,
} from "./tracks/forumDiscovery.ts";
import {
  fetchMediaWikiCategoryMembers,
  pullMediaWikiPages,
} from "./tracks/mediawiki.ts";
import { ingestStructuredRepoDirectory } from "./tracks/structuredRepos.ts";
import { queryWaybackCdx, rescueWaybackCaptures } from "./tracks/wayback.ts";
import {
  discoverWikidotSitemapUrls,
  pullWikidotPages,
} from "./tracks/wikidot.ts";

interface RegistrySourceEntry {
  id: string;
  name: string;
  track: string;
  url?: string;
  repo?: string;
  system_scope: string;
  default_license_state: LicenseState;
  crawl_delay_sec?: number;
  robots_url?: string;
  notes?: string;
  api_url?: string;
  sitemap_url?: string;
  wayback_prefix?: string;
  wayback_to?: string;
}

function parseFlags(argv: string[]): {
  command: string;
  flags: Record<string, string | boolean>;
} {
  const command = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (!token?.startsWith("--")) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { command, flags };
}

function loadSourceRegistry(): RegistrySourceEntry[] {
  const regPath = path.join(REPO_ROOT, "docs/source-registry.yaml");
  const raw = parseYaml(fs.readFileSync(regPath, "utf8")) as {
    sources?: RegistrySourceEntry[];
  };
  return raw.sources ?? [];
}

function mapTrackToSourceKind(track: string): SourceRecord["sourceKind"] {
  if (track === "wayback") return "wayback";
  if (track === "wikidot" || track === "mediawiki") return "wiki";
  if (track === "structured-repo") return "repo";
  if (track === "forum-discovery") return "forum";
  return "wiki";
}

function syncRegistry(catalog: PreservationCatalog): RegistrySourceEntry[] {
  const sources = loadSourceRegistry();
  for (const s of sources) {
    catalog.upsertSource({
      sourceId: s.id,
      name: s.name,
      sourceKind: mapTrackToSourceKind(s.track),
      url:
        s.url ??
        (s.repo ? `https://github.com/${s.repo}` : `urn:source:${s.id}`),
      systemScope: s.system_scope,
      defaultLicenseState: s.default_license_state,
      robotsUrl: s.robots_url ?? null,
      crawlDelaySec: s.crawl_delay_sec ?? 1.0,
      policyNotes: s.notes ?? null,
    });
  }
  return sources;
}

async function main(): Promise<void> {
  const { command, flags } = parseFlags(process.argv.slice(2));
  const catalog = new PreservationCatalog();
  const outreach = new PrivateOutreachDb();
  const blobStore = new BlobStore();

  try {
    const registry = syncRegistry(catalog);
    const findSource = (id: string) => registry.find((s) => s.id === id);

    if (command === "status") {
      console.log(
        JSON.stringify(
          {
            catalog: catalog.getSummary(),
            blobs: blobStore.getStats(),
            outreach: outreach.getSummary(),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "pack-blobs") {
      const prune = Boolean(flags.prune);
      const indexFts = !flags["no-fts"];
      const res = packLooseRawDirectory({
        blobStore,
        prune,
        indexFts,
      });
      console.log(
        JSON.stringify(
          {
            ...res,
            errorCount: res.errors.length,
            errors: res.errors.slice(0, 10),
            stats: blobStore.getStats(),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "search-blobs") {
      const query = String(flags.q ?? flags.query ?? "").trim();
      if (!query) throw new Error("Require --q <fts-query>");
      const limit = Number(flags.limit ?? 20);
      console.log(JSON.stringify(blobStore.searchText(query, limit), null, 2));
      return;
    }

    if (command === "report") {
      const reportPath = writeTriageReport(catalog, outreach);
      console.log(`Wrote local triage report: ${reportPath}`);
      return;
    }

    if (command === "wayback-cdx" || command === "wayback-pull") {
      const sourceId = String(flags.source ?? "p6codex-wayback");
      const entry = findSource(sourceId);
      const prefix = String(flags.prefix ?? entry?.wayback_prefix ?? "");
      if (!prefix)
        throw new Error("Missing --prefix or registry wayback_prefix");
      const to = typeof flags.to === "string" ? flags.to : entry?.wayback_to;
      const limit = Number(flags.limit ?? 50);
      const collapse =
        flags.collapse === "urlkey" || flags.collapse === "none"
          ? flags.collapse
          : "digest";
      const filterMime =
        typeof flags.mime === "string" ? flags.mime : undefined;

      const captures = await queryWaybackCdx({
        prefix,
        ...(to ? { to } : {}),
        limit,
        collapse,
        ...(filterMime ? { filterMime } : {}),
      });

      if (command === "wayback-cdx") {
        console.log(
          JSON.stringify(
            { sourceId, count: captures.length, captures },
            null,
            2,
          ),
        );
        return;
      }

      const res = await rescueWaybackCaptures({
        sourceId,
        captures,
        catalog,
        limit,
      });
      console.log(
        JSON.stringify(
          { sourceId, discovered: captures.length, ...res },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "wikidot-sitemap") {
      const sourceId = String(flags.source ?? "porphyrarpg-wikidot");
      const entry = findSource(sourceId);
      const sitemapUrl = String(flags.sitemap ?? entry?.sitemap_url ?? "");
      if (!sitemapUrl)
        throw new Error("Missing --sitemap or registry sitemap_url");
      const rawLimit = Number(flags.limit ?? 25);
      const limit = rawLimit <= 0 ? Number.POSITIVE_INFINITY : rawLimit;
      const delayMs = flags.delay ? Number(flags.delay) : undefined;
      const urls = await discoverWikidotSitemapUrls({ sitemapUrl, limit });
      if (flags.pull) {
        const res = await pullWikidotPages({
          sourceId,
          urls,
          catalog,
          ...(delayMs !== undefined ? { delayMs } : {}),
        });
        console.log(
          JSON.stringify(
            {
              sourceId,
              discovered: urls.length,
              fetched: res.fetched,
              skipped: res.skipped,
              failedCount: res.failed.length,
              failedSample: res.failed.slice(0, 10),
            },
            null,
            2,
          ),
        );
      } else {
        console.log(
          JSON.stringify(
            { sourceId, count: urls.length, sample: urls.slice(0, 25) },
            null,
            2,
          ),
        );
      }
      return;
    }

    if (command === "import-lom-cache") {
      const sourceId = String(flags.source ?? "metzo-miraheze");
      const cacheDir = String(flags.dir ?? "");
      if (!cacheDir) throw new Error("Require --dir <path-to-lom-cache>");
      const absCache = path.resolve(cacheDir);
      let imported = 0;
      let skipped = 0;
      const walkJson = (dir: string) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walkJson(full);
          else if (
            ent.isFile() &&
            ent.name.endsWith(".json") &&
            ent.name !== "manifest.json"
          ) {
            const snap = JSON.parse(fs.readFileSync(full, "utf8")) as {
              namespace?: string;
              slug?: string;
              title?: string;
              url?: string;
              revid?: number;
              categories?: string[];
              rawContent?: string;
              fetchedAt?: string;
            };
            if (
              !snap.title ||
              !snap.url ||
              typeof snap.rawContent !== "string"
            ) {
              skipped++;
              continue;
            }
            const ns = slugify(snap.namespace ?? "pages");
            const slug = slugify(snap.slug ?? snap.title);
            const stored = writeRawArtifact({
              source: sourceId,
              namespace: ns,
              slug,
              title: snap.title,
              url: snap.url,
              rawFormat: "wikitext",
              payload: snap.rawContent,
              ...(snap.revid !== undefined ? { revid: snap.revid } : {}),
              ...(snap.categories ? { categories: snap.categories } : {}),
              ...(snap.fetchedAt ? { fetchedAt: snap.fetchedAt } : {}),
            });
            const captureId = catalog.recordCapture({
              sourceId,
              url: snap.url,
              captureOrigin: "live",
              fetchedAt: stored.metadata.fetchedAt,
              httpStatus: 200,
              contentType: "text/x-wiki",
              byteSize: stored.metadata.byteSize,
              sourceSha256: stored.metadata.sha256,
              localSnapshotPath: stored.relativePath,
            });
            const evalRes = evaluateLicense({
              sourceUrl: snap.url,
              title: snap.title,
              text: snap.rawContent,
              piAuditStatus: "UNREVIEWED",
            });
            const section15Hash = evalRes.section15Detected
              ? catalog.upsertSection15Notice(evalRes.section15Detected, {
                  firstSeenCaptureId: captureId,
                })
              : null;
            catalog.upsertEntry(
              {
                entryId: `${sourceId}:${ns}:${slug}`,
                sourceId,
                captureId,
                entryType: ns,
                title: snap.title,
                licenseState: evalRes.state,
                piAuditStatus: "UNREVIEWED",
                piTermsFlagged: evalRes.piTermsFlagged,
                section15Hash,
                ccLicenseCode: evalRes.ccLicenseCode,
                allowsDerivatives: evalRes.allowsDerivatives,
                allowsCommercial: evalRes.allowsCommercial,
                exportEligible: false,
                contentSha256: stored.metadata.sha256,
                localPayloadPath: stored.relativePath,
              },
              {
                actor: "track-b-lom-cache-import",
                reason: evalRes.reasons.join("; "),
                evidenceSha256: stored.metadata.sha256,
              },
            );
            imported++;
          }
        }
      };
      walkJson(absCache);
      console.log(JSON.stringify({ sourceId, imported, skipped }, null, 2));
      return;
    }

    if (command === "paizo-pull") {
      const sourceId = String(flags.source ?? "paizo-forums-3pp");
      const rawUrls = String(flags.urls ?? "")
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean);
      if (rawUrls.length === 0)
        throw new Error("Require --urls <comma-separated>");
      const delayMs = Math.max(10_000, Number(flags.delay ?? 10_000));
      let fetched = 0;
      let linksFound = 0;
      for (let i = 0; i < rawUrls.length; i++) {
        const pageUrl = rawUrls[i];
        if (!pageUrl) continue;
        if (i > 0) await new Promise((r) => setTimeout(r, delayMs));
        const res = await fetch(pageUrl, {
          headers: { "User-Agent": DEFAULT_DISCOVERY_USER_AGENT },
        });
        if (!res.ok) continue;
        const html = await res.text();
        const title =
          html
            .match(/<title>([\s\S]*?)<\/title>/i)?.[1]
            ?.replace(/\s+/g, " ")
            .trim() ?? pageUrl;
        const slug = slugify(
          new URL(pageUrl).pathname + new URL(pageUrl).search,
        );
        const stored = writeRawArtifact({
          source: sourceId,
          namespace: "threads",
          slug,
          title,
          url: pageUrl,
          rawFormat: "html",
          payload: html,
          contentType: res.headers.get("content-type") ?? "text/html",
        });
        catalog.recordCapture({
          sourceId,
          url: pageUrl,
          captureOrigin: "live",
          httpStatus: res.status,
          contentType: res.headers.get("content-type") ?? "text/html",
          byteSize: stored.metadata.byteSize,
          sourceSha256: stored.metadata.sha256,
          localSnapshotPath: stored.relativePath,
        });
        const threadId = `${sourceId}:${slug}`;
        outreach.upsertThread({
          threadId,
          sourceId,
          forumId: "paizo",
          canonicalUrl: pageUrl,
          title,
          authorHandle: "paizo-thread",
          crawlMethod: "live",
          pf1eConfidence: "manual",
          category: "3pp_playtest",
        });
        const links = extractRelevantLinksFromText(html);
        for (const link of links) {
          const linkId = sha256Hex(
            `${threadId}:${link.gdocId ?? link.url}`,
          ).slice(0, 24);
          outreach.upsertExternalLink({
            linkId,
            threadId,
            url: link.url,
            host: link.host,
            linkKind: link.linkKind,
            gdocId: link.gdocId,
          });
          linksFound++;
        }
        fetched++;
      }
      console.log(JSON.stringify({ sourceId, fetched, linksFound }, null, 2));
      return;
    }

    if (command === "mediawiki-pull") {
      const sourceId = String(flags.source ?? "metzo-miraheze");
      const entry = findSource(sourceId);
      const apiUrl = String(flags.api ?? entry?.api_url ?? "");
      const category = String(flags.category ?? "");
      if (!apiUrl || !category)
        throw new Error("Require --api (or source) and --category");
      const limit = Number(flags.limit ?? 10);
      const titles = await fetchMediaWikiCategoryMembers({
        apiUrl,
        category,
        limit,
      });
      const res = await pullMediaWikiPages({
        sourceId,
        apiUrl,
        namespace: String(flags.namespace ?? "pages"),
        titles,
        catalog,
      });
      console.log(JSON.stringify({ sourceId, category, ...res }, null, 2));
      return;
    }

    if (command === "ingest-repo") {
      const sourceId = String(flags.source ?? "");
      const format = String(flags.format ?? "") as
        | "foundry-yaml"
        | "pcgen-lst"
        | "herolab-xml"
        | "markdown-repo";
      const repoDir = String(flags.dir ?? "");
      if (!sourceId || !format || !repoDir) {
        throw new Error("Require --source, --format, and --dir");
      }
      const limit = flags.limit ? Number(flags.limit) : undefined;
      const res = ingestStructuredRepoDirectory({
        sourceId,
        format,
        repoDir,
        catalog,
        ...(limit !== undefined ? { limit } : {}),
      });
      console.log(JSON.stringify({ sourceId, format, ...res }, null, 2));
      return;
    }

    if (command === "d20pfsrd-pull") {
      const sourceId = String(flags.source ?? "d20pfsrd-3pp");
      const entry = findSource(sourceId);
      const sitemapUrl = String(
        flags.sitemap ??
          entry?.sitemap_url ??
          "https://www.d20pfsrd.com/sitemap.xml.gz",
      );
      const rawLimit = Number(flags.limit ?? 500);
      const limit = rawLimit <= 0 ? Number.POSITIVE_INFINITY : rawLimit;
      const delayMs = Number(flags.delay ?? 350);
      const filterPattern = String(
        flags.filter ??
          "(?:3rd-party|alternative-rule-systems|mythic|psionics|path-of-war|akashic)",
      );
      const filterRe = new RegExp(filterPattern, "i");

      const cachePath = path.join(
        REPO_ROOT,
        "private-staging/raw",
        sourceId,
        "sitemap-urls.json",
      );
      let matchedUrls: string[] = [];
      let shardsScanned = 0;

      if (fs.existsSync(cachePath) && !flags.refresh) {
        const cached = JSON.parse(fs.readFileSync(cachePath, "utf8")) as {
          shardsScanned?: number;
          matchedUrls?: string[];
        };
        shardsScanned = cached.shardsScanned ?? 0;
        matchedUrls = cached.matchedUrls ?? [];
      } else {
        const indexRes = await fetch(sitemapUrl, {
          headers: { "User-Agent": DEFAULT_DISCOVERY_USER_AGENT },
        });
        if (!indexRes.ok) {
          throw new Error(`d20pfsrd sitemap HTTP ${indexRes.status}`);
        }
        const indexXml = await indexRes.text();
        const shards = [...indexXml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)]
          .map((m) => m[1]?.trim() ?? "")
          .filter((u) => /wp-sitemap-posts-page-\d+\.xml$/i.test(u));

        const seen = new Set<string>();
        for (let s = 0; s < shards.length; s++) {
          const shard = shards[s];
          if (!shard) continue;
          if (s > 0) await new Promise((r) => setTimeout(r, 1200));
          let res: Response | null = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0)
              await new Promise((r) => setTimeout(r, 2000 * attempt));
            res = await fetch(shard, {
              headers: { "User-Agent": DEFAULT_DISCOVERY_USER_AGENT },
            });
            if (res.ok) break;
          }
          if (!res?.ok) continue;
          shardsScanned++;
          const xml = await res.text();
          for (const m of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
            const loc = m[1]?.trim();
            if (!loc || seen.has(loc)) continue;
            if (!filterRe.test(loc)) continue;
            seen.add(loc);
            matchedUrls.push(loc);
          }
        }
        fs.mkdirSync(path.dirname(cachePath), { recursive: true });
        fs.writeFileSync(
          cachePath,
          `${JSON.stringify({ shardsScanned, matchedUrls }, null, 2)}\n`,
          "utf8",
        );
      }

      if (!flags.pull) {
        console.log(
          JSON.stringify(
            {
              sourceId,
              shardsScanned,
              totalMatchedUrls: matchedUrls.length,
              sample: matchedUrls.slice(0, 20),
            },
            null,
            2,
          ),
        );
        return;
      }

      const targetUrls = matchedUrls.slice(0, limit);
      const res = await pullWikidotPages({
        sourceId,
        urls: targetUrls,
        catalog,
        delayMs,
      });
      console.log(
        JSON.stringify(
          {
            sourceId,
            shardsScanned,
            totalMatchedUrls: matchedUrls.length,
            targeted: targetUrls.length,
            fetched: res.fetched,
            skipped: res.skipped,
            failedCount: res.failed.length,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "d20pfsrd-bfs") {
      const sourceId = String(flags.source ?? "d20pfsrd-3pp");
      const rawLimit = Number(flags.limit ?? 1500);
      const maxPages = rawLimit <= 0 ? 50_000 : rawLimit;
      const delayMs = Number(flags.delay ?? 300);
      const allowedPrefixes = [
        "/classes/3rd-party-classes/",
        "/classes/3rd-party-prestige-classes/",
        "/feats/3rd-party-feats/",
        "/magic/3rd-party-spells/",
        "/races/3rd-party-races/",
        "/magic-items/3rd-party-magic-items/",
        "/alternative-rule-systems/",
        "/mythic/",
      ];
      const seeds = allowedPrefixes.map((p) => `https://www.d20pfsrd.com${p}`);
      const queue: string[] = [...seeds];
      const queued = new Set<string>(seeds);
      const fetchedUrls: string[] = [];
      let fetched = 0;
      let skipped = 0;
      let failed = 0;

      while (queue.length > 0 && fetched + skipped < maxPages) {
        const current = queue.shift();
        if (!current) break;
        const parsed = new URL(current);
        const slug = slugify(
          parsed.pathname.replace(/^\/+|\/+$/g, "") || "index",
        );
        const existingPath = path.join(
          REPO_ROOT,
          "private-staging/raw",
          sourceId,
          "pages",
          `${slug}.html`,
        );

        let html = "";
        if (fs.existsSync(existingPath) && !flags.force) {
          html = fs.readFileSync(existingPath, "utf8");
          skipped++;
        } else {
          if (fetched > 0) await new Promise((r) => setTimeout(r, delayMs));
          try {
            const res = await fetch(current, {
              headers: { "User-Agent": DEFAULT_DISCOVERY_USER_AGENT },
              signal: AbortSignal.timeout(20_000),
            });
            if (!res.ok) {
              failed++;
              continue;
            }
            html = await res.text();
            const title =
              html
                .match(/<title>([\s\S]*?)<\/title>/i)?.[1]
                ?.replace(/\s+/g, " ")
                .trim() ?? current;
            const stored = writeRawArtifact({
              source: sourceId,
              namespace: "pages",
              slug,
              title,
              url: current,
              rawFormat: "html",
              payload: html,
              contentType: res.headers.get("content-type") ?? "text/html",
            });
            const captureId = catalog.recordCapture({
              sourceId,
              url: current,
              finalUrl: res.url || current,
              captureOrigin: "live",
              httpStatus: res.status,
              contentType: res.headers.get("content-type") ?? "text/html",
              byteSize: stored.metadata.byteSize,
              sourceSha256: stored.metadata.sha256,
              localSnapshotPath: stored.relativePath,
            });
            const evalRes = evaluateLicense({
              sourceUrl: current,
              title,
              text: html,
              piAuditStatus: "UNREVIEWED",
            });
            const section15Hash = evalRes.section15Detected
              ? catalog.upsertSection15Notice(evalRes.section15Detected, {
                  firstSeenCaptureId: captureId,
                })
              : null;
            catalog.upsertEntry(
              {
                entryId: `${sourceId}:pages:${slug}`,
                sourceId,
                captureId,
                entryType: "wiki-page",
                title,
                licenseState: evalRes.state,
                piAuditStatus: "UNREVIEWED",
                piTermsFlagged: evalRes.piTermsFlagged,
                section15Hash,
                ccLicenseCode: evalRes.ccLicenseCode,
                allowsDerivatives: evalRes.allowsDerivatives,
                allowsCommercial: evalRes.allowsCommercial,
                exportEligible: false,
                contentSha256: stored.metadata.sha256,
                localPayloadPath: stored.relativePath,
              },
              {
                actor: "track-b-d20pfsrd-bfs",
                reason: evalRes.reasons.join("; "),
                evidenceSha256: stored.metadata.sha256,
              },
            );
            fetched++;
            fetchedUrls.push(current);
          } catch {
            failed++;
            continue;
          }
        }

        // Enqueue in-scope child links discovered inside HTML
        for (const match of html.matchAll(
          /href="(https?:\/\/www\.d20pfsrd\.com\/[^"#?]+|\/[^"#?]+)"/gi,
        )) {
          const rawHref = match[1];
          if (!rawHref) continue;
          let abs: URL;
          try {
            abs = new URL(rawHref, "https://www.d20pfsrd.com");
          } catch {
            continue;
          }
          if (abs.hostname !== "www.d20pfsrd.com") continue;
          const normPath = abs.pathname.endsWith("/")
            ? abs.pathname
            : `${abs.pathname}/`;
          if (!allowedPrefixes.some((p) => normPath.startsWith(p))) continue;
          if (/\.(?:jpg|jpeg|png|gif|webp|css|js|xml|pdf)\/$/i.test(normPath))
            continue;
          const canonical = `https://www.d20pfsrd.com${normPath}`;
          if (!queued.has(canonical)) {
            queued.add(canonical);
            queue.push(canonical);
          }
        }

        if ((fetched + skipped) % 100 === 0) {
          console.error(
            `[${sourceId}] bfs progress: processed=${fetched + skipped}/${maxPages} (fetched=${fetched}, skipped=${skipped}, failed=${failed}, queue=${queue.length})`,
          );
        }
      }

      console.log(
        JSON.stringify(
          {
            sourceId,
            fetched,
            skipped,
            failed,
            discoveredTotal: queued.size,
            remainingQueue: queue.length,
            sampleFetched: fetchedUrls.slice(0, 10),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (command === "forum-wayback") {
      const sourceId = String(flags.source ?? "gitp-forums-wayback");
      const limit = Number(flags.limit ?? 25);
      const res = await seedGitpThreadsFromWayback({
        sourceId,
        outreachDb: outreach,
        limit,
      });
      console.log(JSON.stringify({ sourceId, ...res }, null, 2));
      return;
    }

    if (command === "reddit-dump") {
      const sourceId = String(flags.source ?? "reddit-pathfinder-rpg");
      const jsonlPath = String(flags.file ?? "");
      if (!jsonlPath) throw new Error("Require --file <path-to-jsonl>");
      const limit = flags.limit ? Number(flags.limit) : undefined;
      const res = ingestRedditJsonlDump({
        sourceId,
        jsonlPath,
        outreachDb: outreach,
        ...(limit !== undefined ? { limit } : {}),
      });
      console.log(JSON.stringify({ sourceId, ...res }, null, 2));
      return;
    }

    if (command === "probe-gdoc") {
      const urlOrId = String(flags.url ?? flags.id ?? "");
      if (!urlOrId) throw new Error("Require --url or --id");
      const format = flags.format === "html" ? "html" : "md";
      const res = await probeGoogleDocExport({ urlOrId, format });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(
      [
        "pf1e-ogl-archive CLI",
        "Commands: status | report | wayback-cdx | wayback-pull | wikidot-sitemap | mediawiki-pull | ingest-repo | forum-wayback | reddit-dump | probe-gdoc",
      ].join("\n"),
    );
  } finally {
    catalog.close();
    outreach.close();
    blobStore.close();
  }
}

await main();
