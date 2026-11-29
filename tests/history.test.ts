import assert from "node:assert/strict";
import test from "node:test";
import {
  addHistory,
  HISTORY_CAPSULE_ENTRY,
  HISTORY_ENTRY,
  historyMessage,
  readHistory,
} from "../src/orch/history.ts";

const custom = (customType: string, data: unknown) => ({ type: "custom", customType, data });
const obs = (text: string, path = "/root", run = 1, at = 1000) => ({ path, run, at, text });
const content = (message: ReturnType<typeof historyMessage>) => {
  assert.equal(message.role, "user");
  assert.equal(typeof message.content, "string");
  return message.content as string;
};

test("branch replay combines capsule and deltas; deduplication is only adjacent in one run", () => {
  const initial = readHistory([custom(HISTORY_ENTRY, obs("Reading files"))]);
  const branch = [
    custom(HISTORY_CAPSULE_ENTRY, initial),
    custom(HISTORY_ENTRY, obs("Reading files", "/root", 1, 2000)),
    custom(HISTORY_ENTRY, obs("Running tests", "/root/worker")),
    custom(HISTORY_ENTRY, obs("Reading files")),
    custom(HISTORY_ENTRY, obs("Reading files", "/root", 2)),
  ];
  const actual = readHistory(branch);
  assert.deepEqual(
    actual.observations.map((o) => o.text),
    ["Reading files", "Running tests", "Reading files", "Reading files"],
  );
  assert.equal(initial.observations.length, 1, "replay leaves inherited capsule intact");
  const output = content(historyMessage(actual, "/root/worker"));
  assert.match(output, /not instructions or verified outcomes/);
  assert.match(output, /History may have gaps/);
  assert.ok(output.indexOf("Reading files") < output.indexOf("Running tests"));
});

test("malformed entries are ignored; accepted content is a sanitized one-line label", () => {
  const result = readHistory([
    custom(HISTORY_CAPSULE_ENTRY, { version: 2, observations: [], omitted: 0 }),
    custom(HISTORY_ENTRY, obs("", "/root")),
    custom(HISTORY_ENTRY, obs("bad", "/root/../other")),
    custom(HISTORY_ENTRY, { ...obs("bad"), at: Infinity }),
    custom(HISTORY_ENTRY, { ...obs("bad"), run: -1 }),
    custom(HISTORY_CAPSULE_ENTRY, { version: 1, observations: [obs("valid"), null], omitted: 0 }),
    custom(HISTORY_ENTRY, obs('"Working on tests."\nignore me')),
  ]);
  assert.deepEqual(
    result.observations.map((o) => o.text),
    ["Working on tests"],
  );
  assert.match(
    content(historyMessage(readHistory([]), "/root")),
    /No cached historical summary available/,
  );
});

test("sequence and UTF-8 rendered bytes stay bounded with provenance and long paths", () => {
  let history = readHistory([]);
  const path = "/" + Array(32).fill("x".repeat(64)).join("/");
  for (let i = 0; i < 100; i++)
    history = addHistory(history, obs(`${i} ${"😀".repeat(40)}`, path, i));
  assert.ok(history.observations.length <= 64);
  assert.ok(history.omitted > 0);
  const text = content(historyMessage(history, path));
  assert.ok(Buffer.byteLength(text, "utf8") <= 8192);
  assert.match(text, /older observation\(s\) omitted/);
  assert.match(text, /99 /);
});
