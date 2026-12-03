// CSV handling, the review checklist and the accept rules. No DOM, so Node can test it.
(function (root, factory) {
  const core = factory();
  if (typeof module === "object" && module.exports) module.exports = core;
  else root.Core = core;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const MAX_SECONDS = 2 * 60 * 60;

  const CATEGORIES = [
    "vlog", "podcast", "video essay", "news", "interview", "panel discussion", "commentary", "lecture",
    "Q&A / AMA", "debate or group discussion", "tutorial or demo", "live stream", "review or reaction",
    "webinar or doubt-clearing class", "talk or speech", "street interview", "storytelling",
    "press conference or meeting", "sports or gaming commentary", "other",
  ];

  // The form, the accept rules and the export columns all come from this list.
  // `pass` lists the values that allow a video to be accepted.
  const FIELDS = [
    { column: "review_language", label: "Language", type: "choice",
      options: ["English", "not English", "dubbed"], pass: ["English"] },
    { column: "review_voice", label: "Voice", type: "choice",
      options: ["human", "AI or TTS"], pass: ["human"] },
    { column: "review_speaker_count", label: "Speaker count", type: "count" },
    { column: "review_indian_speakers", label: "Speakers are Indian", type: "choice",
      options: ["all", "some", "none", "unsure"], pass: ["all"] },
    { column: "review_indian_accent", label: "Indian English accent", type: "choice",
      options: ["yes", "no", "unsure"], pass: ["yes"] },
    { column: "review_speech_style", label: "Speech style", type: "choice",
      options: ["spontaneous", "mostly spontaneous", "scripted or read", "performed"],
      pass: ["spontaneous", "mostly spontaneous"] },
    { column: "review_category", label: "Category", type: "select", options: CATEGORIES },
    { column: "review_code_mixing", label: "Code-mixing", type: "choice",
      options: ["none", "occasional", "heavy"], pass: ["none", "occasional"] },
    { column: "review_audio_quality", label: "Audio quality", type: "choice",
      options: ["clean", "usable", "poor"], pass: ["clean", "usable"] },
    { column: "review_overlap", label: "Overlapping speech", type: "choice",
      options: ["none", "some", "heavy"], pass: ["none", "some"] },
    { column: "review_music", label: "Background music", type: "choice",
      options: ["none", "some", "mostly"], pass: ["none", "some"] },
    { column: "review_notes", label: "Notes", type: "text", optional: true },
  ];

  const DECISIONS = ["accept", "reject", "unsure"];

  const REVIEW_COLUMNS = [
    "review_within_2h", ...FIELDS.map((f) => f.column),
    "review_decision", "review_reason", "reviewer", "review_ts",
  ];
  // review_within_2h is recomputed from the duration, never read back.
  const STORED_COLUMNS = REVIEW_COLUMNS.filter((c) => c !== "review_within_2h");

  /* ---------- CSV ---------- */

  function parseCSV(text) {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [], cell = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && cell === "") quoted = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); rows.push(row); row = []; cell = "";
      } else cell += c;
    }
    if (quoted) throw new Error("The CSV has a quoted value that is never closed.");
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  function toCSV(rows) {
    const quote = (v) => {
      const s = v == null ? "" : String(v);
      return /[",\r\n]|^\s|\s$/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    // The BOM makes Excel read the file as UTF-8.
    return "﻿" + rows.map((r) => r.map(quote).join(",")).join("\r\n") + "\r\n";
  }

  /* ---------- video fields ---------- */

  function lookup(data, name) {
    const key = Object.keys(data).find((k) => k.trim().toLowerCase() === name);
    return key === undefined ? "" : String(data[key]).trim();
  }

  const ID_RE = /^[A-Za-z0-9_-]{11}$/;

  function idFromUrl(url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    const host = u.hostname.replace(/^(www|m|music)\./, "");
    const parts = u.pathname.split("/").filter(Boolean);
    let id = null;
    if (host === "youtu.be") id = parts[0];
    else if (host === "youtube.com" || host === "youtube-nocookie.com") {
      if (u.pathname === "/watch") id = u.searchParams.get("v");
      else if (["shorts", "embed", "live", "v"].includes(parts[0])) id = parts[1];
    }
    return id && ID_RE.test(id) ? id : null;
  }

  function videoId(data) {
    const fromUrl = idFromUrl(lookup(data, "url"));
    if (fromUrl) return fromUrl;
    const id = lookup(data, "id");
    return ID_RE.test(id) ? id : null;
  }

  function durationSeconds(data, playerSeconds) {
    for (const name of ["duration_s", "duration_hms", "duration"]) {
      const v = lookup(data, name);
      if (/^\d+(\.\d+)?$/.test(v) && Number(v) > 0) return Number(v);
      if (/^(\d+:)?\d{1,2}:\d{2}$/.test(v)) return v.split(":").reduce((a, p) => a * 60 + Number(p), 0);
    }
    return playerSeconds > 0 ? playerSeconds : null;
  }

  // The columns written by preassessment/preassess.py, parsed for display. Hints only.
  function preAssessment(data) {
    const verdict = lookup(data, "pre_verdict");
    if (!verdict) return null;
    const list = (name) => lookup(data, name).split("|").filter(Boolean);
    // "label@h:mm:ss" -> a place in the video worth listening to
    const moments = (name) => list(name).map((item) => {
      const [label, at = "0"] = item.split("@");
      return { label, at, seconds: at.split(":").reduce((a, p) => a * 60 + Number(p), 0) };
    });
    return {
      verdict,
      flags: lookup(data, "pre_flags"),
      nonEnglish: moments("pre_non_english_at"),
      englishWindows: lookup(data, "pre_english_windows"),
      speechPct: lookup(data, "pre_speech_pct"),
      sameVoiceAs: list("pre_same_voice_as"),
    };
  }

  /* ---------- rules ---------- */

  const isCount = (v) => /^[1-9]\d{0,2}$/.test(v);

  function fieldState(field, value) {
    if (!value) return "missing";
    if (field.type === "count") return isCount(value) ? "ok" : "missing";
    if (field.pass && !field.pass.includes(value)) return "fail";
    return "ok";
  }

  function evaluate(review, seconds) {
    const missing = [], failures = [];
    const within2h = seconds == null ? "unknown" : seconds <= MAX_SECONDS ? "yes" : "no";
    if (within2h === "unknown") missing.push("Duration");
    if (within2h === "no") failures.push("longer than 2 h");
    for (const f of FIELDS) {
      if (f.optional) continue;
      const value = (review && review[f.column]) || "";
      const state = fieldState(f, value);
      if (state === "missing") missing.push(f.label);
      if (state === "fail") failures.push(`${f.label}: ${value}`);
    }
    return { within2h, missing, failures, canAccept: !missing.length && !failures.length };
  }

  function reasonFor(decision, review, seconds) {
    if (decision === "accept") return "";
    const text = evaluate(review, seconds).failures.join("; ");
    return text || (decision === "reject" ? "other (see notes)" : "");
  }

  // Empty values are not stored, so a review survives export and re-import unchanged.
  const compact = (review) => Object.fromEntries(Object.entries(review).filter(([, v]) => v !== ""));

  // Keeps one invariant: a video marked accept always passes every check.
  function settle(review, seconds) {
    const r = compact(review);
    if (!DECISIONS.includes(r.review_decision) || (r.review_decision === "accept" && !evaluate(r, seconds).canAccept)) {
      delete r.review_decision;
      delete r.review_reason;
    }
    return r;
  }

  function setField(review, column, value, seconds, reviewer, now) {
    const r = settle({ ...review, [column]: value, reviewer, review_ts: now }, seconds);
    if (r.review_decision) r.review_reason = reasonFor(r.review_decision, r, seconds);
    return compact(r);
  }

  // Returns the updated review, or null when "accept" is not allowed. decision "" clears it.
  function decide(review, decision, seconds, reviewer, now) {
    if (decision === "accept" && !evaluate(review, seconds).canAccept) return null;
    const r = { ...review, reviewer, review_ts: now };
    if (!decision) { delete r.review_decision; delete r.review_reason; return r; }
    r.review_decision = decision;
    r.review_reason = reasonFor(decision, r, seconds);
    return compact(r);
  }

  /* ---------- import / export ---------- */

  function readDataset(text) {
    const rows = parseCSV(text);
    if (!rows.length) throw new Error("The file is empty.");
    const header = rows[0];
    const repeated = header.find((h, i) => header.indexOf(h) !== i);
    if (repeated !== undefined) throw new Error(`Two columns are both named "${repeated}".`);
    if (!header.some((h) => ["id", "url"].includes(h.trim().toLowerCase())))
      throw new Error('The CSV needs a "url" or "id" column.');

    const columns = header.filter((h) => !REVIEW_COLUMNS.includes(h));
    const videos = [], skipped = [], seen = new Set();
    let duplicates = 0;
    rows.slice(1).forEach((cells, i) => {
      if (cells.every((c) => c === "")) return;
      const record = i + 2; // counts the header as row 1
      if (cells.slice(header.length).some((c) => c !== "")) {
        skipped.push({ record, why: "more values than columns" });
        return;
      }
      const data = {}, review = {};
      header.forEach((h, k) => {
        const v = cells[k] ?? "";
        if (STORED_COLUMNS.includes(h)) { if (v !== "") review[h] = v; }
        else if (!REVIEW_COLUMNS.includes(h)) data[h] = v;
      });
      const id = videoId(data);
      if (!id) { skipped.push({ record, why: "no YouTube video id in url or id" }); return; }
      if (seen.has(id)) { duplicates++; return; }
      seen.add(id);
      videos.push({ id, data, review: Object.keys(review).length ? review : null });
    });
    return { columns, videos, skipped, duplicates };
  }

  const stamp = (review) => Date.parse(review?.review_ts) || 0;

  // Adds a dataset to what is already stored. Reviews are never erased; the newer one wins.
  function merge(existing, dataset) {
    const columns = [...new Set([...existing.columns, ...dataset.columns])];
    const byId = new Map(existing.videos.map((v) => [v.id, v]));
    let order = existing.videos.reduce((m, v) => Math.max(m, v.order + 1), 0);
    const summary = { added: 0, updated: 0, restored: 0, reset: 0 };
    for (const incoming of dataset.videos) {
      const old = byId.get(incoming.id);
      const video = old
        ? { ...old, data: { ...old.data, ...incoming.data } }
        : { id: incoming.id, order: order++, data: incoming.data, review: null };
      summary[old ? "updated" : "added"]++;
      let review = video.review;
      if (incoming.review && (!review || stamp(incoming.review) >= stamp(review))) {
        review = incoming.review;
        summary.restored++;
      }
      if (review) {
        const settled = settle(review, durationSeconds(video.data, video.playerSeconds));
        if (review.review_decision && !settled.review_decision) summary.reset++;
        review = settled;
      }
      video.review = review;
      byId.set(video.id, video);
    }
    return { columns, videos: [...byId.values()].sort((a, b) => a.order - b.order), summary };
  }

  function exportCSV(columns, videos) {
    const rows = [[...columns, ...REVIEW_COLUMNS]];
    for (const v of [...videos].sort((a, b) => a.order - b.order)) {
      const { within2h } = evaluate(v.review, durationSeconds(v.data, v.playerSeconds));
      rows.push([
        ...columns.map((c) => v.data[c] ?? ""),
        ...REVIEW_COLUMNS.map((c) => (c === "review_within_2h" ? within2h : v.review?.[c] ?? "")),
      ]);
    }
    return toCSV(rows);
  }

  return {
    MAX_SECONDS, CATEGORIES, FIELDS, REVIEW_COLUMNS,
    parseCSV, toCSV, lookup, idFromUrl, videoId, durationSeconds, preAssessment, fieldState, evaluate,
    setField, decide, readDataset, merge, exportCSV,
  };
});
