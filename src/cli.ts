#!/usr/bin/env bun
import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { PreservationCatalog, type SourceRecord } from "./core/catalog.ts";
import type { LicenseState } from "./core/license.ts";
import { PrivateOutreachDb } from "./core/outreachDb.ts";
import { REPO_ROOT } from "./core/paths.ts";
import { writeTriageReport } from "./reports/triageReport.ts";
import {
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

  try {
    const registry = syncRegistry(catalog);
    const findSource = (id: string) => registry.find((s) => s.id === id);

    if (command === "status") {
      console.log(
        JSON.stringify(
          { catalog: catalog.getSummary(), outreach: outreach.getSummary() },
          null,
          2,
        ),
      );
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
      const limit = Number(flags.limit ?? 25);
      const urls = await discoverWikidotSitemapUrls({ sitemapUrl, limit });
      if (flags.pull) {
        const res = await pullWikidotPages({ sourceId, urls, catalog });
        console.log(
          JSON.stringify(
            { sourceId, discovered: urls.length, ...res },
            null,
            2,
          ),
        );
      } else {
        console.log(
          JSON.stringify(
            { sourceId, count: urls.length, sample: urls },
            null,
            2,
          ),
        );
      }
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
        | "herolab-xml";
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
  }
}

await main();
