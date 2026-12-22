import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateExportsDirectory } from "../src/checks/exportGate.ts";
import { scanRepositoryForLeaks } from "../src/checks/leakGuard.ts";
import { evaluateLicense } from "../src/core/license.ts";

describe("License triage classifier", () => {
  test("hard-blocks WotC 3.5e/5e, Eberron, Dark Sun, Square Enix, Pathfinder Infinite, and Paizo CUP", () => {
    const cases = [
      { sourcePath: "data/35e/srd/feats.lst", text: "Feat text" },
      {
        sourceUrl: "https://pf-eberron.wikidot.com/artificer",
        text: "Dragonmarks",
      },
      {
        sourceUrl: "https://athas.miraheze.org/wiki/Defiler",
        text: "Dark Sun rules",
      },
      {
        sourceUrl: "https://finalfantasyd20.com/classes/dragoon",
        text: "Final Fantasy d20",
      },
      {
        text: "Published under the Pathfinder Infinite Community Content Agreement",
      },
      {
        text: "This product uses trademarks under the Paizo Inc. Community Use Policy.",
      },
      { systemScope: "wotc-5e", text: "Clean rules" },
    ];

    for (const c of cases) {
      const res = evaluateLicense(c);
      expect(res.state).toBe("BLOCKED_LICENSE");
      expect(res.exportEligible).toBe(false);
    }
  });

  test("quarantines OGL text until Section 8 OGC declaration and PI clearance pass", () => {
    const notice =
      "Porphyra RPG, © 2016 Purple Duck Games; Author: Mark Gedak.";
    const unreviewed = evaluateLicense({
      text: `OPEN GAME LICENSE Version 1.0a\n15. COPYRIGHT NOTICE\n${notice}`,
      piAuditStatus: "UNREVIEWED",
    });
    expect(unreviewed.state).toBe("QUARANTINE_AUDIT");
    expect(unreviewed.exportEligible).toBe(false);
    expect(unreviewed.section15Hash).toBeTruthy();

    const verified = evaluateLicense({
      text: `OPEN GAME LICENSE Version 1.0a\n15. COPYRIGHT NOTICE\n${notice}`,
      hasVerifiedOgcDeclaration: true,
      piAuditStatus: "CLEARED",
    });
    expect(verified.state).toBe("VERIFIED_OGL");
    expect(verified.exportEligible).toBe(true);
  });

  test("blocks export when Product Identity terms appear even if PI audit claims CLEARED", () => {
    const res = evaluateLicense({
      text: "OPEN GAME LICENSE Version 1.0a\nDedicated to Sarenrae in Absalom on Golarion.",
      explicitSection15: "Test Book © 2020 Test Press",
      hasVerifiedOgcDeclaration: true,
      piAuditStatus: "CLEARED",
    });
    expect(res.state).toBe("QUARANTINE_AUDIT");
    expect(res.piTermsFlagged).toContain("Golarion");
    expect(res.exportEligible).toBe(false);
  });

  test("rejects CC-BY-ND for derivative conversion and isolates forums as PRIVATE_OUTREACH", () => {
    const nd = evaluateLicense({
      text: "Licensed under CC-BY-ND 4.0",
      piAuditStatus: "CLEARED",
    });
    expect(nd.state).toBe("QUARANTINE_AUDIT");
    expect(nd.allowsDerivatives).toBe(false);

    const forum = evaluateLicense({
      text: "Cool homebrew class posted on a forum",
      isForumOrPrivatePlaytest: true,
    });
    expect(forum.state).toBe("PRIVATE_OUTREACH");
    expect(forum.exportEligible).toBe(false);
  });
});

describe("Leak guard & export gate", () => {
  test("detects leaked personal email and forbidden files", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf1e-leak-"));
    try {
      const syntheticEmail = ["person", "gmail.com"].join("@");
      fs.writeFileSync(path.join(tmp, "notes.md"), `Contact ${syntheticEmail}`);
      fs.writeFileSync(path.join(tmp, "dump.sqlite"), "binary");
      const issues = scanRepositoryForLeaks(tmp);
      expect(issues.some((i) => i.includes(syntheticEmail))).toBe(true);
      expect(issues.some((i) => i.includes("dump.sqlite"))).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("rejects unverified or missing-OGL export folders", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf1e-export-"));
    try {
      const workDir = path.join(tmp, "exports", "bad-book");
      fs.mkdirSync(workDir, { recursive: true });
      fs.writeFileSync(
        path.join(workDir, "export-manifest.json"),
        JSON.stringify({
          workId: "bad-book",
          licenseState: "QUARANTINE_AUDIT",
          piAuditStatus: "UNREVIEWED",
        }),
      );
      const issues = validateExportsDirectory(tmp);
      expect(issues.length).toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
