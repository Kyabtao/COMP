#!/usr/bin/env node
"use strict";
/**
 * Validates the generated bank and prints a deliverable checklist.
 * Use --check to verify tools/reports/qbank-report.json is fresh without modifying it.
 * Exit code is non zero when a hard check fails; soft spec misses are reported.
 */
const fs = require("fs");
const path = require("path");
const { CATEGORIES, CLASSES, EXAMS, EXAM_RULES, TARGETS } = require("./core/spec");
const { questionErrors } = require("./core/question-schema");
const { keyOf } = require("./core/daily-utils");

const CATEGORIES_DIR = process.env.QBANK_OUT || path.join(__dirname, "categories");
const DAILY_DIR = process.env.DAILY_DIR || path.join(__dirname, "daily");
const REPORT_FILE = path.join(__dirname, "reports", "qbank-report.json");
const checkOnly = process.argv.includes("--check");

const manifest = require(path.join(CATEGORIES_DIR, "index.js"));
const checks = [];
const ok = (name, pass, detail) => { checks.push({ name, pass, detail }); };

const categories = manifest.map((m) => {
  const file = path.join(CATEGORIES_DIR, m.file + ".js");
  const data = require(file);
  return { meta: m, data };
});

let total = 0;
const allIds = new Set();
const allQuestionKeys = new Set();
let badShape = [];
let dupOptions = 0;
let answerOutOfRange = 0;
let missingExplanations = 0;
let unresolvedTemplates = 0;
let floatArtifacts = 0;

function validateQuestions(questions, context) {
  for (const q of questions) {
    const errors = questionErrors(q);
    if (errors.length) badShape.push(context + ": " + (q && q.id || "unknown") + " — " + errors.join("; "));
    if (!q || !Number.isInteger(q.answer) || q.answer < 0 || q.answer > 3) answerOutOfRange++;
    if (q && Array.isArray(q.options) && new Set(q.options.map((o) => String(o).trim().toLowerCase())).size !== q.options.length) dupOptions++;
    if (!q || typeof q.explanation !== "string" || !q.explanation.trim()) missingExplanations++;
    const text = (q && q.question ? q.question : "") + " " + (q && q.explanation ? q.explanation : "") + " " + ((q && q.options) || []).join(" ");
    if (/\{(?:\d+|derived)\}/.test(text)) unresolvedTemplates++;
    if ((!q || q.source !== "daily") && /\d+\.\d{5,}/.test(text)) floatArtifacts++;
  }
}

for (const { meta, data } of categories) {
  total += data.questions.length;
  validateQuestions(data.questions, meta.slug);
  for (const q of data.questions) {
    if (!q || typeof q.id !== "string" || !q.id.trim()) {
      badShape.push(meta.slug + ": missing question id");
      continue;
    }
    if (allIds.has(q.id)) badShape.push("duplicate id " + q.id);
    allIds.add(q.id);
    allQuestionKeys.add(keyOf(q.question, q.options));
  }
}

let dailyFilesCount = 0;
let dailyBadCount = 0;
if (fs.existsSync(DAILY_DIR)) {
  const dayFiles = fs.readdirSync(DAILY_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}\.js$/.test(f)).sort();
  dailyFilesCount = dayFiles.length;
  for (const f of dayFiles) {
    const day = require(path.join(DAILY_DIR, f));
    const list = (day && day.questions) || [];
    if (!list.length) dailyBadCount++;
    for (const q of list) {
      if (questionErrors(q).length) dailyBadCount++;
    }
  }
}

/* hard checks */
const gk = categories.find((c) => c.meta.slug === "gk-misc");
const gkParts = fs.readdirSync(path.join(CATEGORIES_DIR, "gk-misc")).filter((f) => /^part-\d+\.js$/.test(f));
const partCounts = gkParts.map((f) => {
  const questions = require(path.join(CATEGORIES_DIR, "gk-misc", f)).questions;
  validateQuestions(questions, "gk-misc/" + f);
  return questions.length;
});

ok("26 category files present", categories.length === 26, categories.length + " categories");
ok("GK Misc shipped as 17 part files", gkParts.length === 17, gkParts.length + " part files");
ok("every question follows the question/options/answer/explanation schema", badShape.length === 0, badShape.slice(0, 5).join(", ") || "clean");
ok("every question has a non-empty explanation", missingExplanations === 0, missingExplanations + " questions affected");
ok("no duplicate option inside a question", dupOptions === 0, dupOptions + " questions affected");
ok("answer index always points to a real option", answerOutOfRange === 0, answerOutOfRange + " questions affected");
ok("question ids are unique", allIds.size === total, allIds.size + " unique ids for " + total + " questions");
ok("no duplicate question+option sets across the bank", allQuestionKeys.size === total, allQuestionKeys.size + " unique keys for " + total + " questions");
ok("no unresolved template tokens or float precision artifacts", unresolvedTemplates === 0 && floatArtifacts === 0,
  "templates=" + unresolvedTemplates + ", floats=" + floatArtifacts);
ok("daily sets follow schema", dailyBadCount === 0, dailyFilesCount + " daily files checked");
ok("class selection covers 1-12 and Graduation", CLASSES.length === 13 && CLASSES[12] === "Graduation", CLASSES.join(", "));
ok("four exam tracks configured", EXAMS.length === 4, EXAMS.map((e) => e.name).join(", "));
ok("merged target list holds 13 classes + 4 exams in one pattern",
  TARGETS.length === CLASSES.length + EXAMS.length && TARGETS.filter((t) => t.kind === "exam").length === 4 &&
  TARGETS.every((t) => t.id && t.name && Array.isArray(t.levels) && t.levels.length),
  TARGETS.length + " targets");
ok("every exam is 40 questions", EXAM_RULES.questionCount === 40, "questionCount = " + EXAM_RULES.questionCount);

/* soft checks against the original deliverable list */
const oneK = categories.filter((c) => c.data.questions.length >= 1000).map((c) => c.meta.slug);
ok("[spec] total questions reach 25,000", total >= 25000, total + " questions built");
ok("[spec] GK Misc reaches 17,000", gk.data.questions.length >= 17000, gk.data.questions.length + " questions");
ok("[spec] nine categories hold 1,000+", oneK.length >= 9, oneK.length + " categories: " + oneK.join(", "));

const report = {
  totalQuestions: total,
  categoriesAt1000Plus: oneK,
  perCategory: categories.map((c) => ({ slug: c.meta.slug, name: c.meta.name, count: c.data.questions.length, target: CATEGORIES.find((x) => x.slug === c.meta.slug).target })),
  gkMiscParts: partCounts,
  checks
};

let reportMatches = true;
if (checkOnly) {
  if (!fs.existsSync(REPORT_FILE)) {
    reportMatches = false;
  } else {
    reportMatches = JSON.stringify(JSON.parse(fs.readFileSync(REPORT_FILE, "utf8"))) === JSON.stringify(report);
  }
  if (!reportMatches) {
    console.error("FAIL: tools/reports/qbank-report.json is out of date. Run: node tools/validate.js");
  }
} else {
  fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2));
}

console.log("Question bank validation\n=========================");
for (const c of checks) console.log((c.pass ? "  PASS  " : "  MISS  ") + c.name + "  [" + c.detail + "]");
console.log("\nPer category:");
for (const row of report.perCategory) {
  console.log("  " + row.slug.padEnd(26) + String(row.count).padStart(6) + "  (target " + row.target + ")");
}
console.log("\nTotal questions: " + total);
const missed = checks.filter((c) => !c.pass && c.name.startsWith("[spec]"));
console.log("Spec items not met: " + (missed.length ? missed.length : 0));
process.exitCode = (checks.filter((c) => !c.pass && !c.name.startsWith("[spec]")).length || !reportMatches) ? 1 : 0;
