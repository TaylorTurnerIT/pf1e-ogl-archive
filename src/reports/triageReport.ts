import fs from "node:fs";
import path from "node:path";
import type { PreservationCatalog } from "../core/catalog.ts";
import type { PrivateOutreachDb } from "../core/outreachDb.ts";
import {
  assertInsidePrivateStaging,
  resolveArchivePaths,
} from "../core/paths.ts";

/**
 * Generates a Markdown quarantine & outreach triage report strictly inside
 * `private-staging/reports/` so personal handles or quarantined metadata never
 * leak into tracked git directories.
 */
export function writeTriageReport(
  catalog: PreservationCatalog,
  outreach: PrivateOutreachDb,
  outputPath?: string,
  options: { allowOutsidePrivate?: boolean } = {},
): string {
  const paths = resolveArchivePaths();
  const target = outputPath
    ? path.resolve(outputPath)
    : path.join(paths.reportsRoot, "triage-summary.md");
  if (!options.allowOutsidePrivate) {
    assertInsidePrivateStaging(target, paths);
  }

  const catSummary = catalog.getSummary();
  const outSummary = outreach.getSummary();

  const quarantinedRows = catalog.db
    .query<
      {
        source_id: string;
        license_state: string;
        pi_audit_status: string;
        c: number;
      },
      []
    >(
      `SELECT source_id, license_state, pi_audit_status, COUNT(*) AS c
       FROM entries
       GROUP BY source_id, license_state, pi_audit_status
       ORDER BY c DESC, source_id ASC`,
    )
    .all();

  const lines: string[] = [
    "# PF1e OGL Archive — Local Triage & Quarantine Report",
    "",
    `Generated: ${new Date().toISOString()}`,
    "",
    "## Catalog Summary (`private-staging/catalog.sqlite`)",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Registered sources | ${catSummary.sources} |`,
    `| Raw captures recorded | ${catSummary.captures} |`,
    `| Distinct Section 15 notices | ${catSummary.section15Notices} |`,
    `| Total indexed entries | ${catSummary.entriesTotal} |`,
    `| Export-ready entries (\`export_ready_entries\`) | ${catSummary.exportReadyEntries} |`,
    "",
    "## Entries by Source, License State & PI Audit",
    "",
    "| Source | License State | PI Audit Status | Count |",
    "| --- | --- | --- | ---: |",
    ...(quarantinedRows.length > 0
      ? quarantinedRows.map(
          (r) =>
            `| \`${r.source_id}\` | \`${r.license_state}\` | \`${r.pi_audit_status}\` | ${r.c} |`,
        )
      : ["| _(none yet)_ | — | — | 0 |"]),
    "",
    "## Private Outreach & Discovery Index (`private-staging/outreach.sqlite`)",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Indexed forum / Reddit threads | ${outSummary.threads} |`,
    `| Discovered external links | ${outSummary.externalLinks} |`,
    `| Discovered Google Docs | ${outSummary.gdocs} |`,
    `| Unique author handles | ${outSummary.authors} |`,
    "",
  ];

  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${lines.join("\n")}\n`, "utf8");
  return target;
}
