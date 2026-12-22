import { describe, expect, test } from "bun:test";
import {
  isAllowedPcgenPath,
  parseFoundryYamlItem,
  parseHeroLabSourceFile,
  parseHeroLabUserXml,
  parsePcgenLst,
  parsePcgenPcc,
} from "../src/tracks/structuredRepos.ts";

describe("Track C: Structured VTT & builder repo parsers", () => {
  test("PCGen allowlist blocks WotC 35e/5e and Paizo while accepting 3PP PF1e", () => {
    expect(isAllowedPcgenPath("data/35e/wizards_of_the_coast/srd.pcc")).toBe(
      false,
    );
    expect(isAllowedPcgenPath("data/5e/srd/srd.pcc")).toBe(false);
    expect(
      isAllowedPcgenPath("data/pathfinder/paizo/roleplaying_game/core.pcc"),
    ).toBe(false);
    expect(
      isAllowedPcgenPath(
        "data/pathfinder/dreamscarred_press/ultimate_psionics/ultimate_psionics.pcc",
      ),
    ).toBe(true);

    const pcc = parsePcgenPcc(`
      CAMPAIGN:Ultimate Psionics
      GAMEMODE:Pathfinder
      ISOGL:YES
      PUBNAMELONG:Dreamscarred Press
      SOURCELONG:Ultimate Psionics
      COPYRIGHT:Ultimate Psionics, Copyright 2013, Dreamscarred Press.
      FEAT:up_feats.lst
    `);
    expect(pcc.isOgl).toBe(true);
    expect(pcc.lstFiles).toEqual([{ kind: "feat", relPath: "up_feats.lst" }]);

    const feats = parsePcgenLst(
      `# comment\nSOURCELONG:Ultimate Psionics\nPsionic Body\tTYPE:Psionic\tDESC:Gain +2 HP per psionic feat.\tSOURCEPAGE:p.105\nPsionic Body.MOD\tDESC:Ignored`,
      {
        sourceId: "pcgen-pf1e-3pp",
        kind: "feat",
        sourceBook: pcc.sourceLong,
        publisher: pcc.publisher,
        section15: pcc.copyrights.join("\n"),
        sourcePath:
          "data/pathfinder/dreamscarred_press/ultimate_psionics/up_feats.lst",
      },
    );
    expect(feats).toHaveLength(1);
    expect(feats[0]?.title).toBe("Psionic Body");
  });

  test("Foundry YAML skips _Folder.yaml and reads system.sources[]", () => {
    expect(
      parseFoundryYamlItem("name: Folder\ntype: Folder\n", {
        sourceId: "soxmax-pf1-psionics",
        filePath: "packs-source/feats/_Folder.yaml",
        fallbackSection15: null,
      }),
    ).toBeNull();

    const item = parseFoundryYamlItem(
      `name: Psionic Meditation\ntype: feat\nsystem:\n  description:\n    value: "<p>Regain focus as a move action.</p>"\n  sources:\n    - publisher: Dreamscarred Press\n      title: Ultimate Psionics\n`,
      {
        sourceId: "soxmax-pf1-psionics",
        filePath: "packs-source/feats/psionic-meditation.yaml",
        fallbackSection15: "Ultimate Psionics © 2013 Dreamscarred Press",
      },
    );
    expect(item?.title).toBe("Psionic Meditation");
    expect(item?.sourceBook).toBe("Ultimate Psionics");
    expect(item?.publisher).toBe("Dreamscarred Press");
  });

  test("Hero Lab parser strips eval scripts, skips Helpers, and forces PRIVATE_OUTREACH", () => {
    const sources = parseHeroLabSourceFile(
      `<document><source id="srcPathOfW" name="DSP - Path of War"/></document>`,
    );
    const items = parseHeroLabUserXml(
      `<document>
        <thing id="fHelper" name="Internal" compset="Feat"><usesource source="srcPathOfW"/><tag group="Helper" tag="Helper"/></thing>
        <thing id="fDeadly" name="Deadly Agility" compset="Feat" description="Add {b}Dexterity{/b} to damage.{br}Requires Weapon Finesse.">
          <usesource source="srcPathOfW"/>
          <eval phase="PostAttr"><![CDATA[hero.child[aDEX].field[aModBonus].value += 1]]></eval>
        </thing>
      </document>`,
      {
        sourceId: "shadowchemosh-hl-3pp",
        filePath: "COM_3PPPack_PathOfWar - Feats.user",
        sourceMap: sources,
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.sourceBook).toBe("DSP - Path of War");
    expect(items[0]?.bodyText).not.toContain("hero.child");
    expect(items[0]?.forcePrivateOutreach).toBe(true);
  });
});
