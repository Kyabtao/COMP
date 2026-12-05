"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { questionErrors, assertQuestion } = require("../core/question-schema");
const { keyOf } = require("../core/daily-utils");
const { CATEGORIES, EXAMS, TARGETS, SECTION_MAP } = require("../core/spec");
const { SPELLINGS } = require("../data/english");
const { tableQuestions } = require("../core/forms");
const { spec } = require("../core/tables");
const { Rand } = require("../core/qcore");
const { quantStream, mathsStream, reasoningStream } = require("../core/numeric");
const bank = require("../qbank");
const example = require("../authored/indian-history").find((q) => q.question === "The Harappan Civilisation belonged to which age?");

test("the user's four-field pattern is valid without metadata", () => {
  assert.deepEqual(Object.keys(example), ["question", "options", "answer", "explanation"]);
  assert.deepEqual(questionErrors(example), []);
  assert.equal(example.options[example.answer], "Bronze Age");
  for (const answer of [0, 1, 2, 3]) assert.doesNotThrow(() => assertQuestion({ ...example, answer }));
});

test("malformed questions fail with a useful error", () => {
  for (const item of [null, [], {}, { ...example, question: " " }, { ...example, question: 123 },
    { ...example, options: null }, { ...example, options: ["A", "B", "C"] },
    { ...example, options: ["A", "B", "C", " "] }, { ...example, options: ["A", "B", "C", 4] },
    { ...example, options: ["A", "B", "C", " a "] },
    ...[-1, 4, 1.5, "1", null, NaN].map((answer) => ({ ...example, answer })),
    ...[undefined, "", "  ", 42].map((explanation) => ({ ...example, explanation })),
    { ...example, level: 4 }]) {
    assert.throws(() => assertQuestion(item, "fixture"), /fixture:/);
  }
});

test("every authored and published question uses descriptive fields", () => {
  const authored = fs.readdirSync(path.join(__dirname, "../authored"))
    .flatMap((file) => require("../authored/" + file));
  const questions = bank.questions();
  /* The scheduler appends daily questions, so the base bank stays pinned while the total grows. */
  const daily = questions.filter((q) => q.source === "daily");
  assert.equal(questions.length - daily.length, 32927);
  assert.equal(bank.manifest.length, 26);
  for (const q of daily) {
    assert.match(q.dailyDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(q.id, /-daily-\d{4}-\d{2}-\d{2}-\d{2,3}$/);
  }
  for (const q of authored.concat(questions)) {
    assert.deepEqual(questionErrors(q), [], q.question);
    for (const key of ["q", "o", "a", "e", "t", "l", "s", "opts", "ans", "exp"]) {
      assert.equal(Object.hasOwn(q, key), false, "legacy field " + key);
    }
  }
  const published = bank.bySlug("indian-history").find((q) => q.question === example.question);
  for (const key of Object.keys(example)) assert.deepEqual(published[key], example[key]);
  assert.equal(published.level, 1);
  assert.equal(published.source, "curated");
});

test("browser category scripts and Node API expose the same MCQ content", () => {
  const context = vm.createContext({ window: {} });
  context.self = context.window;
  const run = (file) => vm.runInContext(fs.readFileSync(path.join(__dirname, "../..", file), "utf8"), context);
  run("tools/categories/index.js");
  for (const entry of bank.manifest) {
    if (entry.parts) {
      for (let part = 1; part <= entry.parts; part++) {
        run(entry.partDir + "/part-" + String(part).padStart(2, "0") + ".js");
      }
    } else run("tools/categories/" + entry.file + ".js");
  }
  run("tools/qbank.js");
  const browserBank = context.window.QBANK;
  assert.equal(browserBank.questions().length, bank.questions().length);
  // GK part files intentionally use part-local ids rather than aggregate ids.
  const withoutIds = (questions) => JSON.stringify(questions.map(({ id, ...q }) => q));
  for (const entry of bank.manifest) {
    assert.equal(withoutIds(browserBank.bySlug(entry.slug)), withoutIds(bank.bySlug(entry.slug)), entry.slug);
  }
});

test("generated bank has zero duplicates, valid spellings/months/explanations/numeric options, and synced spec", () => {
  const validSlugs = new Set(CATEGORIES.map((c) => c.slug));
  for (const ex of EXAMS) {
    for (const sec of ex.sections) {
      assert.ok(validSlugs.has(sec), "EXAMS section is a real slug: " + sec);
      assert.ok(Array.isArray(SECTION_MAP[sec]), "SECTION_MAP contains " + sec);
    }
  }
  assert.equal(TARGETS.filter((t) => t.kind === "exam").length, 4);

  const keys = new Set();
  const correctSpell = new Set(SPELLINGS.map((r) => r[0].toLowerCase()));
  const wrongSpell = new Set(SPELLINGS.map((r) => r[1].toLowerCase()));
  const MONTHS = new Set(["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]);

  for (const q of bank.questions()) {
    const key = keyOf(q.question, q.options);
    assert.ok(!keys.has(key), "duplicate question+options: " + q.question);
    keys.add(key);

    if (/which of the following words is spelt correctly\?/i.test(q.question)) {
      assert.equal(q.options.filter((o) => correctSpell.has(o.toLowerCase())).length, 1, q.question);
    } else if (/which of the following words is spelt incorrectly\?/i.test(q.question)) {
      assert.equal(q.options.filter((o) => wrongSpell.has(o.toLowerCase())).length, 1, q.question);
    } else if (/^Which currency is used in /i.test(q.question)) {
      assert.ok(q.explanation.includes(q.options[q.answer]), q.explanation);
    } else if (/^(In which decade did|To which century does)/i.test(q.question)) {
      assert.ok(q.explanation.includes(q.options[q.answer]), q.explanation);
    } else if (/falls in which month\?/i.test(q.question)) {
      assert.ok(q.options.every((o) => MONTHS.has(o)), q.options.join(", "));
    }
    if (q.source !== "daily") {
      assert.doesNotMatch(q.question + " " + q.explanation + " " + q.options.join(" "), /\d+\.\d{5,}/);
    }
  }

  for (const streamFn of [quantStream, mathsStream, reasoningStream]) {
    const s = streamFn(12345);
    for (let i = 0; i < 400; i++) {
      const q = s.next();
      if (!q) break;
      assert.doesNotMatch(q.q + " " + q.e + " " + q.opts.join(" "), /\d+\.\d{5,}/);
      if (/which of the following is a perfect square\?/i.test(q.q)) {
        const isSq = (v) => { const n = Number(v); const r = Math.round(Math.sqrt(n)); return r * r === n; };
        assert.equal(q.opts.filter(isSq).length, 1, "only one perfect square: " + q.opts.join(", "));
      }
      if (/which of the following numbers is prime\?/i.test(q.q)) {
        const isPrime = (v) => { const n = Number(v); if (n < 2) return false; for (let k = 2; k * k <= n; k++) if (n % k === 0) return false; return true; };
        assert.equal(q.opts.filter(isPrime).length, 1, "only one prime: " + q.opts.join(", "));
      }
    }
  }

  // Every plain table form excludes co-valid answers from distractors
  for (const s of spec) {
    const rows = (s.rows || []).filter((r) => Array.isArray(r) && r.length >= 2);
    for (const f of s.forms || []) {
      if (f.pair || f.qa || f.st || f.yn || f.month) continue;
      const valid = new Map();
      for (const r of rows) {
        const pk = f.t.replace(/\{(\d+)\}/g, (_, i) => String(r[Number(i)] || "")).toLowerCase();
        const pv = String(r[f.a] || "").toLowerCase();
        if (!valid.has(pk)) valid.set(pk, new Set());
        valid.get(pk).add(pv);
      }
      for (const q of tableQuestions({ ...s, forms: [f], pairs: false }, new Rand(99))) {
        const v = valid.get(q.q.toLowerCase());
        if (v) assert.equal(q.opts.filter((o) => v.has(o.toLowerCase())).length, 1, q.q);
      }
    }
  }
});

