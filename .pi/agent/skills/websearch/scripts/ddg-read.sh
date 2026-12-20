#!/usr/bin/env bash
# ddg-read.sh — open result pages and get their real content.
# Part of the `websearch` skill; see ../SKILL.md.
#
# Default extraction is obscura's whole-page Markdown dump (--dump markdown),
# with nothing stripped: links, tables and code survive, and so do cookie
# banners and navigation. Stripping was measured to delete valid content on
# real pages (a page title inside <header>, a data-source <footer> inside
# <main>, chart <svg> text, an aria-hidden data table), so brevity is opt-in:
#
# --text selects the older variant: innerText after stripping boilerplate
# (nav/header/footer/aside/form/scripts), preferring <main>/<article> when
# present. It is shorter and its first line is prose, but the strip can
# remove valid content.
#
# A URL whose Markdown dump is empty falls back to the text extraction.
#
# exit 0  ok (a failing individual URL is reported inline, not fatal)
# exit 2  DuckDuckGo-style bot challenge (not expected on ordinary pages)
# exit 3  all URLs failed, or obscura/parse failure
# exit 4  robots.txt disallows a requested URL — do not work around it
# exit 64 bad usage

set -uo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

MAX_CHARS=6000
MAX_SET=0
MARKDOWN=1
SAVE_DIR=""
TIMEOUT=40
URLS=()

usage() {
  cat <<'EOF'
usage: ddg-read.sh [options] URL [URL...]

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
EOF
}

die_usage() { echo "ddg-read.sh: $1" >&2; echo "try --help" >&2; exit 64; }

while [ $# -gt 0 ]; do
  case "$1" in
    --max-chars) [ $# -ge 2 ] || die_usage "--max-chars needs a value"; MAX_CHARS="$2"; MAX_SET=1; shift 2 ;;
    --save)      [ $# -ge 2 ] || die_usage "--save needs a directory"; SAVE_DIR="$2"; shift 2 ;;
    --timeout)   [ $# -ge 2 ] || die_usage "--timeout needs a value"; TIMEOUT="$2"; shift 2 ;;
    --markdown)  MARKDOWN=1; shift ;;
    --text)      MARKDOWN=0; shift ;;
    -h|--help)   usage; exit 0 ;;
    --*)         die_usage "unknown option: $1" ;;
    *)           URLS+=("$1"); shift ;;
  esac
done

[ "${#URLS[@]}" -ge 1 ] || die_usage "no URL given"
case "$MAX_CHARS" in ''|*[!0-9]*) die_usage "--max-chars must be a positive integer" ;; esac
case "$TIMEOUT"   in ''|*[!0-9]*) die_usage "--timeout must be a positive integer" ;; esac
[ "$MAX_CHARS" -ge 200 ] || die_usage "--max-chars must be at least 200"
command -v obscura >/dev/null 2>&1 || { echo "ddg-read.sh: obscura not found on PATH" >&2; exit 3; }

# Printed output is capped at --max-chars (default 6000). A saved file is read
# back locally with offset/limit, so it holds the full extracted text (0 = no
# in-page truncation) unless the caller set --max-chars explicitly.
EXTRACT_MAX="$MAX_CHARS"
if [ -n "$SAVE_DIR" ] && [ "$MAX_SET" -eq 0 ]; then
  EXTRACT_MAX=0
fi

# Strip boilerplate, prefer the main content region, then truncate in-page so
# we only transfer what we need.
STRIP_JS='(() => {
  document.querySelectorAll("script,style,noscript,svg,iframe,nav,header,footer,aside,form,button,[role=navigation],[role=banner],[aria-hidden=\"true\"]").forEach(e => e.remove());
  const main = document.querySelector("main, article, [role=main]") || document.body;
  let t = (main.innerText || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!t) t = (document.body.innerText || "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!t) return "(no readable text extracted from this page)";
  if (__MAX__ > 0 && t.length > __MAX__) {
    const full = t.length;
    t = t.slice(0, __MAX__) + "\n\n[... truncated: showing __MAX__ of " + full + " characters ...]";
  }
  return t;
})()'
STRIP_JS="${STRIP_JS//__MAX__/$EXTRACT_MAX}"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Markdown path (the default): dump the whole page, then normalise entries
# to the scrape JSON shape the formatter at the bottom consumes.
if [ "$MARKDOWN" -eq 1 ]; then
  : > "$TMP/md-entries.jsonl"
  md_i=0
  for md_url in "${URLS[@]}"; do
    md_i=$((md_i + 1))
    [ "$md_i" -gt 1 ] && sleep 1
    mrc=0
    mout="$(obscura --stealth --obey-robots fetch "$md_url" --dump markdown --timeout "$TIMEOUT" -q 2>"$TMP/mderr")" || mrc=$?
    if [ "$mrc" -ne 0 ]; then
      if grep -qi 'Blocked by robots.txt' "$TMP/mderr"; then
        echo "ddg-read.sh: robots.txt disallows $md_url — refusing to fetch it. Do not work around this." >&2
        grep -i 'Blocked by robots.txt' "$TMP/mderr" >&2
        exit 4
      fi
      python3 - "$md_url" "$(tr '\n' ' ' <"$TMP/mderr" | head -c 200)" >> "$TMP/md-entries.jsonl" <<'PY'
import json, sys
print(json.dumps({"url": sys.argv[1], "error": sys.argv[2].strip() or "markdown fetch failed"}))
PY
      continue
    fi
    printf '%s' "$mout" > "$TMP/body.md"
    if grep -q '[^[:space:]]' "$TMP/body.md"; then
      python3 - "$md_url" "$TMP/body.md" "$EXTRACT_MAX" >> "$TMP/md-entries.jsonl" <<'PY'
import json, re, sys
url, path, max_chars = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(path).read().strip()
title = ""
for line in text.splitlines():
    m = re.match(r"#\s+(.+?)\s*$", line.strip())
    if m:
        title = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", m.group(1)).replace("**", "").strip().rstrip("¶").strip()[:200]
        break
if max_chars > 0 and len(text) > max_chars:
    text = text[:max_chars] + f"\n\n[... truncated: showing {max_chars} of {len(text)} characters ...]"
print(json.dumps({"title": title, "url": url, "eval": text}))
PY
    else
      sleep 1
      fb_rc=0
      fb_out="$(obscura --stealth --obey-robots scrape "$md_url" --eval "$STRIP_JS" --format json --quiet --timeout "$TIMEOUT" 2>"$TMP/mderr")" || fb_rc=$?
      if [ "$fb_rc" -eq 0 ] && printf '%s' "$fb_out" | python3 -c '
import json, sys
data = json.load(sys.stdin)
r = (data.get("results") or [{}])[0]
t = (r.get("eval") or "").strip()
if not t:
    sys.exit(1)
print(json.dumps({"title": r.get("title") or "", "url": r.get("url") or sys.argv[1], "eval": t}))
' "$md_url" >> "$TMP/md-entries.jsonl"; then
        :
      else
        python3 -c 'import json, sys; print(json.dumps({"url": sys.argv[1], "error": "empty markdown extraction; text fallback failed"}))' "$md_url" >> "$TMP/md-entries.jsonl"
      fi
    fi
  done
  python3 - "$TMP/md-entries.jsonl" "$TMP/out.json" <<'PY'
import json, sys
entries = [json.loads(line) for line in open(sys.argv[1]) if line.strip()]
json.dump({"results": entries}, open(sys.argv[2], "w"))
PY
else
out="$(obscura --stealth --obey-robots scrape "${URLS[@]}" \
         --eval "$STRIP_JS" --format json --quiet --timeout "$TIMEOUT" 2>"$TMP/err")"
rc=$?

if [ "$rc" -ne 0 ]; then
  if grep -qi 'Blocked by robots.txt' "$TMP/err"; then
    echo "ddg-read.sh: robots.txt disallows one of the requested URLs — refusing to fetch it. Do not work around this." >&2
    grep -i 'Blocked by robots.txt' "$TMP/err" >&2
    exit 4
  fi
  echo "ddg-read.sh: scrape failed (exit $rc): $(tr '\n' ' ' <"$TMP/err" | head -c 300)" >&2
  exit 3
fi

printf '%s' "$out" > "$TMP/out.json"
fi

python3 - "$TMP/out.json" "$SAVE_DIR" "$MAX_CHARS" <<'PY'
import json, os, re, sys, unicodedata

path, save_dir, max_chars = sys.argv[1], sys.argv[2], int(sys.argv[3])

try:
    with open(path) as fh:
        payload = json.load(fh)
except Exception as exc:  # noqa: BLE001 - report, do not crash the caller
    print(f"ddg-read.sh: could not parse scrape output: {exc}", file=sys.stderr)
    sys.exit(3)

results = payload.get("results") or []


def body_of(entry):
    """Return (text, error). Tolerant of the shapes obscura may return."""
    text = entry.get("eval")
    if isinstance(text, str) and text.strip():
        return text.strip(), None
    err = entry.get("error") or entry.get("status") or "no content returned"
    if isinstance(err, dict):
        err = err.get("message") or json.dumps(err)
    # Error chains from the browser engine can be enormous; keep them readable.
    return "", " ".join(str(err).split())[:200] or "no content returned"


def slugify(url, index):
    url = re.sub(r"^[a-zA-Z]+://", "", url)
    url = url.split("#")[0].split("?")[0].strip("/")
    url = unicodedata.normalize("NFKD", url).encode("ascii", "ignore").decode()
    slug = re.sub(r"[^A-Za-z0-9]+", "-", url).strip("-").lower()
    return f"{index:02d}-{slug[:60].strip('-') or 'page'}"


saved, failed = [], []
for i, entry in enumerate(results, 1):
    url = entry.get("url", "")
    title = (entry.get("title") or "").strip() or "(untitled)"
    text, err = body_of(entry)
    if err:
        failed.append((url, err))
        continue
    if save_dir:
        saved.append((i, title, url, text))
    else:
        print(f"## {title}")
        print(url)
        print()
        print(text)
        print()

if save_dir and saved:
    os.makedirs(save_dir, exist_ok=True)
    manifest = os.path.join(save_dir, "manifest.txt")
    lines = []
    for i, title, url, text in saved:
        fname = slugify(url, i) + ".md"
        fpath = os.path.join(save_dir, fname)
        with open(fpath, "w") as fh:
            fh.write(f"# {title}\n\n> {url}\n\n{text}\n")
        lines.append(f"{i}\t{title}\t{url}\t{len(text)} chars\t{fpath}")
    for url, err in failed:
        lines.append(f"-\tFAILED\t{url}\t-\t{err}")
    with open(manifest, "w") as fh:
        fh.write("\n".join(lines) + "\n")
    print(f"saved {len(saved)} page(s) to {save_dir}")
    print(f"manifest: {manifest}")
    for line in lines:
        print("  " + line)

for url, err in failed:
    print(f"[failed: {url} — {err}]")

if not saved and not results:
    print("ddg-read.sh: scrape returned no results", file=sys.stderr)
    sys.exit(3)

ok = len(saved) if save_dir else sum(1 for e in results if body_of(e)[1] is None)
if ok == 0:
    print("ddg-read.sh: every URL failed", file=sys.stderr)
    sys.exit(3)
PY
exit $?
