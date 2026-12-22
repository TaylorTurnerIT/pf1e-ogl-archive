# Architecture — `pf1e-ogl-archive`

## Purpose

`pf1e-ogl-archive` preserves **Pathfinder 1st Edition third-party Open Game Content (OGL 1.0a & compatible CC)** with verifiable provenance, immutable content hashes, and strict legal separation between private research and public verified exports.

## Hard Scope & Legal Boundaries

1. **Pathfinder 1e 3PP OGL focus:** Excludes Wizards of the Coast D&D 3.5e / 5e SRDs, WotC setting Product Identity (Eberron, Dark Sun/Athas), Square Enix conversions (Final Fantasy d20), Pathfinder Infinite CCA works, and Paizo Community Use Policy (CUP)-only prose/art.
2. **Physical Public vs. Private Split:**
   - **Tracked public repository (`src/`, `docs/`, `registry/`, `exports/`):** Tooling, source registry, verbatim OGL Section 15 registry, and verified OGL/CC outputs that pass `bun run check:exports`.
   - **Per-wiki Git submodules (`wikis/`):** Standalone `wdotcrawl` git repositories (one per Wikidot wiki) linked via `.gitmodules` so each wiki retains its own chronological author/revision `git log` without merging histories together.
   - **`.gitignore`d `private-staging/` (never committed):**
     - `private-staging/catalog.sqlite` — Master provenance, capture, entry, Section 15, and audit log database.
     - `private-staging/blobs.sqlite` — Content-addressed Zstandard-compressed payload store (`blobs` + `blob_refs` + `blob_fts` FTS5 full-text index), replacing tens of thousands of loose raw HTML/wikitext/PDF files via `bun run archive pack-blobs --prune`.
     - `private-staging/outreach.sqlite` — Isolated database for private forum/Reddit discovery (`threads`, `external_links`, `authors`, personal contact refs). Keeping PII in a separate SQLite file ensures public catalog tooling never touches personal contact data.
     - `private-staging/raw/` — Immutable raw snapshots (`HTML`, `Wikitext`, `XML`, `.lst`, `YAML`, `PDF`).
     - `private-staging/reports/` — Local quarantine & outreach triage reports.
3. **5-State License Triage Gate:**
   - `VERIFIED_OGL` — Explicit Section 8 OGC declaration + `pi_audit_status = 'CLEARED'` + immutable verbatim `section15_hash` in `section15_notices`.
   - `VERIFIED_CC` — Verified `CC-BY` or `CC-BY-SA` code with `allows_derivatives = 1` and `pi_audit_status = 'CLEARED'`.
   - `QUARANTINE_AUDIT` — Default ingestion state until Section 15 and Product Identity checks complete.
   - `PRIVATE_OUTREACH` — Copyrighted/unlicensed forum posts, Reddit threads, untagged Google Docs, or restricted builder scripts (e.g., Hero Lab `.user` files without `OGL.txt`).
   - `BLOCKED_LICENSE` — Prohibited IP or out-of-scope editions (never exported).
4. **Database-Enforced Export View:** Public export queries read strictly from the `export_ready_entries` SQLite `VIEW`, which enforces `export_eligible = 1`, `license_state IN ('VERIFIED_OGL', 'VERIFIED_CC')`, `pi_audit_status = 'CLEARED'`, `takedown_status = 'NONE'`, and non-null `section15_hash` for `VERIFIED_OGL`.

## Four Preservation Tracks

| Track | Module | Strategy |
| --- | --- | --- |
| **A. Wayback Rescue** | `src/tracks/wayback.ts` | CDX `matchType=prefix` + `collapse=urlkey` + `filter=statuscode:200` with exponential backoff, raw `id_` capture download, SHA-256 hashing, and PDF metadata/Section 15 text scanning. |
| **B. Endangered Live Wikis** | `src/tracks/mediawiki.ts`, `src/tracks/wikidot.ts` | Polite MediaWiki API (`revid` skip, modern TLS, Miraheze `robots.txt` awareness) and Wikidot sharded `/sitemap.xml` expansion (`porphyrarpg.wikidot.com` 11k+ pages) with URL deduplication and `system:`/`nav:` filtering. |
| **C. Structured Builder Repos** | `src/tracks/structuredRepos.ts` | Plaintext Foundry YAML (`SoxMax/pf1-psionics`, `Ethaks/pf1spheres`), PCGen `.pcc` + `.lst` (`PCGen/pcgen` 14-publisher PF1e 3PP allowlist), and quarantine-only Hero Lab `.1st`/`.user` XML (`COM_3PPPack*`, script-stripped). |
| **D. Private Discovery & Outreach** | `src/tracks/forumDiscovery.ts` | Wayback-first GitP thread discovery (respects Cloudflare `403`, never bypasses), polite Paizo thread indexing (`Crawl-delay: 10`), offline `r/Pathfinder_RPG` Pushshift/Arctic Shift JSONL dump ingestion, and safe Google Docs `/export` verification (detecting `accounts.google.com` login redirects and MIME mismatches). |
