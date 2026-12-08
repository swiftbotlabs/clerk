#!/usr/bin/env bash
# r19 PAYMASTER: as page_fork_gasless.sh, plus Tusd8Paymaster on the fork (e2e/deploy_paymaster_fork.sh, at the address web/app.js
# pins for chain 440050). The owner REJECTS held run 1 on the page; Aevum's (mock) bundler sends it and the paymaster pays the gas,
# charging the treasury in tUSD8 (e2e/video/fork_page_check_paymaster.cjs). EXPECT=nopm pauses the paymaster first = the positive
# control (the page must fall back to the treasury paying tQDAY and say so). Own ports: anvil 8565, mock bundler 8927, page 8928
# PAUSE=1 with EXPECT=pm must FAIL (control for the check itself). (the scratch build's app.js/CSP are pointed at them; docs/ and web/ are NOT touched). No testnet sends.
#   KEYS=~/agent/secrets/aevum_testnet_keys.json VKEYS=~/agent/secrets/aevum_eval_keys_v3.json e2e/page_fork_paymaster.sh
set -euo pipefail; cd "$(dirname "$0")/.."
KEYS=${KEYS:?testnet keys (owner, clerk)}; VKEYS=${VKEYS:?V3 eval keys (vendor1)}
AP_PORT=8565; BP_PORT=8927; HP_PORT=8928; RPC=http://127.0.0.1:$AP_PORT
for port in $AP_PORT $BP_PORT $HP_PORT; do ! ss -ltn | grep -q ":$port " || { echo "port $port busy"; exit 1; }; done
W=e2e/work/paymasterfork; rm -rf "$W"; mkdir -p "$W"
anvil --fork-url "${AEVUM_RPC_UPSTREAM:-https://rpc-test.qday.info}" --hardfork shanghai --chain-id 440050 --port $AP_PORT --silent & AP=$!
HP=; BP=; trap 'kill $AP $HP $BP 2>/dev/null' EXIT
for i in $(seq 1 100); do cast block-number --rpc-url $RPC >/dev/null 2>&1 && break; sleep 0.3; done
cast rpc anvil_mine 0x40 --rpc-url $RPC >/dev/null     # anvil's gas oracle down to ~1 gwei
AEVUM_RPC=$RPC CHAIN=440050 ST=work/paymasterfork/state.json WORK=work/paymasterfork/inv REPORT_OUT=work/paymasterfork/report.json KEYS="$KEYS" VKEYS="$VKEYS" e2e/deploy_v3_page.sh | tee "$W/deploy.log"
V3=$(python3 -c "import json;print(json.load(open('$W/state.json'))['payrun_v3'])")
RPC=$RPC e2e/deploy_paymaster_fork.sh | tee "$W/paymaster.log"
PM=$(grep -o '^PAYMASTER 0x[0-9a-fA-F]\{40\}' "$W/paymaster.log" | cut -d' ' -f2)
grep -q "paymaster: '$PM'" web/app.js || { echo "web/app.js does not pin $PM for 440050"; exit 1; }
if [ "${EXPECT:-pm}" = nopm ] || [ "${PAUSE:-0}" = 1 ]; then cast rpc anvil_impersonateAccount 0x000000000000000000000000000000000000a19d --rpc-url $RPC >/dev/null
  cast send --unlocked --from 0x000000000000000000000000000000000000a19d --rpc-url $RPC "$PM" 'setPaused(bool)' true >/dev/null; echo "control: paymaster paused"; fi
B=$W/build; mkdir -p "$B/e2e" "$B/web" && cp -r web/. "$B/web/" && cp e2e/build_pages.sh e2e/prerender.py e2e/report_v2.py e2e/testnet.json e2e/testnet_v2.json "$B/e2e/"
mkdir -p "$B/e2e/film" && cp e2e/film/report3.json "$B/e2e/film/"
(cd "$B" && AEVUM_RPC=$RPC PAGES_DEV=1 CLERK_V3PAGE="$PWD/../state.json" V3_WITH="$PWD/../report.json" bash e2e/build_pages.sh) | tail -3
DEVDOCS=$B/docs
grep -q "const V3_PAGE = '$V3';" "$DEVDOCS/app.js" || { echo "V3_PAGE not pinned in the built app.js"; exit 1; }
# scratch build only: point the 440050 entry and the CSP at this script's ports
python3 - "$DEVDOCS" $AP_PORT $BP_PORT <<'PY'
import sys; d, ap, bp = sys.argv[1:4]
p = d + '/app.js'; s = open(p).read()
a = "rpc: 'http://127.0.0.1:8555', explorer: null, bundler: 'http://127.0.0.1:8917'"
assert s.count(a) == 1, '440050 entry not found once'
s = s.replace(a, f"rpc: 'http://127.0.0.1:{ap}', explorer: null, bundler: 'http://127.0.0.1:{bp}'"); open(p, 'w').write(s)
p = d + '/index.html'; s = open(p).read(); o = "connect-src 'self' https://rpc-test.qday.info"; assert o in s, 'csp'
s = s.replace(o, o + f' http://127.0.0.1:{ap} http://127.0.0.1:{bp}', 1); open(p, 'w').write(s)
PY
(cd sandbox && PORT=$BP_PORT RPC=$RPC MODE=${BUNDLER_MODE:-ok} node mock_bundler.mjs) > "$W/bundler.log" 2>&1 & BP=$!
python3 -m http.server $HP_PORT --bind 127.0.0.1 --directory "$DEVDOCS" >/dev/null 2>&1 & HP=$!
sleep 1
NODE_PATH=${NODE_PATH:-/data/motion/node_modules:$PWD/sandbox/node_modules} CHROME_BIN=${CHROME_BIN:-/usr/bin/google-chrome} KEYS="$KEYS" V3_ADDR="$V3" PM="$PM" OUT="$W" \
  RPC=$RPC PAGE_URL="http://127.0.0.1:$HP_PORT/?chain=440050" EXPECT=${EXPECT:-pm} node e2e/video/fork_page_check_paymaster.cjs | tee "$W/check.log"
grep -q "^PAYMASTER FORK CHECK OK" "$W/check.log"
