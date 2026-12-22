import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT } from "../core/paths.ts";

const FORBIDDEN_TRACKED_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "private-staging path", re: /(?:^|\/)private-staging\// },
  {
    name: "SQLite database file",
    re: /\.(?:sqlite|sqlite3|db)(?:-wal|-shm)?$/i,
  },
  { name: "raw binary document", re: /\.(?:pdf|docx|zst|warc|warc\.gz)$/i },
  { name: "outreach database/file", re: /(?:^|\/)outreach\./i },
];

const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.org",
  "users.noreply.github.com",
  "spheres.wiki",
]);

const SKIP_DIRS = new Set([".git", "node_modules", "private-staging", "wikis"]);

function walkPublicFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkPublicFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

export function scanRepositoryForLeaks(repoRoot = REPO_ROOT): string[] {
  const violations: string[] = [];
  const files: string[] = [];
  walkPublicFiles(repoRoot, files);

  for (const fullPath of files) {
    const rel = path.relative(repoRoot, fullPath).replaceAll(path.sep, "/");
    for (const rule of FORBIDDEN_TRACKED_PATTERNS) {
      if (rule.re.test(rel)) {
        violations.push(`Forbidden tracked file (${rule.name}): ${rel}`);
      }
    }

    if (rel.endsWith(".lock") || rel.endsWith("bun.lock")) continue;
    const text = fs.readFileSync(fullPath, "utf8");

    if (/WHOIS\s+Domain|Proxy\s+Protection\s+LLC/i.test(text)) {
      violations.push(`WHOIS dump text detected in tracked file: ${rel}`);
    }

    for (const match of text.matchAll(EMAIL_RE)) {
      const email = match[0].toLowerCase();
      const domain = email.split("@")[1] ?? "";
      if (!ALLOWED_EMAIL_DOMAINS.has(domain)) {
        violations.push(
          `Personal/external email address "${email}" in tracked file: ${rel}`,
        );
      }
    }
  }

  return violations;
}

if (import.meta.main) {
  const issues = scanRepositoryForLeaks();
  if (issues.length > 0) {
    console.error("Leak guard FAILED:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log("Leak guard passed (0 forbidden files, 0 leaked PII/emails).");
}
