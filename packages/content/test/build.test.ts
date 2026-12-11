import { afterEach, describe, expect, it } from "vitest";
import { GAME, type GameJson } from "@gt/content";
import {
  GENERATED_DIR,
  crossRefProblems,
  loadContent,
  renderOutputs,
  schemaProblems,
  staleFiles,
  writeOutputs,
} from "../scripts/build-content.mjs";
import { GameValidationError } from "./support/reference.mjs";
import { joinPath, listDir, packagePath, readText, removeDir, runNode, tempDir, writeText } from "./support/node.mjs";

const copy = (): GameJson => structuredClone(GAME) as GameJson;

const dirs: string[] = [];
const scratch = () => {
  const dir = tempDir();
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) removeDir(dir);
});

describe("schema validation", () => {
  it("accepts the vendored content", () => {
    expect(schemaProblems(GAME)).toEqual([]);
  });

  it("reports each problem with its JSON path", () => {
    const game = copy() as unknown as Record<string, unknown> & GameJson;
    (game.lenses[0]!.cards[0] as unknown as Record<string, unknown>).title = 7;
    (game.lenses[1] as unknown as Record<string, unknown>).surprise = true;
    delete (game.companion as unknown as Record<string, unknown>).labels;
    const problems = schemaProblems(game);
    expect(problems).toContain("$.lenses[0].cards[0].title: must be string");
    expect(problems).toContain("$.lenses[1]: must NOT have additional properties (surprise)");
    expect(problems).toContain("$.companion: must have required property 'labels'");
    // Sorted by path, as the vendored loader sorts them.
    expect([...problems].sort()).toEqual(problems);
  });

  it("rejects something that is not a game at all", () => {
    expect(schemaProblems(null).length).toBeGreaterThan(0);
    expect(schemaProblems([]).length).toBeGreaterThan(0);
  });
});

describe("cross-reference checks", () => {
  it("pass on the vendored content", () => {
    expect(crossRefProblems(GAME)).toEqual([]);
  });

  it("catch duplicate codes and missing card numbers", () => {
    const game = copy();
    game.lenses[1]!.code = game.lenses[0]!.code;
    game.lenses[2]!.cards.pop();
    const problems = crossRefProblems(game);
    expect(problems).toContain(`$.lenses[1].code: duplicate lens code ${game.lenses[0]!.code}`);
    expect(problems).toContain("$.lenses[2].cards: numbers must be exactly 1..10 (got 1,2,3,4,5,6,7,8,9)");
  });

  it("catch unknown lenses, actions, anchors, and entry types", () => {
    const game = copy();
    game.sessionDecks[0]!.lenses.push("nonsense");
    game.sessionDecks[0]!.anchors.push("Q4");
    game.sessionDecks[0]!.actionCounts.dance = 1;
    game.actions[0]!.logsAs = "poem";
    const problems = crossRefProblems(game);
    expect(problems).toContain("$.sessionDecks[0].lenses: unknown lens nonsense");
    expect(problems).toContain("$.sessionDecks[0].anchors: unknown card code Q4");
    expect(problems).toContain("$.sessionDecks[0].actionCounts: unknown action dance");
    expect(problems).toContain("$.actions[0].logsAs: unknown entry type poem");
  });

  it("catch a time call after the round and print-run arithmetic", () => {
    const game = copy();
    game.sessionDecks[1]!.callTimeAtMinute = game.sessionDecks[1]!.roundMinutes;
    game.game.printRun.pokerCards.total += 1;
    const problems = crossRefProblems(game);
    expect(problems).toContain("$.sessionDecks[1].callTimeAtMinute: must be before roundMinutes");
    expect(problems).toContain("$.game.printRun.pokerCards.total: does not equal numbered + actions + lensKey");
  });
});

describe("loadContent", () => {
  it("loads the vendored content", () => {
    expect(loadContent()).toEqual(GAME);
  });

  it("throws one error listing every problem", () => {
    const dir = scratch();
    const file = joinPath(dir, "cards.json");
    const game = copy();
    game.lenses[0]!.cards[0]!.n = 99;
    (game.lenses[0]!.cards[1] as unknown as Record<string, unknown>).prompt = null;
    writeText(file, JSON.stringify(game));
    expect(() => loadContent(file)).toThrow(GameValidationError);
    try {
      loadContent(file);
    } catch (e) {
      expect((e as InstanceType<typeof GameValidationError>).problems).toEqual([
        "$.lenses[0].cards[0].n: must be <= 10",
        "$.lenses[0].cards[1].prompt: must be string",
      ]);
    }
  });

  it("runs the cross-reference checks once the shape is right", () => {
    const dir = scratch();
    const file = joinPath(dir, "cards.json");
    const game = copy();
    // P4 has the shape of a card code, so only the cross-reference checks can see it is not in this deck.
    expect(game.sessionDecks[0]!.lenses).not.toContain("people");
    game.sessionDecks[0]!.anchors.push("P4");
    writeText(file, JSON.stringify(game));
    expect(() => loadContent(file)).toThrow(/anchors: P4 is not in this session's lenses/);
  });

  it("reports a file that is not JSON", () => {
    const dir = scratch();
    const file = joinPath(dir, "cards.json");
    writeText(file, "{ not json");
    expect(() => loadContent(file)).toThrow(/not valid JSON/);
  });
});

describe("generated files", () => {
  it("are what a fresh build writes (npm run content:check)", () => {
    expect(staleFiles(renderOutputs())).toEqual([]);
  });

  it("are deterministic", () => {
    const a = renderOutputs();
    const b = renderOutputs(loadContent());
    expect([...a.keys()]).toEqual([...b.keys()]);
    for (const [name, text] of a) expect(b.get(name), name).toBe(text);
  });

  it("are the files the contract names, and nothing else", () => {
    expect([...renderOutputs().keys()].sort()).toEqual([
      "assets.json",
      "card.css",
      "cards.d.ts",
      "cards.js",
      "cards.json",
      "css.d.ts",
      "css.js",
      "fonts.css",
      "measure-overflow.d.ts",
      "measure-overflow.js",
    ]);
    expect(listDir(GENERATED_DIR)).toEqual([...renderOutputs().keys()].sort());
  });

  it("hold the card and glyph maps in cards.json", () => {
    const data = JSON.parse(readText(packagePath("generated", "cards.json"))) as Record<string, unknown>;
    expect(Object.keys(data)).toEqual(["cards", "glyphs"]);
  });
});

describe("stale file detection", () => {
  it("finds missing, edited, and unexpected files", () => {
    const files = renderOutputs();
    const dir = scratch();
    writeOutputs(files, dir);
    expect(staleFiles(files, dir)).toEqual([]);

    writeText(joinPath(dir, "card.css"), `${files.get("card.css")} `);
    writeText(joinPath(dir, "leftover.js"), "");
    removeDir(joinPath(dir, "fonts.css"));
    expect(staleFiles(files, dir)).toEqual([
      { file: "card.css", problem: "out of date" },
      { file: "fonts.css", problem: "missing" },
      { file: "leftover.js", problem: "not produced by the build" },
    ]);

    writeOutputs(files, dir);
    expect(staleFiles(files, dir)).toEqual([]);
    expect(listDir(dir)).toEqual([...files.keys()].sort());
  });
});

describe("command line", () => {
  it("passes --check on a fresh build", () => {
    const r = runNode("scripts/build-content.mjs", ["--check"]);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/up to date/);
  });

  it("rejects unknown options", () => {
    const r = runNode("scripts/build-content.mjs", ["--chekc"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unknown option --chekc/);
  });
});
