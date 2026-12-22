import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { LicenseState, PiAuditStatus, TakedownStatus } from "./license.ts";
import { assertInsidePrivateStaging, resolveArchivePaths } from "./paths.ts";
import { sha256Hex } from "./slug.ts";

export interface SourceRecord {
  readonly sourceId: string;
  readonly name: string;
  readonly sourceKind: "wayback" | "wiki" | "repo" | "pdf" | "forum" | "gdoc";
  readonly url: string;
  readonly systemScope: string;
  readonly defaultLicenseState: LicenseState;
  readonly robotsUrl?: string | null;
  readonly robotsCheckedAt?: string | null;
  readonly robotsAllowed?: boolean;
  readonly crawlDelaySec?: number;
  readonly cfChallengeDetected?: boolean;
  readonly policyNotes?: string | null;
}

export interface CaptureRecord {
  readonly captureId?: number;
  readonly sourceId: string;
  readonly url: string;
  readonly finalUrl?: string | null;
  readonly captureOrigin: "live" | "wayback" | "commoncrawl" | "git" | "manual";
  readonly waybackTimestamp?: string | null;
  readonly fetchedAt?: string;
  readonly httpStatus: number;
  readonly contentType?: string | null;
  readonly byteSize: number;
  readonly sourceSha256: string;
  readonly localSnapshotPath: string;
  readonly isLoginRedirect?: boolean;
}

export interface EntryRecord {
  readonly entryId: string;
  readonly sourceId: string;
  readonly captureId?: number | null;
  readonly entryType: string;
  readonly title: string;
  readonly sourceBook?: string | null;
  readonly publisher?: string | null;
  readonly licenseState: LicenseState;
  readonly ogcDeclaration?: string | null;
  readonly piAuditStatus: PiAuditStatus;
  readonly piTermsFlagged?: readonly string[];
  readonly section15Hash?: string | null;
  readonly ccLicenseCode?: string | null;
  readonly allowsDerivatives?: boolean;
  readonly allowsCommercial?: boolean;
  readonly aiProcessingAllowed?: boolean;
  readonly exportEligible?: boolean;
  readonly licenseReviewer?: string | null;
  readonly takedownStatus?: TakedownStatus;
  readonly contentSha256: string;
  readonly localPayloadPath?: string | null;
}

export interface CatalogSummary {
  readonly sources: number;
  readonly captures: number;
  readonly section15Notices: number;
  readonly entriesTotal: number;
  readonly exportReadyEntries: number;
  readonly byLicenseState: Record<string, number>;
  readonly byPiStatus: Record<string, number>;
}

const CATALOG_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 15000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS sources (
  source_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('wayback','wiki','repo','pdf','forum','gdoc')),
  url TEXT NOT NULL,
  system_scope TEXT NOT NULL,
  default_license_state TEXT NOT NULL CHECK (default_license_state IN ('VERIFIED_OGL','VERIFIED_CC','QUARANTINE_AUDIT','PRIVATE_OUTREACH','BLOCKED_LICENSE')),
  robots_url TEXT,
  robots_checked_at TEXT,
  robots_allowed INTEGER NOT NULL DEFAULT 1 CHECK (robots_allowed IN (0,1)),
  crawl_delay_sec REAL NOT NULL DEFAULT 1.0,
  cf_challenge_detected INTEGER NOT NULL DEFAULT 0 CHECK (cf_challenge_detected IN (0,1)),
  policy_notes TEXT,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS captures (
  capture_id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  final_url TEXT,
  capture_origin TEXT NOT NULL CHECK (capture_origin IN ('live','wayback','commoncrawl','git','manual')),
  wayback_timestamp TEXT,
  fetched_at TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  content_type TEXT,
  byte_size INTEGER NOT NULL,
  source_sha256 TEXT NOT NULL,
  local_snapshot_path TEXT NOT NULL,
  is_login_redirect INTEGER NOT NULL DEFAULT 0 CHECK (is_login_redirect IN (0,1)),
  UNIQUE(source_id, url, source_sha256)
) STRICT;

CREATE TABLE IF NOT EXISTS section15_notices (
  section15_hash TEXT PRIMARY KEY,
  verbatim_text TEXT NOT NULL,
  first_seen_capture_id INTEGER REFERENCES captures(capture_id),
  verified_at TEXT,
  verified_by TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS entries (
  entry_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(source_id) ON DELETE CASCADE,
  capture_id INTEGER REFERENCES captures(capture_id),
  entry_type TEXT NOT NULL,
  title TEXT NOT NULL,
  source_book TEXT,
  publisher TEXT,
  license_state TEXT NOT NULL CHECK (license_state IN ('VERIFIED_OGL','VERIFIED_CC','QUARANTINE_AUDIT','PRIVATE_OUTREACH','BLOCKED_LICENSE')),
  ogc_declaration TEXT,
  pi_audit_status TEXT NOT NULL DEFAULT 'UNREVIEWED' CHECK (pi_audit_status IN ('UNREVIEWED','CONTAINS_PI','STRIPPED','CLEARED')),
  pi_terms_flagged TEXT NOT NULL DEFAULT '[]',
  section15_hash TEXT REFERENCES section15_notices(section15_hash),
  cc_license_code TEXT,
  allows_derivatives INTEGER NOT NULL DEFAULT 0 CHECK (allows_derivatives IN (0,1)),
  allows_commercial INTEGER NOT NULL DEFAULT 0 CHECK (allows_commercial IN (0,1)),
  ai_processing_allowed INTEGER NOT NULL DEFAULT 1 CHECK (ai_processing_allowed IN (0,1)),
  export_eligible INTEGER NOT NULL DEFAULT 0 CHECK (
    export_eligible IN (0,1) AND (
      export_eligible = 0 OR (
        license_state IN ('VERIFIED_OGL','VERIFIED_CC')
        AND pi_audit_status = 'CLEARED'
        AND takedown_status = 'NONE'
        AND (license_state != 'VERIFIED_OGL' OR section15_hash IS NOT NULL)
        AND (license_state != 'VERIFIED_CC' OR allows_derivatives = 1)
      )
    )
  ),
  license_reviewer TEXT,
  license_state_updated_at TEXT NOT NULL,
  takedown_status TEXT NOT NULL DEFAULT 'NONE' CHECK (takedown_status IN ('NONE','REQUESTED','REMOVED')),
  content_sha256 TEXT NOT NULL,
  local_payload_path TEXT
) STRICT;

CREATE TABLE IF NOT EXISTS license_audit_log (
  audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL REFERENCES entries(entry_id) ON DELETE CASCADE,
  prev_state TEXT,
  next_state TEXT NOT NULL,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  evidence_sha256 TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_captures_source ON captures(source_id, fetched_at);
CREATE INDEX IF NOT EXISTS idx_entries_license ON entries(license_state, pi_audit_status);
CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source_id, entry_type);

CREATE VIEW IF NOT EXISTS export_ready_entries AS
SELECT
  e.entry_id,
  e.source_id,
  e.entry_type,
  e.title,
  e.source_book,
  e.publisher,
  e.license_state,
  e.ogc_declaration,
  e.pi_audit_status,
  e.section15_hash,
  s15.verbatim_text AS section15_text,
  e.cc_license_code,
  e.allows_derivatives,
  e.allows_commercial,
  e.content_sha256,
  e.local_payload_path
FROM entries e
LEFT JOIN section15_notices s15 ON e.section15_hash = s15.section15_hash
WHERE e.export_eligible = 1
  AND e.license_state IN ('VERIFIED_OGL', 'VERIFIED_CC')
  AND e.pi_audit_status = 'CLEARED'
  AND e.takedown_status = 'NONE'
  AND (e.license_state != 'VERIFIED_OGL' OR e.section15_hash IS NOT NULL)
  AND (e.license_state != 'VERIFIED_CC' OR e.allows_derivatives = 1);
`;

export class PreservationCatalog {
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
          : resolveArchivePaths().catalogDbPath;
    if (!options.allowOutsidePrivate && resolved !== ":memory:") {
      assertInsidePrivateStaging(resolved);
    }
    if (resolved !== ":memory:") {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.dbPath = resolved;
    this.db = new Database(resolved, { create: true });
    this.db.exec(CATALOG_SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  upsertSource(source: SourceRecord): void {
    const now = new Date().toISOString();
    this.db
      .query(
        `INSERT INTO sources (
          source_id, name, source_kind, url, system_scope, default_license_state,
          robots_url, robots_checked_at, robots_allowed, crawl_delay_sec,
          cf_challenge_detected, policy_notes, updated_at
        ) VALUES (
          $sourceId, $name, $sourceKind, $url, $systemScope, $defaultLicenseState,
          $robotsUrl, $robotsCheckedAt, $robotsAllowed, $crawlDelaySec,
          $cfChallengeDetected, $policyNotes, $updatedAt
        )
        ON CONFLICT(source_id) DO UPDATE SET
          name = excluded.name,
          source_kind = excluded.source_kind,
          url = excluded.url,
          system_scope = excluded.system_scope,
          default_license_state = excluded.default_license_state,
          robots_url = COALESCE(excluded.robots_url, sources.robots_url),
          robots_checked_at = COALESCE(excluded.robots_checked_at, sources.robots_checked_at),
          robots_allowed = excluded.robots_allowed,
          crawl_delay_sec = excluded.crawl_delay_sec,
          cf_challenge_detected = excluded.cf_challenge_detected,
          policy_notes = COALESCE(excluded.policy_notes, sources.policy_notes),
          updated_at = excluded.updated_at`,
      )
      .run({
        $sourceId: source.sourceId,
        $name: source.name,
        $sourceKind: source.sourceKind,
        $url: source.url,
        $systemScope: source.systemScope,
        $defaultLicenseState: source.defaultLicenseState,
        $robotsUrl: source.robotsUrl ?? null,
        $robotsCheckedAt: source.robotsCheckedAt ?? null,
        $robotsAllowed: source.robotsAllowed === false ? 0 : 1,
        $crawlDelaySec: source.crawlDelaySec ?? 1.0,
        $cfChallengeDetected: source.cfChallengeDetected ? 1 : 0,
        $policyNotes: source.policyNotes ?? null,
        $updatedAt: now,
      });
  }

  recordCapture(capture: CaptureRecord): number {
    const fetchedAt = capture.fetchedAt ?? new Date().toISOString();
    this.db
      .query(
        `INSERT OR IGNORE INTO captures (
          source_id, url, final_url, capture_origin, wayback_timestamp,
          fetched_at, http_status, content_type, byte_size, source_sha256,
          local_snapshot_path, is_login_redirect
        ) VALUES (
          $sourceId, $url, $finalUrl, $captureOrigin, $waybackTimestamp,
          $fetchedAt, $httpStatus, $contentType, $byteSize, $sourceSha256,
          $localSnapshotPath, $isLoginRedirect
        )`,
      )
      .run({
        $sourceId: capture.sourceId,
        $url: capture.url,
        $finalUrl: capture.finalUrl ?? null,
        $captureOrigin: capture.captureOrigin,
        $waybackTimestamp: capture.waybackTimestamp ?? null,
        $fetchedAt: fetchedAt,
        $httpStatus: capture.httpStatus,
        $contentType: capture.contentType ?? null,
        $byteSize: capture.byteSize,
        $sourceSha256: capture.sourceSha256,
        $localSnapshotPath: capture.localSnapshotPath,
        $isLoginRedirect: capture.isLoginRedirect ? 1 : 0,
      });

    const row = this.db
      .query<
        { capture_id: number },
        { $sourceId: string; $url: string; $sha: string }
      >(
        `SELECT capture_id FROM captures
         WHERE source_id = $sourceId AND url = $url AND source_sha256 = $sha`,
      )
      .get({
        $sourceId: capture.sourceId,
        $url: capture.url,
        $sha: capture.sourceSha256,
      });
    if (!row) {
      throw new Error(`Failed to resolve capture_id for ${capture.url}`);
    }
    return row.capture_id;
  }

  upsertSection15Notice(
    verbatimText: string,
    meta: {
      firstSeenCaptureId?: number | null;
      verifiedBy?: string | null;
    } = {},
  ): string {
    const cleaned = verbatimText.trim();
    const hash = sha256Hex(cleaned);
    const verifiedAt = meta.verifiedBy ? new Date().toISOString() : null;
    this.db
      .query(
        `INSERT INTO section15_notices (
          section15_hash, verbatim_text, first_seen_capture_id, verified_at, verified_by
        ) VALUES ($hash, $text, $captureId, $verifiedAt, $verifiedBy)
        ON CONFLICT(section15_hash) DO UPDATE SET
          verified_at = COALESCE(excluded.verified_at, section15_notices.verified_at),
          verified_by = COALESCE(excluded.verified_by, section15_notices.verified_by)`,
      )
      .run({
        $hash: hash,
        $text: cleaned,
        $captureId: meta.firstSeenCaptureId ?? null,
        $verifiedAt: verifiedAt,
        $verifiedBy: meta.verifiedBy ?? null,
      });
    return hash;
  }

  upsertEntry(
    entry: EntryRecord,
    audit: { actor: string; reason: string; evidenceSha256?: string | null },
  ): void {
    const now = new Date().toISOString();
    const prev = this.db
      .query<{ license_state: string }, { $id: string }>(
        `SELECT license_state FROM entries WHERE entry_id = $id`,
      )
      .get({ $id: entry.entryId });

    const eligible =
      entry.exportEligible &&
      (entry.licenseState === "VERIFIED_OGL" ||
        entry.licenseState === "VERIFIED_CC") &&
      entry.piAuditStatus === "CLEARED" &&
      (entry.takedownStatus ?? "NONE") === "NONE" &&
      (entry.licenseState !== "VERIFIED_OGL" || Boolean(entry.section15Hash)) &&
      (entry.licenseState !== "VERIFIED_CC" || entry.allowsDerivatives === true)
        ? 1
        : 0;

    this.db
      .query(
        `INSERT INTO entries (
          entry_id, source_id, capture_id, entry_type, title, source_book, publisher,
          license_state, ogc_declaration, pi_audit_status, pi_terms_flagged,
          section15_hash, cc_license_code, allows_derivatives, allows_commercial,
          ai_processing_allowed, export_eligible, license_reviewer,
          license_state_updated_at, takedown_status, content_sha256, local_payload_path
        ) VALUES (
          $entryId, $sourceId, $captureId, $entryType, $title, $sourceBook, $publisher,
          $licenseState, $ogcDeclaration, $piAuditStatus, $piTermsFlagged,
          $section15Hash, $ccLicenseCode, $allowsDerivatives, $allowsCommercial,
          $aiProcessingAllowed, $exportEligible, $licenseReviewer,
          $updatedAt, $takedownStatus, $contentSha256, $localPayloadPath
        )
        ON CONFLICT(entry_id) DO UPDATE SET
          capture_id = COALESCE(excluded.capture_id, entries.capture_id),
          title = excluded.title,
          source_book = COALESCE(excluded.source_book, entries.source_book),
          publisher = COALESCE(excluded.publisher, entries.publisher),
          license_state = excluded.license_state,
          ogc_declaration = COALESCE(excluded.ogc_declaration, entries.ogc_declaration),
          pi_audit_status = excluded.pi_audit_status,
          pi_terms_flagged = excluded.pi_terms_flagged,
          section15_hash = COALESCE(excluded.section15_hash, entries.section15_hash),
          cc_license_code = COALESCE(excluded.cc_license_code, entries.cc_license_code),
          allows_derivatives = excluded.allows_derivatives,
          allows_commercial = excluded.allows_commercial,
          ai_processing_allowed = excluded.ai_processing_allowed,
          export_eligible = excluded.export_eligible,
          license_reviewer = COALESCE(excluded.license_reviewer, entries.license_reviewer),
          license_state_updated_at = excluded.license_state_updated_at,
          takedown_status = excluded.takedown_status,
          content_sha256 = excluded.content_sha256,
          local_payload_path = COALESCE(excluded.local_payload_path, entries.local_payload_path)`,
      )
      .run({
        $entryId: entry.entryId,
        $sourceId: entry.sourceId,
        $captureId: entry.captureId ?? null,
        $entryType: entry.entryType,
        $title: entry.title,
        $sourceBook: entry.sourceBook ?? null,
        $publisher: entry.publisher ?? null,
        $licenseState: entry.licenseState,
        $ogcDeclaration: entry.ogcDeclaration ?? null,
        $piAuditStatus: entry.piAuditStatus,
        $piTermsFlagged: JSON.stringify(entry.piTermsFlagged ?? []),
        $section15Hash: entry.section15Hash ?? null,
        $ccLicenseCode: entry.ccLicenseCode ?? null,
        $allowsDerivatives: entry.allowsDerivatives ? 1 : 0,
        $allowsCommercial: entry.allowsCommercial ? 1 : 0,
        $aiProcessingAllowed: entry.aiProcessingAllowed === false ? 0 : 1,
        $exportEligible: eligible,
        $licenseReviewer: entry.licenseReviewer ?? null,
        $updatedAt: now,
        $takedownStatus: entry.takedownStatus ?? "NONE",
        $contentSha256: entry.contentSha256,
        $localPayloadPath: entry.localPayloadPath ?? null,
      });

    if (!prev || prev.license_state !== entry.licenseState) {
      this.db
        .query(
          `INSERT INTO license_audit_log (
            entry_id, prev_state, next_state, actor, reason, evidence_sha256, created_at
          ) VALUES ($entryId, $prevState, $nextState, $actor, $reason, $evidenceSha256, $createdAt)`,
        )
        .run({
          $entryId: entry.entryId,
          $prevState: prev?.license_state ?? null,
          $nextState: entry.licenseState,
          $actor: audit.actor,
          $reason: audit.reason,
          $evidenceSha256: audit.evidenceSha256 ?? entry.contentSha256,
          $createdAt: now,
        });
    }
  }

  getExportReadyEntries(): Array<{
    entry_id: string;
    source_id: string;
    entry_type: string;
    title: string;
    source_book: string | null;
    publisher: string | null;
    license_state: string;
    section15_hash: string | null;
    section15_text: string | null;
    cc_license_code: string | null;
    content_sha256: string;
    local_payload_path: string | null;
  }> {
    return this.db
      .query(
        `SELECT entry_id, source_id, entry_type, title, source_book, publisher,
                license_state, section15_hash, section15_text, cc_license_code,
                content_sha256, local_payload_path
         FROM export_ready_entries
         ORDER BY source_id, entry_type, entry_id`,
      )
      .all() as Array<{
      entry_id: string;
      source_id: string;
      entry_type: string;
      title: string;
      source_book: string | null;
      publisher: string | null;
      license_state: string;
      section15_hash: string | null;
      section15_text: string | null;
      cc_license_code: string | null;
      content_sha256: string;
      local_payload_path: string | null;
    }>;
  }

  getSummary(): CatalogSummary {
    const countOf = (table: string) =>
      this.db
        .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM ${table}`)
        .get()?.c ?? 0;

    const byLicenseRows = this.db
      .query<{ license_state: string; c: number }, []>(
        `SELECT license_state, COUNT(*) AS c FROM entries GROUP BY license_state`,
      )
      .all();
    const byPiRows = this.db
      .query<{ pi_audit_status: string; c: number }, []>(
        `SELECT pi_audit_status, COUNT(*) AS c FROM entries GROUP BY pi_audit_status`,
      )
      .all();

    return {
      sources: countOf("sources"),
      captures: countOf("captures"),
      section15Notices: countOf("section15_notices"),
      entriesTotal: countOf("entries"),
      exportReadyEntries: countOf("export_ready_entries"),
      byLicenseState: Object.fromEntries(
        byLicenseRows.map((r) => [r.license_state, r.c]),
      ),
      byPiStatus: Object.fromEntries(
        byPiRows.map((r) => [r.pi_audit_status, r.c]),
      ),
    };
  }
}
