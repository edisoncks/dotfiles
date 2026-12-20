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
scripts/ddg-search.sh "python asyncio timeout pattern"
```

Options: `--pages N` (default 1 — each page is one request), `--max N`,
`--no-ads`, `--json`, `--timeout S`.

The output tells you the state of the search:

| state | meaning | what to do |
|---|---|---|
| results listed | normal | go to step 2 |
| no results | the query matched nothing | rephrase, drop operators |
| bot challenge (exit 2) | DuckDuckGo asked for a human | wait ~30 seconds once, then retry; if it repeats, tell the user instead of looping |
| unexpected page (exit 3) | markup changed or fetch failed | re-inspect with `--dump html` (see `references/ddg-lite-dom.md`) |
| robots disallowed (exit 4) | the search host forbids this path | stop. Do not try another host, another user agent, or more stealth |

Read every title and domain before picking. Prefer primary sources: official
documentation, the project's own repo or release notes, the vendor's page, the
paper itself. Treat aggregators, listicles and content farms as last resort.

Re-query rather than page deeper — page 2 of a fuzzy query mostly repeats page 1.
`site:`, quotes and narrower terms usually help more.

## 2. Open the sources through a delegated reader

Default: do not read pages into the main session's context. For each source,
spawn a subagent — whatever mechanism your harness provides (subagent, task or
background-agent tool) — to fetch the page, read it, and return a bounded
evidence report. One subagent per URL, in parallel when the harness allows.

Brief template (fill in the angles):

```text
Read and extract evidence from ONE page for a question. Do not fetch other URLs.

Question: <the original user question>
URL: <page URL>
Saved file (if any): <persistent path, or none>

Fetch, in this order:
1. If the saved file is readable, read it.
2. Else run this skill's scripts/ddg-read.sh --markdown --save <your scratch
   dir> <URL> (resolve the script relative to this skill's directory), then
   grep the headings and read the relevant slices. Do the fetch, grep and
   slice reads in ONE shell invocation if your tool calls are ephemeral.
3. Else use your harness's fetch/read tool on the URL.
4. If none of these works, report "cannot fetch" — do not guess.

Tools: read-only (read, and grep/sed/head via bash). No edits; write only
inside your scratch directory.

Return at most 2,500 characters:
- One line: what the page is (title, publisher or domain).
- The claims relevant to the question, each with a verbatim quote and a
  heading name or file:line anchor.
- Exact numbers, dates and wording preserved; the publication date if the
  page gives one.
- End with "Not stated:" plus any material gap.
If the page does not answer the question, say so in one line and say what it
covers instead.
```

Rules for the main session:

- Choose depth yourself. Two to five pages is normal for a factual question;
  one authoritative page is enough for a single fact or a definition.
- Prefer the pages behind the best titles over more searches.
- Spot-check the load-bearing quotes: when the subagent reports a persistent
  saved path, read the lines around its anchors yourself before relying on
  them. Otherwise rely on the verbatim quotes and name the URL in your answer.
- Fallback ladder when native delegation is unavailable or a report comes back
  empty, off-brief or `cannot fetch`:
  1. **Same-harness headless CLI as a leaf reader.** Run your own harness's CLI
     in non-interactive mode with the same brief added: "You are a leaf
     reader. Do not spawn agents or tasks. Use only bash and read." Pi
     example: `timeout 180 pi -p --no-session --no-mcp --no-skills
     --no-context-files --tools read,bash --thinking low @brief.txt` (other
     harnesses: check `<cli> --help` for the equivalent flags). In Pocket, the
     native subagent above is the same-harness path; invoking a separate `pi`
     binary there counts as cross-harness. Capture output to a file and read
     back at most 3,000 characters.
  2. **Never another vendor's CLI silently.** If only a different agent CLI is
     installed, ask the user first, naming the binary and model — another
     vendor's CLI changes account, billing and provider. No approval, no
     cross-harness run.
  3. Fetch to a file yourself with `scripts/ddg-read.sh --save DIR <URL>`
     (Markdown by default), then grep the headings and `read` the relevant
     slices with offset/limit. A saved file holds the full page unless you
     also pass `--max-chars`.
- `scripts/ddg-read.sh` defaults to whole-page Markdown with nothing stripped
  (`--markdown` is the same thing, spelled out). `--text` opts into the older
  stripped plain-text extraction: shorter, but the strip can remove valid
  content, so use it only when brevity matters more than completeness.
  `--max-chars N` caps printed output (default 6000); `--save DIR` writes
  files plus a manifest instead of printing.
- A URL that fails — fetch error, robots refusal, or a subagent `cannot fetch`
  — is reported as such and does not spoil the other sources. Say so if it
  changes what you could verify.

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
overridden with `WEBSEARCH_BASE` (used by the tests).
