#!/usr/bin/env bash
# Static build of the approval page (docs/), hosted at https://clerk.swiftbotlab.workers.dev/. Read-only until a wallet connects; no keys, no server.
#   e2e/build_pages.sh [v1 report.json]        V2_WITH=<report> merges a real clerk run on PayRunV2 into docs/report-v2.json
#   With e2e/testnet_v3page.json (e2e/deploy_v3_page.sh): the page also pins that PayRunV3 and shows its runs (docs/report-v3.json;
#   V3_WITH=<stage.py report> merges the clerk's own report for those runs, so each line shows its invoice text).
set -euo pipefail; cd "$(dirname "$0")/.."
mkdir -p docs/vendor
cp web/index.html docs/index.html; cp web/app.js docs/app.js;
# The source page's CSP also allows the LOCAL fork RPC (http://127.0.0.1:8555, used by e2e/hold_local.sh and page_fork.sh). The hosted
# build drops it; PAGES_DEV=1 keeps it (local tests only, never deployed).
if [ "${PAGES_DEV:-0}" != 1 ]; then
  python3 -c "import sys;p='docs/index.html';s=open(p).read();o=' http://127.0.0.1:8555';assert s.count(o)==1,'dev origin not found once';open(p,'w').write(s.replace(o,''))"
fi
cp web/sim.js docs/sim.js; cp web/vendor/viem-2.21.0.js docs/vendor/
cp "${1:-e2e/film/report3.json}" docs/report.json; touch docs/.nojekyll
python3 e2e/report_v2.py docs/report-v2.json ${V2_WITH:+--with "$V2_WITH"}
V3PAGE=${CLERK_V3PAGE:-e2e/testnet_v3page.json}; export CLERK_V3PAGE=$V3PAGE   # override only for a fork rehearsal
if [ -f "$V3PAGE" ]; then
  # pin the page's PayRunV3 in docs/app.js (the source keeps V3_PAGE = ''): exactly one marker, an address only
  python3 - <<'PY'
import json, re
import os
a = json.load(open(os.environ['CLERK_V3PAGE']))['payrun_v3']
assert re.fullmatch(r'0x[0-9a-fA-F]{40}', a), 'payrun_v3 is not an address'
p = 'docs/app.js'; s = open(p).read(); m = "const V3_PAGE = '';"
assert s.count(m) == 1, 'V3_PAGE marker not found once'
open(p, 'w').write(s.replace(m, f"const V3_PAGE = '{a}';"))
# the walkthrough box names the contract it runs on (app.js re-labels it live with links; this is the no-JS text)
p = 'docs/index.html'; s = open(p).read(); m = '<span id="simContract">PayRunV2</span>'
assert s.count(m) == 1, 'simContract marker not found once'
open(p, 'w').write(s.replace(m, '<span id="simContract">PayRunV3</span>'))
PY
  python3 e2e/report_v2.py docs/report-v3.json --v3 ${V3_WITH:+--with "$V3_WITH"}
else
  rm -f docs/report-v3.json
fi
# r17 key challenge page (docs/key/): only once the challenge is deployed (e2e/testnet_challenge_public.json = challenge.mjs --phase public).
# The data file keeps public values only; sandbox/key_page_data.mjs refuses a key that is not the clerk's.
KC=${CLERK_CHALLENGE:-e2e/testnet_challenge_public.json}
rm -rf docs/key
if [ -f "$KC" ]; then
  mkdir -p docs/key && cp web/key/index.html web/key/key.js docs/key/
  KCA=$(realpath "$KC"); (cd sandbox && node key_page_data.mjs "$KCA" ../docs/key/challenge.json)
  # Paid-event baseline {count, last_block} so the page only pages the RPC from there (it caps eth_getLogs at 1000 blocks). Needs the
  # network; without it the page counts from the deploy block itself (slower, same result).
  (cd sandbox && node key_paid_baseline.mjs ../docs/key/challenge.json ../docs/key/paid_baseline.json) || { echo "WARN: no paid baseline"; rm -f docs/key/paid_baseline.json; }
fi
# Response headers for Cloudflare static assets (the page also carries the same CSP as a meta tag; frame-ancestors only works here)
cat > docs/_headers <<'EOF'
/*
  Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://rpc-test.qday.info https://explorer-test.qday.info https://bundler.qday.info; base-uri 'none'; form-action 'none'; object-src 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  X-Frame-Options: DENY
EOF
python3 e2e/prerender.py docs/index.html
if [ "${PAGES_DEV:-0}" != 1 ] && grep -n '127\.0\.0\.1\|localhost' docs/index.html docs/_headers; then echo "FAIL: a local origin is in the production page's CSP"; exit 1; fi
echo "docs/ ready: index.html + app.js + report.json ($(python3 -c "import json;print(json.load(open('docs/report.json'))['payrun'])")) + report-v2.json$([ -f docs/report-v3.json ] && echo ' + report-v3.json (PayRunV3 pinned)') + _headers"
