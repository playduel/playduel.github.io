// @vitest-environment node
/**
 * Cross-language test vectors for ranked play.
 *
 * The ranked server (duel-server, Java) regenerates every puzzle from the seed
 * to check answers, so its RNG and generators must match these byte for byte.
 * This test builds the vectors from the TypeScript code and compares them to
 * the committed JSON; duel-server's test suite checks the same JSON. If either
 * side changes behavior, its own CI goes red.
 *
 * Intentional change? Regenerate with
 *   UPDATE_VECTORS=1 npx vitest run src/core/rankedVectors.test.ts
 * then copy ranked-vectors.json into duel-server/src/test/resources/.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { Rng, deriveSeed, hashString, mulberry32 } from "./rng";
import { gameForRound, seedForRound } from "./match";
import { createReactionPuzzle } from "../games/reaction/puzzle";
import { createMathPuzzle } from "../games/math/puzzle";
import { createTargetsPuzzle } from "../games/targets/puzzle";
import { createAnagramsPuzzle, DICT } from "../games/anagrams/puzzle";
import { createMemoryPuzzle } from "../games/memory/puzzle";

const FILE = fileURLToPath(new URL("./ranked-vectors.json", import.meta.url));
const RANKED_GAMES = ["reaction", "math", "targets", "anagrams", "memory"];
const SEEDS = [0, 1, 42, 12345, 2147483647, 4294967295];

function build() {
  return {
    version: 1,
    mulberry32: SEEDS.map((seed) => {
      const r = mulberry32(seed);
      return { seed, floats: Array.from({ length: 8 }, () => r()) };
    }),
    rngInt: SEEDS.map((seed) => {
      const r = new Rng(seed);
      return { seed, min: 1, max: 100, values: Array.from({ length: 10 }, () => r.int(1, 100)) };
    }),
    shuffle: SEEDS.map((seed) => ({ seed, items: RANKED_GAMES, result: new Rng(seed).shuffle(RANKED_GAMES) })),
    hashString: ["", "a", "duel", "round|3|0", "héllo"].map((input) => ({ input, hash: hashString(input) })),
    deriveSeed: [
      { parts: [12345, "round", 1, 0] },
      { parts: [42, "order", 0] },
      { parts: [4294967295, "round", 7, 2] },
    ].map(({ parts }) => ({ parts, seed: deriveSeed(...parts) })),
    gameForRound: [7, 99, 123456].map((matchSeed) => ({
      matchSeed,
      games: RANKED_GAMES,
      rounds: Array.from({ length: 12 }, (_, i) => gameForRound(matchSeed, i + 1, RANKED_GAMES)),
    })),
    seedForRound: [7, 99].flatMap((matchSeed) =>
      [[1, 0], [1, 1], [3, 0]].map(([round, attempt]) => ({
        matchSeed, round, attempt, seed: seedForRound(matchSeed, round!, attempt!),
      })),
    ),
    dictionary: { words: DICT.size, hash: hashString([...DICT].sort().join(" ")) },
    puzzles: {
      reaction: SEEDS.map((seed) => ({ seed, puzzle: createReactionPuzzle(seed) })),
      math: SEEDS.map((seed) => ({ seed, puzzle: createMathPuzzle(seed) })),
      targets: SEEDS.map((seed) => ({ seed, puzzle: createTargetsPuzzle(seed) })),
      anagrams: SEEDS.map((seed) => ({ seed, puzzle: createAnagramsPuzzle(seed) })),
      memory: SEEDS.map((seed) => ({ seed, puzzle: createMemoryPuzzle(seed) })),
    },
  };
}

test("ranked test vectors match the committed JSON", () => {
  const actual = build();
  if (process.env.UPDATE_VECTORS) writeFileSync(FILE, JSON.stringify(actual, null, 1) + "\n");
  expect(actual).toEqual(JSON.parse(readFileSync(FILE, "utf8")));
});
