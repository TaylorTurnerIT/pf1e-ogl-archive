import fs from "node:fs";
import type { FetchLike } from "../core/http.ts";
import type { PrivateOutreachDb } from "../core/outreachDb.ts";
import { sha256Hex, slugify } from "../core/slug.ts";
import { queryWaybackCdx } from "./wayback.ts";

export const DEFAULT_DISCOVERY_USER_AGENT =
  "pf1e-ogl-archive/0.1 (+https://github.com/TaylorTurnerIT/pf1e-ogl-archive; private research & author outreach index)";

export interface ExtractedLink {
  readonly url: string;
  readonly host: string;
  readonly linkKind:
    | "gdoc"
    | "gdrive"
    | "pdf"
    | "dropbox"
    | "itch"
    | "dtrpg"
    | "wiki"
    | "github"
    | "other";
  readonly gdocId: string | null;
}

export interface GdocProbeResult {
  readonly gdocId: string;
  readonly exportUrl: string;
  readonly httpStatus: number;
  readonly finalUrl: string;
  readonly contentType: string;
  readonly isAccessible: boolean;
  readonly failureReason: string | null;
  readonly hasOglBlock: boolean | null;
  readonly byteSize: number;
}

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/gi;
const PF1E_KEYWORD_RE =
  /\b(?:pf1e?|pathfinder|playtest|3pp|spheres|akashic|psionics|path\s+of\s+war|archetype|class|homebrew|compendium|ogl)\b/i;

export function extractGoogleDocId(urlStr: string): string | null {
  const m = urlStr.match(
    /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]{10,})/i,
  );
  return m?.[1] ?? null;
}

export function classifyExternalUrl(rawUrl: string): ExtractedLink | null {
  const cleaned = rawUrl.replace(/[.,;!?]+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const gdocId = extractGoogleDocId(parsed.href);

  let linkKind: ExtractedLink["linkKind"] = "other";
  if (gdocId) linkKind = "gdoc";
  else if (host.includes("drive.google.com")) linkKind = "gdrive";
  else if (/\.pdf(?:$|\?)/i.test(parsed.pathname)) linkKind = "pdf";
  else if (host.includes("dropbox.com")) linkKind = "dropbox";
  else if (host.endsWith("itch.io")) linkKind = "itch";
  else if (host.includes("drivethrurpg.com")) linkKind = "dtrpg";
  else if (
    host.includes("wikidot.com") ||
    host.includes("miraheze.org") ||
    host.includes("d20pfsrd.com")
  ) {
    linkKind = "wiki";
  } else if (host === "github.com" || host === "gitlab.com") {
    linkKind = "github";
  }

  return { url: parsed.href, host, linkKind, gdocId };
}

export function extractRelevantLinksFromText(text: string): ExtractedLink[] {
  const seen = new Set<string>();
  const out: ExtractedLink[] = [];
  for (const match of text.matchAll(URL_RE)) {
    const info = classifyExternalUrl(match[0]);
    if (!info || info.linkKind === "other") continue;
    const dedupeKey = info.gdocId ? `gdoc:${info.gdocId}` : info.url;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(info);
  }
  return out;
}

/**
 * Probes a Google Doc `/export?format=md` (or `html`) endpoint safely.
 * Explicitly catches `accounts.google.com/ServiceLogin` redirects and HTML
 * login pages returned with HTTP 200 so private docs are never misread as OGC.
 */
export async function probeGoogleDocExport(options: {
  urlOrId: string;
  format?: "md" | "html";
  fetchImpl?: FetchLike;
  userAgent?: string;
}): Promise<GdocProbeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const userAgent = options.userAgent ?? DEFAULT_DISCOVERY_USER_AGENT;
  const format = options.format ?? "md";
  const gdocId = extractGoogleDocId(options.urlOrId) ?? options.urlOrId.trim();
  const exportUrl = `https://docs.google.com/document/d/${gdocId}/export?format=${format}`;

  const res = await fetchImpl(exportUrl, {
    redirect: "follow",
    headers: { "User-Agent": userAgent },
  });
  const finalUrl = res.url || exportUrl;
  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();

  if (finalUrl.includes("accounts.google.com")) {
    return {
      gdocId,
      exportUrl,
      httpStatus: res.status,
      finalUrl,
      contentType,
      isAccessible: false,
      failureReason: "login_redirect",
      hasOglBlock: null,
      byteSize: 0,
    };
  }

  if (res.status === 401 || res.status === 403) {
    return {
      gdocId,
      exportUrl,
      httpStatus: res.status,
      finalUrl,
      contentType,
      isAccessible: false,
      failureReason: String(res.status),
      hasOglBlock: null,
      byteSize: 0,
    };
  }

  if (res.status === 404) {
    return {
      gdocId,
      exportUrl,
      httpStatus: 404,
      finalUrl,
      contentType,
      isAccessible: false,
      failureReason: "404",
      hasOglBlock: null,
      byteSize: 0,
    };
  }

  if (!res.ok) {
    return {
      gdocId,
      exportUrl,
      httpStatus: res.status,
      finalUrl,
      contentType,
      isAccessible: false,
      failureReason: `http_${res.status}`,
      hasOglBlock: null,
      byteSize: 0,
    };
  }

  const body = await res.text();
  if (
    format === "md" &&
    (contentType.includes("text/html") ||
      /accounts\.google\.com|ServiceLogin|<html/i.test(body.slice(0, 500)))
  ) {
    return {
      gdocId,
      exportUrl,
      httpStatus: res.status,
      finalUrl,
      contentType,
      isAccessible: false,
      failureReason: "wrong_mime_or_login_html",
      hasOglBlock: null,
      byteSize: body.length,
    };
  }

  const hasOglBlock =
    /\bopen\s+game\s+license\s+version\s+1\.0a\b/i.test(body) ||
    /\bsection\s+15\b[\s\S]{0,400}\bcopyright\b/i.test(body);

  return {
    gdocId,
    exportUrl,
    httpStatus: res.status,
    finalUrl,
    contentType,
    isAccessible: true,
    failureReason: null,
    hasOglBlock,
    byteSize: body.length,
  };
}

/**
 * Seeds Giant in the Playground threads strictly via Wayback CDX (never touches
 * live Cloudflare-protected `forums.giantitp.com`). Writes exclusively into
 * `.gitignore`d `private-staging/outreach.sqlite`.
 */
export async function seedGitpThreadsFromWayback(params: {
  sourceId: string;
  outreachDb: PrivateOutreachDb;
  prefix?: string;
  limit?: number;
  fetchImpl?: FetchLike;
}): Promise<{ readonly indexed: number }> {
  const captures = await queryWaybackCdx({
    prefix: params.prefix ?? "forums.giantitp.com/showthread.php?",
    limit: params.limit ?? 50,
    maxPages: 1,
    collapse: "urlkey",
    filterMime: "text/html",
    fetchImpl: params.fetchImpl,
  });

  let indexed = 0;
  for (const cap of captures) {
    const idMatch = cap.original.match(
      /showthread\.php\?(?:t=)?(\d+)(?:-([^&#?]+))?/i,
    );
    if (!idMatch?.[1]) continue;
    const numericId = idMatch[1];
    const titleSlug = idMatch[2]
      ? decodeURIComponent(idMatch[2]).replace(/-/g, " ")
      : `GitP Thread ${numericId}`;

    const isPlaytest = /\bplaytest\b/i.test(titleSlug);
    params.outreachDb.upsertThread({
      threadId: `${params.sourceId}:${numericId}`,
      sourceId: params.sourceId,
      canonicalUrl: cap.normalizedUrl,
      title: titleSlug,
      authorHandle: "unknown-wayback-seed",
      crawlMethod: "wayback",
      pf1eConfidence: PF1E_KEYWORD_RE.test(titleSlug) ? "keyword" : "manual",
      category: isPlaytest ? "3pp_playtest" : "discussion",
    });
    indexed++;
  }
  return { indexed };
}

/**
 * Ingests an offline `r/Pathfinder_RPG` Pushshift / Arctic Shift JSONL dump
 * line-by-line into `private-staging/outreach.sqlite`, indexing only posts that
 * link to external rules resources (Google Docs, PDFs, wikis, GitHub, itch.io)
 * or match 3PP/homebrew signals. Never publishes Reddit prose.
 */
export function ingestRedditJsonlDump(params: {
  sourceId: string;
  jsonlPath: string;
  outreachDb: PrivateOutreachDb;
  limit?: number;
}): {
  readonly scanned: number;
  readonly indexedThreads: number;
  readonly indexedLinks: number;
} {
  const content = fs.readFileSync(params.jsonlPath, "utf8");
  const lines = content.split(/\r?\n/);
  const maxItems = params.limit ?? Number.POSITIVE_INFINITY;

  let scanned = 0;
  let indexedThreads = 0;
  let indexedLinks = 0;

  for (const rawLine of lines) {
    if (indexedThreads >= maxItems) break;
    const line = rawLine.trim();
    if (!line) continue;
    scanned++;

    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const id = typeof obj.id === "string" ? obj.id : null;
    const title = typeof obj.title === "string" ? obj.title : "";
    const selftext = typeof obj.selftext === "string" ? obj.selftext : "";
    const url = typeof obj.url === "string" ? obj.url : "";
    const author =
      typeof obj.author === "string" && obj.author !== "[deleted]"
        ? obj.author
        : "deleted";
    if (!id || !title) continue;

    const links = extractRelevantLinksFromText(`${url}\n${selftext}`);
    const hasSignal = links.length > 0 || PF1E_KEYWORD_RE.test(title);
    if (!hasSignal) continue;

    const permalink =
      typeof obj.permalink === "string"
        ? `https://www.reddit.com${obj.permalink}`
        : `https://www.reddit.com/r/Pathfinder_RPG/comments/${id}/`;
    const createdUtc =
      typeof obj.created_utc === "number"
        ? new Date(obj.created_utc * 1000).toISOString()
        : null;
    const numComments =
      typeof obj.num_comments === "number" ? obj.num_comments : 0;

    const threadId = `${params.sourceId}:${id}`;
    params.outreachDb.upsertAuthor({
      authorKey: `reddit:${slugify(author)}`,
      handle: `u/${author}`,
      platform: "reddit",
    });
    params.outreachDb.upsertThread({
      threadId,
      sourceId: params.sourceId,
      forumId: "r/Pathfinder_RPG",
      canonicalUrl: permalink,
      prefix:
        typeof obj.link_flair_text === "string" ? obj.link_flair_text : null,
      title,
      authorHandle: `u/${author}`,
      createdAt: createdUtc,
      replyCount: numComments,
      inlineRulesFormat: selftext.length > 400 ? "markdown" : "none",
      pf1eConfidence: "prefix",
      crawlMethod: "reddit_dump",
      category: /\bplaytest\b/i.test(title)
        ? "3pp_playtest"
        : /\bhomebrew\b/i.test(title)
          ? "homebrew"
          : "discussion",
    });
    indexedThreads++;

    for (const link of links) {
      const linkId = sha256Hex(`${threadId}:${link.gdocId ?? link.url}`).slice(
        0,
        24,
      );
      params.outreachDb.upsertExternalLink({
        linkId,
        threadId,
        url: link.url,
        host: link.host,
        linkKind: link.linkKind,
        gdocId: link.gdocId,
      });
      indexedLinks++;
    }
  }

  return { scanned, indexedThreads, indexedLinks };
}
