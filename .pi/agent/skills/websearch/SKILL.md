---
name: websearch
description: Search the web and read the sources behind the results, using Obscura stealth mode against DuckDuckGo Lite. Use when an answer depends on current or external information — library or API docs, versions and releases, error messages, prices, dates, news, or anything the user asks to look up — and whenever a claim needs a citable source.
---

# Web search

Two steps, always in this order: search, then open the sources. A search result
is a lead, never evidence.

Scripts live in `scripts/` next to this file. Resolve them relative to this
skill's directory.

## 1. Search

```bash
node scripts/ddg-search.mjs "python asyncio timeout pattern"
```

Options: `--pages N` (default 1 — each page is one request), `--max N`,
`--no-ads`, `--json`, `--timeout S`.

The output tells you the state of the search:

| state | meaning | what to do |
|---|---|---|
| results listed | normal | go to step 2 |
| no results | the query matched nothing | rephrase, drop operators |
| partial results | some pages could not be parsed | listed results are still leads; mention the gap if it matters |
| bot challenge (exit 2) | DuckDuckGo asked for a human | wait ~30 seconds once, then retry; if it repeats, tell the user instead of looping |
| unexpected page (exit 3) | markup changed or fetch failed | re-inspect with `--dump html` (see `references/ddg-lite-dom.md`) |
| robots disallowed (exit 4) | the search host forbids this path | stop. Do not try another host, another user agent, or more stealth |

Read every title and domain before picking. Prefer primary sources: official
documentation, the project's own repo or release notes, the vendor's page, the
paper itself. Treat aggregators, listicles and content farms as last resort.

Re-query rather than page deeper — page 2 of a fuzzy query mostly repeats page 1.
`site:`, quotes and narrower terms usually help more.

## 2. Open the sources through a delegated reader

**First opening action per source: attempt delegation before any direct
fetch.** For each source, your first page-opening action must be a delegation
attempt — a native subagent if your harness has one, otherwise its headless
CLI as a leaf reader (fallback tier 1 below). Do not fetch the page yourself
first, and do not skip the attempt because a direct fetch looks faster or
safer: move down the ladder only on *observed* failure of the attempt (see
fallback ladder). Running `ddg-read` yourself before any delegation attempt
is a protocol violation, however convenient.

Default: do not read pages into the main session's context. Spawn a subagent
— whatever mechanism your harness provides (subagent, task or
background-agent tool) — to fetch the page, read it, and return a bounded
evidence report. One subagent per URL, in parallel when the harness allows.
The leaf fetches the page itself; main does not pre-fetch opened sources to
disk before delegating (fetching in main is only for the fallback tiers and
for spot-checking a leaf's saved file afterwards).

Brief template (fill in the angles; adapt Goal/Find to the task — a question
to answer, or docs to extract for work the main agent will do next):

```text
Goal: <one sentence: the question to answer, or the work this page feeds>
URL: <page URL> (same-site linked pages only if the goal cannot be met from it)
Find: <the specific items needed: facts, endpoints, fields, values, code>
Search first for: <exact strings likely to be relevant>

Fetch: run `node scripts/ddg-read.mjs --markdown --save <your scratch dir>
<URL>` (resolve relative to this skill's directory), grep headings and your
search strings, read relevant slices — in ONE shell invocation if your tool
calls are ephemeral. Else use your harness's fetch/read tool. If neither
works, report "cannot fetch" — do not guess.
Tools: read-only (read, grep/sed/head via bash); write only in your scratch
dir. No edits, no delegation.

Return at most <cap> characters (default 2,500; raise toward 6,000 when the
main agent needs spec tables or code verbatim): the items in Find, each with
a verbatim quote or code block and a heading name or file:line anchor; exact
numbers/wording; end with "Not found:" plus any material gap. If the page
does not serve the goal, say so in one line and say what it covers instead.
```

Rules for the main session:

- Choose depth yourself. Two to five pages is normal for a factual question;
  one authoritative page is enough for a single fact or a definition.
- Prefer the pages behind the best titles over more searches.
- Spot-check the load-bearing quotes: when the subagent reports a persistent
  saved path, read the lines around its anchors yourself before relying on
  them. Otherwise rely on the verbatim quotes and name the URL in your answer.
- Fallback ladder when native delegation is unavailable or a report comes back
  empty, off-brief or `cannot fetch`. Work down it **in order**: attempt each
  tier before moving to the next. Move down only on *observed* failure of
  that tier (non-zero exit, timeout, empty or off-brief report, `cannot
  fetch`). Predicted slowness or unreliability is not a failure — do not
  substitute a lower tier on a forecast. Invocation errors are not leaf
  failures: if a headless run dies before the leaf starts (brief/report file
  not found, cwd/path mistake), fix the paths to absolute and retry the same
  tier once; descend only if the retry also fails, or the leaf itself
  reports `cannot fetch`/empty/off-brief. The ladder applies **per source
  URL**: a failure on one URL never demotes later URLs — each new source
  starts again at the highest tier.
  1. **Identify your host, then use its headless CLI.** Check your own tool
     list and system prompt first — seconds, no shell investigation:
     - A native subagent/task tool is present: you are in a harness with
       built-in delegation (e.g. Pocket). Use the delegation above; this
       ladder is not for you.
     - No native delegation tool: you are inside the bare harness CLI itself
       (e.g. Pi CLI), so its headless mode is same-harness by definition.
       Attempt it as a leaf reader:
       a. Write the brief template above to a scratch file, adding: "You are
          a leaf reader. Do not spawn agents or tasks. Use only bash and
          read."
       b. Run it headless, capturing output to a file. Pi example:
          `timeout 300 pi -p --no-session --no-mcp --no-skills
          --no-context-files --tools read,bash --thinking low
          @/abs/path/brief.txt > /abs/path/report.txt 2> /abs/path/err.txt`
          (other harnesses: check `<cli> --help` for the equivalent flags).
          Use absolute paths for brief, report and error files, especially
          in parallel: a leading `cd DIR && job1 & job2 &` binds the `cd`
          only to job1's subshell, so job2 runs in the original cwd and
          loses every relative path. Safe shape: `(job1 with absolute
          paths) & (job2 with absolute paths) & wait`. This is an ordinary
          subprocess — it works inside codemode bash calls too. Set your
          bash/codemode tool timeout above the inner timeout (≥360 s for
          the Pi example): fetching a large page plus slice reads takes
          minutes.
       c. Read back at most 3,000 characters of the report file — never the
          whole capture into your context.
     Do not skip this tier over cross-harness concerns once the second case
     matches: the same binary as your host never needs approval.
  2. **Never another vendor's CLI silently.** Approval is needed only when the
     binary's vendor differs from the host identified in rule 1. If only a
     different agent CLI is installed, ask the user first, naming the binary
     and model — another vendor's CLI changes account, billing and provider.
     No approval, no cross-harness run. Pocket-hosted sessions only: there a
     separate `pi` binary differs from the host (Pocket), so it falls under
     this rule.
  3. Fetch to a file yourself with `node scripts/ddg-read.mjs --save DIR <URL>`
     (Markdown by default), then grep the headings and `read` the relevant
     slices with offset/limit. A saved file holds the full page unless you
     also pass `--max-chars`.
- `node scripts/ddg-read.mjs` defaults to whole-page Markdown with nothing stripped
  (`--markdown` is the same thing, spelled out). `--text` opts into the older
  stripped plain-text extraction: shorter, but the strip can remove valid
  content, so use it only when brevity matters more than completeness.
  `--max-chars N` caps printed output (default 6000); `--save DIR` writes
  files plus a manifest instead of printing.
- A URL that fails — fetch error, robots refusal, or a subagent `cannot fetch`
  — is reported as such and does not spoil the other sources (the script still
  exits 4 when robots.txt refused any of them). Say so if it changes what you
  could verify.

## 3. Answer

- Answer from verified evidence — subagent reports, spot-checked where a
  saved file allows it — not from snippets, and not from a report you have
  reason to doubt: re-read that source yourself.
- Name the URLs you used, so the user can check them.
- If the sources disagree or you only found weak ones, say that plainly.
- Never present a snippet, or an obviously stale page, as settled fact.

## Etiquette

- One request per second at most; `--pages 1` unless more is genuinely needed.
- `--obey-robots` is always on in both scripts. If a site refuses, that is the
  answer: report it, never route around it.
- Keep volume as low as the question allows. This is a shared service.

## Beyond search

For screenshots, proxies, CDP sessions, or scraping many URLs at once, use the
`obscura` skill directly instead of the scripts here. The search hostname can be
overridden with `WEBSEARCH_BASE`.
