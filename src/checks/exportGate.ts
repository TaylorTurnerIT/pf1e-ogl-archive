import fs from "node:fs";
import path from "node:path";
import { evaluateLicense } from "../core/license.ts";
import { resolveArchivePaths } from "../core/paths.ts";

export interface ExportManifest {
  readonly workId: string;
  readonly licenseState: string;
  readonly piAuditStatus: string;
  readonly section15Hash?: string;
  readonly section15Text?: string;
  readonly ccLicenseCode?: string;
  readonly allowsDerivatives?: boolean;
}

/**
 * Validates every file under `exports/` to guarantee no blocked, quarantined,
 * PI-contaminated, or Section-15-deficient artifact enters public git history.
 */
export function validateExportsDirectory(repoRoot?: string): string[] {
  const paths = resolveArchivePaths(repoRoot);
  const violations: string[] = [];
  if (!fs.existsSync(paths.exportsRoot)) return violations;

  const workDirs = fs
    .readdirSync(paths.exportsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory());

  for (const dir of workDirs) {
    const workPath = path.join(paths.exportsRoot, dir.name);
    const manifestPath = path.join(workPath, "export-manifest.json");
    if (!fs.existsSync(manifestPath)) {
      violations.push(`exports/${dir.name}: missing export-manifest.json`);
      continue;
    }

    const manifest = JSON.parse(
      fs.readFileSync(manifestPath, "utf8"),
    ) as ExportManifest;

    if (
      manifest.licenseState !== "VERIFIED_OGL" &&
      manifest.licenseState !== "VERIFIED_CC"
    ) {
      violations.push(
        `exports/${dir.name}: invalid licenseState "${manifest.licenseState}" (must be VERIFIED_OGL or VERIFIED_CC)`,
      );
    }

    if (manifest.piAuditStatus !== "CLEARED") {
      violations.push(
        `exports/${dir.name}: piAuditStatus must be CLEARED (got "${manifest.piAuditStatus}")`,
      );
    }

    if (manifest.licenseState === "VERIFIED_OGL") {
      if (!manifest.section15Hash || !manifest.section15Text) {
        violations.push(
          `exports/${dir.name}: VERIFIED_OGL requires section15Hash and verbatim section15Text`,
        );
      }
      if (!fs.existsSync(path.join(workPath, "OGL-1.0a.txt"))) {
        violations.push(
          `exports/${dir.name}: VERIFIED_OGL export must include OGL-1.0a.txt`,
        );
      }
    }

    if (
      manifest.licenseState === "VERIFIED_CC" &&
      !manifest.allowsDerivatives
    ) {
      violations.push(
        `exports/${dir.name}: VERIFIED_CC export must allow derivatives (no ND clause)`,
      );
    }

    for (const file of fs.readdirSync(workPath, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".md")) continue;
      const body = fs.readFileSync(path.join(workPath, file.name), "utf8");
      const check = evaluateLicense({
        sourcePath: `exports/${dir.name}/${file.name}`,
        text: body,
        explicitSection15: manifest.section15Text,
        hasVerifiedOgcDeclaration: manifest.licenseState === "VERIFIED_OGL",
        piAuditStatus: manifest.piAuditStatus as "CLEARED" | "UNREVIEWED",
      });
      if (check.state === "BLOCKED_LICENSE") {
        violations.push(
          `exports/${dir.name}/${file.name}: blocked content detected (${check.reasons.join("; ")})`,
        );
      }
      if (check.piTermsFlagged.length > 0) {
        violations.push(
          `exports/${dir.name}/${file.name}: flagged PI terms (${check.piTermsFlagged.join(", ")})`,
        );
      }
    }
  }

  return violations;
}

if (import.meta.main) {
  const issues = validateExportsDirectory();
  if (issues.length > 0) {
    console.error("Export gate FAILED:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log("Export gate passed (0 unverified or blocked exports).");
}
