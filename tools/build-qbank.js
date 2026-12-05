#!/usr/bin/env node
"use strict";
/**
 * Builds tools/categories/*.js — the question bank files that index.html loads.
 * Deterministic: run `node tools/build-qbank.js` and you get the same bank.
 *
 * The build also mints the day's fresh questions and stores them in
 * tools/daily/YYYY-MM-DD.js before it writes the categories, so one command
 * keeps the bank growing: every day brings a new set, which is appended to
 * its categories with stable ids. A day that is already stored is never
 * minted again, and the same date always produces the same set.
 *
 *   node tools/build-qbank.js                  # mint today (if missing) + build
 *   node tools/build-qbank.js --no-daily       # rebuild only, no new questions
 *   node tools/build-qbank.js --date 2026-10-08 --daily-count 15
 *   node tools/build-qbank.js --catch-up       # mint every missing day
 *
 * Allocation order matters. Subject categories claim their own pools first, the
 * aptitude categories then stream unlimited numeric questions, and GK Misc is
 * filled last from whatever fact capacity is left, split into 17 part files.
 */
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { Rand } = require("./core/qcore");
const { tableQuestions, capacity } = require("./core/forms");
const { spec } = require("./core/tables");
const { CATEGORIES, CLASSES, EXAMS } = require("./core/spec");
const numeric = require("./core/numeric");
const { assertQuestion } = require("./core/question-schema");
const daily = require("./daily");

const ROOT = path.join(__dirname, "..");
const OUT = process.env.QBANK_OUT || path.join(__dirname, "categories");
const AUTHORED = path.join(__dirname, "authored");
const DAILY = process.env.DAILY_DIR || path.join(__dirname, "daily");
const SUMMARY = process.env.QBANK_SUMMARY || path.join(__dirname, "reports", "build-summary.json");

/**
 * Allocation phases. Niche categories claim their small pools first, broad subject
 * categories are filled to 1,000 next, the aptitude categories stream unlimited
 * numeric questions, and GK Misc (last) takes whatever fact capacity remains.
 */
const PHASE_A = [
  "abbreviations", "computer-awareness", "environmental-studies", "economics",
  "physics", "chemistry", "biology", "sports", "awards-honours", "books-authors",
  "days-events", "inventions-discoveries", "general-awareness", "general-english-grammar"
];
/** Caps for the niche categories, so the catch-all GK Misc can reach its target. */
const PHASE_A_CAPS = {
  abbreviations: 280, "computer-awareness": 280, "environmental-studies": 280,
  economics: 280, "days-events": 280, "general-awareness": 280, biology: 280,
  "general-english-grammar": 280, physics: 260, chemistry: 260, sports: 260,
  "awards-honours": 260, "books-authors": 260, "inventions-discoveries": 260,
  "indian-polity": 1000
};
const PHASE_B = [
  "english", "general-knowledge", "static-gk", "general-science", "geography",
  "indian-history", "indian-polity", "current-affairs"
];
const PHASE_C = [
  { slug: "reasoning", stream: "reasoningStream", cap: 1500 },
  { slug: "quantitative-aptitude", stream: "quantStream", cap: 1500 },
  { slug: "mathematics", stream: "mathsStream", cap: 1500 }
];
const FILL_ORDER = PHASE_A.concat(PHASE_B, PHASE_C.map((p) => p.slug), ["gk-misc"]);

const seenQuestions = new Set();
/** What the stored days contributed to this build. */
const dailyStats = { days: 0, questions: 0, latest: null, dropped: 0 };
const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
/** Question identity includes the options, because matched pair items share a stem. */
const keyOf = (q) => norm(q.q) + "|" + norm((q.opts || []).slice().sort().join("~"));

function loadAuthored(slug) {
  const f = path.join(AUTHORED, slug + ".js");
  if (!fs.existsSync(f)) return [];
  const out = [];
  require(f).forEach((q, index) => {
    assertQuestion(q, slug + " authored question " + (index + 1));
    const key = keyOf({ q: q.question, opts: q.options });
    if (seenQuestions.has(key)) return;
    seenQuestions.add(key);
    out.push({
      question: q.question, options: q.options, answer: q.answer, explanation: q.explanation,
      topic: q.topic || "Curated", level: q.level === undefined ? 1 : q.level, source: "curated"
    });
  });
  return out;
}

/**
 * Daily scheduler questions for one category, oldest day first. Each day file
 * is tools/daily/YYYY-MM-DD.js (see tools/daily.js). Items carry their own
 * stable ids so the positional numbering below never renumbers old questions.
 */
function loadDaily(slug) {
  const files = daily.dailyFiles(DAILY);
  dailyStats.days = files.length;
  const out = [];
  files.forEach((f) => {
    const day = require(f);
    if (day.date > (dailyStats.latest || "")) dailyStats.latest = day.date;
    (day.questions || []).forEach((q, index) => {
      if (q.category !== slug) return;
      assertQuestion(q, "daily " + day.date + " question " + (index + 1));
      const key = keyOf({ q: q.question, opts: q.options });
      if (seenQuestions.has(key)) { dailyStats.dropped++; return; } // a manual re-run must never duplicate
      seenQuestions.add(key);
      out.push({
        id: slug + "-daily-" + day.date + "-" + String(index + 1).padStart(2, "0"),
        question: q.question, options: q.options, answer: q.answer, explanation: q.explanation,
        topic: q.topic, level: q.level === undefined ? 1 : q.level,
        source: "daily", dailyDate: day.date
      });
    });
  });
  dailyStats.questions += out.length;
  return out;
}

/** Internal generators use compact fields; publish only the documented MCQ schema. */
function generatedQuestion(q) {
  return assertQuestion({
    question: q.q, options: q.opts, answer: q.ans, explanation: q.e,
    topic: q.topic, level: q.level, source: "generated"
  }, "Generated question " + q.q);
}

/** Round robin over a category's table specs, keeping only fresh questions. */
function poolFor(catSlug, seed) {
  const specs = spec.filter((s) => s.categories.indexOf(catSlug) !== -1);
  const streams = specs.map((s) => {
    const rows = s.rows.filter((r) => (s.filter ? s.filter(r) : true));
    return { topic: s.topic, gen: tableQuestions(s, new Rand(seed + rows.length)), done: false };
  });
  return {
    pools: specs.map((s) => s.topic),
    /** Pull up to n questions round-robin across this category's tables. */
    pull(n, take) {
      const out = [];
      let guard = 0;
      while (out.length < n && guard++ < n * 40) {
        let progress = false;
        for (const st of streams) {
          if (out.length >= n) break;
          const r = st.gen.next();
          if (r.done) { st.done = true; continue; }
          progress = true;
          const q = r.value;
          const key = keyOf(q);
          if (seenQuestions.has(key)) continue;
          seenQuestions.add(key);
          const item = generatedQuestion(q);
          if (take) take(item);
          out.push(item);
        }
        if (!progress) break;
      }
      return out;
    }
  };
}

function numericFill(catSlug, streamFactory, target, seed) {
  const stream = streamFactory();
  const out = [];
  let guard = 0;
  while (out.length < target && guard++ < target * 20) {
    const q = stream.next();
    if (!q) break;
    const key = keyOf(q);
    if (seenQuestions.has(key)) continue;
    seenQuestions.add(key);
    out.push(generatedQuestion(q));
  }
  return out;
}

function writeCategoryFile(fileName, data) {
  const body = [
    '"use strict";',
    "/* Generated by tools/build-qbank.js — do not edit by hand. */",
    "(function () {",
    "  var data = " + JSON.stringify(data, null, 1) + ";",
    "  if (typeof module !== \"undefined\" && module.exports) module.exports = data;",
    "  if (typeof window !== \"undefined\") {",
    "    window.QBANK_CATEGORIES = window.QBANK_CATEGORIES || {};",
    "    window.QBANK_CATEGORIES[data.slug] = data;",
    "  }",
    "})();",
    ""
  ].join("\n");
  fs.writeFileSync(path.join(OUT, fileName), body);
  return Buffer.byteLength(body);
}

function meta(cat, count) {
  return {
    slug: cat.slug, name: cat.name, icon: cat.icon, group: cat.group,
    exams: cat.exams, blurb: cat.blurb, count: count
  };
}

/** Count questions per difficulty level (1, 2, 3) so the UI can show exact counts before loading category files. */
function computeLevelCounts(questions) {
  const counts = { 1: 0, 2: 0, 3: 0 };
  for (const q of questions || []) {
    const lv = q && q.level;
    if (lv === 1 || lv === 2 || lv === 3) counts[lv]++;
  }
  return counts;
}

/** Categories exceeding this size automatically emit 1,000-question part files so browser loads stay bounded. */
const PART_SPLIT_THRESHOLD = 2000;
const PART_CHUNK_SIZE = 1000;

/**
 * Detect how many git merges have been completed in the repository so the
 * site footer can display the version based on the merge count.
 */
function detectMergeInfo() {
  let prevCount = 13;
  let prevMergeSha = null;
  try {
    if (fs.existsSync(SUMMARY)) {
      const prev = JSON.parse(fs.readFileSync(SUMMARY, "utf8"));
      if (prev && Number.isInteger(prev.mergeCount) && prev.mergeCount > 0) {
        prevCount = prev.mergeCount;
      }
      if (prev && prev.lastMergeCommit) prevMergeSha = prev.lastMergeCommit;
    }
  } catch (e) {}

  let gitMerges = 0;
  let latestMergeSha = null;
  try {
    const out = execFileSync("git", ["rev-list", "--first-parent", "--merges", "--count", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const parsed = parseInt(out, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      gitMerges = parsed;
    }
    const sha = execFileSync("git", ["rev-list", "--first-parent", "--merges", "-n", "1", "HEAD"], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (sha) latestMergeSha = sha;
  } catch (e) {}

  let mergeCount = prevCount;
  if (gitMerges > 1) {
    /* Full git history is available: use the exact first-parent merge count. */
    mergeCount = gitMerges;
  } else if (latestMergeSha && prevMergeSha && latestMergeSha !== prevMergeSha) {
    /* Shallow clone where HEAD is a newly landed merge commit. */
    mergeCount = prevCount + 1;
  }
  return {
    version: "v" + mergeCount + ".0",
    mergeCount,
    lastMergeCommit: latestMergeSha || prevMergeSha
  };
}

/**
 * Command line for the build.
 *
 *   --date YYYY-MM-DD   mint this day instead of today
 *   --daily-count N     questions in the day's set (default 10)
 *   --catch-up          mint every day missing since the last stored one
 *   --no-daily          rebuild the bank without minting anything new
 */
function parseArgs(argv) {
  const opts = { date: daily.todayUTC(), count: daily.DEFAULT_COUNT, catchUp: false, mint: true };
  const args = (argv || []).slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--date" && args[i + 1]) opts.date = args[++i];
    else if ((args[i] === "--daily-count" || args[i] === "--count") && args[i + 1]) opts.count = Number(args[++i]);
    else if (args[i] === "--catch-up") opts.catchUp = true;
    else if (args[i] === "--no-daily") opts.mint = false;
    else if (args[i] === "--help" || args[i] === "-h") { usage(); return null; }
    else throw new Error("unknown argument " + args[i] + " (try --help)");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.date) || isNaN(new Date(opts.date + "T00:00:00Z").getTime())) {
    throw new Error('date must look like 2026-10-08, got "' + opts.date + '"');
  }
  if (!Number.isInteger(opts.count) || opts.count < 1 || opts.count > 100) {
    throw new Error("daily count must be a whole number from 1 to 100, got " + opts.count);
  }
  return opts;
}

function usage() {
  console.log("Usage: node tools/build-qbank.js [--date YYYY-MM-DD] [--daily-count N] [--catch-up] [--no-daily]");
  console.log("");
  console.log("  (no flag)        mint today's questions if they are not stored yet, then build");
  console.log("  --no-daily       rebuild the bank without minting a new day");
  console.log("  --date D         mint this day instead of today");
  console.log("  --daily-count N  how many questions the day holds (default " + daily.DEFAULT_COUNT + ")");
  console.log("  --catch-up       mint every day missing since the last stored one");
}

/**
 * Mint and store the day's questions. The freshness set is everything already
 * published — the built bank plus every stored day — so a daily question is
 * always new. A day that is already stored is skipped, so the build can run
 * as often as you like without ever minting the same day twice.
 */
function mintDays(opts) {
  const bank = daily.bankKeys();
  if (!bank.complete) {
    console.log("The published bank could not be read in full — not minting, so that no question is published twice.");
    return [];
  }
  const keys = new Set([...bank.keys, ...daily.dailyKeys(DAILY)]);
  const dates = opts.catchUp ? daily.missingDates(opts.date, DAILY) : [opts.date];
  const minted = [];
  for (const date of dates) {
    const res = daily.ensureDaily(date, opts.count, { dir: DAILY, keys });
    if (!res.created) continue;
    res.questions.forEach((q) => keys.add(daily.keyOf(q.question, q.options)));
    minted.push(res);
  }
  return minted;
}

/**
 * The categories the build publishes. GK Misc is not one of them — it is
 * filled from the fact pool and split into parts — so a daily question for it
 * would never be published. Say so instead of dropping it quietly.
 */
function unsupportedDailyQuestions() {
  const published = new Set(CATEGORIES.map((c) => c.slug).filter((s) => s !== "gk-misc"));
  const out = [];
  daily.dailyFiles(DAILY).forEach((f) => {
    const day = require(f);
    (day.questions || []).forEach((q) => {
      if (!published.has(q.category)) out.push(q.category);
    });
  });
  return out;
}

function main(argv) {
  const opts = parseArgs(argv);
  if (!opts) return; // --help

  /* a build always starts from a clean slate, even inside a long process */
  seenQuestions.clear();
  dailyStats.days = 0;
  dailyStats.questions = 0;
  dailyStats.latest = null;
  dailyStats.dropped = 0;

  let minted = [];
  if (opts.mint) {
    if (opts.date > daily.todayUTC()) {
      console.log("note: " + opts.date + " is in the future — the site's daily drill will show it as the latest set.");
    }
    try {
      minted = mintDays(opts);
    } catch (err) {
      /* a day that cannot be minted must never stop the bank from building */
      console.log("Could not mint a new day (" + err.message + ") — building the bank as it stands.");
    }
  }
  minted.forEach((m) => {
    console.log("Minted " + m.questions.length + " new questions for " + m.date + " (" + m.file + ").");
  });
  const unsupported = unsupportedDailyQuestions();
  if (unsupported.length) {
    const counts = {};
    unsupported.forEach((u) => (counts[u] = (counts[u] || 0) + 1));
    Object.keys(counts).forEach((u) => {
      console.log("note: " + counts[u] + " daily question(s) for " + u + " are not published by the build.");
    });
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.mkdirSync(path.join(OUT, "gk-misc"), { recursive: true });

  const built = {};
  const bySlug = Object.fromEntries(CATEGORIES.map((c) => [c.slug, c]));
  let seed = 20261007;
  const report = [];

  for (const slug of FILL_ORDER) {
    const cat = bySlug[slug];
    if (!cat) continue;
    seed += 7919;

    if (slug === "gk-misc") continue; // handled after everything else

    let questions = loadAuthored(slug);
    let pool = null;

    if (cat.type === "volume") {
      pool = poolFor(slug, seed);
      const need = Math.max(0, (cat.target || 1000) - questions.length);
      questions = questions.concat(pool.pull(need));
    } else {
      // authored categories: curated first, then generated fill from their own pools
      pool = poolFor(slug, seed);
      const cap = PHASE_A_CAPS[slug] || cat.target || 400;
      const need = Math.max(0, cap - questions.length);
      questions = questions.concat(pool.pull(need));
    }

    // aptitude categories have unlimited numeric capacity
    const numericSpec = PHASE_C.find((p) => p.slug === slug);
    if (numericSpec) {
      const cap = Math.max(numericSpec.cap, questions.length);
      questions = questions.concat(numericFill(slug, numeric[numericSpec.stream], Math.max(0, cap - questions.length), seed));
    }

    // daily scheduler additions go last, so existing ids never shift
    questions = questions.concat(loadDaily(slug));

    questions = questions.map((q, i) => ({ id: slug + "-" + String(i + 1).padStart(5, "0"), ...q }));
    built[slug] = questions;
    let catParts = null;
    if (questions.length > PART_SPLIT_THRESHOLD) {
      const numParts = Math.ceil(questions.length / PART_CHUNK_SIZE);
      fs.mkdirSync(path.join(OUT, cat.file), { recursive: true });
      catParts = [];
      for (let p = 0; p < numParts; p++) {
        const chunk = questions.slice(p * PART_CHUNK_SIZE, (p + 1) * PART_CHUNK_SIZE)
          .map((q, i) => ({ ...q, id: slug + "-p" + String(p + 1).padStart(2, "0") + "-" + String(i + 1).padStart(4, "0") }));
        const partMeta = Object.assign(meta(cat, chunk.length), {
          slug: slug + ":part-" + String(p + 1).padStart(2, "0"),
          name: cat.name + " — Part " + String(p + 1).padStart(2, "0"),
          part: p + 1, totalParts: numParts, parent: slug
        });
        const pBytes = writeCategoryFile(path.join(cat.file, "part-" + String(p + 1).padStart(2, "0") + ".js"),
          Object.assign(partMeta, { questions: chunk }));
        catParts.push({ part: p + 1, count: chunk.length, bytes: pBytes });
      }
    }
    const bytes = writeCategoryFile(cat.file + ".js", Object.assign(meta(cat, questions.length),
      catParts ? { parts: catParts.length } : {}, { questions }));
    report.push({ slug, count: questions.length, target: cat.target, bytes, ...(catParts ? { parts: catParts } : {}) });
  }

  /* ---------------- GK Misc: everything left, in 17 parts ---------------- */
  const gkCat = bySlug["gk-misc"];
  const gkPool = poolFor("gk-misc", 987654321);
  const gkTarget = gkCat.target;
  const gkAuthored = loadAuthored("gk-misc");
  const gkQuestions = gkAuthored.concat(gkPool.pull(gkTarget - gkAuthored.length));
  const partSize = Math.ceil(Math.max(1, gkQuestions.length / 17));
  const parts = [];
  for (let p = 0; p < 17; p++) {
    const chunk = gkQuestions.slice(p * partSize, (p + 1) * partSize)
      .map((q, i) => ({ id: "gk-misc-p" + String(p + 1).padStart(2, "0") + "-" + String(i + 1).padStart(4, "0"), ...q }));
    const partMeta = Object.assign(meta(gkCat, chunk.length), {
      slug: "gk-misc:part-" + String(p + 1).padStart(2, "0"),
      name: gkCat.name + " — Part " + String(p + 1).padStart(2, "0"),
      part: p + 1, totalParts: 17, parent: "gk-misc"
    });
    const bytes = writeCategoryFile(path.join("gk-misc", "part-" + String(p + 1).padStart(2, "0") + ".js"),
      Object.assign(partMeta, { questions: chunk }));
    parts.push({ part: p + 1, count: chunk.length, bytes });
  }
  const gkAggregate = Object.assign(meta(gkCat, gkQuestions.length), {
    parts: 17, questions: gkQuestions.map((q, i) => ({ id: "gk-misc-" + String(i + 1).padStart(5, "0"), ...q }))
  });
  const gkBytes = writeCategoryFile("gk-misc.js", gkAggregate);
  report.push({ slug: "gk-misc", count: gkQuestions.length, target: gkTarget, bytes: gkBytes, parts });

  /* ---------------- manifest + root qbank ---------------- */
  const files = CATEGORIES.filter((c) => c.slug !== "gk-misc").map((c) => "tools/categories/" + c.file + ".js");
  files.push("tools/categories/gk-misc/" + "part-01.js");
  const reportBySlug = Object.fromEntries(report.map((r) => [r.slug, r]));
  const manifest = CATEGORIES.map((c) => {
    const catQuestions = built[c.slug] || gkQuestions;
    const rep = reportBySlug[c.slug];
    const partCount = c.slug === "gk-misc" ? 17 : (rep && rep.parts ? rep.parts.length : 0);
    return {
      slug: c.slug, name: c.name, file: c.file, icon: c.icon, group: c.group,
      exams: c.exams, blurb: c.blurb, count: catQuestions.length,
      levelCounts: computeLevelCounts(catQuestions),
      ...(partCount ? {
        parts: partCount,
        partDir: "tools/categories/" + c.file,
        aggregate: "tools/categories/" + c.file + ".js"
      } : {})
    };
  });

  const latestDailyQuestions = [];
  if (dailyStats.latest) {
    for (const c of CATEGORIES) {
      if (c.slug === "gk-misc") continue;
      for (const q of built[c.slug] || []) {
        if (q.source === "daily" && q.dailyDate === dailyStats.latest) {
          latestDailyQuestions.push(Object.assign({ category: c.slug }, q));
        }
      }
    }
  }
  const dailyDatesList = daily.dailyFiles(DAILY).map((f) => {
    const d = require(f);
    return { date: d.date, count: (d.questions || []).length };
  }).sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const dailyIndex = {
    date: dailyStats.latest || null,
    dates: dailyDatesList,
    questions: latestDailyQuestions
  };

  const total = Object.values(built).reduce((a, q) => a + q.length, 0) + gkQuestions.length;
  const mergeInfo = detectMergeInfo();
  const qbankMeta = {
    version: mergeInfo.version,
    mergeCount: mergeInfo.mergeCount,
    totalQuestions: total,
    totalCategories: manifest.length,
    dailyPapersCount: dailyDatesList.length
  };

  fs.writeFileSync(path.join(OUT, "index.js"), [
    '"use strict";',
    "/* Generated manifest of every category file. */",
    "var manifest = " + JSON.stringify(manifest, null, 1) + ";",
    "var dailyIndex = " + JSON.stringify(dailyIndex) + ";",
    "var qbankMeta = " + JSON.stringify(qbankMeta) + ";",
    "if (typeof module !== \"undefined\" && module.exports) module.exports = manifest;",
    "if (typeof window !== \"undefined\") {",
    "  window.QBANK_MANIFEST = manifest;",
    "  window.QBANK_DAILY_INDEX = dailyIndex;",
    "  window.QBANK_META = qbankMeta;",
    "  window.QBANK_CATEGORIES = window.QBANK_CATEGORIES || {};",
    "}",
    ""
  ].join("\n"));

  const summary = {
    version: mergeInfo.version,
    mergeCount: mergeInfo.mergeCount,
    lastMergeCommit: mergeInfo.lastMergeCommit,
    generatedAt: new Date().toISOString(),
    totalQuestions: total,
    categories: report.map((r) => ({ slug: r.slug, count: r.count, target: r.target })),
    gkMiscParts: parts.map((p) => ({ part: p.part, count: p.count })),
    daily: {
      days: dailyStats.days,
      questions: dailyStats.questions,
      latest: dailyStats.latest,
      minted: minted.map((m) => ({ date: m.date, questions: m.questions.length }))
    },
    classes: CLASSES.length,
    exams: EXAMS.map((e) => e.name)
  };
  fs.mkdirSync(path.dirname(SUMMARY), { recursive: true });
  fs.writeFileSync(SUMMARY, JSON.stringify(summary, null, 2));

  console.log("Built " + report.length + " categories with " + total + " total questions.");
  for (const r of report) console.log("  " + r.slug.padEnd(24) + String(r.count).padStart(6) + " / target " + r.target);
  console.log("  gk-misc parts: " + parts.map((p) => p.count).join(", "));
  console.log("  daily: " + dailyStats.questions + " questions from " + dailyStats.days +
    " stored day(s), latest " + (dailyStats.latest || "none"));
  if (dailyStats.dropped) {
    console.log("  note: " + dailyStats.dropped + " daily question(s) matched an existing question and were skipped");
  }
}

if (require.main === module) {
  try {
    main(process.argv);
  } catch (err) {
    console.error("tools/build-qbank.js: " + err.message);
    process.exitCode = 1;
  }
}

module.exports = { main, parseArgs, mintDays, loadDaily, keyOf };
