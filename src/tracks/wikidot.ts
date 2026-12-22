import type { PreservationCatalog } from "../core/catalog.ts";
import type { FetchLike } from "../core/http.ts";
import { evaluateLicense } from "../core/license.ts";
import { slugify } from "../core/slug.ts";
import {
  readRawArtifactMeta,
  writeRawArtifact,
} from "../core/snapshotStore.ts";

export const DEFAULT_WIKIDOT_USER_AGENT =
  "pf1e-ogl-archive/0.1 (+https://github.com/TaylorTurnerIT/pf1e-ogl-archive; polite Wikidot preservation)";

const WIKIDOT_SKIP_PATH_RE =
  /^\/(?:system:|nav:|search:|admin:|_admin|forum:|feed\/)/i;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractSitemapLocs(xml: string): string[] {
  const out: string[] = [];
  for (const match of xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/gi)) {
    const loc = match[1]?.trim();
    if (loc) out.push(loc);
  }
  return out;
}

export function isContentWikidotUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.pathname === "/" || parsed.pathname === "") return true;
    return !WIKIDOT_SKIP_PATH_RE.test(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Recursively expands Wikidot `/sitemap.xml` index shards (`sitemap_page_*.xml`),
 * skipping forum/thread shards, deduplicating repeated root URLs, and filtering
 * out `system:`, `nav:`, and `search:` utility pages.
 */
export async function discoverWikidotSitemapUrls(options: {
  sitemapUrl: string;
  limit?: number;
  delayMs?: number;
  fetchImpl?: FetchLike;
  userAgent?: string;
}): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const userAgent = options.userAgent ?? DEFAULT_WIKIDOT_USER_AGENT;
  const delayMs = options.delayMs ?? 1200;
  const maxItems = options.limit ?? Number.POSITIVE_INFINITY;

  const rootRes = await fetchImpl(options.sitemapUrl, {
    headers: { "User-Agent": userAgent },
  });
  if (!rootRes.ok) {
    throw new Error(
      `Wikidot sitemap HTTP ${rootRes.status} for ${options.sitemapUrl}`,
    );
  }
  const rootXml = await rootRes.text();
  const rootLocs = extractSitemapLocs(rootXml);
  const isIndex = /<sitemapindex\b/i.test(rootXml);

  const pageUrls: string[] = [];
  const seen = new Set<string>();

  const pushIfValid = (loc: string) => {
    if (!isContentWikidotUrl(loc)) return;
    if (seen.has(loc)) return;
    seen.add(loc);
    pageUrls.push(loc);
  };

  if (!isIndex) {
    for (const loc of rootLocs) {
      pushIfValid(loc);
      if (pageUrls.length >= maxItems) break;
    }
    return pageUrls;
  }

  const pageShards = rootLocs.filter((loc) =>
    /sitemap_page_\d+\.xml/i.test(loc),
  );
  for (let i = 0; i < pageShards.length && pageUrls.length < maxItems; i++) {
    const shardUrl = pageShards[i];
    if (!shardUrl) continue;
    if (i > 0) await sleep(delayMs);
    const shardRes = await fetchImpl(shardUrl, {
      headers: { "User-Agent": userAgent },
    });
    if (!shardRes.ok) continue;
    const shardXml = await shardRes.text();
    for (const loc of extractSitemapLocs(shardXml)) {
      pushIfValid(loc);
      if (pageUrls.length >= maxItems) break;
    }
  }

  return pageUrls;
}

export function extractWikidotPageMetadata(html: string): {
  readonly title: string;
  readonly licenseText: string;
  readonly hasPageContent: boolean;
} {
  const titleMatch =
    html.match(/<div\s+id="page-title"[^>]*>([\s\S]*?)<\/div>/i) ??
    html.match(/<title>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] ?? "Untitled")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const licenseMatch = html.match(
    /<div\s+id="license-area"[^>]*>([\s\S]*?)<\/div>/i,
  );
  const licenseText = (licenseMatch?.[1] ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    title,
    licenseText,
    hasPageContent: /id="page-content"/i.test(html),
  };
}

export async function pullWikidotPages(params: {
  sourceId: string;
  urls: readonly string[];
  catalog: PreservationCatalog;
  rawRoot?: string;
  delayMs?: number;
  force?: boolean;
  fetchImpl?: FetchLike;
  userAgent?: string;
  allowOutsidePrivate?: boolean;
}): Promise<{
  readonly fetched: number;
  readonly skipped: number;
  readonly failed: Array<{ url: string; error: string }>;
}> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const userAgent = params.userAgent ?? DEFAULT_WIKIDOT_USER_AGENT;
  const delayMs = params.delayMs ?? 1200;
  let fetched = 0;
  let skipped = 0;
  const failed: Array<{ url: string; error: string }> = [];

  for (let i = 0; i < params.urls.length; i++) {
    const pageUrl = params.urls[i];
    if (!pageUrl) continue;
    const pathname = new URL(pageUrl).pathname.replace(/^\/+|\/+$/g, "");
    const slug = slugify(pathname || "index");
    if (
      !params.force &&
      readRawArtifactMeta(params.sourceId, "pages", slug, params.rawRoot)
    ) {
      skipped++;
      continue;
    }
    if (fetched > 0 || failed.length > 0) await sleep(delayMs);

    try {
      let res: Response | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(delayMs * 2 ** attempt);
        res = await fetchImpl(pageUrl, {
          headers: { "User-Agent": userAgent },
        });
        if (res.status !== 429 && res.status !== 503) break;
      }
      if (!res?.ok) {
        failed.push({ url: pageUrl, error: `HTTP ${res?.status ?? "err"}` });
        continue;
      }
      const html = await res.text();
      const meta = extractWikidotPageMetadata(html);

      const stored = writeRawArtifact(
        {
          source: params.sourceId,
          namespace: "pages",
          slug,
          title: meta.title,
          url: pageUrl,
          rawFormat: "html",
          payload: html,
          contentType: res.headers.get("content-type") ?? "text/html",
        },
        params.rawRoot,
        { allowOutsidePrivate: params.allowOutsidePrivate ?? false },
      );

      const captureId = params.catalog.recordCapture({
        sourceId: params.sourceId,
        url: pageUrl,
        finalUrl: res.url || pageUrl,
        captureOrigin: "live",
        httpStatus: res.status,
        contentType: res.headers.get("content-type") ?? "text/html",
        byteSize: stored.metadata.byteSize,
        sourceSha256: stored.metadata.sha256,
        localSnapshotPath: stored.relativePath,
      });

      const evaluation = evaluateLicense({
        sourceUrl: pageUrl,
        title: meta.title,
        text: `${meta.licenseText}\n${html}`,
        piAuditStatus: "UNREVIEWED",
      });

      const section15Hash = evaluation.section15Detected
        ? params.catalog.upsertSection15Notice(evaluation.section15Detected, {
            firstSeenCaptureId: captureId,
          })
        : null;

      params.catalog.upsertEntry(
        {
          entryId: `${params.sourceId}:pages:${slug}`,
          sourceId: params.sourceId,
          captureId,
          entryType: "wiki-page",
          title: meta.title,
          licenseState: evaluation.state,
          ogcDeclaration: meta.licenseText || null,
          piAuditStatus: "UNREVIEWED",
          piTermsFlagged: evaluation.piTermsFlagged,
          section15Hash,
          ccLicenseCode: evaluation.ccLicenseCode,
          allowsDerivatives: evaluation.allowsDerivatives,
          allowsCommercial: evaluation.allowsCommercial,
          exportEligible: false,
          contentSha256: stored.metadata.sha256,
          localPayloadPath: stored.relativePath,
        },
        {
          actor: "track-b-wikidot",
          reason: evaluation.reasons.join("; "),
          evidenceSha256: stored.metadata.sha256,
        },
      );
      fetched++;
      if ((fetched + skipped) % 100 === 0) {
        console.error(
          `[${params.sourceId}] progress: ${fetched + skipped}/${params.urls.length} (fetched=${fetched}, skipped=${skipped}, failed=${failed.length})`,
        );
      }
    } catch (err) {
      failed.push({
        url: pageUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { fetched, skipped, failed };
}
