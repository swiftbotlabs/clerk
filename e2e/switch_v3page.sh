#!/usr/bin/env bash
# r16: switch which PayRunV3 the approval page (and every script that reads e2e/testnet_v3page.json: build_pages.sh, prerender.py,
# report_v2.py --v3, refresh_page_run.sh, refresh_fork.sh, sim_controls.sh) uses. Two instances exist:
#   reg1 = PayRunV3 0x1447... on the first, owner-curated VendorRegistry 0x4289...   (state kept as testnet_v3page-reg1.json)
#   reg2 = PayRunV3 on VendorRegistryV2 0x3164... (48 h timelock + verifier cancel)  (e2e/deploy_v3_reg2.sh -> testnet_v3page-reg2.json)
# The live pair is always e2e/testnet_v3page.json + e2e/reports/report-v3page.json; the other instance's pair keeps its -regN suffix.
# Switching = renaming the two pairs (reversible: switch_v3page.sh reg1 goes back). Read-only on chain: before switching it checks
# the target's PayRunV3 really reads the registry its file names, which kind that registry is, and that its run is HELD.
#   e2e/switch_v3page.sh reg2            then: e2e/build_pages.sh (V3_WITH=e2e/reports/report-v3page.json), deploy the page (TASK)
#   rehearsal on copies: DIR=<dir with testnet_v3page*.json + reports/> AEVUM_RPC=http://127.0.0.1:8555 CHAIN=440050 e2e/switch_v3page.sh reg2
set -euo pipefail
TO=${1:?usage: switch_v3page.sh reg1|reg2}; case "$TO" in reg1|reg2) ;; *) echo "reg1 or reg2"; exit 1;; esac
D=${DIR:-$(cd "$(dirname "$0")" && pwd)}; R=${AEVUM_RPC:-https://rpc-test.qday.info}
case "$R" in https://rpc-test.qday.info|http://127.0.0.1:*) ;; *) echo "RPC must be the public testnet RPC or a local fork"; exit 1;; esac
[ "$(cast chain-id --rpc-url "$R")" = "${CHAIN:-44005}" ] || { echo "wrong chain"; exit 1; }
LIVE=$D/testnet_v3page.json; LREP=$D/reports/report-v3page.json
for f in "$LIVE" "$LREP"; do [ -f "$f" ] && [ ! -L "$f" ] || { echo "$f missing or a symlink"; exit 1; }; done
lc() { tr 'A-F' 'a-f'; }
j() { python3 -c "import json,sys;print(json.load(open(sys.argv[1])).get(sys.argv[2],''))" "$1" "$2"; }
kind_of() {   # the instance a state file describes: reg2 when its registry is a VendorRegistryV2 (has delay()), else reg1
  local v3 reg; v3=$(j "$1" payrun_v3); reg=$(j "$1" registry)
  [[ "$v3" =~ ^0x[0-9a-fA-F]{40}$ && "$reg" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "bad state $1" >&2; return 1; }
  [ "$(cast call $v3 'registry()(address)' --rpc-url "$R" | lc)" = "$(echo $reg | lc)" ] || { echo "$1: PayRunV3 $v3 does not read $reg" >&2; return 1; }
  if cast call $reg 'delay()(uint64)' --rpc-url "$R" >/dev/null 2>&1; then echo reg2; else echo reg1; fi
}
CUR=$(kind_of "$LIVE"); echo "live now: $CUR (PayRunV3 $(j "$LIVE" payrun_v3), registry $(j "$LIVE" registry))"
if [ "$CUR" = "$TO" ]; then echo "SWITCH OK: $TO is already live (nothing changed)"; exit 0; fi
TS=$D/testnet_v3page-$TO.json; TR=$D/reports/report-v3page-$TO.json
for f in "$TS" "$TR"; do [ -f "$f" ] && [ ! -L "$f" ] || { echo "$f missing: deploy that instance first"; exit 1; }; done
[ "$(kind_of "$TS")" = "$TO" ] || { echo "$TS does not describe a $TO instance"; exit 1; }
[ "$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['payrun'].lower())" "$TR")" = "$(j "$TS" payrun_v3 | lc)" ] || { echo "$TR is the report of another contract"; exit 1; }
[ ! -e "$D/testnet_v3page-$CUR.json" ] && [ ! -e "$D/reports/report-v3page-$CUR.json" ] || { echo "testnet_v3page-$CUR.json (or its report) already exists: not overwriting"; exit 1; }
V3=$(j "$TS" payrun_v3); RUN=$(j "$TS" stage_run)
CAN=$(cast call $V3 'canExecute(uint256)(bool,uint256,uint8,uint64)' "$RUN" --rpc-url "$R" | head -3 | awk '{print $1}' | tr '\n' ' ')
case "$CAN" in "false 0 1 "|"false 0 2 ") echo "target $TO: PayRunV3 $V3 run $RUN is HELD ($CAN)";;
  *) [ "${ALLOW_NOT_HELD:-0}" = 1 ] && echo "target run $RUN not held ($CAN): ALLOW_NOT_HELD=1" || { echo "target run $RUN is not held ($CAN): refresh it first (or ALLOW_NOT_HELD=1)"; exit 1; };; esac
mv "$LIVE" "$D/testnet_v3page-$CUR.json"; mv "$LREP" "$D/reports/report-v3page-$CUR.json"
mv "$TS" "$LIVE"; mv "$TR" "$LREP"
[ "$(kind_of "$LIVE")" = "$TO" ] || { echo "SWITCH FAIL: live state is not $TO after the rename"; exit 1; }
echo "SWITCH OK: live = $TO (PayRunV3 $V3, registry $(j "$LIVE" registry)); the previous instance is in testnet_v3page-$CUR.json"
echo "next: e2e/build_pages.sh with V3_WITH=e2e/reports/report-v3page.json, check docs/app.js pins $V3, deploy the page; EXPECT_PAYRUN=$V3 for sim_page_check"
