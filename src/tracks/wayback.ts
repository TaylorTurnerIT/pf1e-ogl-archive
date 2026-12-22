import type { PreservationCatalog } from "../core/catalog.ts";
import type { FetchLike } from "../core/http.ts";
import { evaluateLicense } from "../core/license.ts";
import { slugify } from "../core/slug.ts";
import {
  readRawArtifactMeta,
  writeRawArtifact,
} from "../core/snapshotStore.ts";

export const WAYBACK_CDX_URL = "https://web.archive.org/cdx/search/cdx";
export const WAYBACK_TIMEMAP_URL = "https://web.archive.org/web/timemap/cdx";
export const EMPTY_SHA1_BASE32 = "3I42H3S6NNFQ2MSVX7XZKYAYSCX5QBYJ";
export const DEFAULT_WAYBACK_USER_AGENT =
  "pf1e-ogl-archive/0.1 (+https://github.com/TaylorTurnerIT/pf1e-ogl-archive; polite OGL preservation)";

export interface WaybackCapture {
  readonly urlkey: string;
  readonly timestamp: string;
  readonly original: string;
  readonly normalizedUrl: string;
  readonly mimetype: string;
  readonly statuscode: number;
  readonly digest: string;
  readonly cdxLength: number;
  readonly playbackUrl: string;
  readonly kind: "pdf" | "html" | "asset" | "other";
}

export interface WaybackCdxOptions {
  readonly prefix: string;
  readonly to?: string;
  readonly from?: string;
  readonly limit?: number;
  readonly maxPages?: number;
  readonly collapse?: "urlkey" | "digest" | "none";
  readonly filterMime?: string;
  readonly delayMs?: number;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly userAgent?: string;
  readonly fetchImpl?: FetchLike | undefined;
}

const NOISE_URL_PATTERNS: readonly RegExp[] = [
  /[?&](?:wordfence_lh|wordfence_logHuman|hid|reqp|hg|nr)=/i,
  /\/(?:_admin|robots\.txt|sitemap\.xml|ads\.txt|app-ads\.txt|favicon\.ico|recent-changes|new-pages)(?:$|\?)/i,
  /\/edit\/true(?:$|\?)/i,
  /\/\.well-known\//i,
  /\/config\/pagetemplates\//i,
  /\/(?:system|nav|search):/i,
  /(?:&quot;|%22|pdfThe)$/i,
];

const WAYBACK_TOOLBAR_MARKERS = [
  "wombat.js",
  "__wm.",
  "web.archive.org/static",
];

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeArchiveUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hostname = parsed.hostname.toLowerCase();
    if (
      (parsed.protocol === "http:" && parsed.port === "80") ||
      (parsed.protocol === "https:" && parsed.port === "443")
    ) {
      parsed.port = "";
    }
    return parsed.href;
  } catch {
    return raw.trim();
  }
}

export function isNoiseWaybackUrl(url: string): boolean {
  return NOISE_URL_PATTERNS.some((re) => re.test(url));
}

export function classifyWaybackKind(
  mimetype: string,
  originalUrl: string,
): WaybackCapture["kind"] {
  const mime = mimetype.toLowerCase();
  if (mime.includes("pdf") || /\.pdf(?:$|\?)/i.test(originalUrl)) {
    return "pdf";
  }
  if (mime.includes("html") || mime.includes("xhtml")) {
    return "html";
  }
  if (
    mime.startsWith("image/") ||
    mime.includes("css") ||
    mime.includes("javascript") ||
    mime.includes("icon")
  ) {
    return "asset";
  }
  return "other";
}

export function buildWaybackPlaybackUrl(
  timestamp: string,
  original: string,
): string {
  return `https://web.archive.org/web/${timestamp}id_/${original}`;
}

export function parseCdxPayload(text: string): {
  readonly rows: string[][];
  readonly resumeKey: string | null;
} {
  const trimmed = text.trim();
  if (!trimmed) return { rows: [], resumeKey: null };

  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as string[][];
    if (parsed.length === 0) return { rows: [], resumeKey: null };
    let resumeKey: string | null = null;
    const copy = [...parsed];
    if (
      copy.length >= 2 &&
      Array.isArray(copy[copy.length - 2]) &&
      copy[copy.length - 2]?.length === 0 &&
      copy[copy.length - 1]?.length === 1
    ) {
      resumeKey = copy[copy.length - 1]?.[0] ?? null;
      copy.splice(copy.length - 2, 2);
    }
    const header = copy[0];
    const dataRows =
      header?.[0] === "urlkey" && header?.[1] === "timestamp"
        ? copy.slice(1)
        : copy;
    return { rows: dataRows, resumeKey };
  }

  // Fallback for space-delimited timemap/cdx lines
  const lines = trimmed.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const rows = lines.map((line) => line.trim().split(/\s+/));
  return { rows, resumeKey: null };
}

export function rowsToWaybackCaptures(
  rows: readonly string[][],
  options: { dropNoise?: boolean; dedupeByDigest?: boolean } = {},
): WaybackCapture[] {
  const dropNoise = options.dropNoise !== false;
  const dedupeByDigest = options.dedupeByDigest !== false;
  const seenKeyDigest = new Set<string>();
  const captures: WaybackCapture[] = [];

  for (const row of rows) {
    if (row.length < 7) continue;
    const [urlkey, timestamp, original, mimetype, statusStr, digest, lenStr] =
      row;
    if (!urlkey || !timestamp || !original || !mimetype || !digest) continue;
    const statuscode = Number.parseInt(statusStr ?? "0", 10);
    if (statuscode !== 200) continue;
    if (digest === EMPTY_SHA1_BASE32) continue;
    if (dropNoise && isNoiseWaybackUrl(original)) continue;

    const normalizedUrl = normalizeArchiveUrl(original);
    const dedupeKey = `${urlkey}::${digest}`;
    if (dedupeByDigest && seenKeyDigest.has(dedupeKey)) continue;
    seenKeyDigest.add(dedupeKey);

    captures.push({
      urlkey,
      timestamp,
      original,
      normalizedUrl,
      mimetype,
      statuscode,
      digest,
      cdxLength: Number.parseInt(lenStr ?? "0", 10) || 0,
      playbackUrl: buildWaybackPlaybackUrl(timestamp, original),
      kind: classifyWaybackKind(mimetype, original),
    });
  }

  return captures;
}

async function fetchWithRetry(
  url: string,
  {
    fetchImpl = globalThis.fetch,
    userAgent = DEFAULT_WAYBACK_USER_AGENT,
    timeoutMs = 45_000,
    maxRetries = 3,
    baseDelayMs = 1_500,
  }: {
    fetchImpl?: FetchLike | undefined;
    userAgent?: string | undefined;
    timeoutMs?: number;
    maxRetries?: number;
    baseDelayMs?: number;
  },
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const jitter = Math.floor(Math.random() * 400);
      await sleep(baseDelayMs * 2 ** (attempt - 1) + jitter);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        headers: {
          "User-Agent": userAgent,
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (response.status === 429 || response.status === 503) {
        lastError = new Error(`Wayback HTTP ${response.status} for ${url}`);
        const retryAfter = Number.parseInt(
          response.headers.get("retry-after") ?? "",
          10,
        );
        if (
          Number.isFinite(retryAfter) &&
          retryAfter > 0 &&
          attempt < maxRetries
        ) {
          await sleep(Math.min(retryAfter, 30) * 1000);
        }
        continue;
      }
      return response;
    } catch (err) {
      clearTimeout(timer);
      lastError = err;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError ?? "Wayback fetch failed"));
}

/**
 * Enumerates HTTP 200 captures from Wayback Machine CDX using `matchType=prefix`,
 * `showResumeKey=true`, global digest deduplication, and polite single-concurrency pacing.
 */
export async function queryWaybackCdx(
  options: WaybackCdxOptions,
): Promise<WaybackCapture[]> {
  const limit = options.limit ?? 1000;
  const maxPages = options.maxPages ?? 5;
  const delayMs = options.delayMs ?? 1500;
  const allRows: string[][] = [];
  let resumeKey: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    if (page > 0) await sleep(delayMs);
    const params = new URLSearchParams({
      url: options.prefix,
      matchType: "prefix",
      output: "json",
      filter: "statuscode:200",
      showResumeKey: "true",
      limit: String(limit),
    });
    if (options.collapse && options.collapse !== "none") {
      params.set("collapse", options.collapse);
    }
    if (options.to) params.set("to", options.to);
    if (options.from) params.set("from", options.from);
    if (options.filterMime) {
      params.append("filter", `mimetype:${options.filterMime}`);
    }
    if (resumeKey) params.set("resumeKey", resumeKey);

    const requestUrl = `${WAYBACK_CDX_URL}?${params.toString()}`;
    let response: Response;
    try {
      response = await fetchWithRetry(requestUrl, {
        fetchImpl: options.fetchImpl,
        userAgent: options.userAgent,
        timeoutMs: options.timeoutMs ?? 45_000,
        maxRetries: options.maxRetries ?? 3,
      });
    } catch {
      // Fallback to timemap/cdx when cdx/search/cdx is 503
      const fallbackUrl = `${WAYBACK_TIMEMAP_URL}?${params.toString()}`;
      response = await fetchWithRetry(fallbackUrl, {
        fetchImpl: options.fetchImpl,
        userAgent: options.userAgent,
        timeoutMs: options.timeoutMs ?? 45_000,
        maxRetries: 1,
      });
    }

    if (!response.ok) {
      throw new Error(`Wayback CDX HTTP ${response.status} for ${requestUrl}`);
    }
    const text = await response.text();
    const parsed = parseCdxPayload(text);
    allRows.push(...parsed.rows);
    resumeKey = parsed.resumeKey;
    if (!resumeKey || allRows.length >= limit) break;
  }

  return rowsToWaybackCaptures(allRows, {
    dropNoise: true,
    dedupeByDigest: true,
  });
}

export function isPdfMagicBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d // -
  );
}

export function hasWaybackToolbarInjection(html: string): boolean {
  return WAYBACK_TOOLBAR_MARKERS.some((m) => html.includes(m));
}

/**
 * Downloads raw Wayback `id_` captures into `private-staging/raw/<sourceId>/`
 * and registers each capture + quarantined entry in `catalog.sqlite`.
 */
export async function rescueWaybackCaptures(params: {
  sourceId: string;
  captures: readonly WaybackCapture[];
  catalog: PreservationCatalog;
  rawRoot?: string;
  limit?: number;
  delayMs?: number;
  force?: boolean;
  fetchImpl?: FetchLike;
  userAgent?: string;
  allowOutsidePrivate?: boolean;
}): Promise<{
  readonly saved: number;
  readonly skipped: number;
  readonly failed: Array<{ url: string; error: string }>;
}> {
  const maxItems = params.limit ?? params.captures.length;
  const targets = params.captures
    .filter((c) => c.kind === "pdf" || c.kind === "html")
    .slice(0, maxItems);
  const delayMs = params.delayMs ?? 1500;
  let saved = 0;
  let skipped = 0;
  const failed: Array<{ url: string; error: string }> = [];

  for (let i = 0; i < targets.length; i++) {
    const cap = targets[i];
    if (!cap) continue;
    const slug = slugify(
      `${new URL(cap.normalizedUrl).pathname || "index"}-${cap.timestamp.slice(0, 8)}-${cap.digest.slice(0, 6)}`,
    );
    if (
      !params.force &&
      readRawArtifactMeta(params.sourceId, cap.kind, slug, params.rawRoot)
    ) {
      skipped += 1;
      continue;
    }
    if (saved > 0 || failed.length > 0) await sleep(delayMs);

    try {
      const response = await fetchWithRetry(cap.playbackUrl, {
        fetchImpl: params.fetchImpl,
        userAgent: params.userAgent,
        timeoutMs: 45_000,
        maxRetries: 2,
      });
      if (!response.ok) {
        failed.push({ url: cap.playbackUrl, error: `HTTP ${response.status}` });
        continue;
      }

      const buf = new Uint8Array(await response.arrayBuffer());
      const contentType =
        response.headers.get("content-type") ?? cap.mimetype ?? "";

      if (cap.kind === "pdf" && !isPdfMagicBytes(buf)) {
        failed.push({
          url: cap.playbackUrl,
          error: "Expected PDF magic header (%PDF-), received non-PDF payload",
        });
        continue;
      }

      const htmlText =
        cap.kind === "html" ? new TextDecoder("utf-8").decode(buf) : "";
      if (cap.kind === "html" && hasWaybackToolbarInjection(htmlText)) {
        failed.push({
          url: cap.playbackUrl,
          error:
            "Wayback toolbar/wombat injection detected in id_ HTML capture",
        });
        continue;
      }

      const stored = writeRawArtifact(
        {
          source: params.sourceId,
          namespace: cap.kind,
          slug,
          title: cap.original,
          url: cap.original,
          rawFormat: cap.kind === "pdf" ? "pdf" : "html",
          payload: buf,
          waybackTimestamp: cap.timestamp,
          contentType,
        },
        params.rawRoot,
        { allowOutsidePrivate: params.allowOutsidePrivate ?? false },
      );

      const captureId = params.catalog.recordCapture({
        sourceId: params.sourceId,
        url: cap.original,
        finalUrl: response.url || cap.playbackUrl,
        captureOrigin: "wayback",
        waybackTimestamp: cap.timestamp,
        httpStatus: response.status,
        contentType,
        byteSize: buf.byteLength,
        sourceSha256: stored.metadata.sha256,
        localSnapshotPath: stored.relativePath,
      });

      const evaluation = evaluateLicense({
        sourceUrl: cap.original,
        text: htmlText,
        piAuditStatus: "UNREVIEWED",
      });

      const section15Hash = evaluation.section15Detected
        ? params.catalog.upsertSection15Notice(evaluation.section15Detected, {
            firstSeenCaptureId: captureId,
          })
        : null;

      params.catalog.upsertEntry(
        {
          entryId: `${params.sourceId}:${slug}`,
          sourceId: params.sourceId,
          captureId,
          entryType: cap.kind === "pdf" ? "pdf-document" : "web-page",
          title: cap.original,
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
          actor: "track-a-wayback",
          reason: evaluation.reasons.join("; "),
          evidenceSha256: stored.metadata.sha256,
        },
      );
      saved += 1;
    } catch (err) {
      failed.push({
        url: cap.playbackUrl,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { saved, skipped, failed };
}
