#!/usr/bin/env bash
# r18 live proof that the approval page's owner actions cost the approver's key no gas (Aevum's bundler sends them; the treasury
# smart account pays). Rejects the RETIRED PayRunV3 0x1447… run 3 (no money moves) from a local copy of the built page (docs/).
# Run only AFTER TASK 1208-1000 reported DONE (0x1447 is then history). Read-only except that one reject UserOperation.
#   KEYS=~/agent/secrets/aevum_testnet_keys.json e2e/gasless_live_proof.sh                       # real testnet
#   FORK=1 KEYS=... e2e/gasless_live_proof.sh                                                    # rehearsal: anvil fork + mock bundler
set -euo pipefail; cd "$(dirname "$0")/.."
KEYS=${KEYS:?testnet keys (owner)}
REPORT=${REPORT:-$( [ -f e2e/reports/report-v3page-reg1.json ] && echo e2e/reports/report-v3page-reg1.json || echo e2e/reports/report-v3page.json )}
PAYRUN=${PAYRUN:-0x1447B820a51bb83FC58fB13BF3b8c791361C682b}; export PAYRUN RUN=${RUN:-3}
# another target (e.g. the page's own held run) is for FORK rehearsals only: on testnet this script may only touch the retired 0x1447 run 3
[ "${FORK:-0}" = 1 ] || [ "$(echo "$PAYRUN" | tr A-F a-f)" = 0x1447b820a51bb83fc58fb13bf3b8c791361c682b ] || { echo "REFUSED: PAYRUN override is fork-only"; exit 1; }
grep -qi "\"payrun\": *\"$PAYRUN\"" "$REPORT" || { echo "REFUSED: $REPORT is not the $PAYRUN report"; exit 1; }
PORTS="8918"; [ "${FORK:-0}" = 1 ] && PORTS="8918 8555 8917"
for port in $PORTS; do ! ss -ltn | grep -q ":$port " || { echo "port $port busy"; exit 1; }; done
W=e2e/work/gasless-live; rm -rf "$W"; mkdir -p "$W"; cp -r docs "$W/docs"; cp "$REPORT" "$W/docs/report-reg1.json"
AP=; HP=; BP=; trap 'kill $AP $HP $BP 2>/dev/null' EXIT
Q="?report=report-reg1.json"
if [ "${FORK:-0}" = 1 ]; then
  anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --chain-id 440050 --port 8555 --silent & AP=$!
  for i in $(seq 1 100); do cast block-number --rpc-url http://127.0.0.1:8555 >/dev/null 2>&1 && break; sleep 0.3; done
  cast rpc anvil_mine 0x40 --rpc-url http://127.0.0.1:8555 >/dev/null
  (cd sandbox && PORT=8917 RPC=http://127.0.0.1:8555 MODE=${BUNDLER_MODE:-ok} node mock_bundler.mjs) > "$W/bundler.log" 2>&1 & BP=$!
  python3 -c "import sys;p=sys.argv[1]+'/index.html';s=open(p).read();o=\"connect-src 'self' https://rpc-test.qday.info\";assert o in s,'csp';s=s.replace(o,o+' http://127.0.0.1:8555 http://127.0.0.1:8917',1);open(p,'w').write(s)" "$W/docs"
  Q="$Q&chain=440050"; export CHAIN=440050
  # PM_OVERRIDE=<addr> (fork only): the fork page uses that paymaster (e.g. the real testnet one, present on the fork)
  if [ -n "${PM_OVERRIDE:-}" ]; then sed -i -E "s#(bundler: 'http://127.0.0.1:8917', paymaster: ')0x[0-9a-fA-F]{40}'#\\1${PM_OVERRIDE}'#" "$W/docs/app.js"; grep -q "paymaster: '${PM_OVERRIDE}'" "$W/docs/app.js" || { echo "PM_OVERRIDE not applied"; exit 1; }; fi
fi
grep -q "bundler.qday.info" "$W/docs/app.js" || { echo "REFUSED: the built page has no bundler path (rebuild docs/ from e280761 or later)"; exit 1; }
python3 -m http.server 8918 --bind 127.0.0.1 --directory "$W/docs" >/dev/null 2>&1 & HP=$!
sleep 1
NODE_PATH=${NODE_PATH:-/data/motion/node_modules:$PWD/sandbox/node_modules} CHROME_BIN=${CHROME_BIN:-/usr/bin/google-chrome} KEYS="$KEYS" OUT="$W" \
  PAGE_URL="http://127.0.0.1:8918/$Q#history" node e2e/video/gasless_live_proof.cjs | tee "$W/proof.log"
grep -q '^GASLESS LIVE PROOF OK' "$W/proof.log"
# real testnet only: record the proof for README / fill_v16.py
if [ "${FORK:-0}" != 1 ]; then
  python3 - "$W/proof.log" <<'PY'
import json, re, sys, datetime
m = re.search(r'^GASLESS LIVE PROOF OK: (0x[0-9a-fA-F]{64}) sent by (0x[0-9a-fA-F]{40})', open(sys.argv[1]).read(), re.M)
json.dump({"tx": m.group(1), "sender": m.group(2), "payrun": "0x1447B820a51bb83FC58fB13BF3b8c791361C682b", "run": 3, "action": "reject",
           "approver_gas_wei": 0, "date": datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%MZ')}, open('e2e/testnet_gasless.json', 'w'), indent=1)
print('wrote e2e/testnet_gasless.json')
PY
fi
