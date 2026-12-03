// Run with: node --test tests/*.test.js
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const Core = require("../core.js");

const NOW = "2026-11-30T10:00:00.000Z";
const GOOD = {
  review_language: "English", review_voice: "human", review_speaker_count: "2",
  review_indian_speakers: "all", review_indian_accent: "yes", review_speech_style: "mostly spontaneous",
  review_category: "podcast", review_code_mixing: "occasional", review_audio_quality: "usable",
  review_overlap: "some", review_music: "none",
};
const empty = { columns: [], videos: [] };
const load = (text) => Core.merge(empty, Core.readDataset(text));

test("CSV keeps quotes, commas, newlines and leading hyphens", () => {
  const rows = [["id", "title"], ["-1r2ZmjzUac", 'A "quoted", value\nsecond line'], ["abcdefghijk", " padded "]];
  assert.deepStrictEqual(Core.parseCSV(Core.toCSV(rows)), rows);
  assert.deepStrictEqual(Core.parseCSV("a,b\n1,\n"), [["a", "b"], ["1", ""]]);
  assert.throws(() => Core.parseCSV('a\n"open'), /never closed/);
});

test("video ids come from the url or the id column", () => {
  for (const url of ["https://www.youtube.com/watch?v=9DUIOytQU9c&t=5", "https://youtu.be/9DUIOytQU9c",
    "https://youtube.com/shorts/9DUIOytQU9c", "https://www.youtube.com/live/9DUIOytQU9c"])
    assert.strictEqual(Core.videoId({ url }), "9DUIOytQU9c", url);
  assert.strictEqual(Core.videoId({ id: "-1r2ZmjzUac" }), "-1r2ZmjzUac");
  assert.strictEqual(Core.videoId({ url: "https://example.com/watch?v=9DUIOytQU9c" }), null);
  assert.strictEqual(Core.videoId({ id: "17" }), null);
});

test("import reports bad rows and duplicates, and needs url or id", () => {
  const d = Core.readDataset("id,title\n9DUIOytQU9c,a\n9DUIOytQU9c,b\nnope,c\n\nabcdefghijk,d,extra\n");
  assert.strictEqual(d.videos.length, 1);
  assert.strictEqual(d.duplicates, 1);
  assert.deepStrictEqual(d.skipped.map((s) => s.record), [4, 6]);
  assert.throws(() => Core.readDataset("title\nx\n"), /url/);
  assert.throws(() => Core.readDataset("id,id\n"), /both named/);
});

test("two hours is allowed, one second more is not", () => {
  assert.strictEqual(Core.evaluate(GOOD, 7200).canAccept, true);
  assert.deepStrictEqual(Core.evaluate(GOOD, 7201).failures, ["longer than 2 h"]);
  assert.deepStrictEqual(Core.evaluate(GOOD, null).missing, ["Duration"]);
  assert.strictEqual(Core.durationSeconds({ duration_hms: "1:59:29" }), 7169);
  assert.strictEqual(Core.durationSeconds({ duration_s: "" }, 90), 90);
});

test("every required check blocks accept when missing or failing", () => {
  for (const f of Core.FIELDS.filter((x) => !x.optional)) {
    assert.strictEqual(Core.evaluate({ ...GOOD, [f.column]: "" }, 60).canAccept, false, f.column);
    for (const bad of (f.pass ? f.options.filter((o) => !f.pass.includes(o)) : []))
      assert.strictEqual(Core.evaluate({ ...GOOD, [f.column]: bad }, 60).canAccept, false, `${f.column}=${bad}`);
  }
  assert.strictEqual(Core.evaluate({ ...GOOD, review_speaker_count: "0" }, 60).canAccept, false);
});

test("decisions: accept needs passing checks, reject records why", () => {
  assert.strictEqual(Core.decide({}, "accept", 60, "r", NOW), null);
  const rejected = Core.decide({ ...GOOD, review_speech_style: "performed" }, "reject", 60, "r", NOW);
  assert.strictEqual(rejected.review_reason, "Speech style: performed");
  assert.strictEqual(Core.decide(GOOD, "reject", 60, "r", NOW).review_reason, "other (see notes)");
  const accepted = Core.decide(GOOD, "accept", 60, "r", NOW);
  assert.strictEqual(accepted.review_decision, "accept");
  const changed = Core.setField(accepted, "review_indian_speakers", "some", 60, "r", NOW);
  assert.strictEqual(changed.review_decision, undefined, "a failing edit withdraws the accept");
  assert.strictEqual(Core.decide(accepted, "", 60, "r", NOW).review_decision, undefined);
});

test("export then re-import restores reviews; a newer local review is kept", () => {
  const state = load("id,title,duration_s\n9DUIOytQU9c,a,60\nabcdefghijk,b,60\n");
  state.videos[0].review = Core.decide(GOOD, "accept", 60, "Asha", NOW);
  const csv = Core.exportCSV(state.columns, state.videos);
  const restored = load(csv);
  assert.deepStrictEqual(restored.columns, ["id", "title", "duration_s"]);
  assert.deepStrictEqual(restored.videos[0].review, state.videos[0].review);
  assert.strictEqual(restored.videos[1].review, null);
  assert.strictEqual(Core.exportCSV(restored.columns, restored.videos), csv);

  const newer = { ...state.videos[0].review, review_notes: "later", review_ts: "2026-12-01T00:00:00.000Z" };
  state.videos[0].review = newer;
  const merged = Core.merge(state, Core.readDataset(csv));
  assert.strictEqual(merged.videos.length, 2);
  assert.strictEqual(merged.videos[0].review.review_notes, "later");
  const again = Core.merge(state, Core.readDataset("id,title,duration_s\n9DUIOytQU9c,new title,60\n"));
  assert.strictEqual(again.videos[0].data.title, "new title");
  assert.deepStrictEqual(again.videos[0].review, newer);
});

test("two reviewers who split a list can combine their exports", () => {
  const list = "id,duration_s\n9DUIOytQU9c,60\nabcdefghijk,60\n";
  const [asha, ravi] = [load(list), load(list)];
  asha.videos[0].review = Core.decide(GOOD, "accept", 60, "Asha", NOW);
  ravi.videos[1].review = Core.decide(GOOD, "unsure", 60, "Ravi", NOW);
  const both = [asha, ravi].reduce(
    (state, s) => Core.merge(state, Core.readDataset(Core.exportCSV(s.columns, s.videos))), empty);
  assert.deepStrictEqual(both.videos.map((v) => v.review.reviewer), ["Asha", "Ravi"]);
});

test("an imported accept with an incomplete checklist goes back to pending", () => {
  const state = load("id,duration_s,review_decision\n9DUIOytQU9c,60,accept\n");
  assert.strictEqual(state.summary.reset, 1);
  assert.strictEqual(state.videos[0].review.review_decision, undefined);
});

test("pre-assessment columns become places to listen, and never answer the checklist", () => {
  const data = {
    pre_verdict: "check", pre_flags: "another language",
    pre_non_english_at: "hi@0:00:49|ur@1:02:03", pre_same_voice_as: "",
  };
  const pre = Core.preAssessment(data);
  assert.deepStrictEqual(pre.nonEnglish.map((m) => [m.label, m.seconds]), [["hi", 49], ["ur", 3723]]);
  assert.deepStrictEqual(pre.sameVoiceAs, []);
  assert.strictEqual(Core.preAssessment({ title: "x" }), null);
  const state = load("id,pre_verdict,pre_non_english_at\nabcdefghijk,check,hi@0:00:49\n");
  assert.strictEqual(state.videos[0].review, null);
});

const real = path.join(__dirname, "..", "indian_english_cc_videos_pool.csv");
test("the real CSV exports with every original value unchanged", { skip: !fs.existsSync(real) }, () => {
  const text = fs.readFileSync(real, "utf8");
  const dataset = Core.readDataset(text);
  assert.strictEqual(dataset.videos.length, 148);
  assert.strictEqual(dataset.skipped.length + dataset.duplicates, 0);
  const state = Core.merge(empty, dataset);
  const before = Core.parseCSV(text);
  const after = Core.parseCSV(Core.exportCSV(state.columns, state.videos));
  assert.strictEqual(after.length, before.length);
  after.forEach((row, i) => assert.deepStrictEqual(row.slice(0, before[0].length), before[i], `row ${i + 1}`));
  assert.deepStrictEqual(after[0].slice(before[0].length), Core.REVIEW_COLUMNS);
});
