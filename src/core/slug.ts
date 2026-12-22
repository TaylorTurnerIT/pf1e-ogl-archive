import crypto from "node:crypto";

const SAFE_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]*$/;

export function normalizeQuotes(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, "-");
}

export function slugify(input: string): string {
  const cleaned = normalizeQuotes(String(input ?? ""))
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "untitled";
}

export function assertSafeSegment(value: string, label: string): string {
  const trimmed = String(value ?? "").trim();
  if (!SAFE_SEGMENT_RE.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid path segment for ${label}: "${value}"`);
  }
  return trimmed;
}

export function sha256Hex(data: string | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function normalizeTitleKey(value: string): string {
  return normalizeQuotes(String(value ?? ""))
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}
