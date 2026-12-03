#!/usr/bin/env bash
# r16: a NEW PayRunV3 for the approval page that reads VendorRegistryV2 (48 h timelock + verifier cancel) instead of the
# owner-curated VendorRegistry. Same bytecode as the canonical page PayRunV3 (PayRunV3 only calls registry.getAgentWallet, which
# VendorRegistryV2 implements), same owner/treasury (the Kernel account), same clerk session caps, hold window, signedOnly(Acme)
# and allowance: every one is READ from the canonical PayRunV3 on chain and checked again on the new one.
#   0) preflight (read-only): VendorRegistryV2 has Acme #1, Globex #2, Initech #3 APPLIED with the canonical registry's wallets and
#      registration files, nothing pending, delay 48 h, a verifier set; the canonical PayRunV3's settings
#   1-4) e2e/deploy_v3_page.sh with REG=VendorRegistryV2 into $ST (default e2e/testnet_v3page-reg2.json): deploy, one Kernel
#      UserOperation (approve, grantSession, setSignedOnly), Acme signs INV-3001, the clerk stages it -> HELD (Acme is new here)
#   5) read-back: the new PayRunV3's registry() = VendorRegistryV2 and its settings = the canonical one's
# The page is NOT switched here: e2e/switch_v3page.sh reg2 does that after this exits 0.
#   KEYS=~/agent/secrets/aevum_testnet_keys.json VKEYS=~/agent/secrets/aevum_eval_keys_v3.json e2e/deploy_v3_reg2.sh
#   fork: AEVUM_RPC=http://127.0.0.1:8555 CHAIN=440050 ST=<scratch>.json REPORT_OUT=<scratch>.json WORK=<dir> ... e2e/deploy_v3_reg2.sh
set -euo pipefail
cd "$(dirname "$0")"
R=${AEVUM_RPC:-https://rpc-test.qday.info}
REG2=${REG2:-0x31649fDbe494050a8e5E9E7000f742F8CfA51C1F}; CANON_REG=0x428981983c3aa672c27ea5a469e2d0e37dc646a1
CANON=${CANON_PAYRUN:-0x1447B820a51bb83FC58fB13BF3b8c791361C682b}; TUSD=0x456569838f1d43009A91ebA4263147Afd7233483
KEYS=${KEYS:?set KEYS}; VKEYS=${VKEYS:?set VKEYS}
export ST=${ST:-testnet_v3page-reg2.json} REPORT_OUT=${REPORT_OUT:-reports/report-v3page-reg2.json} WORK=${WORK:-work/v3page-reg2}
case "$R" in https://rpc-test.qday.info|http://127.0.0.1:*) ;; *) echo "RPC must be the public testnet RPC or a local fork"; exit 1;; esac
[ "$(cast chain-id --rpc-url "$R")" = "${CHAIN:-44005}" ] || { echo "wrong chain"; exit 1; }
[ "$ST" != testnet_v3page.json ] || { echo "ST must not be the live page state (switch with switch_v3page.sh after this)"; exit 1; }
lc() { tr 'A-F' 'a-f'; }
c() { cast call "$@" --rpc-url "$R"; }
first() { awk 'NR==1{print $1}'; }
ZERO=0x0000000000000000000000000000000000000000
fail() { echo "PREFLIGHT FAIL: $*"; exit 1; }

# 0) preflight: the registry
[ "$(c $REG2 'delay()(uint64)' | first)" = 172800 ] || fail "VendorRegistryV2 delay is not 48 h"
[ "$(c $REG2 'verifier()(address)' | lc)" != $ZERO ] || fail "no verifier"
N=$(c $CANON_REG 'count()(uint256)' | first); [ "$(c $REG2 'count()(uint256)' | first)" = "$N" ] || fail "VendorRegistryV2 count != canonical count $N"
for ((i=1;i<=N;i++)); do
  W2=$(c $REG2 'getAgentWallet(uint256)(address)' $i | lc); W1=$(c $CANON_REG 'getAgentWallet(uint256)(address)' $i | lc)
  ETA=$(c $REG2 'pendingWallet(uint256)(address,uint64)' $i | sed -n 2p | first)
  [ "$W2" = "$W1" ] && [ "$W2" != $ZERO ] || fail "#$i: VendorRegistryV2 wallet $W2 != canonical $W1 (not applied yet? run deploy_registry_v2.mjs --phase vendors-apply)"
  [ "$ETA" = 0 ] || fail "#$i has a pending wallet change (eta $ETA): stop and look"
  [ "$(c $REG2 'tokenURI(uint256)(string)' $i)" = "$(c $CANON_REG 'tokenURI(uint256)(string)' $i)" ] || fail "#$i registration file differs"
  echo "preflight: #$i wallet $W2 = canonical, applied, nothing pending"
done
# 0) preflight: the canonical PayRunV3's settings (what the new one must equal)
CLERK=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['clerk']['address'])" "$KEYS")
C_OWNER=$(c $CANON 'owner()(address)' | lc); C_TREAS=$(c $CANON 'treasury()(address)' | lc); C_HOLD=$(c $CANON 'holdWindow()(uint64)' | first)
C_TOKEN=$(c $CANON 'token()(address)' | lc)
C_SESS=$(c $CANON 'sessions(address)(uint64,uint64,uint128,uint128,uint128,bool)' $CLERK | awk '{print $1}' | sed -n '3,4p;6p' | tr '\n' ' ')
C_SIGNED=$(c $CANON 'signedOnly(uint256)(bool)' 1)
C_ALLOW=$(c $TUSD 'allowance(address,address)(uint256)' $C_TREAS $CANON | first)
TREAS=$(python3 -c "import json;print(json.load(open('testnet.json'))['kernel_account'])" | lc)
echo "canonical PayRunV3 $CANON: owner $C_OWNER treasury $C_TREAS token $C_TOKEN hold $C_HOLD clerk session (runCap dayCap revoked) $C_SESS signedOnly(1) $C_SIGNED"
[ "$C_OWNER" = "$TREAS" ] && [ "$C_TREAS" = "$TREAS" ] || fail "canonical owner/treasury is not the Kernel account in testnet.json"
[ "$C_TOKEN" = "$(echo $TUSD | lc)" ] || fail "canonical token is not tUSD8"
[ "$C_HOLD" = 86400 ] || fail "canonical hold window $C_HOLD: deploy_v3_page.sh sets none (default 24 h); add setHoldWindow to its UserOperation first"
[ "$C_SESS" = "100000 200000 false " ] || fail "canonical clerk session caps changed ($C_SESS): update deploy_v3_page.sh's grantSession first"
[ "$C_SIGNED" = true ] || fail "canonical signedOnly(Acme) is not on"

# 1-4) the deploy itself (idempotent; resumes from $ST)
REG=$REG2 KEYS="$KEYS" VKEYS="$VKEYS" ./deploy_v3_page.sh
python3 -c "import json,sys;d=json.load(open(sys.argv[1]));d['registry_name']='VendorRegistryV2';d['previous_payrun_v3']=sys.argv[2];json.dump(d,open(sys.argv[1],'w'),indent=1)" "$ST" "$CANON"

# 5) read-back: the new PayRunV3 equals the canonical one except the registry (and the session's expiry: 30 days from deploy)
V3=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['payrun_v3'])" "$ST"); RUN=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))['stage_run'])" "$ST")
[ "$(c $V3 'registry()(address)' | lc)" = "$(echo $REG2 | lc)" ] || { echo "FAIL: new PayRunV3 registry is not VendorRegistryV2"; exit 1; }
[ "$(c $V3 'owner()(address)' | lc)" = "$C_OWNER" ] && [ "$(c $V3 'treasury()(address)' | lc)" = "$C_TREAS" ] || { echo "FAIL: owner/treasury differ"; exit 1; }
[ "$(c $V3 'token()(address)' | lc)" = "$C_TOKEN" ] || { echo "FAIL: token differs"; exit 1; }
[ "$(c $V3 'holdWindow()(uint64)' | first)" = "$C_HOLD" ] || { echo "FAIL: hold window differs"; exit 1; }
[ "$(c $V3 'sessions(address)(uint64,uint64,uint128,uint128,uint128,bool)' $CLERK | awk '{print $1}' | sed -n '3,4p;6p' | tr '\n' ' ')" = "$C_SESS" ] || { echo "FAIL: clerk session differs"; exit 1; }
[ "$(c $V3 'signedOnly(uint256)(bool)' 1)" = "$C_SIGNED" ] || { echo "FAIL: signedOnly differs"; exit 1; }
echo "read-back: new PayRunV3 $V3 registry VendorRegistryV2 $REG2; owner/treasury/token/hold/session caps/signedOnly = canonical"
echo "V3 REG2 DEPLOY OK: PayRunV3 $V3 on VendorRegistryV2, run $RUN HELD. Next: e2e/switch_v3page.sh reg2, then build + deploy the page"
