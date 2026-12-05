"use strict";
/**
 * The workflow files are authored in tools/workflows/ and installed into
 * .github/workflows/ by tools/scripts/install-workflows.js, because the token that
 * builds the working branches cannot write under .github/workflows/.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { FILES } = require("../scripts/install-workflows");

const INSTALL = path.join(__dirname, "..", "scripts", "install-workflows.js");
const ROOT = path.join(__dirname, "..", "..");

/** A throwaway copy of the repo layout the installer works on. */
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflows-"));
  fs.mkdirSync(path.join(dir, "tools", "workflows"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "tools", "workflows", "ci.yml"), path.join(dir, "tools", "workflows", "ci.yml"));
  fs.copyFileSync(path.join(ROOT, "tools", "workflows", "daily-questions.yml"), path.join(dir, "tools", "workflows", "daily-questions.yml"));
  fs.copyFileSync(path.join(ROOT, "tools", "workflows", "news-questions.yml"), path.join(dir, "tools", "workflows", "news-questions.yml"));
  fs.writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "stale\n");
  fs.writeFileSync(path.join(dir, ".github", "workflows", "daily-question.yml"), "stale\n");
  fs.writeFileSync(path.join(dir, ".github", "workflows", "news-questions.yml"), "stale\n");
  return dir;
}

function install(dir, extra) {
  try {
    return execFileSync("node", [INSTALL, "--root", dir, ...(extra || [])], { encoding: "utf8", stdio: "pipe" });
  } catch (err) {
    /* the check mode exits non-zero when a workflow is out of date */
    return err.stdout || "";
  }
}

test("the installer copies the tracked copies into .github/workflows", () => {
  const dir = scratch();
  try {
    const out = install(dir);
    assert.match(out, /write \.github\/workflows\/ci\.yml/);
    assert.match(out, /write \.github\/workflows\/daily-question\.yml/);
    assert.match(out, /write \.github\/workflows\/news-questions\.yml/);
    assert.equal(
      fs.readFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "utf8"),
      fs.readFileSync(path.join(ROOT, "tools", "workflows", "ci.yml"), "utf8")
    );
    assert.equal(
      fs.readFileSync(path.join(dir, ".github", "workflows", "daily-question.yml"), "utf8"),
      fs.readFileSync(path.join(ROOT, "tools", "workflows", "daily-questions.yml"), "utf8")
    );
    assert.equal(
      fs.readFileSync(path.join(dir, ".github", "workflows", "news-questions.yml"), "utf8"),
      fs.readFileSync(path.join(ROOT, "tools", "workflows", "news-questions.yml"), "utf8")
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the check mode reports what is out of date and writes nothing", () => {
  const dir = scratch();
  try {
    const out = install(dir, ["--check"]);
    assert.match(out, /stale \.github\/workflows\/ci\.yml/);
    assert.match(out, /stale \.github\/workflows\/daily-question\.yml/);
    assert.match(out, /stale \.github\/workflows\/news-questions\.yml/);
    assert.equal(fs.readFileSync(path.join(dir, ".github", "workflows", "ci.yml"), "utf8"), "stale\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a workflow that is already installed is left alone", () => {
  const dir = scratch();
  try {
    install(dir);
    const out = install(dir);
    assert.match(out, /ok {4}\.github\/workflows\/ci\.yml — already up to date/);
    assert.match(out, /ok {4}\.github\/workflows\/daily-question\.yml — already up to date/);
    assert.match(out, /ok {4}\.github\/workflows\/news-questions\.yml — already up to date/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("every workflow file in .github/workflows and installer registry has a tracked copy in tools/workflows/", () => {
  const live = fs.readdirSync(path.join(ROOT, ".github", "workflows"));
  const tracked = fs.readdirSync(path.join(ROOT, "tools", "workflows"));
  assert.ok(live.length > 0, "there are live workflows");
  for (const file of live) {
    const name = file.replace(/^daily-question\.yml$/, "daily-questions.yml");
    assert.ok(tracked.includes(name), "tools/workflows/ holds a copy of " + file);
  }
  for (const entry of FILES) {
    assert.ok(fs.existsSync(path.join(ROOT, entry.from)), "tracked workflow exists: " + entry.from);
  }
});

test("tracked workflows check out full history, and any drift in .github/workflows is detected", () => {
  /* .github/workflows/ is only writable by a token with the `workflows` permission,
     so an installed copy may legitimately lag behind tools/workflows/. The invariant
     is that the installer reports the drift instead of hiding it. */
  const out = install(ROOT, ["--check"]);
  for (const entry of FILES) {
    const tracked = fs.readFileSync(path.join(ROOT, entry.from), "utf8");
    const installed = fs.readFileSync(path.join(ROOT, entry.to), "utf8");
    assert.match(tracked, /fetch-depth:\s*0/, entry.from + " checks out full history");
    if (installed !== tracked) {
      assert.match(out, new RegExp("stale " + entry.to.replace(/[./]/g, "\\$&")), entry.to + " drift is reported");
    }
  }
  for (const wf of ["tools/workflows/daily-questions.yml", "tools/workflows/news-questions.yml"]) {
    const body = fs.readFileSync(path.join(ROOT, wf), "utf8");
    assert.match(body, /tools\/reports\/qbank-report\.json/, wf + " uploads tools/reports/qbank-report.json");
    assert.match(body, /tools\/reports\/build-summary\.json/, wf + " uploads tools/reports/build-summary.json");
    assert.doesNotMatch(body, /continue-on-error:\s*true/, wf + " does not mask failures");
  }
});

