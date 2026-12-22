import type { PreservationCatalog } from "../core/catalog.ts";
import type { FetchLike } from "../core/http.ts";
import { evaluateLicense } from "../core/license.ts";
import { slugify } from "../core/slug.ts";
import {
  readRawArtifactMeta,
  writeRawArtifact,
} from "../core/snapshotStore.ts";

export const DEFAULT_MEDIAWIKI_USER_AGENT =
  "pf1e-ogl-archive/0.1 (+https://github.com/TaylorTurnerIT/pf1e-ogl-archive; polite MediaWiki preservation)";

const MAX_TITLES_PER_BATCH = 50;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildApiUrl(
  apiUrl: string,
  params: Record<string, string | number>,
): string {
  const url = new URL(apiUrl);
  for (const [k, v] of Object.entries(params)) {
    if (String(v).length > 0) url.searchParams.set(k, String(v));
  }
  return url.href;
}

export async function fetchMediaWikiCategoryMembers(options: {
  apiUrl: string;
  category: string;
  limit?: number;
  delayMs?: number;
  fetchImpl?: FetchLike;
  userAgent?: string;
}): Promise<string[]> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const userAgent = options.userAgent ?? DEFAULT_MEDIAWIKI_USER_AGENT;
  const delayMs = options.delayMs ?? 1000;
  const maxItems = options.limit ?? 500;
  const cmtitle = /^category:/i.test(options.category)
    ? options.category
    : `Category:${options.category}`;

  const titles: string[] = [];
  const seen = new Set<string>();
  let cmcontinue = "";
  let reqCount = 0;

  while (titles.length < maxItems) {
    if (reqCount > 0) await sleep(delayMs);
    const url = buildApiUrl(options.apiUrl, {
      action: "query",
      list: "categorymembers",
      cmtitle,
      cmlimit: Math.min(500, maxItems - titles.length),
      cmcontinue,
      format: "json",
      formatversion: "2",
    });
    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": userAgent },
    });
    if (!res.ok) {
      throw new Error(`MediaWiki HTTP ${res.status} for ${url}`);
    }
    const data = (await res.json()) as {
      error?: { code?: string; info?: string };
      query?: { categorymembers?: Array<{ title?: string }> };
      continue?: { cmcontinue?: string };
    };
    if (data.error) {
      throw new Error(
        `MediaWiki API error: ${data.error.code ?? "unknown"} - ${data.error.info ?? ""}`,
      );
    }
    reqCount++;
    for (const item of data.query?.categorymembers ?? []) {
      if (item.title && !seen.has(item.title)) {
        seen.add(item.title);
        titles.push(item.title);
        if (titles.length >= maxItems) break;
      }
    }
    cmcontinue = data.continue?.cmcontinue ?? "";
    if (!cmcontinue) break;
  }

  return titles;
}

/**
 * Polite MediaWiki batch fetcher (`revid` skip caching, strict quarantine-by-default).
 * Note: Miraheze `robots.txt` disallows `/w/` for bots; honor rate limits or prefer
 * official XML dumps for large full-site syncs.
 */
export async function pullMediaWikiPages(params: {
  sourceId: string;
  apiUrl: string;
  namespace: string;
  titles: readonly string[];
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
  readonly failed: Array<{ title: string; error: string }>;
}> {
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const userAgent = params.userAgent ?? DEFAULT_MEDIAWIKI_USER_AGENT;
  const delayMs = params.delayMs ?? 1000;
  const uniqueTitles = [
    ...new Set(params.titles.map((t) => t.trim()).filter(Boolean)),
  ];
  const origin = new URL(params.apiUrl).origin;

  let fetched = 0;
  let skipped = 0;
  const failed: Array<{ title: string; error: string }> = [];

  for (let i = 0; i < uniqueTitles.length; i += MAX_TITLES_PER_BATCH) {
    if (i > 0) await sleep(delayMs);
    const batch = uniqueTitles.slice(i, i + MAX_TITLES_PER_BATCH);
    const url = buildApiUrl(params.apiUrl, {
      action: "query",
      prop: "revisions|categories",
      rvprop: "ids|timestamp|content",
      rvslots: "main",
      cllimit: "max",
      titles: batch.join("|"),
      format: "json",
      formatversion: "2",
    });

    const res = await fetchImpl(url, {
      headers: { Accept: "application/json", "User-Agent": userAgent },
    });
    if (!res.ok) {
      for (const title of batch) {
        failed.push({ title, error: `HTTP ${res.status}` });
      }
      continue;
    }

    const data = (await res.json()) as {
      query?: {
        pages?: Array<{
          title?: string;
          missing?: boolean;
          categories?: Array<{ title?: string }>;
          revisions?: Array<{
            revid?: number;
            slots?: { main?: { content?: string } };
            content?: string;
          }>;
        }>;
      };
    };

    for (const page of data.query?.pages ?? []) {
      const title = page.title?.trim() ?? "(unknown)";
      if (page.missing || !page.revisions?.[0]) {
        failed.push({
          title,
          error: page.missing ? "Missing page" : "No revision",
        });
        continue;
      }
      const rev = page.revisions[0];
      const slug = slugify(title);
      const existing = params.force
        ? null
        : readRawArtifactMeta(
            params.sourceId,
            params.namespace,
            slug,
            params.rawRoot,
          );
      if (existing && rev.revid !== undefined && existing.revid === rev.revid) {
        skipped++;
        continue;
      }

      const wikitext = rev.slots?.main?.content ?? rev.content ?? "";
      const pageUrl = `${origin}/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
      const categories = (page.categories ?? [])
        .map((c) =>
          String(c.title ?? "")
            .replace(/^Category:/i, "")
            .trim(),
        )
        .filter(Boolean);

      const stored = writeRawArtifact(
        {
          source: params.sourceId,
          namespace: params.namespace,
          slug,
          title,
          url: pageUrl,
          rawFormat: "wikitext",
          payload: wikitext,
          ...(rev.revid !== undefined ? { revid: rev.revid } : {}),
          categories,
        },
        params.rawRoot,
        { allowOutsidePrivate: params.allowOutsidePrivate ?? false },
      );

      const captureId = params.catalog.recordCapture({
        sourceId: params.sourceId,
        url: pageUrl,
        captureOrigin: "live",
        httpStatus: 200,
        contentType: "text/x-wiki",
        byteSize: stored.metadata.byteSize,
        sourceSha256: stored.metadata.sha256,
        localSnapshotPath: stored.relativePath,
      });

      const evaluation = evaluateLicense({
        sourceUrl: pageUrl,
        title,
        text: wikitext,
        piAuditStatus: "UNREVIEWED",
      });

      const section15Hash = evaluation.section15Detected
        ? params.catalog.upsertSection15Notice(evaluation.section15Detected, {
            firstSeenCaptureId: captureId,
          })
        : null;

      params.catalog.upsertEntry(
        {
          entryId: `${params.sourceId}:${params.namespace}:${slug}`,
          sourceId: params.sourceId,
          captureId,
          entryType: params.namespace,
          title,
          licenseState: evaluation.state,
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
          actor: "track-b-mediawiki",
          reason: evaluation.reasons.join("; "),
          evidenceSha256: stored.metadata.sha256,
        },
      );
      fetched++;
    }
  }

  return { fetched, skipped, failed };
}
