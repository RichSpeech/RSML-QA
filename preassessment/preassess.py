#!/usr/bin/env python3
"""Preliminary quality assessment of the videos in a CSV, before they are reviewed by hand in the app.

One video at a time: download the *original* audio track (never a dub), verify it, delete it, go on.
  * Silero VAD                         -> how much of the video is speech
  * Whisper small language ID          -> is it English, and where something else is heard
  * main-voice fingerprint             -> videos that seem to share the same main speaker

The models follow RSML Bench (find_*_cc_videos.py, segment_audio.py), but run on the whole audio
instead of six clips. Speakers are not counted: the voice grouping merged different people on panels
and interviews, so it is used only to pick out the main voice. Nothing here judges the accent,
whether the speakers are Indian, or whether the speech is spontaneous. Those are for the reviewer.

    .venv/bin/python -I preassess.py --csv ../indian_english_cc_videos_pool.csv
    .venv/bin/python -I preassess.py --csv ... --report-only      # rebuild the outputs from the cache

Finished videos are cached in results/cache/, so a rerun continues where it stopped.
Needs ffmpeg and node on PATH.
"""
from __future__ import annotations

import argparse
import csv
import json
import multiprocessing
import re
import shutil
import subprocess
import sys
import time
from collections import Counter
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
from datetime import date
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODELS = HERE / "models"
RESULTS = HERE / "results"
CACHE = RESULTS / "cache"
TMP = HERE / "tmp"
SR = 16000
ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")

MAX_SECONDS = 2 * 60 * 60
MAX_DRIFT_S = 5.0                          # decoded length vs YouTube's: more means a cut-off download
CLUSTER_THRESHOLD = 0.8                    # as segment_audio.py, for whole files
MIN_SPEAKER_S, MIN_SPEAKER_SHARE = 10.0, 0.01  # smaller clusters are folded into a real speaker
SAME_VOICE_SIM = 0.40                      # population-centred cosine; calibrated on Telugu audio

PRE_COLUMNS = [
    "pre_verdict", "pre_flags", "pre_p_english", "pre_english_windows", "pre_other_languages", "pre_non_english_at",
    "pre_speech_pct", "pre_duration_s", "pre_audio_track", "pre_same_voice_as", "pre_status",
]


def log(*a):
    print(*a, flush=True)


def clock(s: float) -> str:
    s = int(s)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}"


# --------------------------------------------------------------------------- download

class Throttled(Exception):
    """YouTube answered 429 / 'confirm you're not a bot'."""


class _Quiet:
    def debug(self, m): pass
    def warning(self, m): pass
    def error(self, m): pass


def pick_original_audio(formats: list[dict]) -> tuple[dict, bool]:
    """The smallest adequate stream of the creator's own audio track -> (format, track_is_certain).

    With auto-dubbing a video has many audio languages, and a "worstaudio" selector picks a dub.
    YouTube marks the creator's track "original" and gives it language_preference > 0."""
    audio = [f for f in formats
             if f.get("vcodec") in (None, "none") and f.get("acodec") not in (None, "none") and f.get("url")]
    if not audio:  # some old uploads only have combined audio+video streams
        audio = [f for f in formats if f.get("acodec") not in (None, "none") and f.get("url")]
    original = [f for f in audio if "original" in (f.get("format_note") or "")
                or (f.get("language_preference") or 0) > 0]
    certain = bool(original) or len({f.get("language") for f in audio}) <= 1
    pool = original or audio
    pool = [f for f in pool if "drc" not in f.get("format_id", "")] or pool
    rate = lambda f: f.get("abr") or f.get("tbr") or 128
    return min(pool, key=lambda f: (rate(f) < 40, rate(f) if rate(f) >= 40 else -rate(f))), certain


def download(video_id: str) -> tuple[Path, dict]:
    import yt_dlp
    folder = TMP / video_id
    shutil.rmtree(folder, ignore_errors=True)
    folder.mkdir(parents=True)
    chosen: dict = {}

    def selector(ctx):
        f, certain = pick_original_audio(ctx["formats"])
        chosen.update(language=f.get("language"), note=f.get("format_note"), abr=f.get("abr"), certain=certain)
        yield f

    opts = {"quiet": True, "no_warnings": True, "noprogress": True, "logger": _Quiet(), "retries": 5,
            "sleep_interval_requests": 1, "format": selector, "outtmpl": str(folder / "audio.%(ext)s"),
            "noplaylist": True}
    if not shutil.which("deno"):
        opts["js_runtimes"] = {"node": {}}
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
    except yt_dlp.utils.DownloadError as e:
        if "not a bot" in str(e) or "429" in str(e):
            raise Throttled(str(e)) from None
        raise
    files = [p for p in folder.iterdir() if p.is_file() and not p.name.endswith(".part")]
    if len(files) != 1:
        raise RuntimeError("the audio did not download")
    facts = {"license": info.get("license"), "availability": info.get("availability"),
             "playable_in_embed": info.get("playable_in_embed"), "youtube_duration_s": info.get("duration"),
             "track_language": chosen.get("language"), "track_note": chosen.get("note"),
             "track_certain": chosen.get("certain", False), "bytes": files[0].stat().st_size}
    return files[0], facts


# --------------------------------------------------------------------------- models (one set per worker)

_W: dict = {}


EMB_MODEL = "wespeaker_en_voxceleb_resnet34.onnx"


def make_diarizer(threshold: float, threads: int):
    """Higher threshold groups more freely, so it counts fewer voices."""
    import sherpa_onnx as so
    seg = str(MODELS / "pyannote_segmentation_3_0.int8.onnx")
    return so.OfflineSpeakerDiarization(so.OfflineSpeakerDiarizationConfig(
        segmentation=so.OfflineSpeakerSegmentationModelConfig(
            pyannote=so.OfflineSpeakerSegmentationPyannoteModelConfig(model=seg), num_threads=threads),
        embedding=so.SpeakerEmbeddingExtractorConfig(model=str(MODELS / EMB_MODEL), num_threads=threads),
        clustering=so.FastClusteringConfig(num_clusters=-1, threshold=threshold),
        min_duration_on=0.3, min_duration_off=0.5))


def init_voice_models(threads: int):
    import sherpa_onnx as so
    _W["vad"] = so.VadModelConfig(
        silero_vad=so.SileroVadModelConfig(
            model=str(MODELS / "silero_vad.onnx"), threshold=0.5, min_silence_duration=0.5,
            min_speech_duration=0.25, max_speech_duration=20.0, window_size=512),
        sample_rate=SR, num_threads=1)
    _W["emb"] = so.SpeakerEmbeddingExtractor(
        so.SpeakerEmbeddingExtractorConfig(model=str(MODELS / EMB_MODEL), num_threads=threads))


def init_worker(threads: int):
    import torch
    import whisper
    torch.set_num_threads(threads)
    init_voice_models(threads)
    _W["sd"] = make_diarizer(CLUSTER_THRESHOLD, threads)
    _W["whisper"] = whisper.load_model("small", device="cpu")


def run_vad(x) -> list[tuple[float, float]]:
    import sherpa_onnx as so
    vad = so.VoiceActivityDetector(_W["vad"], buffer_size_in_seconds=60)
    segs: list[tuple[float, float]] = []

    def drain():
        while not vad.empty():
            s = vad.front
            segs.append((s.start / SR, (s.start + len(s.samples)) / SR))
            vad.pop()

    step = 512 * 8
    for i in range(0, len(x), step):
        vad.accept_waveform(x[i:i + step])
        drain()
    vad.flush()
    drain()
    return segs


# fold_minor and label_segments are adapted from RSML Bench segment_audio.py.

def fold_minor(turns, min_s=MIN_SPEAKER_S, min_share=MIN_SPEAKER_SHARE):
    """Relabel turns of clusters with too little speech as the nearest big speaker in time."""
    import numpy as np
    total: dict[int, float] = {}
    for s, e, k in turns:
        total[k] = total.get(k, 0.0) + (e - s)
    if not total:
        return turns
    floor = max(min_s, min_share * sum(total.values()))
    major = {k for k, v in total.items() if v >= floor} or {max(total, key=total.get)}
    if len(major) == len(total):
        return turns
    big = np.array([(s, e, k) for s, e, k in turns if k in major])
    out = []
    for s, e, k in turns:
        if k not in major:
            gap = np.maximum(0.0, np.maximum(big[:, 0] - e, s - big[:, 1]))
            k = int(big[gap.argmin(), 2])
        out.append((s, e, k))
    return out


def label_segments(vad, turns, min_piece=0.6, frame=0.02):
    """Cut each speech segment where the speaker changes; each piece gets its speaker."""
    import numpy as np
    if not turns:
        return [(s, e, 0) for s, e in vad]
    ts, te, tk = (np.array(c) for c in zip(*turns))
    out = []
    for S, E in vad:
        n = max(1, int(round((E - S) / frame)))
        lab = np.full(n, -1)
        for i in sorted(np.nonzero((ts < E) & (te > S))[0], key=lambda i: te[i] - ts[i]):
            lab[max(0, int((ts[i] - S) / frame)):min(n, int(np.ceil((te[i] - S) / frame)))] = tk[i]
        known = np.nonzero(lab >= 0)[0]
        if len(known) == 0:
            lab[:] = tk[np.maximum(0.0, np.maximum(ts - E, S - te)).argmin()]
        else:
            pos = np.arange(n)
            j = np.searchsorted(known, pos)
            left, right = known[np.clip(j - 1, 0, len(known) - 1)], known[np.clip(j, 0, len(known) - 1)]
            lab = lab[np.where(pos - left <= right - pos, left, right)]
        cut = np.nonzero(np.diff(lab))[0] + 1
        runs = [(int(a), int(b), int(lab[a])) for a, b in zip(np.r_[0, cut], np.r_[cut, n])]
        for a, b, k in runs:
            if (b - a) * frame >= min_piece or len(runs) == 1:
                out.append((S + a * frame, E if b >= n else S + b * frame, k))
            elif out:  # too short to be a turn of its own: give it to the previous speaker
                out.append((S + a * frame, S + b * frame, out[-1][2]))
    return out


def longest_run(segs, speaker: int, max_gap=3.0) -> float:
    """Start time of the speaker's longest uninterrupted stretch: where a reviewer should listen."""
    best, start, end, best_start = -1.0, None, None, 0.0
    for s, e, k in segs:
        if k != speaker:
            start = None
            continue
        if start is None or s - end > max_gap:
            start = s
        end = e
        if end - start > best:
            best, best_start = end - start, start
    return best_start


def speech_slice(x, spans, offset: float, length: float):
    """`length` s of speech only, starting `offset` s into the speech -> (samples, time in the video)."""
    import numpy as np
    parts, have, at, passed = [], 0.0, None, 0.0
    for s, e in spans:
        if passed + (e - s) > offset:
            a = s + max(0.0, offset - passed)
            b = min(e, a + (length - have))
            at = a if at is None else at
            parts.append(x[int(a * SR):int(b * SR)])
            have += b - a
            if have >= length - 0.01:
                break
        passed += e - s
    return (np.concatenate(parts) if parts else x[:0]), at or 0.0


def language_windows(x, vad) -> list[dict]:
    """Whisper language ID on 30 s speech windows spread over the video: one per 5 minutes, 6 to 24."""
    import whisper
    model = _W["whisper"]
    speech = sum(e - s for s, e in vad)
    n = 1 if speech <= 60 else min(24, max(6, round(speech / 300)))
    out = []
    for k in range(n):
        offset = max(0.0, min(speech - 30, speech * (k + 0.5) / n - 15))
        clip, at = speech_slice(x, vad, offset, 30)
        if len(clip) < 5 * SR:
            continue
        mel = whisper.log_mel_spectrogram(whisper.pad_or_trim(clip), n_mels=model.dims.n_mels)
        _, probs = model.detect_language(mel)
        top = max(probs, key=probs.get)
        out.append({"at": round(at, 1), "top": top, "p_en": round(float(probs.get("en", 0.0)), 3)})
    return out


def voice_print(x, segs) -> list | None:
    """Embedding of the main speaker, from up to 60 s of their speech taken across the video."""
    import numpy as np
    mine = [(s, e) for s, e, k in segs if k == 1 and e - s >= 2]
    if not mine:
        return None
    step = max(1, len(mine) // 20)
    voice = np.concatenate([x[int(s * SR):int(min(e, s + 6) * SR)] for s, e in mine[::step]])[:60 * SR]
    stream = _W["emb"].create_stream()
    stream.accept_waveform(sample_rate=SR, waveform=voice)
    stream.input_finished()
    v = np.array(_W["emb"].compute(stream))
    return (v / np.linalg.norm(v)).round(5).tolist()


def decode(path: str):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-f", "f32le", "-ac", "1",
                          "-ar", str(SR), "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.float32)


def speaker_fields(x, vad, diarizer) -> dict:
    """Who talks when: everything the assessment records about voices."""
    turns = [(r.start, r.end, r.speaker) for r in diarizer.process(x).sort_by_start_time()]
    segs = fold_minor(label_segments(vad, fold_minor(turns))) if vad else []
    seconds: dict[int, float] = {}
    for s, e, k in segs:
        seconds[k] = seconds.get(k, 0.0) + (e - s)
    rank = {k: i for i, k in enumerate(sorted(seconds, key=seconds.get, reverse=True), 1)}  # 1 talks most
    segs = [(s, e, rank[k]) for s, e, k in segs]
    speech = sum(seconds.values())
    return {
        "speech_s": round(speech, 1),
        "speakers": [{"id": rank[k], "share": round(100 * seconds[k] / speech, 1),
                      "at": round(longest_run(segs, rank[k]), 1)} for k in sorted(rank, key=rank.get)],
        "speakers_raw": len({k for _, _, k in turns}),
        "voice": voice_print(x, segs),
        "turns": [[round(s, 2), round(e, 2), k] for s, e, k in segs],
    }


def analyse(path: str) -> dict:
    started = time.time()
    x = decode(path)
    vad = run_vad(x)
    voices = speaker_fields(x, vad, _W["sd"])
    return {
        "duration_s": round(len(x) / SR, 1),
        **voices,
        "windows": language_windows(x, vad) if vad else [],
        "seconds_taken": round(time.time() - started, 1),
    }


# --------------------------------------------------------------------------- run

def save(video_id: str, record: dict):
    CACHE.mkdir(parents=True, exist_ok=True)
    tmp = CACHE / f"{video_id}.json.tmp"
    tmp.write_text(json.dumps({"id": video_id, **record}), encoding="utf-8")
    tmp.replace(CACHE / f"{video_id}.json")


def load_cache() -> dict[str, dict]:
    out = {}
    for p in CACHE.glob("*.json"):
        r = json.loads(p.read_text(encoding="utf-8"))
        out[r["id"]] = r
    return out


def run(rows: list[dict], workers: int, threads: int, pause: float):
    done = {k for k, r in load_cache().items() if r.get("status") == "ok"}
    todo = [r for r in rows if r["id"] not in done]
    log(f"{len(rows)} videos, {len(rows) - len(todo)} already assessed, {len(todo)} to do")
    if not todo:
        return
    started, finished, throttled, total_bytes = time.time(), 0, 0, 0
    running: dict = {}
    context = multiprocessing.get_context("spawn")

    def collect(block_until: int):
        nonlocal finished
        while len(running) > block_until:
            ready, _ = wait(running, return_when=FIRST_COMPLETED)
            for future in ready:
                video_id, facts = running.pop(future)
                finished += 1
                result, error = None, None
                try:
                    result = future.result()
                except Exception as e:
                    error = str(e)[:300]
                shutil.rmtree(TMP / video_id, ignore_errors=True)  # delete the audio before anything else
                tag = f"[{finished}/{len(todo)}] {video_id}"
                expected = facts.get("youtube_duration_s")
                if error:
                    save(video_id, {"status": "analysis_failed", "error": error, **facts})
                    log(f"{tag}  ANALYSIS FAILED: {error[:200]}  | audio deleted")
                elif expected and abs(result["duration_s"] - expected) > MAX_DRIFT_S:
                    why = f"audio is {result['duration_s']:.0f} s, YouTube says {expected} s"
                    save(video_id, {"status": "incomplete_audio", "error": why, **facts})
                    log(f"{tag}  INCOMPLETE: {why}  | audio deleted")
                else:
                    save(video_id, {"status": "ok", **facts, **result})
                    heard = sum(w["top"] == "en" for w in result["windows"])
                    log(f"{tag}  {clock(result['duration_s'])}  {len(result['speakers'])} speaker(s)  "
                        f"English {heard}/{len(result['windows'])}  {result['seconds_taken']:.0f}s  "
                        f"audio deleted  | elapsed {clock(time.time() - started)}")

    with ProcessPoolExecutor(workers, mp_context=context, initializer=init_worker, initargs=(threads,)) as pool:
        for row in todo:
            collect(workers - 1)  # download only when a worker is free: with 1, one file on disk at a time
            video_id = row["id"]
            try:
                path, facts = download(video_id)
                throttled = 0
            except Throttled:
                throttled += 1
                log(f"  {video_id}: YouTube is rate-limiting ({throttled}/3)")
                if throttled >= 3:
                    log("!! Stopping downloads. Finished videos are cached: run again later.")
                    break
                time.sleep(60)
                continue
            except Exception as e:
                finished += 1
                save(video_id, {"status": "download_failed", "error": str(e)[:300]})
                log(f"[{finished}/{len(todo)}] {video_id}  DOWNLOAD FAILED: {str(e)[:200]}")
                shutil.rmtree(TMP / video_id, ignore_errors=True)
                continue
            total_bytes += facts["bytes"]
            running[pool.submit(analyse, str(path))] = (video_id, facts)
            time.sleep(pause)
        collect(0)
    shutil.rmtree(TMP, ignore_errors=True)
    log(f"downloaded {total_bytes / 1e9:.2f} GB this run; elapsed {clock(time.time() - started)}")


# --------------------------------------------------------------------------- outputs

def same_voices(cache: dict[str, dict]) -> dict[str, list[str]]:
    """Videos whose main speakers sound alike: cosine of voice prints centred on the batch mean."""
    import numpy as np
    ids = [k for k, r in cache.items() if r.get("voice")]
    if len(ids) < 8:
        return {}
    E = np.array([cache[k]["voice"] for k in ids])
    E = E - E.mean(0)
    E /= np.linalg.norm(E, axis=1, keepdims=True)
    S = E @ E.T
    return {a: [ids[j] for j in np.argsort(-S[i]) if j != i and S[i, j] >= SAME_VOICE_SIM]
            for i, a in enumerate(ids)}


def judge(row: dict, r: dict | None) -> tuple[str, list[str]]:
    """-> (verdict, reasons). A hint for the reviewer, never a decision."""
    if not r or r.get("status") != "ok":
        why = (r or {}).get("error", "not run")
        gone = re.search(r"private|removed|unavailable|terminated|members.only", why, re.IGNORECASE)
        return ("likely reject" if gone else "not assessed"), [why[:160]]
    reject, check = [], []
    windows, speech_pct = r["windows"], 100 * r["speech_s"] / max(r["duration_s"], 1)
    other = Counter(w["top"] for w in windows if w["top"] != "en")
    p_en = sum(w["p_en"] for w in windows) / len(windows) if windows else 0.0
    heard = ", ".join(f"{k} {n}" for k, n in other.most_common())

    if r["duration_s"] > MAX_SECONDS:
        reject.append("longer than 2 h")
    if r.get("license") and not r["license"].startswith("Creative Commons"):
        reject.append("licence is no longer CC BY")
    if windows and (sum(w["top"] == "en" for w in windows) < len(windows) / 2 or p_en < 0.6):
        reject.append(f"mostly not English (heard {heard or 'weak English'})")
    if speech_pct < 20:
        reject.append(f"little speech ({speech_pct:.0f}%)")

    if not reject:
        if other:
            check.append(f"another language in {sum(other.values())} of {len(windows)} windows ({heard})")
        elif p_en < 0.9:
            check.append(f"weak English confidence ({p_en:.2f})")
    if 20 <= speech_pct < 50:
        check.append(f"speech only {speech_pct:.0f}% of the time")
    if not r.get("track_certain", True):
        check.append("could not tell which audio track is the original")
    if r.get("playable_in_embed") is False:
        check.append("embedding blocked")
    csv_s = row.get("duration_s", "")
    if csv_s.replace(".", "", 1).isdigit() and abs(float(csv_s) - r["duration_s"]) > 15:
        check.append("length differs from the CSV")
    verdict = "likely reject" if reject else "check" if check else "no problems found"
    return verdict, reject + check


def pre_values(row: dict, r: dict | None, alike: list[str]) -> dict:
    verdict, reasons = judge(row, r)
    out = dict.fromkeys(PRE_COLUMNS, "")
    out.update(pre_verdict=verdict, pre_flags="; ".join(reasons), pre_status=(r or {}).get("status", "not run"))
    if not r or r.get("status") != "ok":
        return out
    windows = r["windows"]
    other = Counter(w["top"] for w in windows if w["top"] != "en")
    out.update(
        pre_p_english=round(sum(w["p_en"] for w in windows) / len(windows), 3) if windows else "",
        # "of", not "/": Excel would turn 6/7 into a date
        pre_english_windows=f"{sum(w['top'] == 'en' for w in windows)} of {len(windows)}",
        pre_other_languages="|".join(f"{k}:{n}" for k, n in other.most_common()),
        pre_non_english_at="|".join(f"{w['top']}@{clock(w['at'])}" for w in windows if w["top"] != "en"),
        pre_speech_pct=round(100 * r["speech_s"] / max(r["duration_s"], 1), 1),
        pre_duration_s=r["duration_s"],
        pre_audio_track=f"{r.get('track_language') or 'undeclared'}",
        pre_same_voice_as="|".join(alike[:10]),
    )
    return out


def write_outputs(columns: list[str], rows: list[dict], csv_name: str):
    cache = load_cache()
    alike = same_voices(cache)
    base = [c for c in columns if c not in PRE_COLUMNS]
    assessed = [(row, pre_values(row, cache.get(row["id"]), alike.get(row["id"], []))) for row in rows]
    RESULTS.mkdir(exist_ok=True)
    out_csv = RESULTS / (re.sub(r"\.csv$", "", csv_name) + "_preassessed.csv")
    with out_csv.open("w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, base + PRE_COLUMNS, extrasaction="ignore")
        w.writeheader()
        w.writerows({**row, **pre} for row, pre in assessed)
    (RESULTS / "REPORT.md").write_text(report(assessed, csv_name, out_csv.name), encoding="utf-8")
    log(f"wrote {out_csv} and {RESULTS / 'REPORT.md'}")


def report(assessed, csv_name: str, out_name: str) -> str:
    cell = lambda s: str(s).replace("|", "\\|").replace("\n", " ")
    hours = lambda items: sum(float(p["pre_duration_s"] or r.get("duration_s") or 0) for r, p in items) / 3600
    groups = {v: [(r, p) for r, p in assessed if p["pre_verdict"] == v]
              for v in ("no problems found", "check", "likely reject", "not assessed")}
    ok = [(r, p) for r, p in assessed if p["pre_status"] == "ok"]

    lines = [f"# Preliminary quality assessment", "",
             f"Input: `{csv_name}`. Run: {date.today().isoformat()}. Output: `{out_name}`.", "",
             "These are automatic hints to order the manual review. **None of them is a decision.** "
             "Speaker count, accent, whether speakers are Indian, and spontaneity were not assessed.", "",
             "## Summary", "", "| Verdict | Videos | Hours |", "|---|---:|---:|"]
    lines += [f"| {v} | {len(items)} | {hours(items):.1f} |" for v, items in groups.items() if items]
    lines += [f"| **total** | **{len(assessed)}** | **{hours(assessed):.1f}** |"]
    mixed = sum(1 for _, p in ok if p["pre_other_languages"])
    lines += ["", f"A language other than English was heard in at least one window of {mixed} videos."]

    for verdict in ("likely reject", "not assessed", "check"):
        if not groups[verdict]:
            continue
        lines += ["", f"## {verdict.capitalize()} ({len(groups[verdict])})", "",
                  "| CSV row | Video | Channel | Why |", "|---:|---|---|---|"]
        for row, p in groups[verdict]:
            n = [r["id"] for r, _ in assessed].index(row["id"]) + 2
            lines.append(f"| {n} | [{cell(row.get('title') or row['id'])[:70]}](https://www.youtube.com/watch?v={row['id']}) "
                         f"| {cell(row.get('channel', ''))[:30]} | {cell(p['pre_flags'])} |")

    # Same main voice: connected groups.
    seen, clusters = set(), []
    links = {r["id"]: p["pre_same_voice_as"].split("|") for r, p in ok if p["pre_same_voice_as"]}
    for start in links:
        if start in seen:
            continue
        stack, group = [start], []
        while stack:
            k = stack.pop()
            if k in seen:
                continue
            seen.add(k)
            group.append(k)
            stack += [j for j in links.get(k, []) if j] + [a for a, bs in links.items() if k in bs]
        clusters.append(group)
    title = {r["id"]: r for r, _ in assessed}
    if clusters:
        lines += ["", "## Possibly the same main speaker", "",
                  f"Voice similarity at or above {SAME_VOICE_SIM}. The threshold was calibrated on Telugu "
                  "audio, so confirm by ear.", "", "| Videos | Channels |", "|---|---|"]
        for group in sorted(clusters, key=len, reverse=True):
            lines.append(f"| {len(group)}: {', '.join(group)} "
                         f"| {cell(', '.join(sorted({title[k].get('channel', '') for k in group})))} |")

    by_channel = Counter()
    for row, p in assessed:
        by_channel[row.get("channel", "")] += float(p["pre_duration_s"] or row.get("duration_s") or 0) / 3600
    lines += ["", "## Largest channels", "", "| Channel | Hours |", "|---|---:|"]
    lines += [f"| {cell(c)} | {h:.1f} |" for c, h in by_channel.most_common(10)]

    lines += ["", "## Method", "",
              "- Whole audio of each video, original track only (never a dub), deleted after analysis.",
              "- Speech: Silero VAD. Main voice: pyannote segmentation 3.0 + WeSpeaker ResNet34.",
              "- Language: Whisper small on 30 s speech windows, one per 5 minutes (6 to 24).",
              "- `likely reject`: over 2 h, licence changed, under half the windows English or mean P(English) "
              "under 0.6, or speech under 20%.",
              "- `check`: another language heard, speech under 50%, or a player or track problem.",
              "", "## Limits", "",
              "- No speaker counts: the automatic count merged different people. Count speakers by hand.",
              "- Same-speaker suggestions can be wrong, especially for videos with several speakers.",
              "- Language ID names one language per window. Hindi words inside English sentences usually "
              "go unnoticed, so this does not measure code-mixing.",
              "- Nothing checks accent, Indian speakers, spontaneity, music, noise or overlap."]
    return "\n".join(lines) + "\n"


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--csv", required=True, type=Path)
    ap.add_argument("--only", action="append", help="assess just this video id (repeatable)")
    ap.add_argument("--report-only", action="store_true")
    ap.add_argument("--workers", type=int, default=1,
                    help="videos at once. 1 = download, verify, delete, then the next; more needs much more memory")
    ap.add_argument("--threads", type=int, default=4, help="model threads per worker")
    ap.add_argument("--pause", type=float, default=2.0, help="seconds between downloads")
    args = ap.parse_args()

    with args.csv.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f)
        columns, rows = list(reader.fieldnames or []), list(reader)
    bad = [r.get("id") for r in rows if not ID_RE.match(r.get("id") or "")]
    if bad:
        sys.exit(f"rows without a valid YouTube id: {bad[:5]}")
    if not args.report_only:
        run([r for r in rows if not args.only or r["id"] in args.only], args.workers, args.threads, args.pause)
    write_outputs(columns, rows, args.csv.name)


if __name__ == "__main__":
    main()
