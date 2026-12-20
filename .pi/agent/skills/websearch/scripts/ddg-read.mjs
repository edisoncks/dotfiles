#!/usr/bin/env node
// ddg-read.mjs — open result pages and get their real content.
// Part of the `websearch` skill; see ../SKILL.md.
//
// Default extraction is obscura's whole-page Markdown dump (--dump markdown),
// with nothing stripped: links, tables and code survive, and so do cookie
// banners and navigation. Stripping was measured to delete valid content on
// real pages (a page title inside <header>, a data-source <footer> inside
// <main>, chart <svg> text, an aria-hidden data table), so brevity is opt-in:
//
// --text selects the older variant: innerText after stripping boilerplate
// (nav/header/footer/aside/form/scripts), preferring <main>/<article> when
// present. It is shorter and its first line is prose, but the strip can
// remove valid content.
//
// A URL whose Markdown dump is empty falls back to the text extraction.
//
// The Markdown fetch injects a small heading carrying document.title (base64
// encoded) before dumping, then removes it before output, so pages without an
// H1 still get a real title in the manifest. Pages are fetched one at a time
// with a 1s gap; a failure or robots refusal on one URL never discards the
// other URLs' results.
//
// exit 0  ok (a failing individual URL is reported inline, not fatal)
// exit 3  all URLs failed, or an unexpected script failure
// exit 4  robots.txt disallowed at least one requested URL — do not work
//         around it; other URLs are still read and reported
// exit 64 bad usage

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

let maxChars = 6000;
let maxSet = false;
let markdown = true; // default; --text opts into the stripped extraction
let saveDir = "";
let timeout = 40;
const urls = [];

function usage() {
    process.stdout.write(`usage: ddg-read.mjs [options] URL [URL...]

  --max-chars N   characters of body text per page (default 6000)
  --markdown      whole-page Markdown, nothing stripped (also the default)
  --text          stripped plain text (innerText; shorter, but the strip can
                  remove valid content)
  --save DIR      write one markdown file per page plus a manifest instead of
                  printing text (better for long pages: read them with offset).
                  Saved files hold the full extracted text unless --max-chars
                  is given explicitly.
  --timeout S     per-page navigation timeout (default 40)
  -h, --help      this message
`);
}

function dieUsage(msg) {
    process.stderr.write(`ddg-read.mjs: ${msg}\ntry --help\n`);
    process.exit(64);
}

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const needValue = (flag) => {
        if (i + 1 >= argv.length) dieUsage(`${flag} needs a value`);
        return argv[++i];
    };
    if (a === "--max-chars") { maxChars = needValue(a); maxSet = true; }
    else if (a === "--save") saveDir = needValue(a);
    else if (a === "--timeout") timeout = needValue(a);
    else if (a === "--markdown") markdown = true;
    else if (a === "--text") markdown = false;
    else if (a === "-h" || a === "--help") { usage(); process.exit(0); }
    else if (a.startsWith("--")) dieUsage(`unknown option: ${a}`);
    else urls.push(a);
}

if (!urls.length) dieUsage("no URL given");
if (!/^\d+$/.test(String(maxChars))) dieUsage("--max-chars must be a positive integer");
if (!/^\d+$/.test(String(timeout)) || Number(timeout) < 1) dieUsage("--timeout must be a positive integer");
maxChars = Number(maxChars); timeout = Number(timeout);
if (maxChars < 200) dieUsage("--max-chars must be at least 200");

// Printed output is capped at --max-chars (default 6000). A saved file is read
// back locally with offset/limit, so it holds the full extracted text (0 = no
// truncation) unless the caller set --max-chars explicitly.
const extractMax = saveDir && !maxSet ? 0 : maxChars;

// Stripped-text extraction (the --text path and the empty-dump fallback):
// remove boilerplate, prefer the main content region, truncate in-page so
// only what is needed is transferred.
const STRIP_JS = `(() => {
  document.querySelectorAll("script,style,noscript,svg,iframe,nav,header,footer,aside,form,button,[role=navigation],[role=banner],[aria-hidden=\\"true\\"]").forEach(e => e.remove());
  const main = document.querySelector("main, article, [role=main]") || document.body;
  let t = (main.innerText || "").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
  if (!t) t = (document.body.innerText || "").replace(/[ \\t]+/g, " ").replace(/\\n{3,}/g, "\\n\\n").trim();
  if (!t) return "(no readable text extracted from this page)";
  if (__MAX__ > 0 && t.length > __MAX__) {
    const full = t.length;
    t = t.slice(0, __MAX__) + "\\n\\n[... truncated: showing __MAX__ of " + full + " characters ...]";
  }
  return t;
})()`.replaceAll("__MAX__", String(extractMax));

const TITLE_MARK = "__WS_TITLE__";
const ROBOTS_MSG = "robots.txt disallows this URL — refusing to fetch it; do not work around it";

// Inject a heading carrying document.title (base64) before the Markdown dump
// so pages without an H1 still get a title; stripTitleMarker() removes it.
const TITLE_EVAL = `(() => {
  try {
    const t = document.title || "";
    let b64 = "";
    if (t) {
      const bytes = new TextEncoder().encode(t);
      let latin = "";
      for (const b of bytes) latin += String.fromCharCode(b);
      b64 = btoa(latin);
    }
    const h = document.createElement("h1");
    h.textContent = ${JSON.stringify(TITLE_MARK)} + (b64 ? " " + b64 : "");
    (document.body || document.documentElement).prepend(h);
  } catch (e) {}
  return "";
})()`;

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (s, n) => String(s).replace(/\s+/g, " ").trim().slice(0, n);
const robotsHit = (err) => /blocked by robots\.txt/i.test(err);

function runObscura(args) {
    return new Promise((resolve) => {
        const p = spawn("obscura", args);
        let out = "", err = "";
        p.stdout.on("data", (d) => { out += d; });
        p.stderr.on("data", (d) => { err += d; });
        p.on("error", (e) => resolve({ code: -1, out, err: String(e.message || e) }));
        p.on("close", (code) => resolve({ code, out, err }));
    });
}

function parseMaybeDouble(raw) {
    const v = JSON.parse(raw);
    return typeof v === "string" ? JSON.parse(v) : v;
}

function robotsEntry(url) {
    return { url, error: ROBOTS_MSG, robots: true };
}

function decodeTitle(b64) {
    if (!b64) return "";
    try {
        return Buffer.from(b64, "base64").toString("utf8").trim();
    } catch {
        return "";
    }
}

function stripTitleMarker(raw) {
    const lines = raw.split("\n");
    for (let i = 0; i < lines.length; i++) {
        const m = lines[i].trim().match(/^#\s+__WS_TITLE__(?:\s+([A-Za-z0-9+/=]+))?\s*$/);
        if (!m) continue;
        const title = decodeTitle(m[1] || "");
        lines.splice(i, 1);
        if (i < lines.length && lines[i].trim() === "") lines.splice(i, 1);
        return { title, text: lines.join("\n").trim() };
    }
    return { title: "", text: raw.trim() };
}

function firstHeadingTitle(text) {
    for (const line of text.split("\n")) {
        const m = line.trim().match(/^#\s+(.+?)\s*$/);
        if (m) {
            return m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replaceAll("**", "").trim().replace(/¶+$/, "").trim().slice(0, 200);
        }
    }
    return "";
}

async function markdownEntries() {
    const entries = [];
    let mdI = 0;
    for (const url of urls) {
        mdI++;
        if (mdI > 1) await delay(1000);
        const res = await runObscura([
            "--stealth", "--obey-robots", "fetch", url,
            "--dump", "markdown", "--eval", TITLE_EVAL,
            "--timeout", String(timeout), "-q",
        ]);
        if (res.code !== 0) {
            if (robotsHit(res.err)) {
                entries.push(robotsEntry(url));
                continue;
            }
            entries.push({ url, error: flat(res.err, 200) || "markdown fetch failed" });
            continue;
        }
        const parsed = stripTitleMarker(res.out.trim());
        let text = parsed.text;
        if (text) {
            const title = parsed.title || firstHeadingTitle(text);
            if (extractMax > 0 && text.length > extractMax) {
                text = text.slice(0, extractMax) + `\n\n[... truncated: showing ${extractMax} of ${text.length} characters ...]`;
            }
            entries.push({ title, url, eval: text });
            continue;
        }
        await delay(1000);
        const fb = await runObscura([
            "--stealth", "--obey-robots", "scrape", url,
            "--eval", STRIP_JS, "--format", "json", "--quiet", "--timeout", String(timeout),
        ]);
        let entry = null;
        if (fb.code !== 0) {
            entry = robotsHit(fb.err) ? robotsEntry(url) : { url, error: flat(fb.err, 200) || "text fallback failed" };
        } else {
            try {
                const first = (parseMaybeDouble(fb.out).results || [])[0];
                if (first && String(first.eval || "").trim()) {
                    entry = { title: first.title || "", url: first.url || url, eval: first.eval };
                } else {
                    let err = first ? first.error : "";
                    if (err && typeof err === "object") err = err.message || JSON.stringify(err);
                    err = flat(err || "", 200);
                    entry = err && robotsHit(err) ? robotsEntry(url) : { url, error: err || "empty markdown extraction; text fallback failed" };
                }
            } catch {
                entry = { url, error: "could not parse text fallback output" };
            }
        }
        entries.push(entry);
    }
    return { results: entries };
}

async function textResults() {
    const results = [];
    for (let i = 0; i < urls.length; i++) {
        const url = urls[i];
        if (i > 0) await delay(1000);
        const res = await runObscura([
            "--stealth", "--obey-robots", "scrape", url,
            "--eval", STRIP_JS, "--format", "json", "--quiet", "--timeout", String(timeout),
        ]);
        if (res.code !== 0) {
            results.push(robotsHit(res.err) ? robotsEntry(url) : { url, error: flat(res.err, 300) || `scrape failed (exit ${res.code})` });
            continue;
        }
        let payload;
        try {
            payload = parseMaybeDouble(res.out);
        } catch (e) {
            results.push({ url, error: `could not parse scrape output: ${flat(e.message || e, 160)}` });
            continue;
        }
        const first = (payload.results || [])[0];
        if (first && String(first.eval || "").trim()) {
            results.push({ title: first.title || "", url: first.url || url, eval: first.eval });
            continue;
        }
        let err = first ? first.error : "";
        if (err && typeof err === "object") err = err.message || JSON.stringify(err);
        err = flat(err || "", 300);
        const target = first?.url || url;
        results.push(err && robotsHit(err) ? robotsEntry(target) : { url: target, error: err || "scrape returned no result" });
    }
    return { results };
}

function bodyOf(entry) {
    const text = entry.eval;
    if (typeof text === "string" && text.trim()) return [text.trim(), null];
    let err = entry.error || entry.status || "no content returned";
    if (err && typeof err === "object") err = err.message || JSON.stringify(err);
    return ["", String(err).split(/\s+/).filter(Boolean).join(" ").slice(0, 200) || "no content returned"];
}

function slugify(url, index) {
    const clean = url
        .replace(/^[a-zA-Z]+:\/\//, "")
        .split("#")[0].split("?")[0].replace(/^\/+|\/+$/g, "")
        .normalize("NFKD").replace(/[^\x00-\x7F]/g, "");
    const slug = clean.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
    return `${String(index).padStart(2, "0")}-${slug.slice(0, 60).replace(/^-+|-+$/g, "") || "page"}`;
}

function formatResults(results) {
    const saved = [];
    const failed = [];
    const robotsURLs = [];
    results.forEach((entry, idx) => {
        const i = idx + 1;
        const url = entry.url || "";
        const title = (entry.title || "").trim() || "(untitled)";
        const [text, err] = bodyOf(entry);
        if (err) {
            if (entry.robots) robotsURLs.push(url);
            failed.push([url, err]);
        } else if (saveDir) {
            saved.push([i, title, url, text]);
        } else {
            process.stdout.write(`## ${title}\n${url}\n\n${text}\n\n`);
        }
    });

    if (saveDir && saved.length) {
        mkdirSync(saveDir, { recursive: true });
        const manifest = path.join(saveDir, "manifest.txt");
        const lines = [];
        for (const [i, title, url, text] of saved) {
            const fname = `${slugify(url, i)}.md`;
            const fpath = path.join(saveDir, fname);
            writeFileSync(fpath, `# ${title}\n\n> ${url}\n\n${text}\n`);
            lines.push(`${i}\t${title}\t${url}\t${text.length} chars\t${fpath}`);
        }
        for (const [url, err] of failed) lines.push(`-\tFAILED\t${url}\t-\t${err}`);
        writeFileSync(manifest, `${lines.join("\n")}\n`);
        process.stdout.write(`saved ${saved.length} page(s) to ${saveDir}\n`);
        process.stdout.write(`manifest: ${manifest}\n`);
        for (const line of lines) process.stdout.write(`  ${line}\n`);
    }

    for (const [url, err] of failed) {
        process.stdout.write(`[failed: ${url} — ${err}]\n`);
    }
    if (robotsURLs.length) {
        process.stderr.write(`ddg-read.mjs: robots.txt disallows ${robotsURLs.join(", ")} — refusing to fetch it. Do not work around this.\n`);
    }

    if (!saved.length && !results.length) {
        process.stderr.write("ddg-read.mjs: scrape returned no results\n");
        return 3;
    }
    if (robotsURLs.length) return 4;
    const ok = saveDir ? saved.length : results.filter((e) => bodyOf(e)[1] === null).length;
    if (ok === 0) {
        process.stderr.write("ddg-read.mjs: every URL failed\n");
        return 3;
    }
    return 0;
}

async function main() {
    const got = markdown ? await markdownEntries() : await textResults();
    if (got.code) return got.code;
    return formatResults(got.results);
}

main().then(
    (code) => process.exit(code ?? 0),
    (e) => { process.stderr.write(`ddg-read.mjs: ${e?.message || e}\n`); process.exit(3); },
);
