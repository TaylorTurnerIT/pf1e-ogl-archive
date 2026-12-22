import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { PreservationCatalog } from "../core/catalog.ts";
import { evaluateLicense } from "../core/license.ts";
import { sha256Hex, slugify } from "../core/slug.ts";

/**
 * Verified PF1e 3PP publisher directories in `PCGen/pcgen` (27 `.pcc` files).
 * Strictly excludes `data/3e`, `data/35e`, `data/5e`, `data/pathfinder/paizo/`,
 * `homebrew/`, and non-PF1e game modes.
 */
export const PCGEN_PF1E_3PP_ALLOWLIST: readonly string[] = [
  "data/pathfinder/4_winds_fantasy_gaming/",
  "data/pathfinder/alluria_publishing/",
  "data/pathfinder/ascension_games/",
  "data/pathfinder/dreamscarred_press/",
  "data/pathfinder/everyman_gaming/",
  "data/pathfinder/kobold_press/",
  "data/pathfinder/legendary_games/",
  "data/pathfinder/minotaur_games/",
  "data/pathfinder/pfsrd_publishing/",
  "data/pathfinder/rite_publishing/",
  "data/pathfinder/storm_bunny_studios/",
  "data/pathfinder/super_genius_games/",
  "data/pathfinder/total_party_kill_games/",
  "data/pathfinder/tripod_machine/",
  "data/pathfinder/amora_game/",
  "data/pathfinder/jon_brazer_enterprises/",
  "data/pathfinder/troll_in_the_corner/",
];

export interface ParsedStructuredItem {
  readonly entryId: string;
  readonly entryType: string;
  readonly title: string;
  readonly sourceBook: string | null;
  readonly publisher: string | null;
  readonly section15: string | null;
  readonly bodyText: string;
  readonly sourcePath: string;
  readonly forcePrivateOutreach?: boolean;
}

export interface PcgenPccMetadata {
  readonly campaign: string;
  readonly gameMode: string;
  readonly isOgl: boolean;
  readonly publisher: string | null;
  readonly sourceLong: string | null;
  readonly copyrights: readonly string[];
  readonly lstFiles: readonly {
    readonly kind: string;
    readonly relPath: string;
  }[];
}

export function isAllowedPcgenPath(
  relPath: string,
  allowlist: readonly string[] = PCGEN_PF1E_3PP_ALLOWLIST,
): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (
    /(?:^|\/)(?:3e|35e|4e|5e|paizo|homebrew|darksun_35e|starwars)/i.test(norm)
  ) {
    return false;
  }
  return allowlist.some((prefix) => norm.startsWith(prefix));
}

export function parsePcgenPcc(content: string): PcgenPccMetadata {
  let campaign = "";
  let gameMode = "";
  let isOgl = false;
  let publisher: string | null = null;
  let sourceLong: string | null = null;
  const copyrights: string[] = [];
  const lstFiles: Array<{ kind: string; relPath: string }> = [];

  const LST_DIRECTIVES = new Set([
    "ABILITY",
    "ABILITYCATEGORY",
    "CLASS",
    "COMPANIONMOD",
    "DEITY",
    "DOMAIN",
    "EQUIPMENT",
    "EQUIPMOD",
    "FEAT",
    "KIT",
    "LANGUAGE",
    "RACE",
    "SKILL",
    "SPELL",
    "TEMPLATE",
    "WEAPONPROF",
  ]);

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim().toUpperCase();
    const val = line.slice(colon + 1).trim();

    if (key === "CAMPAIGN") campaign = val;
    else if (key === "GAMEMODE") gameMode = val;
    else if (key === "ISOGL") isOgl = val.toUpperCase() === "YES";
    else if (key === "PUBNAMELONG") publisher = val;
    else if (key === "SOURCELONG") sourceLong = val;
    else if (key === "COPYRIGHT") copyrights.push(val);
    else if (LST_DIRECTIVES.has(key)) {
      const cleanRel = val.split("|")[0]?.trim();
      if (cleanRel?.endsWith(".lst")) {
        lstFiles.push({ kind: key.toLowerCase(), relPath: cleanRel });
      }
    }
  }

  return {
    campaign,
    gameMode,
    isOgl,
    publisher,
    sourceLong,
    copyrights,
    lstFiles,
  };
}

export function parsePcgenLst(
  content: string,
  meta: {
    sourceId: string;
    kind: string;
    sourceBook: string | null;
    publisher: string | null;
    section15: string | null;
    sourcePath: string;
  },
): ParsedStructuredItem[] {
  const items: ParsedStructuredItem[] = [];
  let fileSourceLong = meta.sourceBook;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^SOURCELONG:/i.test(line)) {
      const m = line.match(/SOURCELONG:([^\t]+)/i);
      if (m?.[1]) fileSourceLong = m[1].trim();
      continue;
    }

    const cols = line.split("\t").filter((c) => c.trim().length > 0);
    const rawName = cols[0]?.trim();
    if (!rawName || rawName.endsWith(".MOD") || rawName.endsWith(".FORGET")) {
      continue;
    }

    const tags = new Map<string, string[]>();
    for (const col of cols.slice(1)) {
      const idx = col.indexOf(":");
      if (idx === -1) continue;
      const k = col.slice(0, idx).trim().toUpperCase();
      const v = col.slice(idx + 1).trim();
      const prev = tags.get(k) ?? [];
      prev.push(v);
      tags.set(k, prev);
    }

    const desc = tags.get("DESC")?.join("\n") ?? "";
    const types = tags.get("TYPE")?.join(", ") ?? "";
    const sourcePage = tags.get("SOURCEPAGE")?.join(", ") ?? "";
    const bodyText = [
      types ? `Types: ${types}` : "",
      sourcePage ? `Source Page: ${sourcePage}` : "",
      desc,
    ]
      .filter(Boolean)
      .join("\n");

    const slug = slugify(rawName);
    items.push({
      entryId: `${meta.sourceId}:${meta.kind}:${slug}`,
      entryType: meta.kind,
      title: rawName,
      sourceBook: fileSourceLong,
      publisher: meta.publisher,
      section15: meta.section15,
      bodyText: bodyText || rawName,
      sourcePath: meta.sourcePath,
    });
  }

  return items;
}

export function parseFoundryYamlItem(
  yamlText: string,
  meta: {
    sourceId: string;
    filePath: string;
    fallbackSection15: string | null;
  },
): ParsedStructuredItem | null {
  const base = path.basename(meta.filePath);
  if (base === "_Folder.yaml" || base === "_Folder.yml") return null;

  const doc = parseYaml(yamlText) as Record<string, unknown> | null;
  if (!doc || typeof doc !== "object") return null;
  if (doc.type === "Folder" || typeof doc.name !== "string") return null;

  const sys =
    doc.system && typeof doc.system === "object"
      ? (doc.system as Record<string, unknown>)
      : {};
  const descObj =
    sys.description && typeof sys.description === "object"
      ? (sys.description as Record<string, unknown>)
      : {};
  const description =
    typeof descObj.value === "string"
      ? descObj.value
      : typeof doc.content === "string"
        ? doc.content
        : "";

  const sources = Array.isArray(sys.sources)
    ? (sys.sources as Array<Record<string, unknown>>)
    : [];
  const primarySource = sources[0];
  const sourceBook =
    typeof primarySource?.title === "string" ? primarySource.title : null;
  const publisher =
    typeof primarySource?.publisher === "string"
      ? primarySource.publisher
      : null;
  const entryType =
    typeof doc.type === "string" ? slugify(doc.type) : "foundry-item";
  const slug = slugify(doc.name);

  return {
    entryId: `${meta.sourceId}:${entryType}:${slug}`,
    entryType,
    title: doc.name.trim(),
    sourceBook,
    publisher,
    section15: meta.fallbackSection15,
    bodyText: description.trim() || doc.name.trim(),
    sourcePath: meta.filePath,
  };
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\{br\}/gi, "\n")
    .replace(/\{\/?[biu]\}/gi, "");
}

export function parseHeroLabSourceFile(xmlText: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of xmlText.matchAll(
    /<source\b[^>]*\bid="([^"]+)"[^>]*\bname="([^"]+)"[^>]*\/?>/gi,
  )) {
    const id = match[1]?.trim();
    const name = match[2]?.trim();
    if (id && name) map.set(id, decodeXmlEntities(name));
  }
  return map;
}

/**
 * Parses Hero Lab `COM_3PPPack*.user` XML strictly for private quarantine review.
 * Strips `<eval>` and `<exprreq>` scripts, skips `Helper.Helper` things, and
 * marks every extracted entry `forcePrivateOutreach: true` because HL community
 * packs lack `OGL.txt` and carry restrictive `.1st` header notices.
 */
export function parseHeroLabUserXml(
  xmlText: string,
  meta: {
    sourceId: string;
    filePath: string;
    sourceMap: ReadonlyMap<string, string>;
  },
): ParsedStructuredItem[] {
  const cleanedXml = xmlText
    .replace(/<eval\b[\s\S]*?<\/eval>/gi, "")
    .replace(/<exprreq\b[\s\S]*?<\/exprreq>/gi, "");

  const items: ParsedStructuredItem[] = [];
  for (const match of cleanedXml.matchAll(
    /<thing\b([^>]*)>([\s\S]*?)<\/thing>/gi,
  )) {
    const attrs = match[1] ?? "";
    const inner = match[2] ?? "";
    if (/group="Helper"\s+tag="Helper"/i.test(inner)) continue;

    const id = attrs.match(/\bid="([^"]+)"/i)?.[1]?.trim();
    const name = attrs.match(/\bname="([^"]+)"/i)?.[1]?.trim();
    const compset = attrs.match(/\bcompset="([^"]+)"/i)?.[1]?.trim() ?? "thing";
    const descAttr = attrs.match(/\bdescription="([^"]*)"/i)?.[1] ?? "";
    const sourceKey = inner.match(/<usesource\b[^>]*\bsource="([^"]+)"/i)?.[1];
    if (!id || !name || !sourceKey) continue;

    const sourceBook = meta.sourceMap.get(sourceKey) ?? sourceKey;
    const decodedName = decodeXmlEntities(name);
    items.push({
      entryId: `${meta.sourceId}:${slugify(compset)}:${slugify(id)}`,
      entryType: slugify(compset),
      title: decodedName,
      sourceBook,
      publisher: null,
      section15: null,
      bodyText: decodeXmlEntities(descAttr).trim() || decodedName,
      sourcePath: meta.filePath,
      forcePrivateOutreach: true,
    });
  }
  return items;
}

function walkFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (entry.isFile()) out.push(full);
  }
}

export function ingestStructuredRepoDirectory(params: {
  sourceId: string;
  format: "foundry-yaml" | "pcgen-lst" | "herolab-xml" | "markdown-repo";
  repoDir: string;
  catalog: PreservationCatalog;
  limit?: number;
}): { readonly ingested: number; readonly skipped: number } {
  const root = path.resolve(params.repoDir);
  const files: string[] = [];
  walkFiles(root, files);
  const maxItems = params.limit ?? Number.POSITIVE_INFINITY;
  const parsedItems: ParsedStructuredItem[] = [];
  let skipped = 0;

  if (params.format === "foundry-yaml") {
    const licenseFile = [
      path.join(root, "LICENSES/LicenseRef-OGL-1.0a.txt"),
      path.join(root, "LICENSE"),
    ].find((p) => fs.existsSync(p));
    const fallbackSection15 = licenseFile
      ? fs.readFileSync(licenseFile, "utf8")
      : null;

    for (const file of files) {
      if (parsedItems.length >= maxItems) break;
      if (!/\.ya?ml$/i.test(file)) continue;
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      if (!rel.startsWith("packs-source/") && !rel.startsWith("src/packs/")) {
        skipped++;
        continue;
      }
      const item = parseFoundryYamlItem(fs.readFileSync(file, "utf8"), {
        sourceId: params.sourceId,
        filePath: rel,
        fallbackSection15,
      });
      if (item) parsedItems.push(item);
      else skipped++;
    }
  } else if (params.format === "pcgen-lst") {
    const pccFiles = files.filter((f) => f.endsWith(".pcc"));
    for (const pccFile of pccFiles) {
      if (parsedItems.length >= maxItems) break;
      const relPcc = path.relative(root, pccFile).replaceAll(path.sep, "/");
      if (!isAllowedPcgenPath(relPcc)) {
        skipped++;
        continue;
      }
      const pcc = parsePcgenPcc(fs.readFileSync(pccFile, "utf8"));
      if (pcc.gameMode.toLowerCase() !== "pathfinder" || !pcc.isOgl) {
        skipped++;
        continue;
      }
      const section15 =
        pcc.copyrights.length > 0 ? pcc.copyrights.join("\n") : null;
      for (const lstRef of pcc.lstFiles) {
        if (parsedItems.length >= maxItems) break;
        const lstFull = path.resolve(path.dirname(pccFile), lstRef.relPath);
        if (!fs.existsSync(lstFull)) continue;
        const relLst = path.relative(root, lstFull).replaceAll(path.sep, "/");
        const lstItems = parsePcgenLst(fs.readFileSync(lstFull, "utf8"), {
          sourceId: params.sourceId,
          kind: lstRef.kind,
          sourceBook: pcc.sourceLong ?? pcc.campaign,
          publisher: pcc.publisher,
          section15,
          sourcePath: relLst,
        });
        for (const item of lstItems) {
          if (parsedItems.length >= maxItems) break;
          parsedItems.push(item);
        }
      }
    }
  } else if (params.format === "herolab-xml") {
    const sourceMap = new Map<string, string>();
    for (const file of files) {
      if (!/^COM_Source_210 - .*\.1st$/i.test(path.basename(file))) continue;
      const raw = new TextDecoder("latin1").decode(fs.readFileSync(file));
      for (const [k, v] of parseHeroLabSourceFile(raw)) sourceMap.set(k, v);
    }
    for (const file of files) {
      if (parsedItems.length >= maxItems) break;
      if (!/^COM_3PPPack.*\.user$/i.test(path.basename(file))) {
        skipped++;
        continue;
      }
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      const hlItems = parseHeroLabUserXml(fs.readFileSync(file, "utf8"), {
        sourceId: params.sourceId,
        filePath: rel,
        sourceMap,
      });
      for (const item of hlItems) {
        if (parsedItems.length >= maxItems) break;
        parsedItems.push(item);
      }
    }
  } else if (params.format === "markdown-repo") {
    const licenseFile = [
      path.join(root, "license"),
      path.join(root, "LICENSE"),
      path.join(root, "OGL.txt"),
    ].find((p) => fs.existsSync(p));
    const fallbackSection15 = licenseFile
      ? fs.readFileSync(licenseFile, "utf8")
      : null;

    for (const file of files) {
      if (parsedItems.length >= maxItems) break;
      if (!file.endsWith(".md")) continue;
      const rel = path.relative(root, file).replaceAll(path.sep, "/");
      const base = path.basename(file).toLowerCase();
      if (
        base === "readme.md" ||
        base === "3.5.md" ||
        base.startsWith("pfs-") ||
        rel.startsWith(".github/")
      ) {
        skipped++;
        continue;
      }
      const body = fs.readFileSync(file, "utf8").trim();
      if (!body) {
        skipped++;
        continue;
      }
      const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
      const title =
        heading || path.basename(file, ".md").replace(/[-_]+/g, " ");
      const topDir = rel.split("/")[0] ?? "markdown";
      const slug = slugify(rel.replace(/\.md$/i, ""));
      parsedItems.push({
        entryId: `${params.sourceId}:${slugify(topDir)}:${slug}`,
        entryType: slugify(topDir),
        title,
        sourceBook: "Pathfinder 1e OGL SRD",
        publisher: null,
        section15: fallbackSection15,
        bodyText: body,
        sourcePath: rel,
      });
    }
  }

  let ingested = 0;
  for (const item of parsedItems) {
    const sha = sha256Hex(item.bodyText);
    const evalRes = evaluateLicense({
      sourcePath: item.sourcePath,
      title: item.title,
      text: item.bodyText,
      explicitSection15: item.section15 ?? undefined,
      piAuditStatus: "UNREVIEWED",
      isForumOrPrivatePlaytest: item.forcePrivateOutreach ?? false,
    });
    const section15Hash = evalRes.section15Detected
      ? params.catalog.upsertSection15Notice(evalRes.section15Detected)
      : null;

    params.catalog.upsertEntry(
      {
        entryId: item.entryId,
        sourceId: params.sourceId,
        entryType: item.entryType,
        title: item.title,
        sourceBook: item.sourceBook,
        publisher: item.publisher,
        licenseState: evalRes.state,
        piAuditStatus: "UNREVIEWED",
        piTermsFlagged: evalRes.piTermsFlagged,
        section15Hash,
        ccLicenseCode: evalRes.ccLicenseCode,
        allowsDerivatives: evalRes.allowsDerivatives,
        allowsCommercial: evalRes.allowsCommercial,
        exportEligible: false,
        contentSha256: sha,
        localPayloadPath: item.sourcePath,
      },
      {
        actor: `track-c-${params.format}`,
        reason: evalRes.reasons.join("; "),
        evidenceSha256: sha,
      },
    );
    ingested++;
  }

  return { ingested, skipped };
}
