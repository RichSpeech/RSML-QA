# RSML-QA: YT QA Tool

Review YouTube videos for Indian English spontaneous speech, then download the reviewed CSV.
A single page (HTML, CSS, JavaScript, Bootstrap). Videos and reviews are stored in the browser
(IndexedDB); there is no backend.

**Use it:** https://richspeech.github.io/RSML-QA/

GitHub Pages publishes the `main` branch, so a push to it updates the site.

## Run it on your computer

From this folder:

```bash
python3 -m http.server 8000 --bind 127.0.0.1
```

Open http://localhost:8000. Opening `index.html` as a file does not work, because the YouTube player
refuses to play there. Bootstrap and the player load from the internet.

## Review

1. Enter your name, then **Upload CSV**. It needs a `url` or `id` column; every other column is kept.
2. Watch each video, jumping to 25 / 50 / 75% to check other parts, and fill in the checklist.
3. **Accept**, **Reject** or mark **Unsure**.
4. **Export CSV** for all rows: your original columns unchanged, then the review columns.

Keys: `A` accept, `R` reject, `S` unsure, `U` clear decision, `1`–`9` speaker count, `←` `→`
previous and next, `J` `L` back and forward 10 s, `Space` play or pause.

## Accept rules

A video can be accepted only if it is at most 2 hours and every check below is filled in and passes.

| Export column | Passes |
|---|---|
| `review_language` | English |
| `review_voice` | human |
| `review_speaker_count` | any number |
| `review_indian_speakers` | all |
| `review_indian_accent` | yes |
| `review_speech_style` | spontaneous, mostly spontaneous |
| `review_category` | any |
| `review_code_mixing` | none, occasional |
| `review_audio_quality` | clean, usable |
| `review_overlap` | none, some |
| `review_music` | none, some |

The export also has `review_within_2h`, `review_notes`, `review_decision` (blank if pending),
`review_reason`, `reviewer` and `review_ts`. Licence is shown while reviewing but not enforced.

To change a check, its values or the category list, edit `FIELDS` and `CATEGORIES` in `core.js`.

## Your data

- It lives in one browser, at one address. The live site, `localhost:8000` and `127.0.0.1:8000` count
  as different places. Clearing site data or **Clear data** deletes it, so export often.
- Uploading an exported CSV restores its reviews. Use that to restore a backup or move machines.
- Uploading again merges by video id. If a video has two reviews, the newer one is kept. This is not
  a way to compare two reviewers: only one review per video survives.
- Use one tab at a time.

## Test

```bash
node --test tests/*.test.js
```
