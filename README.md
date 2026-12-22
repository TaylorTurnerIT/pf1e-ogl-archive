# `pf1e-ogl-archive`

Long-term preservation tooling, SQLite provenance catalog, and strict OGL 1.0a / Creative Commons triage pipeline for **Pathfinder 1st Edition third-party Open Game Content**.

## Why This Exists

Pathfinder 1e third-party Open Game Content is actively disappearing as independent domains lapse (such as `p6codex.com` in August 2026), older PHP/Drupal sites fail, and legacy Wikidot/Google Docs links rot. This repository provides deterministic, polite, legally audited tools to preserve that material without leaking copyrighted or Product Identity text into public git history.

## Safety & Licensing Model

- **Public repo (`src/`, `docs/`, `registry/`, `exports/`):** Code, source registry, verified Section 15 notice database, and `VERIFIED_OGL` / `VERIFIED_CC` exports only.
- **Per-wiki Git submodules (`wikis/<name>`):** Independent `wdotcrawl` Wikidot revision-history repositories (`wikis/spheresofpower`, `wikis/pfogc`, `wikis/porphyrarpg`) pinned as sub-repos so each wiki preserves its own unmerged commit history under this umbrella (`git clone --recurse-submodules`).
- **Private local staging (`private-staging/`, `.gitignore`d):** Raw captures, PDFs, `catalog.sqlite`, `blobs.sqlite`, `outreach.sqlite`, forum/Reddit discovery dumps, and unverified quarantine files.
- **Hard blocks:** WotC 3.5e/5e/Eberron/Dark Sun, Square Enix (`Final Fantasy d20`), Pathfinder Infinite CCA, and Paizo CUP-only material are blocked at both registry and classifier layers.
- **Quarantine-first:** Every newly captured item enters `QUARANTINE_AUDIT` or `PRIVATE_OUTREACH` until Section 15 attribution and Product Identity clearance pass.

## Quickstart

```bash
bun install
bun run check            # lint, typecheck, leak guard, export gate, unit tests

# Inspect catalog status & quarantine summary
bun run archive status

# Track A: Wayback Machine CDX enumeration & raw capture rescue
bun run archive wayback-cdx --source p6codex-wayback --prefix p6codex.com/ --to 20260805 --limit 50
bun run archive wayback-pull --source p6codex-wayback --limit 10

# Track B: Endangered live wikis
bun run archive wikidot-sitemap --source porphyrarpg-wikidot --limit 25
bun run archive mediawiki-pull --source metzo-miraheze --category "Akashic_Veils" --limit 10

# Track C: Structured VTT / character-builder repo ingestion (from local clone)
bun run archive ingest-repo --format foundry-yaml --source soxmax-pf1-psionics --dir ./private-staging/repos/pf1-psionics
bun run archive ingest-repo --format pcgen-lst --source pcgen-pf1e-3pp --dir ./private-staging/repos/pcgen
bun run archive ingest-repo --format herolab-xml --source shadowchemosh-hl-3pp --dir ./private-staging/repos/HL-Pack-Pathfinder

# Track D: Private discovery & outreach indexing (writes strictly to private-staging/outreach.sqlite)
bun run archive forum-wayback --source gitp-forums-wayback --limit 25
bun run archive reddit-dump --source reddit-pathfinder-rpg --file ./private-staging/raw/reddit/Pathfinder_RPG_submissions.jsonl --limit 500
bun run archive probe-gdoc --url "https://docs.google.com/document/d/<DOC_ID>/edit"

# Pack all loose raw captures into compressed, FTS5-searchable private-staging/blobs.sqlite
bun run archive pack-blobs --prune
bun run archive search-blobs --q "mind blade"

# Generate quarantine & outreach triage reports into private-staging/reports/
bun run archive report
```

See [docs/architecture.md](./docs/architecture.md) and [docs/source-registry.yaml](./docs/source-registry.yaml) for full design details.
