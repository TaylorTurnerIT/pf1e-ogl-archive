import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { assertInsidePrivateStaging, resolveArchivePaths } from "./paths.ts";
import { sha256Hex } from "./slug.ts";
import type { RawSnapshotMetadata } from "./snapshotStore.ts";

export type BlobCodec = "zstd" | "none";

export interface StoredBlobRecord {
  readonly sha256: string;
  readonly codec: BlobCodec;
  readonly contentType: string | null;
  readonly rawBytes: number;
  readonly storedBytes: number;
  readonly payload: Uint8Array;
}

export interface BlobRefRecord {
  readonly source: string;
  readonly namespace: string;
  readonly slug: string;
  readonly sha256: string;
  readonly title: string;
  readonly url: string;
  readonly rawFormat: string;
  readonly revid?: number | null;
  readonly waybackTimestamp?: string | null;
  readonly fetchedAt: string;
}

export interface BlobStoreStats {
  readonly distinctBlobs: number;
  readonly totalRefs: number;
  readonly totalRawBytes: number;
  readonly totalStoredBytes: number;
  readonly compressionRatio: number;
  readonly bySource: Record<string, number>;
}

const BLOB_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 15000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS blobs (
  sha256 TEXT PRIMARY KEY,
  codec TEXT NOT NULL CHECK (codec IN ('zstd','none')),
  content_type TEXT,
  raw_bytes INTEGER NOT NULL,
  stored_bytes INTEGER NOT NULL,
  payload BLOB NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS blob_refs (
  source TEXT NOT NULL,
  namespace TEXT NOT NULL,
  slug TEXT NOT NULL,
  sha256 TEXT NOT NULL REFERENCES blobs(sha256) ON DELETE CASCADE,
  title TEXT NOT NULL,
  url TEXT NOT NULL,
  raw_format TEXT NOT NULL,
  revid INTEGER,
  wayback_timestamp TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (source, namespace, slug)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_blob_refs_sha ON blob_refs(sha256);
CREATE INDEX IF NOT EXISTS idx_blob_refs_url ON blob_refs(url);

CREATE VIRTUAL TABLE IF NOT EXISTS blob_fts USING fts5(
  ref_key UNINDEXED,
  source,
  title,
  url,
  plain_text,
  tokenize='porter unicode61'
);
`;

const UNCOMPRESSIBLE_FORMATS = new Set(["pdf"]);

function chooseCodec(
  rawFormat: string,
  contentType?: string | null,
): BlobCodec {
  if (UNCOMPRESSIBLE_FORMATS.has(rawFormat.toLowerCase())) return "none";
  if (
    contentType &&
    /pdf|zip|gzip|zstd|image\/(?:png|jpeg|webp)/i.test(contentType)
  ) {
    return "none";
  }
  return "zstd";
}

function extractPlainTextForFts(
  bytes: Uint8Array,
  rawFormat: string,
): string | null {
  if (rawFormat === "pdf") return null;
  const raw = new TextDecoder("utf-8").decode(bytes);
  const stripped =
    rawFormat === "html"
      ? raw
          .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
          .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ")
      : raw;
  const collapsed = stripped.replace(/\s+/g, " ").trim();
  return collapsed.slice(0, 64_000);
}

/**
 * Content-addressed SQLite + Zstandard blob archive (`private-staging/blobs.sqlite`).
 * Replaces tens of thousands of loose HTML/wikitext/PDF files on disk with one
 * deduplicated, compressed, FTS5-searchable SQLite database.
 */
export class BlobStore {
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
          : resolveArchivePaths().blobsDbPath;
    if (!options.allowOutsidePrivate && resolved !== ":memory:") {
      assertInsidePrivateStaging(resolved);
    }
    if (resolved !== ":memory:") {
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.dbPath = resolved;
    this.db = new Database(resolved, { create: true });
    this.db.exec(BLOB_SCHEMA_SQL);
  }

  close(): void {
    this.db.close();
  }

  hasRef(source: string, namespace: string, slug: string): boolean {
    const row = this.db
      .query<{ ok: number }, { $s: string; $n: string; $g: string }>(
        `SELECT 1 AS ok FROM blob_refs WHERE source = $s AND namespace = $n AND slug = $g`,
      )
      .get({ $s: source, $n: namespace, $g: slug });
    return Boolean(row);
  }

  putArtifact(params: {
    source: string;
    namespace: string;
    slug: string;
    title: string;
    url: string;
    rawFormat: string;
    payload: string | Uint8Array;
    contentType?: string | null;
    revid?: number | null;
    waybackTimestamp?: string | null;
    fetchedAt?: string;
    indexFts?: boolean;
  }): {
    readonly sha256: string;
    readonly codec: BlobCodec;
    readonly rawBytes: number;
    readonly storedBytes: number;
  } {
    const rawBytesArr =
      typeof params.payload === "string"
        ? new TextEncoder().encode(params.payload)
        : params.payload;
    const sha256 = sha256Hex(rawBytesArr);
    const codec = chooseCodec(params.rawFormat, params.contentType);
    const storedArr =
      codec === "zstd" ? Bun.zstdCompressSync(rawBytesArr) : rawBytesArr;
    const now = params.fetchedAt ?? new Date().toISOString();

    this.db
      .query(
        `INSERT OR IGNORE INTO blobs (
          sha256, codec, content_type, raw_bytes, stored_bytes, payload, created_at
        ) VALUES ($sha, $codec, $ct, $rawBytes, $storedBytes, $payload, $now)`,
      )
      .run({
        $sha: sha256,
        $codec: codec,
        $ct: params.contentType ?? null,
        $rawBytes: rawBytesArr.byteLength,
        $storedBytes: storedArr.byteLength,
        $payload: storedArr,
        $now: now,
      });

    this.db
      .query(
        `INSERT INTO blob_refs (
          source, namespace, slug, sha256, title, url, raw_format,
          revid, wayback_timestamp, fetched_at
        ) VALUES (
          $source, $ns, $slug, $sha, $title, $url, $fmt, $revid, $wbTs, $fetchedAt
        )
        ON CONFLICT(source, namespace, slug) DO UPDATE SET
          sha256 = excluded.sha256,
          title = excluded.title,
          url = excluded.url,
          raw_format = excluded.raw_format,
          revid = COALESCE(excluded.revid, blob_refs.revid),
          wayback_timestamp = COALESCE(excluded.wayback_timestamp, blob_refs.wayback_timestamp),
          fetched_at = excluded.fetched_at`,
      )
      .run({
        $source: params.source,
        $ns: params.namespace,
        $slug: params.slug,
        $sha: sha256,
        $title: params.title,
        $url: params.url,
        $fmt: params.rawFormat,
        $revid: params.revid ?? null,
        $wbTs: params.waybackTimestamp ?? null,
        $fetchedAt: now,
      });

    if (params.indexFts !== false) {
      const plain = extractPlainTextForFts(rawBytesArr, params.rawFormat);
      if (plain) {
        const refKey = `${params.source}/${params.namespace}/${params.slug}`;
        this.db
          .query(`DELETE FROM blob_fts WHERE ref_key = $k`)
          .run({ $k: refKey });
        this.db
          .query(
            `INSERT INTO blob_fts (ref_key, source, title, url, plain_text)
             VALUES ($k, $source, $title, $url, $text)`,
          )
          .run({
            $k: refKey,
            $source: params.source,
            $title: params.title,
            $url: params.url,
            $text: plain,
          });
      }
    }

    return {
      sha256,
      codec,
      rawBytes: rawBytesArr.byteLength,
      storedBytes: storedArr.byteLength,
    };
  }

  getBlobBytes(sha256: string): Uint8Array | null {
    const row = this.db
      .query<{ codec: BlobCodec; payload: Uint8Array }, { $sha: string }>(
        `SELECT codec, payload FROM blobs WHERE sha256 = $sha`,
      )
      .get({ $sha: sha256 });
    if (!row) return null;
    return row.codec === "zstd"
      ? new Uint8Array(Bun.zstdDecompressSync(row.payload))
      : new Uint8Array(row.payload);
  }

  verifyBlobIntegrity(sha256: string): boolean {
    const bytes = this.getBlobBytes(sha256);
    if (!bytes) return false;
    return sha256Hex(bytes) === sha256;
  }

  searchText(
    query: string,
    limit = 20,
  ): Array<{
    readonly ref_key: string;
    readonly source: string;
    readonly title: string;
    readonly url: string;
  }> {
    return this.db
      .query<
        { ref_key: string; source: string; title: string; url: string },
        { $q: string; $limit: number }
      >(
        `SELECT ref_key, source, title, url
         FROM blob_fts
         WHERE blob_fts MATCH $q
         ORDER BY bm25(blob_fts)
         LIMIT $limit`,
      )
      .all({ $q: query, $limit: limit });
  }

  getStats(): BlobStoreStats {
    const agg = this.db
      .query<
        {
          distinctBlobs: number;
          totalRawBytes: number;
          totalStoredBytes: number;
        },
        []
      >(
        `SELECT
           COUNT(*) AS distinctBlobs,
           COALESCE(SUM(raw_bytes), 0) AS totalRawBytes,
           COALESCE(SUM(stored_bytes), 0) AS totalStoredBytes
         FROM blobs`,
      )
      .get() ?? { distinctBlobs: 0, totalRawBytes: 0, totalStoredBytes: 0 };

    const totalRefs =
      this.db
        .query<{ c: number }, []>(`SELECT COUNT(*) AS c FROM blob_refs`)
        .get()?.c ?? 0;

    const bySourceRows = this.db
      .query<{ source: string; c: number }, []>(
        `SELECT source, COUNT(*) AS c FROM blob_refs GROUP BY source ORDER BY c DESC`,
      )
      .all();

    return {
      distinctBlobs: agg.distinctBlobs,
      totalRefs,
      totalRawBytes: agg.totalRawBytes,
      totalStoredBytes: agg.totalStoredBytes,
      compressionRatio:
        agg.totalRawBytes > 0
          ? Number((agg.totalStoredBytes / agg.totalRawBytes).toFixed(4))
          : 1,
      bySource: Object.fromEntries(bySourceRows.map((r) => [r.source, r.c])),
    };
  }
}

const FORMAT_EXT: Record<string, string> = {
  wikitext: ".wikitext",
  html: ".html",
  json: ".json",
  yaml: ".yaml",
  xml: ".xml",
  lst: ".lst",
  pdf: ".pdf",
  markdown: ".md",
  text: ".txt",
};

/**
 * Migrates all loose `.meta.json` + payload pairs under `private-staging/raw/`
 * into `blobs.sqlite` inside fast batched transactions, verifies round-trip
 * `sha256` after decompression, and optionally prunes verified loose files.
 */
export function packLooseRawDirectory(params: {
  blobStore: BlobStore;
  rawRoot?: string;
  prune?: boolean;
  indexFts?: boolean;
}): {
  readonly packed: number;
  readonly verified: number;
  readonly pruned: number;
  readonly errors: Array<{ metaPath: string; error: string }>;
} {
  const rawRoot = params.rawRoot
    ? path.resolve(params.rawRoot)
    : resolveArchivePaths().rawRoot;
  if (!fs.existsSync(rawRoot)) {
    return { packed: 0, verified: 0, pruned: 0, errors: [] };
  }

  const metaFiles: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".meta.json")) {
        metaFiles.push(full);
      }
    }
  };
  walk(rawRoot);

  let packed = 0;
  let verified = 0;
  let pruned = 0;
  const errors: Array<{ metaPath: string; error: string }> = [];

  const BATCH_SIZE = 250;
  for (let i = 0; i < metaFiles.length; i += BATCH_SIZE) {
    const batch = metaFiles.slice(i, i + BATCH_SIZE);
    const toPrune: string[] = [];

    params.blobStore.db.exec("BEGIN");
    try {
      for (const metaPath of batch) {
        try {
          const meta = JSON.parse(
            fs.readFileSync(metaPath, "utf8"),
          ) as RawSnapshotMetadata;
          const ext = FORMAT_EXT[meta.rawFormat];
          if (!ext) {
            errors.push({
              metaPath,
              error: `Unsupported rawFormat "${meta.rawFormat}"`,
            });
            continue;
          }
          const payloadPath = metaPath.replace(/\.meta\.json$/, ext);
          if (!fs.existsSync(payloadPath)) {
            errors.push({ metaPath, error: `Missing payload ${payloadPath}` });
            continue;
          }
          const bytes = new Uint8Array(fs.readFileSync(payloadPath));
          const res = params.blobStore.putArtifact({
            source: meta.source,
            namespace: meta.namespace,
            slug: meta.slug,
            title: meta.title,
            url: meta.url,
            rawFormat: meta.rawFormat,
            payload: bytes,
            contentType: meta.contentType ?? null,
            revid: meta.revid ?? null,
            waybackTimestamp: meta.waybackTimestamp ?? null,
            fetchedAt: meta.fetchedAt,
            indexFts: params.indexFts !== false,
          });
          packed++;

          if (params.blobStore.verifyBlobIntegrity(res.sha256)) {
            verified++;
            if (params.prune) {
              toPrune.push(payloadPath, metaPath);
            }
          } else {
            errors.push({
              metaPath,
              error: `SHA-256 verification failed after zstd round-trip (${res.sha256})`,
            });
          }
        } catch (err) {
          errors.push({
            metaPath,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      params.blobStore.db.exec("COMMIT");
    } catch (err) {
      params.blobStore.db.exec("ROLLBACK");
      throw err;
    }

    for (const p of toPrune) {
      if (fs.existsSync(p)) {
        fs.unlinkSync(p);
        pruned++;
      }
    }
  }

  return { packed, verified, pruned, errors };
}
