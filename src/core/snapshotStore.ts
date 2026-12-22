import fs from "node:fs";
import path from "node:path";
import { assertInsidePrivateStaging, resolveArchivePaths } from "./paths.ts";
import { assertSafeSegment, sha256Hex } from "./slug.ts";

export interface RawSnapshotMetadata {
  readonly source: string;
  readonly namespace: string;
  readonly slug: string;
  readonly title: string;
  readonly url: string;
  readonly fetchedAt: string;
  readonly sha256: string;
  readonly rawFormat:
    | "wikitext"
    | "html"
    | "json"
    | "yaml"
    | "xml"
    | "lst"
    | "pdf"
    | "markdown"
    | "text";
  readonly revid?: number;
  readonly waybackTimestamp?: string;
  readonly contentType?: string;
  readonly categories?: readonly string[];
  readonly byteSize: number;
}

export interface StoredArtifactResult {
  readonly metadata: RawSnapshotMetadata;
  readonly relativePath: string;
  readonly absolutePath: string;
}

const FORMAT_EXT: Record<RawSnapshotMetadata["rawFormat"], string> = {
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
 * Persists unmodified raw text or binary captures strictly inside
 * `private-staging/raw/<source>/<namespace>/` alongside a `.meta.json` sidecar.
 */
export function writeRawArtifact(
  params: {
    source: string;
    namespace: string;
    slug: string;
    title: string;
    url: string;
    rawFormat: RawSnapshotMetadata["rawFormat"];
    payload: string | Uint8Array;
    revid?: number;
    waybackTimestamp?: string;
    contentType?: string;
    categories?: readonly string[];
    fetchedAt?: string;
  },
  rawRoot?: string,
  options: { allowOutsidePrivate?: boolean } = {},
): StoredArtifactResult {
  const paths = resolveArchivePaths();
  const baseRaw = rawRoot ? path.resolve(rawRoot) : paths.rawRoot;
  const sourceSeg = assertSafeSegment(params.source, "source");
  const nsSeg = assertSafeSegment(params.namespace, "namespace");
  const slugSeg = assertSafeSegment(params.slug, "slug");
  const ext = FORMAT_EXT[params.rawFormat];

  const payloadPath = path.join(baseRaw, sourceSeg, nsSeg, `${slugSeg}${ext}`);
  const metaPath = path.join(baseRaw, sourceSeg, nsSeg, `${slugSeg}.meta.json`);

  if (!options.allowOutsidePrivate) {
    assertInsidePrivateStaging(payloadPath, paths);
    assertInsidePrivateStaging(metaPath, paths);
  }

  const bytes =
    typeof params.payload === "string"
      ? new TextEncoder().encode(params.payload)
      : params.payload;
  const sha256 = sha256Hex(bytes);

  const metadata: RawSnapshotMetadata = {
    source: sourceSeg,
    namespace: nsSeg,
    slug: slugSeg,
    title: params.title,
    url: params.url,
    fetchedAt: params.fetchedAt ?? new Date().toISOString(),
    sha256,
    rawFormat: params.rawFormat,
    ...(params.revid !== undefined ? { revid: params.revid } : {}),
    ...(params.waybackTimestamp !== undefined
      ? { waybackTimestamp: params.waybackTimestamp }
      : {}),
    ...(params.contentType !== undefined
      ? { contentType: params.contentType }
      : {}),
    ...(params.categories !== undefined
      ? { categories: params.categories }
      : {}),
    byteSize: bytes.byteLength,
  };

  fs.mkdirSync(path.dirname(payloadPath), { recursive: true });
  fs.writeFileSync(payloadPath, bytes);
  fs.writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");

  return {
    metadata,
    relativePath: path.relative(baseRaw, payloadPath).replaceAll(path.sep, "/"),
    absolutePath: payloadPath,
  };
}

export function readRawArtifactMeta(
  source: string,
  namespace: string,
  slug: string,
  rawRoot?: string,
): RawSnapshotMetadata | null {
  const baseRaw = rawRoot
    ? path.resolve(rawRoot)
    : resolveArchivePaths().rawRoot;
  const metaPath = path.join(
    baseRaw,
    assertSafeSegment(source, "source"),
    assertSafeSegment(namespace, "namespace"),
    `${assertSafeSegment(slug, "slug")}.meta.json`,
  );
  if (!fs.existsSync(metaPath)) return null;
  return JSON.parse(fs.readFileSync(metaPath, "utf8")) as RawSnapshotMetadata;
}
