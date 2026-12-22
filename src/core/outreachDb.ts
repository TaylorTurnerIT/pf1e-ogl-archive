import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { assertInsidePrivateStaging, resolveArchivePaths } from "./paths.ts";

export interface ThreadRecord {
  readonly threadId: string;
  readonly sourceId: string;
  readonly forumId?: string | null;
  readonly canonicalUrl: string;
  readonly prefix?: string | null;
  readonly title: string;
  readonly authorHandle: string;
  readonly createdAt?: string | null;
  readonly lastPostAt?: string | null;
  readonly replyCount?: number;
  readonly inlineRulesFormat?:
    | "bbcode_table"
    | "spoiler"
    | "prose"
    | "markdown"
    | "none";
  readonly pf1eConfidence?: "prefix" | "keyword" | "manual";
  readonly crawlMethod: "wayback" | "live" | "reddit_dump" | "manual";
  readonly category?: "3pp_playtest" | "homebrew" | "index" | "discussion";
}

export interface ExternalLinkRecord {
  readonly linkId: string;
  readonly threadId?: string | null;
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
  readonly gdocId?: string | null;
  readonly httpStatus?: number | null;
  readonly httpFinalUrl?: string | null;
  readonly httpContentType?: string | null;
  readonly hasOglBlock?: boolean | null;
  readonly failureReason?: string | null;
  readonly waybackFallbackUrl?: string | null;
  readonly localSnapshotPath?: string | null;
}

export interface AuthorOutreachRecord {
  readonly authorKey: string;
  readonly handle: string;
  readonly platform: "gitp" | "paizo" | "reddit" | "github" | "itch" | "other";
  readonly studioOrPublisher?: string | null;
  readonly permissionScope?:
    | "none"
    | "informal_forum"
    | "written_ogl"
    | "written_cc"
    | "custom";
  readonly permissionEvidenceRef?: string | null;
  readonly doNotContact?: boolean;
  readonly takedownRequested?: boolean;
  readonly privateNotes?: string | null;
}

const OUTREACH_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 15000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS authors (
  author_key TEXT PRIMARY KEY,
  handle TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('gitp','paizo','reddit','github','itch','other')),
  studio_or_publisher TEXT,
  thread_count INTEGER NOT NULL DEFAULT 0,
  permission_scope TEXT NOT NULL DEFAULT 'none' CHECK (permission_scope IN ('none','informal_forum','written_ogl','written_cc','custom')),
  permission_evidence_ref TEXT,
  do_not_contact INTEGER NOT NULL DEFAULT 0 CHECK (do_not_contact IN (0,1)),
  takedown_requested INTEGER NOT NULL DEFAULT 0 CHECK (takedown_requested IN (0,1)),
  private_notes TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS threads (
  thread_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  forum_id TEXT,
  canonical_url TEXT NOT NULL,
  prefix TEXT,
  title TEXT NOT NULL,
  author_handle TEXT NOT NULL,
  created_at TEXT,
  last_post_at TEXT,
  reply_count INTEGER NOT NULL DEFAULT 0,
  inline_rules_format TEXT NOT NULL DEFAULT 'none' CHECK (inline_rules_format IN ('bbcode_table','spoiler','prose','markdown','none')),
  pf1e_confidence TEXT NOT NULL DEFAULT 'keyword' CHECK (pf1e_confidence IN ('prefix','keyword','manual')),
  crawl_method TEXT NOT NULL CHECK (crawl_method IN ('wayback','live','reddit_dump','manual')),
  category TEXT NOT NULL DEFAULT 'discussion' CHECK (category IN ('3pp_playtest','homebrew','index','discussion')),
  indexed_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS external_links (
  link_id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(thread_id) ON DELETE SET NULL,
  url TEXT NOT NULL,
  host TEXT NOT NULL,
  link_kind TEXT NOT NULL CHECK (link_kind IN ('gdoc','gdrive','pdf','dropbox','itch','dtrpg','wiki','github','other')),
  gdoc_id TEXT,
  http_status INTEGER,
  http_final_url TEXT,
  http_content_type TEXT,
  has_ogl_block INTEGER CHECK (has_ogl_block IS NULL OR has_ogl_block IN (0,1)),
  failure_reason TEXT,
  wayback_fallback_url TEXT,
  local_snapshot_path TEXT,
  last_checked_at TEXT
) STRICT;

CREATE INDEX IF NOT EXISTS idx_threads_source ON threads(source_id, category);
CREATE INDEX IF NOT EXISTS idx_links_kind ON external_links(link_kind, gdoc_id);
CREATE INDEX IF NOT EXISTS idx_authors_platform ON authors(platform, permission_scope);
`;

/**
 * Isolated private outreach and forum/Reddit discovery SQLite database.
 * MUST live inside `.gitignore`d `private-staging/outreach.sqlite` so
 * copyrighted posts and personal contact notes never mix with public data.
 */
export class PrivateOutreachDb {
  readonly db: Database;
  readonly dbPath: string;

  constructor(
    dbPath?: string,
    options: { allowOutsidePrivate?: boolean } = {},
  ) {
    const resolved =
      dbPath === ":memory:"
        ? ":memory:"
        : dbPath
          ? path.resolve(dbPath)
          : resolveArchivePaths().outreachDbPath;
    if (!options.allowOutsidePrivate && resolved !== ":memory:") {
      assertInsidePrivateStaging(resolved);
    }
    if (resolved !== ":memory:") {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.dbPath = resolved;
    this.db = new Database(resolved, { create: true });
    this.db.exec(OUTREACH_SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  upsertAuthor(author: AuthorOutreachRecord): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO authors (
          author_key, handle, platform, studio_or_publisher, permission_scope,
          permission_evidence_ref, do_not_contact, takedown_requested, private_notes, updated_at
        ) VALUES (
          $key, $handle, $platform, $studio, $perm, $evidence, $dnc, $takedown, $notes, $now
        )
        ON CONFLICT(author_key) DO UPDATE SET
          studio_or_publisher = COALESCE(excluded.studio_or_publisher, authors.studio_or_publisher),
          permission_scope = CASE
            WHEN authors.permission_scope = 'none' THEN excluded.permission_scope
            ELSE authors.permission_scope
          END,
          permission_evidence_ref = COALESCE(excluded.permission_evidence_ref, authors.permission_evidence_ref),
          do_not_contact = MAX(authors.do_not_contact, excluded.do_not_contact),
          takedown_requested = MAX(authors.takedown_requested, excluded.takedown_requested),
          private_notes = COALESCE(excluded.private_notes, authors.private_notes),
          updated_at = excluded.updated_at`,
      )
      .run({
        $key: author.authorKey,
        $handle: author.handle,
        $platform: author.platform,
        $studio: author.studioOrPublisher ?? null,
        $perm: author.permissionScope ?? "none",
        $evidence: author.permissionEvidenceRef ?? null,
        $dnc: author.doNotContact ? 1 : 0,
        $takedown: author.takedownRequested ? 1 : 0,
        $notes: author.privateNotes ?? null,
        $now: now,
      });
  }

  upsertThread(thread: ThreadRecord): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO threads (
          thread_id, source_id, forum_id, canonical_url, prefix, title,
          author_handle, created_at, last_post_at, reply_count,
          inline_rules_format, pf1e_confidence, crawl_method, category, indexed_at
        ) VALUES (
          $threadId, $sourceId, $forumId, $canonicalUrl, $prefix, $title,
          $authorHandle, $createdAt, $lastPostAt, $replyCount,
          $inlineRulesFormat, $pf1eConfidence, $crawlMethod, $category, $now
        )
        ON CONFLICT(thread_id) DO UPDATE SET
          title = excluded.title,
          last_post_at = COALESCE(excluded.last_post_at, threads.last_post_at),
          reply_count = MAX(threads.reply_count, excluded.reply_count),
          inline_rules_format = excluded.inline_rules_format,
          category = excluded.category,
          indexed_at = excluded.indexed_at`,
      )
      .run({
        $threadId: thread.threadId,
        $sourceId: thread.sourceId,
        $forumId: thread.forumId ?? null,
        $canonicalUrl: thread.canonicalUrl,
        $prefix: thread.prefix ?? null,
        $title: thread.title,
        $authorHandle: thread.authorHandle,
        $createdAt: thread.createdAt ?? null,
        $lastPostAt: thread.lastPostAt ?? null,
        $replyCount: thread.replyCount ?? 0,
        $inlineRulesFormat: thread.inlineRulesFormat ?? "none",
        $pf1eConfidence: thread.pf1eConfidence ?? "keyword",
        $crawlMethod: thread.crawlMethod,
        $category: thread.category ?? "discussion",
        $now: now,
      });
  }

  upsertExternalLink(link: ExternalLinkRecord): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO external_links (
          link_id, thread_id, url, host, link_kind, gdoc_id,
          http_status, http_final_url, http_content_type, has_ogl_block,
          failure_reason, wayback_fallback_url, local_snapshot_path, last_checked_at
        ) VALUES (
          $linkId, $threadId, $url, $host, $linkKind, $gdocId,
          $httpStatus, $httpFinalUrl, $httpContentType, $hasOglBlock,
          $failureReason, $waybackFallbackUrl, $localSnapshotPath, $now
        )
        ON CONFLICT(link_id) DO UPDATE SET
          http_status = COALESCE(excluded.http_status, external_links.http_status),
          http_final_url = COALESCE(excluded.http_final_url, external_links.http_final_url),
          http_content_type = COALESCE(excluded.http_content_type, external_links.http_content_type),
          has_ogl_block = COALESCE(excluded.has_ogl_block, external_links.has_ogl_block),
          failure_reason = COALESCE(excluded.failure_reason, external_links.failure_reason),
          wayback_fallback_url = COALESCE(excluded.wayback_fallback_url, external_links.wayback_fallback_url),
          local_snapshot_path = COALESCE(excluded.local_snapshot_path, external_links.local_snapshot_path),
          last_checked_at = excluded.last_checked_at`,
      )
      .run({
        $linkId: link.linkId,
        $threadId: link.threadId ?? null,
        $url: link.url,
        $host: link.host,
        $linkKind: link.linkKind,
        $gdocId: link.gdocId ?? null,
        $httpStatus: link.httpStatus ?? null,
        $httpFinalUrl: link.httpFinalUrl ?? null,
        $httpContentType: link.httpContentType ?? null,
        $hasOglBlock:
          link.hasOglBlock === null || link.hasOglBlock === undefined
            ? null
            : link.hasOglBlock
              ? 1
              : 0,
        $failureReason: link.failureReason ?? null,
        $waybackFallbackUrl: link.waybackFallbackUrl ?? null,
        $localSnapshotPath: link.localSnapshotPath ?? null,
        $now: now,
      });
  }

  getSummary(): {
    readonly threads: number;
    readonly externalLinks: number;
    readonly authors: number;
    readonly gdocs: number;
  } {
    const c = (sql: string) =>
      this.db.query<{ c: number }, []>(sql).get()?.c ?? 0;
    return {
      threads: c("SELECT COUNT(*) AS c FROM threads"),
      externalLinks: c("SELECT COUNT(*) AS c FROM external_links"),
      authors: c("SELECT COUNT(*) AS c FROM authors"),
      gdocs: c(
        "SELECT COUNT(*) AS c FROM external_links WHERE link_kind = 'gdoc'",
      ),
    };
  }
}
