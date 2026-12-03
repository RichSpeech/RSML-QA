// Screens, player and shortcuts. Rules live in core.js, storage in db.js.
(() => {
  "use strict";

  const $ = (s) => document.querySelector(s);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const FILTERS = [["all", "All"], ["pending", "Pending"], ["accept", "Accepted"], ["reject", "Rejected"], ["unsure", "Unsure"]];
  const state = { videos: [], columns: [], fileName: "", filter: "all", currentId: null };

  const current = () => state.videos.find((v) => v.id === state.currentId);
  const statusOf = (v) => v.review?.review_decision || "pending";
  const secondsOf = (v) => Core.durationSeconds(v.data, v.playerSeconds);
  const info = (v, name) => Core.lookup(v.data, name);
  const reviewerName = () => $("#reviewer").value.trim();
  const watchUrl = (v) => "https://www.youtube.com/watch?v=" + v.id;
  const visible = () => state.videos.filter((v) => state.filter === "all" || statusOf(v) === state.filter);

  const clock = (s) => {
    if (s == null) return "unknown length";
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
  };

  function message(text, kind = "info") {
    const box = el("div", `alert alert-${kind} alert-dismissible py-2`, text);
    const close = el("button", "btn-close py-2");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.onclick = () => box.remove();
    box.append(close);
    $("#messages").replaceChildren(box);
  }

  const saveFailed = (error) =>
    message(`Could not save to this browser (${error?.message || error}). Export the CSV now, before closing the tab.`, "danger");

  /* ---------- checklist form ---------- */

  const controls = new Map(); // column -> { box, set(value) }

  function buildChecklist() {
    for (const field of Core.FIELDS) {
      const box = el("div", "check");
      const inputId = "f_" + field.column;
      const label = el(field.type === "choice" ? "div" : "label", "check-label d-block", field.label);
      if (field.type !== "choice") label.htmlFor = inputId;
      box.append(label);
      let set;

      if (field.type === "choice") {
        const group = el("div", "options");
        group.setAttribute("role", "radiogroup");
        group.setAttribute("aria-label", field.label);
        const radios = field.options.map((option, i) => {
          const radio = el("input", "btn-check");
          Object.assign(radio, { type: "radio", name: field.column, id: `${inputId}_${i}`, value: option, autocomplete: "off" });
          radio.onchange = () => change(field.column, option);
          const button = el("label", "btn btn-sm btn-outline-secondary", option);
          button.htmlFor = radio.id;
          group.append(radio, button);
          return radio;
        });
        set = (value) => radios.forEach((r) => (r.checked = r.value === value));
        box.append(group);
      } else if (field.type === "count") {
        const group = el("div", "input-group input-group-sm");
        group.style.maxWidth = "11rem";
        const input = el("input", "form-control text-center");
        Object.assign(input, { type: "text", inputMode: "numeric", id: inputId, maxLength: 3, autocomplete: "off" });
        input.oninput = () => {
          input.value = input.value.replace(/\D/g, "").replace(/^0+/, "");
          change(field.column, input.value);
        };
        const step = (text, delta, name) => {
          const button = el("button", "btn btn-outline-secondary", text);
          button.type = "button";
          button.setAttribute("aria-label", name);
          button.onclick = () => {
            const next = Math.min(999, Math.max(1, (Number(input.value) || 0) + delta));
            change(field.column, String(next));
          };
          return button;
        };
        group.append(step("−", -1, "One speaker fewer"), input, step("+", 1, "One speaker more"));
        set = (value) => (input.value = value);
        box.append(group);
      } else if (field.type === "select") {
        const select = el("select", "form-select form-select-sm");
        select.id = inputId;
        select.append(new Option("Choose…", ""), ...field.options.map((o) => new Option(o, o)));
        select.onchange = () => change(field.column, select.value);
        set = (value) => {
          // Keep a value from an edited CSV visible even if it is not in the list.
          if (value && ![...select.options].some((o) => o.value === value)) select.append(new Option(value, value));
          select.value = value;
        };
        box.append(select);
      } else {
        const area = el("textarea", "form-control form-control-sm");
        area.id = inputId;
        area.rows = 2;
        area.oninput = () => change(field.column, area.value);
        set = (value) => { if (area.value !== value) area.value = value; };
        box.append(area);
      }

      controls.set(field.column, { box, set });
      $("#checklist").append(box);
    }
  }

  /* ---------- rendering ---------- */

  function render() {
    const total = state.videos.length;
    $("#empty").hidden = total > 0;
    $("#workspace").hidden = total === 0;
    $("#export").disabled = $("#clear").disabled = total === 0;
    renderCounts();
    if (!total) return;
    renderStrip();
    const v = current();
    $("#review").hidden = !v;
    $("#noMatch").hidden = !!v;
    if (!v) return;
    renderInfo(v);
    renderReview(v);
  }

  function renderCounts() {
    const total = state.videos.length;
    const by = { pending: [], accept: [], reject: [], unsure: [] };
    state.videos.forEach((v) => by[statusOf(v)]?.push(v));
    // Verified = accepted videos. Total = every video in the CSV.
    const hoursOf = (list) => list.reduce((sum, v) => sum + (secondsOf(v) || 0), 0) / 3600;
    const verified = hoursOf(by.accept), overall = hoursOf(state.videos);
    const unknown = state.videos.filter((v) => secondsOf(v) == null).length;
    $("#counts").textContent = total
      ? `${total - by.pending.length} of ${total} reviewed · ${by.accept.length} accepted · ` +
        `verified ${verified.toFixed(1)} h of ${overall.toFixed(1)} h total` +
        (unknown ? ` (${unknown} with unknown length)` : "")
      : "";
    for (const [id, key] of [["#barAccept", "accept"], ["#barReject", "reject"], ["#barUnsure", "unsure"]])
      $(id).style.width = total ? (100 * by[key].length) / total + "%" : "0";
    $("#filters").replaceChildren(...FILTERS.map(([key, name]) => {
      const n = key === "all" ? total : by[key].length;
      const button = el("button", "btn btn-outline-secondary" + (state.filter === key ? " active" : ""), `${name} ${n}`);
      button.type = "button";
      button.setAttribute("aria-pressed", String(state.filter === key));
      button.onclick = () => setFilter(key);
      return button;
    }));
  }

  function renderStrip() {
    $("#strip").replaceChildren(...visible().map((v) => {
      const button = el("button", statusOf(v) + (v.id === state.currentId ? " current" : ""));
      button.type = "button";
      button.title = `${v.order + 1}. ${info(v, "title") || v.id}`;
      button.setAttribute("aria-label", `${button.title} (${statusOf(v)})`);
      button.onclick = () => go(v.id);
      return button;
    }));
    const list = visible(), i = list.findIndex((v) => v.id === state.currentId);
    $("#position").textContent = i < 0 ? "" : `${i + 1} of ${list.length} · CSV row ${current().order + 2}`;
  }

  const chip = (text, kind = "secondary") => el("span", `badge text-bg-${kind} fw-normal`, text);
  const link = (text, href) => Object.assign(el("a", null, text), { href, target: "_blank", rel: "noopener" });

  function renderInfo(v) {
    $("#title").textContent = info(v, "title") || v.id;

    const byline = $("#byline");
    const channel = info(v, "channel"), channelUrl = info(v, "channel_url");
    byline.replaceChildren();
    if (channel) byline.append(channelUrl.startsWith("https://www.youtube.com/") ? link(channel, channelUrl) : channel, " · ");
    byline.append(clock(secondsOf(v)), " · ", link("Open on YouTube ↗", watchUrl(v)));

    // Hints from the CSV. None of them fill in the checklist.
    const chips = [];
    if (secondsOf(v) > Core.MAX_SECONDS) chips.push(chip("longer than 2 h", "danger"));
    const language = info(v, "audio_language");
    if ("audio_language" in v.data) {
      if (!language) chips.push(chip("no declared audio language: check it", "warning"));
      else chips.push(chip("declared audio: " + language, /^en\b/i.test(language) ? "secondary" : "warning"));
    }
    const license = info(v, "license");
    if (license) chips.push(/creative commons/i.test(license) ? chip("CC BY") : chip("licence: " + license, "warning"));
    if (info(v, "style")) chips.push(chip("CSV style guess: " + info(v, "style")));
    if (info(v, "confidence")) chips.push(chip("CSV language confidence: " + info(v, "confidence")));
    if (/^true$/i.test(info(v, "multi_audio"))) chips.push(chip("multiple audio tracks: pick the original", "warning"));
    if (/^was_live$/i.test(info(v, "live_status"))) chips.push(chip("was live"));
    if (/^false$/i.test(info(v, "playable_in_embed"))) chips.push(chip("embedding blocked", "warning"));
    $("#chips").replaceChildren(...chips);
    renderPre(v);

    $("#fields").replaceChildren(...state.columns.flatMap((c) => [
      el("dt", "col-sm-4 text-break", c), el("dd", "col-sm-8 text-break mb-1", v.data[c] || "—"),
    ]));
  }

  const PRE_KIND = { "no problems found": "success", check: "warning", "likely reject": "danger" };

  // What the automatic pre-assessment found, with places to listen. It never fills in the checklist.
  function renderPre(v) {
    const box = $("#pre"), pre = Core.preAssessment(v.data);
    box.hidden = !pre;
    if (!pre) return;
    const line = (...children) => {
      const row = el("div", "d-flex flex-wrap align-items-center gap-1 mb-1");
      row.append(...children);
      return row;
    };
    const jump = (text, seconds) => {
      const button = el("button", "btn btn-sm btn-outline-secondary py-0", text);
      button.type = "button";
      button.onclick = () => listenAt(seconds);
      return button;
    };
    const rows = [line(el("strong", null, "Pre-assessment (automatic):"), chip(pre.verdict, PRE_KIND[pre.verdict]))];
    if (pre.flags) rows.push(el("div", "mb-1", pre.flags));
    if (pre.nonEnglish.length)
      rows.push(line(el("span", null, "Other language heard:"),
        ...pre.nonEnglish.map((m) => jump(`${m.label} · ${m.at}`, m.seconds))));
    const facts = [];
    if (pre.englishWindows) facts.push(`English in ${pre.englishWindows} samples`);
    if (pre.speechPct) facts.push(`speech ${Math.round(pre.speechPct)}% of the time`);
    const alike = pre.sameVoiceAs.map((id) => state.videos.find((x) => x.id === id)).filter(Boolean);
    if (alike.length) facts.push(`main voice may match CSV row ${alike.map((x) => x.order + 2).join(", ")}`);
    if (facts.length) rows.push(el("div", "text-body-secondary", facts.join(" · ")));
    box.replaceChildren(...rows);
  }

  const VERDICT = { accept: ["success", "Accepted"], reject: ["danger", "Rejected"], unsure: ["warning", "Unsure"] };

  function renderReview(v) {
    const review = v.review || {};
    for (const field of Core.FIELDS) {
      const control = controls.get(field.column), value = review[field.column] || "";
      control.set(value);
      control.box.classList.toggle("failing", Core.fieldState(field, value) === "fail");
    }

    const result = Core.evaluate(review, secondsOf(v));
    $('[data-decide="accept"]').disabled = !result.canAccept;
    const parts = [];
    if (result.failures.length) parts.push("Fails: " + result.failures.join("; ") + ".");
    if (result.missing.length) parts.push(result.missing.length > 3
      ? `${result.missing.length} checks still to fill.`
      : "Still to fill: " + result.missing.join(", ") + ".");
    if (result.canAccept) parts.push("All checks pass.");

    const decided = VERDICT[review.review_decision];
    const status = $("#status");
    status.className = "alert py-2 small mb-2 alert-" + (decided ? decided[0] : result.failures.length ? "danger" : "secondary");
    status.textContent = decided
      ? `${decided[1]} by ${review.reviewer || "unknown"}` + (review.review_reason ? `: ${review.review_reason}` : "")
      : parts.join(" ");
  }

  /* ---------- actions ---------- */

  function persist(v) {
    DB.putVideo(v).catch(saveFailed);
  }

  function change(column, value) {
    const v = current();
    if (!v) return;
    const before = statusOf(v);
    v.review = Core.setField(v.review, column, value, secondsOf(v), reviewerName(), new Date().toISOString());
    persist(v);
    if (before === "accept" && statusOf(v) === "pending")
      message("That change fails a check, so this video is no longer accepted.", "warning");
    // The current video stays on screen even if it no longer matches the filter.
    renderCounts();
    renderStrip();
    renderReview(v);
  }

  function decide(decision) {
    const v = current();
    if (!v) return;
    if (!reviewerName()) {
      message("Enter your name first. It is recorded with each decision.", "warning");
      $("#reviewer").focus();
      return;
    }
    const review = Core.decide(v.review || {}, decision, secondsOf(v), reviewerName(), new Date().toISOString());
    if (!review) {
      message("This video cannot be accepted yet. See the note above the buttons.", "warning");
      return;
    }
    const following = nextAfter(v);
    v.review = review;
    persist(v);
    $("#messages").replaceChildren();
    if (!decision) return render();
    if (!state.videos.some((x) => statusOf(x) === "pending"))
      message("Every video has a decision. Export the CSV.", "success");
    if (following) go(following.id);
    else {
      if (!visible().includes(v)) state.currentId = null;
      render();
      showVideo(); // stops playback if nothing is left on screen
    }
  }

  // The next video in the filtered list; when showing all, the next pending one first.
  function nextAfter(v) {
    const list = state.videos, start = list.indexOf(v);
    const rotated = [...list.slice(start + 1), ...list.slice(0, start)];
    const matches = rotated.filter((x) => state.filter === "all" || statusOf(x) === state.filter);
    return (state.filter === "all" && matches.find((x) => statusOf(x) === "pending")) || matches[0] || null;
  }

  function step(delta) {
    const list = state.videos, start = list.findIndex((v) => v.id === state.currentId);
    for (let i = start + delta; i >= 0 && i < list.length; i += delta)
      if (state.filter === "all" || statusOf(list[i]) === state.filter) return go(list[i].id);
  }

  function go(id) {
    // A control left focused would take the next arrow key as an answer for the new video.
    if ($("#checklist").contains(document.activeElement)) document.activeElement.blur();
    state.currentId = id;
    DB.setMeta("currentId", id).catch(() => {});
    render();
    showVideo();
    window.scrollTo({ top: 0 });
  }

  function setFilter(key) {
    state.filter = key;
    const list = visible();
    if (!list.some((v) => v.id === state.currentId)) state.currentId = list[0]?.id || null;
    render();
    showVideo();
  }

  /* ---------- import, export, clear ---------- */

  async function importFile(file) {
    let result, dataset;
    try {
      dataset = Core.readDataset(await file.text());
      result = Core.merge({ columns: state.columns, videos: state.videos }, dataset);
      if (!dataset.videos.length) throw new Error("No usable video rows were found.");
      await DB.saveImport(result.videos, result.columns, file.name);
    } catch (error) {
      message(`Could not load ${file.name}: ${error.message}`, "danger");
      return;
    }
    navigator.storage?.persist?.(); // asks the browser not to evict the data
    state.videos = result.videos;
    state.columns = result.columns;
    state.fileName = file.name;
    state.filter = "all";
    if (!current()) state.currentId = (state.videos.find((v) => statusOf(v) === "pending") || state.videos[0]).id;

    const s = result.summary;
    const notes = [`Loaded ${file.name}: ${s.added} new, ${s.updated} updated`];
    if (s.restored) notes.push(`${s.restored} reviews restored`);
    if (s.reset) notes.push(`${s.reset} decisions set back to pending because the checklist did not support them`);
    if (dataset.duplicates) notes.push(`${dataset.duplicates} duplicate rows ignored`);
    if (dataset.skipped.length)
      notes.push(`${dataset.skipped.length} rows left out (${dataset.skipped.slice(0, 5)
        .map((r) => `row ${r.record}: ${r.why}`).join("; ")}${dataset.skipped.length > 5 ? "; …" : ""})`);
    message(notes.join(". ") + ".", dataset.skipped.length || dataset.duplicates || s.reset ? "warning" : "success");
    render();
    showVideo();
  }

  function exportFile() {
    const csv = Core.exportCSV(state.columns, state.videos);
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const base = state.fileName.replace(/\.csv$/i, "").replace(/_reviewed_\d{4}-\d{2}-\d{2}.*$/, "") || "videos";
    const a = el("a");
    a.href = url;
    a.download = `${base}_reviewed_${new Date().toLocaleDateString("en-CA")}.csv`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function clearAll() {
    try { await DB.clearVideos(); } catch (error) { return saveFailed(error); }
    Object.assign(state, { videos: [], columns: [], fileName: "", filter: "all", currentId: null });
    showVideo(); // stops the player and forgets which video it held
    $("#messages").replaceChildren();
    render();
  }

  /* ---------- player ---------- */

  let player = null, apiReady = false, playerReady = false, shownId = null;

  window.onYouTubeIframeAPIReady = () => { apiReady = true; showVideo(); };

  const startAt = (v) => Math.floor((secondsOf(v) || 0) * 0.25); // skips the intro

  function blocked(v, text) {
    const box = $("#playerMessage");
    box.replaceChildren(el("div", null, text), Object.assign(link("Open on YouTube ↗", watchUrl(v)), { className: "btn btn-light" }));
    box.classList.remove("d-none");
  }

  function showVideo() {
    const v = current();
    if (!v) { shownId = null; player?.stopVideo?.(); return; }
    if (/^false$/i.test(info(v, "playable_in_embed"))) {
      shownId = null;
      player?.stopVideo?.();
      return blocked(v, "The owner has turned off embedding for this video.");
    }
    $("#playerMessage").classList.add("d-none");
    if (!apiReady || shownId === v.id) return;

    if (!player) {
      shownId = v.id;
      player = new YT.Player("player", {
        host: "https://www.youtube-nocookie.com",
        videoId: v.id,
        playerVars: { rel: 0, playsinline: 1, origin: location.origin, start: startAt(v) },
        events: {
          onReady: () => { playerReady = true; if (shownId !== current()?.id) { shownId = null; showVideo(); } },
          onStateChange: readDuration,
          onError: (e) => { const now = current(); if (now) blocked(now, `The player could not load this video (error ${e.data}).`); },
        },
      });
    } else if (playerReady) {
      shownId = v.id;
      player.cueVideoById({ videoId: v.id, startSeconds: startAt(v) });
    }
    // Otherwise the player is still starting; onReady calls back.
  }

  // Fills in the duration when the CSV does not have one.
  function readDuration() {
    const v = current();
    if (!v || secondsOf(v) != null || player.getVideoData?.().video_id !== v.id) return;
    const seconds = player.getDuration();
    if (!(seconds > 0)) return;
    v.playerSeconds = seconds;
    persist(v);
    render();
  }

  function togglePlay() {
    if (!playerReady) return;
    player.getPlayerState() === 1 ? player.pauseVideo() : player.playVideo();
  }

  const seekBy = (delta) => { if (playerReady) player.seekTo(player.getCurrentTime() + delta, true); };

  // Plays from a given second, on YouTube itself when the video cannot be embedded.
  function listenAt(seconds) {
    const v = current();
    if (playerReady && shownId === v.id) {
      player.seekTo(seconds, true);
      player.playVideo();
    } else window.open(`${watchUrl(v)}&t=${Math.floor(seconds)}s`, "_blank", "noopener");
  }

  $("#seek").addEventListener("click", (e) => {
    const button = e.target.closest("button");
    if (!button || !playerReady) return;
    if (button.dataset.part) player.seekTo((player.getDuration() || secondsOf(current()) || 0) * Number(button.dataset.part), true);
    else if (button.dataset.skip) seekBy(Number(button.dataset.skip));
    else togglePlay();
  });

  /* ---------- wiring ---------- */

  document.querySelectorAll("[data-decide]").forEach((b) => b.addEventListener("click", () => decide(b.dataset.decide)));
  $("#prev").onclick = () => step(-1);
  $("#next").onclick = () => step(1);
  $("#export").onclick = exportFile;
  $("#confirmClear").onclick = clearAll;
  $("#clearModal").addEventListener("show.bs.modal", () => {
    const reviewed = state.videos.filter((v) => v.review).length;
    $("#clearText").textContent = `This deletes ${state.videos.length} videos and ${reviewed} reviews from this browser. ` +
      "It cannot be undone, so export the CSV first if you need them.";
  });
  $("#file").addEventListener("change", async (e) => {
    const [file] = e.target.files;
    if (file) await importFile(file);
    e.target.value = ""; // the same file can be chosen again
  });
  $("#reviewer").addEventListener("change", () => DB.setMeta("reviewer", reviewerName()).catch(saveFailed));

  document.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !state.videos.length || $(".modal.show")) return;
    const target = e.target;
    if (target.matches("textarea, select, input[type=text], input:not([type])")) return;
    const key = e.key.toLowerCase();
    // Arrows and Space keep their usual meaning on a focused control.
    if (key.startsWith("arrow") && target.matches("input[type=radio]")) return;
    if (key === " " && target.matches("button, input, summary, a")) return;

    if (key === "a") decide("accept");
    else if (key === "r") decide("reject");
    else if (key === "s") decide("unsure");
    else if (key === "u") decide("");
    else if (key === "arrowleft") step(-1);
    else if (key === "arrowright") step(1);
    else if (key === "j") seekBy(-10);
    else if (key === "l") seekBy(10);
    else if (key === " ") togglePlay();
    else if (/^[1-9]$/.test(key)) change("review_speaker_count", key);
    else return;
    e.preventDefault();
  });

  (async function start() {
    buildChecklist();
    try {
      const [videos, columns, fileName, reviewer, currentId] = await Promise.all(
        [DB.allVideos(), ...["columns", "fileName", "reviewer", "currentId"].map((k) => DB.getMeta(k))]);
      state.videos = videos.sort((a, b) => a.order - b.order);
      state.columns = columns || [];
      state.fileName = fileName || "";
      $("#reviewer").value = reviewer || "";
      const resume = state.videos.find((v) => v.id === currentId) ||
        state.videos.find((v) => statusOf(v) === "pending") || state.videos[0];
      state.currentId = resume?.id || null;
    } catch (error) {
      message(`This browser would not open its local storage (${error?.message || error}). Reviews cannot be saved here.`, "danger");
      return;
    }
    render();
    const script = el("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => message("Could not load the YouTube player. Check the connection; the checklist still works.", "warning");
    document.head.append(script);
  })();
})();
