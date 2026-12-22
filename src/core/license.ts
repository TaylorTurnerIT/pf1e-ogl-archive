import { sha256Hex } from "./slug.ts";

export const LICENSE_STATES = [
  "VERIFIED_OGL",
  "VERIFIED_CC",
  "QUARANTINE_AUDIT",
  "PRIVATE_OUTREACH",
  "BLOCKED_LICENSE",
] as const;

export type LicenseState = (typeof LICENSE_STATES)[number];

export const PI_AUDIT_STATUSES = [
  "UNREVIEWED",
  "CONTAINS_PI",
  "STRIPPED",
  "CLEARED",
] as const;

export type PiAuditStatus = (typeof PI_AUDIT_STATUSES)[number];

export const TAKEDOWN_STATUSES = ["NONE", "REQUESTED", "REMOVED"] as const;
export type TakedownStatus = (typeof TAKEDOWN_STATUSES)[number];

export interface LicenseEvaluationInput {
  readonly sourceUrl?: string;
  readonly sourcePath?: string;
  readonly systemScope?: string;
  readonly title?: string;
  readonly text: string;
  readonly explicitSection15?: string | undefined;
  readonly hasVerifiedOgcDeclaration?: boolean;
  readonly piAuditStatus?: PiAuditStatus;
  readonly isForumOrPrivatePlaytest?: boolean;
}

export interface LicenseEvaluationResult {
  readonly state: LicenseState;
  readonly reasons: readonly string[];
  readonly piTermsFlagged: readonly string[];
  readonly section15Detected: string | null;
  readonly section15Hash: string | null;
  readonly ccLicenseCode: string | null;
  readonly allowsDerivatives: boolean;
  readonly allowsCommercial: boolean;
  readonly exportEligible: boolean;
}

interface BlockRule {
  readonly code: string;
  readonly label: string;
  readonly pattern: RegExp;
}

/**
 * Hard-blocked IP / edition patterns:
 * - Wizards of the Coast 3.5e / 5e / Eberron / Dark Sun
 * - Square Enix / Final Fantasy conversions
 * - Pathfinder Infinite Community Content Agreement (incompatible with OGL)
 * - Paizo Community Use Policy (revocable, non-OGL)
 */
const HARD_BLOCK_RULES: readonly BlockRule[] = [
  {
    code: "PATHFINDER_INFINITE",
    label: "Pathfinder Infinite Community Content Agreement (not OGL)",
    pattern: /\bpathfinder\s+infinite\b/i,
  },
  {
    code: "WOTC_EBERON_DARKSUN",
    label:
      "Wizards of the Coast closed setting Product Identity (Eberron / Dark Sun / Athas)",
    pattern:
      /\b(?:eberron|dragonmark(?:s)?|warforged|dark\s+sun|athas\.org|athas\.miraheze|pf-eberron)\b/i,
  },
  {
    code: "WOTC_35E_5E_SCOPE",
    label: "Wizards of the Coast D&D 3.5e / 5e out of PF1e scope",
    pattern:
      /(?:^|[\n/])(?:data\/(?:2e|3e|35e|4e|5e|darksun_35e)|pf-35-content)(?:\/|$)|\b(?:d&d\s*5e|5th\s+edition\s+srd|kpogl\.wikidot|dnd-wiki\.org)\b/i,
  },
  {
    code: "SQUARE_ENIX_IP",
    label: "Square Enix / Final Fantasy trademark & copyright IP",
    pattern:
      /\b(?:final\s+fantasy\s*d20|finalfantasyd20|pathfinalfantasy|ff2e\.wikidot|square\s+enix)\b/i,
  },
  {
    code: "PAIZO_CUP_ONLY",
    label: "Paizo Community Use Policy (not transferable to OGL archive)",
    pattern: /\bpaizo\s+(?:inc\.?\s+)?community\s+use\s+policy\b/i,
  },
];

const PI_SCAN_RULES: readonly {
  readonly term: string;
  readonly pattern: RegExp;
}[] = [
  { term: "Golarion", pattern: /\bgolarion\b/i },
  { term: "Absalom", pattern: /\babsalom\b/i },
  { term: "Cheliax", pattern: /\bcheliax\b/i },
  { term: "Sarenrae", pattern: /\bsarenrae\b/i },
  { term: "Abadar", pattern: /\babadar\b/i },
  { term: "Pathfinder Society", pattern: /\bpathfinder\s+society\b/i },
  { term: "Product Identity", pattern: /\bproduct\s+identity\b/i },
  {
    term: "Hero Lab Gaming Group Restriction",
    pattern: /use\s+is\s+allowed\s+for\s+gaming\s+groups\s+only/i,
  },
];

const BLOCKED_SYSTEM_SCOPES = new Set([
  "wotc-3.5e",
  "wotc-5e",
  "3.5e",
  "5e",
  "pf2e",
  "starfinder",
]);

export function extractSection15Block(text: string): string | null {
  const match = text.match(
    /(?:^|\n)(?:#+\s*)?(?:section\s+15\b[^\n]*|15\.\s*copyright\s+notice[^\n]*)\n([\s\S]{20,8000}?)(?:\n(?:#+\s*(?:art|end|appendix)|\[END OF LICENSE\])|$)/i,
  );
  if (!match?.[1]) return null;
  const cleaned = match[1].trim();
  return cleaned.length >= 20 ? cleaned : null;
}

export function detectCreativeCommons(text: string): {
  readonly code: string;
  readonly allowsDerivatives: boolean;
  readonly allowsCommercial: boolean;
} | null {
  const match = text.match(
    /\bCC[\s-]+BY(?:[\s-]+(NC))?(?:[\s-]+(SA|ND))?(?:[\s-]+(\d\.\d))?\b/i,
  );
  if (!match) return null;
  const hasNc = Boolean(match[1]);
  const shareOrNd = match[2]?.toUpperCase() ?? "";
  const version = match[3] ?? "4.0";
  const parts = [
    "CC-BY",
    ...(hasNc ? ["NC"] : []),
    ...(shareOrNd ? [shareOrNd] : []),
    version,
  ];
  return {
    code: parts.join("-"),
    allowsDerivatives: shareOrNd !== "ND",
    allowsCommercial: !hasNc,
  };
}

export function scanProductIdentityTerms(text: string): string[] {
  const found: string[] = [];
  for (const rule of PI_SCAN_RULES) {
    if (rule.pattern.test(text)) {
      found.push(rule.term);
    }
  }
  return found;
}

/**
 * Deterministic 5-state license classifier enforcing:
 * 1. Hard blocks for WotC 3.5e/5e/PI, Square Enix, Pathfinder Infinite, and CUP-only.
 * 2. Strict private-outreach isolation for unlicensed forums/playtests.
 * 3. Quarantine-by-default unless explicit OGC/CC verification + PI clearance exist.
 */
export function evaluateLicense(
  input: LicenseEvaluationInput,
): LicenseEvaluationResult {
  const haystack = [
    input.sourceUrl ?? "",
    input.sourcePath ?? "",
    input.title ?? "",
    input.text,
  ].join("\n");

  const reasons: string[] = [];
  const piTermsFlagged = scanProductIdentityTerms(input.text);

  if (
    input.systemScope &&
    BLOCKED_SYSTEM_SCOPES.has(input.systemScope.toLowerCase())
  ) {
    reasons.push(`Blocked system scope: "${input.systemScope}"`);
  }

  for (const rule of HARD_BLOCK_RULES) {
    if (rule.pattern.test(haystack)) {
      reasons.push(`${rule.code}: ${rule.label}`);
    }
  }

  if (reasons.length > 0) {
    return {
      state: "BLOCKED_LICENSE",
      reasons,
      piTermsFlagged,
      section15Detected: null,
      section15Hash: null,
      ccLicenseCode: null,
      allowsDerivatives: false,
      allowsCommercial: false,
      exportEligible: false,
    };
  }

  const section15 =
    input.explicitSection15?.trim() || extractSection15Block(input.text);
  const section15Hash = section15 ? sha256Hex(section15) : null;
  const hasOglHeader = /\bopen\s+game\s+license\s+version\s+1\.0a\b/i.test(
    input.text,
  );
  const cc = detectCreativeCommons(input.text);
  const piCleared = input.piAuditStatus === "CLEARED";

  if (input.isForumOrPrivatePlaytest) {
    return {
      state: "PRIVATE_OUTREACH",
      reasons: [
        "Forum thread, Reddit post, or playtest document requires explicit OGL/CC verification or author permission",
      ],
      piTermsFlagged,
      section15Detected: section15,
      section15Hash,
      ccLicenseCode: cc?.code ?? null,
      allowsDerivatives: cc?.allowsDerivatives ?? false,
      allowsCommercial: cc?.allowsCommercial ?? false,
      exportEligible: false,
    };
  }

  if (
    section15 &&
    (hasOglHeader || input.hasVerifiedOgcDeclaration) &&
    input.hasVerifiedOgcDeclaration &&
    piCleared &&
    piTermsFlagged.length === 0
  ) {
    return {
      state: "VERIFIED_OGL",
      reasons: [
        "Explicit OGL 1.0a OGC declaration, verbatim Section 15 hash, and cleared Product Identity audit",
      ],
      piTermsFlagged,
      section15Detected: section15,
      section15Hash,
      ccLicenseCode: null,
      allowsDerivatives: true,
      allowsCommercial: true,
      exportEligible: true,
    };
  }

  if (cc?.allowsDerivatives && piCleared && piTermsFlagged.length === 0) {
    return {
      state: "VERIFIED_CC",
      reasons: [
        `Verified derivative-compatible Creative Commons license (${cc.code})`,
      ],
      piTermsFlagged,
      section15Detected: section15,
      section15Hash,
      ccLicenseCode: cc.code,
      allowsDerivatives: cc.allowsDerivatives,
      allowsCommercial: cc.allowsCommercial,
      exportEligible: true,
    };
  }

  const quarantineReasons: string[] = [];
  if (cc && !cc.allowsDerivatives) {
    quarantineReasons.push(
      `Creative Commons ${cc.code} forbids derivatives (ND)`,
    );
  }
  if (!section15 && !cc) {
    quarantineReasons.push(
      "Missing verbatim OGL Section 15 notice or CC license",
    );
  }
  if (section15 && !input.hasVerifiedOgcDeclaration) {
    quarantineReasons.push(
      "Section 8 Open Game Content identification not yet verified",
    );
  }
  if (!piCleared) {
    quarantineReasons.push(
      `Product Identity audit status is ${input.piAuditStatus ?? "UNREVIEWED"} (requires CLEARED)`,
    );
  }
  if (piTermsFlagged.length > 0) {
    quarantineReasons.push(
      `Flagged potential PI terms: ${piTermsFlagged.join(", ")}`,
    );
  }

  return {
    state: "QUARANTINE_AUDIT",
    reasons: quarantineReasons,
    piTermsFlagged,
    section15Detected: section15,
    section15Hash,
    ccLicenseCode: cc?.code ?? null,
    allowsDerivatives: cc?.allowsDerivatives ?? false,
    allowsCommercial: cc?.allowsCommercial ?? false,
    exportEligible: false,
  };
}
