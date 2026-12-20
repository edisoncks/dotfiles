#!/usr/bin/env node
// ddg-search.mjs — web search through DuckDuckGo Lite using Obscura stealth mode.
// Part of the `websearch` skill; see ../SKILL.md.
//
// Results are titles/URLs/snippets only. They are LEADS, not answers:
// open the promising ones with ddg-read.mjs before relying on them.
//
// exit 0  ok (including "no results")
// exit 2  DuckDuckGo served a bot challenge — wait ~30s, do not loop.
//         Results from pages already fetched are still printed.
// exit 3  fetch/parse failure, or an unrecognised page
// exit 4  robots.txt disallows the search host — do not work around it
// exit 64 bad usage

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTRACT_JS = path.join(SCRIPT_DIR, "ddg-extract.js");

const BASE = (process.env.WEBSEARCH_BASE || "https://lite.duckduckgo.com/lite/").replace(/\/?$/, "/");
let pages = 1;
let max = null;
let timeout = 30;
let asJson = false;
let noAds = false;
let query = "";

function usage() {
    process.stdout.write(`usage: ddg-search.mjs "query" [options]

  --pages N      result pages to fetch (default 1; each page = 1 request)
  --max N        print at most N results (default: all)
  --no-ads       drop sponsored results
  --json         emit JSON instead of text
  --timeout S    per-request navigation timeout (default 30)
  -h, --help     this message

env:
  WEBSEARCH_BASE  search base URL (default https://lite.duckduckgo.com/lite/)
`);
}

function dieUsage(msg) {
    process.stderr.write(`ddg-search.mjs: ${msg}\ntry --help\n`);
    process.exit(64);
}

const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const needValue = (flag) => {
        if (i + 1 >= argv.length) dieUsage(`${flag} needs a value`);
        return argv[++i];
    };
    if (a === "--pages") pages = needValue(a);
    else if (a === "--max") max = needValue(a);
    else if (a === "--timeout") timeout = needValue(a);
    else if (a === "--no-ads") noAds = true;
    else if (a === "--json") asJson = true;
    else if (a === "-h" || a === "--help") { usage(); process.exit(0); }
    else if (a.startsWith("--")) dieUsage(`unknown option: ${a}`);
    else query = query ? `${query} ${a}` : a;
}

if (!query) dieUsage("no query given");
if (!/^\d+$/.test(String(pages)) || Number(pages) < 1) dieUsage("--pages must be a positive integer");
if (max !== null && !/^\d+$/.test(String(max))) dieUsage("--max must be a non-negative integer");
if (!/^\d+$/.test(String(timeout)) || Number(timeout) < 1) dieUsage("--timeout must be a positive integer");
pages = Number(pages); max = max === null ? null : Number(max); timeout = Number(timeout);

let extractJs;
try {
    extractJs = readFileSync(EXTRACT_JS, "utf8");
} catch {
    process.stderr.write(`ddg-search.mjs: missing ${EXTRACT_JS}\n`);
    process.exit(3);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const flat = (s, n) => String(s).replace(/\s+/g, " ").trim().slice(0, n);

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

async function main() {
    const enc = new URLSearchParams({ q: query }).toString();
    const records = [];
    let challengePage = 0;

    for (let pageI = 0; pageI < pages; pageI++) {
        const url = pageI === 0 ? `${BASE}?${enc}` : `${BASE}?${enc}&s=${pageI * 10}`;
        const res = await runObscura([
            "--stealth", "--obey-robots", "fetch", url,
            "--eval", extractJs, "--timeout", String(timeout), "-q",
        ]);
        if (res.code !== 0) {
            if (/blocked by robots\.txt/i.test(res.err)) {
                process.stderr.write(`ddg-search.mjs: robots.txt disallows ${BASE} — refusing to search. Do not work around this.\n`);
                return 4;
            }
            process.stderr.write(`ddg-search.mjs: fetch failed (exit ${res.code}): ${flat(res.err, 300)}\n`);
            return 3;
        }

        let record;
        try {
            record = parseMaybeDouble(res.out);
        } catch {
            process.stderr.write(`ddg-search.mjs: could not parse extractor output:\n${res.out.slice(0, 300)}\n`);
            return 3;
        }
        const state = record.state;
        if (state === "challenge") {
            if (records.length === 0) {
                process.stderr.write("ddg-search.mjs: DuckDuckGo served a bot challenge instead of results.\n");
                process.stderr.write("Wait ~30 seconds (it clears by itself), then try again — once, not in a loop.\n");
                return 2;
            }
            challengePage = pageI + 1;
            break;
        }
        records.push(record);
        if (state === "empty") break;
        if (pageI + 1 < pages) await delay(1000);
    }

    const states = records.map((r) => r.state || "unknown");
    const seen = new Set();
    const merged = [];
    for (const rec of records) {
        for (const r of rec.results || []) {
            if (seen.has(r.url)) continue;
            seen.add(r.url);
            merged.push(r);
        }
    }
    const usable = states.some((s) => s === "ok" || s === "empty");
    const sponsored = merged.filter((r) => r.sponsored).length;
    let shown = merged.filter((r) => !(noAds && r.sponsored));
    if (max !== null) shown = shown.slice(0, max);
    const sponsoredShown = shown.filter((r) => r.sponsored).length;

    let state = "ok";
    if (!usable) state = states.includes("unknown") ? "unknown" : "empty";
    else if (states.includes("unknown")) state = "partial";
    else if (!merged.length) state = "empty";

    if (asJson) {
        process.stdout.write(JSON.stringify({
            query, pages, pagesFetched: records.length, state,
            challenge: challengePage > 0,
            count: shown.length, found: merged.length,
            sponsored, results: shown,
        }, null, 2) + "\n");
    } else if (state === "empty") {
        process.stdout.write(`search "${query}": no results.\n`);
        process.stdout.write("Try different terms, drop operators, or fewer filters.\n");
    } else if (state === "unknown") {
        process.stdout.write(`search "${query}": unexpected page — could not confirm results.\n`);
        for (const rec of records) {
            if (rec.excerpt) process.stdout.write(`  excerpt: ${String(rec.excerpt).slice(0, 300)}\n`);
        }
        process.stdout.write("Re-inspect with: obscura --stealth --obey-robots fetch \"<search url>\" --dump html\n");
    } else {
        process.stdout.write(`search "${query}": ${shown.length} of ${merged.length} results (${records.length} page${records.length !== 1 ? "s" : ""}${noAds ? ", ads hidden" : ""})\n\n`);
        shown.forEach((r, idx) => {
            const tag = r.sponsored ? " [sponsored]" : "";
            process.stdout.write(`${idx + 1}. ${r.title}${tag}\n   ${r.url}\n`);
            if (r.snippet) {
                const snip = r.snippet.length > 280 ? r.snippet.slice(0, 277).replace(/\s+$/, "") + "..." : r.snippet;
                process.stdout.write(`   ${snip}\n`);
            }
            process.stdout.write("\n");
        });
        if (sponsoredShown && !noAds) {
            process.stdout.write(`(${sponsoredShown} sponsored result${sponsoredShown !== 1 ? "s" : ""} included; use --no-ads to hide)\n`);
        }
        if (state === "partial") {
            process.stdout.write("(one page came back unrecognised; remaining results shown)\n");
        }
        if (challengePage > 0) {
            process.stdout.write(`(paging stopped at page ${challengePage}: bot challenge)\n`);
        }
        process.stdout.write("Snippets are leads only — open the promising sources with ddg-read.mjs before using them as evidence.\n");
    }
    if (challengePage > 0) {
        process.stderr.write(`ddg-search.mjs: page ${challengePage} hit a bot challenge during paging; results from earlier pages are shown above.\n`);
        process.stderr.write("Wait ~30 seconds (it clears by itself), then retry the remaining pages — once, not in a loop.\n");
        return 2;
    }
    return usable ? 0 : 3;
}

main().then(
    (code) => process.exit(code ?? 0),
    (e) => { process.stderr.write(`ddg-search.mjs: ${e?.message || e}\n`); process.exit(3); },
);
