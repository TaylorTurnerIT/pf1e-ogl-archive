import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dir, "../..");

export interface ArchivePaths {
  readonly repoRoot: string;
  readonly privateRoot: string;
  readonly catalogDbPath: string;
  readonly blobsDbPath: string;
  readonly outreachDbPath: string;
  readonly rawRoot: string;
  readonly reportsRoot: string;
  readonly exportsRoot: string;
  readonly registryRoot: string;
}

export function resolveArchivePaths(repoRoot = REPO_ROOT): ArchivePaths {
  const root = path.resolve(repoRoot);
  const privateRoot = path.join(root, "private-staging");
  return {
    repoRoot: root,
    privateRoot,
    catalogDbPath: path.join(privateRoot, "catalog.sqlite"),
    blobsDbPath: path.join(privateRoot, "blobs.sqlite"),
    outreachDbPath: path.join(privateRoot, "outreach.sqlite"),
    rawRoot: path.join(privateRoot, "raw"),
    reportsRoot: path.join(privateRoot, "reports"),
    exportsRoot: path.join(root, "exports"),
    registryRoot: path.join(root, "registry"),
  };
}

/**
 * Ensures a target output path stays strictly inside `private-staging/`
 * so unverified scrapes, raw PDFs, or outreach PII can never be written
 * to tracked public directories.
 */
export function assertInsidePrivateStaging(
  targetPath: string,
  paths: ArchivePaths = resolveArchivePaths(),
): string {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(paths.privateRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Security boundary violation: "${resolved}" escapes private-staging ("${paths.privateRoot}")`,
    );
  }
  return resolved;
}

/**
 * Ensures a public export path stays strictly inside `exports/`
 * and never points into `private-staging/`.
 */
export function assertInsideExports(
  targetPath: string,
  paths: ArchivePaths = resolveArchivePaths(),
): string {
  const resolved = path.resolve(targetPath);
  const rel = path.relative(paths.exportsRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(
      `Export boundary violation: "${resolved}" escapes exports ("${paths.exportsRoot}")`,
    );
  }
  return resolved;
}
