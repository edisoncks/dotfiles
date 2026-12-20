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
// exit 0  ok (a failing individual URL is reported inline, not fatal)
// exit 2  DuckDuckGo-style bot challenge (not expected on ordinary pages)
// exit 3  all URLs failed, or obscura/parse failure
// exit 4  robots.txt disallows a requested URL — do not work around it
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
if (!/^\d+$/.test(String(timeout))) dieUsage("--timeout must be a positive integer");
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

function robotsRefusal(url, err) {
    process.stderr.write(`ddg-read.mjs: robots.txt disallows ${url} — refusing to fetch it. Do not work around this.\n`);
    for (const line of err.split("\n")) {
        if (/blocked by robots\.txt/i.test(line)) process.stderr.write(`${line}\n`);
    }
}

async function markdownEntries() {
    const entries = [];
    let mdI = 0;
    for (const url of urls) {
        mdI++;
        if (mdI > 1) await delay(1000);
        const res = await runObscura([
            "--stealth", "--obey-robots", "fetch", url,
            "--dump", "markdown", "--timeout", String(timeout), "-q",
        ]);
        if (res.code !== 0) {
            if (robotsHit(res.err)) {
                robotsRefusal(url, res.err);
                return { code: 4 };
            }
            entries.push({ url, error: flat(res.err, 200) || "markdown fetch failed" });
            continue;
        }
        const body = res.out;
        if (/\S/.test(body)) {
            const text0 = body.trim();
            let title = "";
            for (const line of text0.split("\n")) {
                const m = line.trim().match(/^#\s+(.+?)\s*$/);
                if (m) {
                    title = m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replaceAll("**", "").trim().replace(/¶+$/, "").trim().slice(0, 200);
                    break;
                }
            }
            let text = text0;
            if (extractMax > 0 && text.length > extractMax) {
                text = text.slice(0, extractMax) + `\n\n[... truncated: showing ${extractMax} of ${text.length} characters ...]`;
            }
            entries.push({ title, url, eval: text });
        } else {
            await delay(1000);
            const fb = await runObscura([
                "--stealth", "--obey-robots", "scrape", url,
                "--eval", STRIP_JS, "--format", "json", "--quiet", "--timeout", String(timeout),
            ]);
            let entry = null;
            if (fb.code === 0) {
                try {
                    const first = (parseMaybeDouble(fb.out).results || [{}])[0];
                    const t = (first.eval || "").trim();
                    if (t) entry = { title: first.title || "", url: first.url || url, eval: t };
                } catch { /* fall through to the failed entry */ }
            }
            entries.push(entry || { url, error: "empty markdown extraction; text fallback failed" });
        }
    }
    return { results: entries };
}

async function textResults() {
    const res = await runObscura([
        "--stealth", "--obey-robots", "scrape", ...urls,
        "--eval", STRIP_JS, "--format", "json", "--quiet", "--timeout", String(timeout),
    ]);
    if (res.code !== 0) {
        if (robotsHit(res.err)) {
            process.stderr.write("ddg-read.mjs: robots.txt disallows one of the requested URLs — refusing to fetch it. Do not work around this.\n");
            for (const line of res.err.split("\n")) {
                if (/blocked by robots\.txt/i.test(line)) process.stderr.write(`${line}\n`);
            }
            return { code: 4 };
        }
        process.stderr.write(`ddg-read.mjs: scrape failed (exit ${res.code}): ${flat(res.err, 300)}\n`);
        return { code: 3 };
    }
    try {
        const payload = parseMaybeDouble(res.out);
        return { results: payload.results || [] };
    } catch (e) {
        process.stderr.write(`ddg-read.mjs: could not parse scrape output: ${e.message}\n`);
        return { code: 3 };
    }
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
    results.forEach((entry, idx) => {
        const i = idx + 1;
        const url = entry.url || "";
        const title = (entry.title || "").trim() || "(untitled)";
        const [text, err] = bodyOf(entry);
        if (err) {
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

    if (!saved.length && !results.length) {
        process.stderr.write("ddg-read.mjs: scrape returned no results\n");
        return 3;
    }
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
