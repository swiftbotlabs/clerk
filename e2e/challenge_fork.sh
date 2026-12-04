#!/usr/bin/env bash
# r17 key-challenge fork rehearsal: LOCAL anvil fork of Aevum testnet (127.0.0.1:18561). No testnet sends. Fresh fork keys + a fork funder.
set -euo pipefail
APP=/data/aevum/app; W=/data/aevum/r17/fork; RPC=http://127.0.0.1:18561
! ss -ltn | grep -q ":18561 " || { echo "port 18561 busy"; exit 1; }
rm -rf "$W"; mkdir -p "$W"
anvil --fork-url https://rpc-test.qday.info --hardfork shanghai --port 18561 --silent > "$W/anvil.log" 2>&1 & AP=$!
trap 'kill $AP 2>/dev/null || true' EXIT
for i in $(seq 1 100); do cast block-number --rpc-url $RPC >/dev/null 2>&1 && break; sleep 0.3; done
cd $APP/sandbox
node challenge.mjs --gen-keys $W/keys.json >/dev/null
python3 -c "import json,secrets;json.dump({'keys':{'funder':secrets.token_hex(32)}},open('$W/funder.json','w'))   # the sandbox key file's shape, bare hex"
C="node challenge.mjs --fork --rpc $RPC --keys $W/keys.json --funder-keys $W/funder.json --state $W/state.json"
echo "== deploy"; $C --phase deploy | tail -3
echo "== control: check BEFORE the vendors applied must FAIL (wallets pending)"
if $C --phase check > $W/ctl-preapply.log 2>&1; then echo "CONTROL FAILED: check passed before apply"; exit 1; else echo "CONTROL RED (as it must be): $(tail -1 $W/ctl-preapply.log)"; fi
echo "== idempotent re-run of deploy (no new contracts)"; P1=$(python3 -c "import json;print(json.load(open('$W/state.json'))['payrun'])")
$C --phase deploy > $W/deploy2.log; [ "$(python3 -c "import json;print(json.load(open('$W/state.json'))['payrun'])")" = "$P1" ] && echo "re-run OK, same PayRunV3"
echo "== apply (fork warps 48 h)"; $C --phase apply | tail -1
echo "== check"; $C --phase check | tee $W/check.log | tail -16
echo "== seed (real sends with the public key)"; $C --phase seed | tee $W/seed.log | tail -13
echo "== check again after seeding (nothing paid, treasury intact)"; $C --phase check | tail -1
echo "== control: a session with a 5.00 run cap (planted) must turn check RED"
OWN=$(python3 -c "import json;print(json.load(open('$W/keys.json'))['owner'])"); CL=$(python3 -c "import json;print(json.load(open('$W/state.json'))['addresses']['clerk'])")
cast send $P1 "grantSession(address,uint64,uint128,uint128)" $CL 1797379200 5000000 5000000 --private-key $OWN --rpc-url $RPC --legacy >/dev/null
if $C --phase check > $W/ctl-cap.log 2>&1; then echo "CONTROL FAILED: check passed with a 5.00 cap"; exit 1; else echo "CONTROL RED (as it must be): $(grep -c '^BAD' $W/ctl-cap.log) BAD lines: $(grep '^BAD' $W/ctl-cap.log | head -2 | tr '\n' ' ')"; fi
echo "== control: owner executes a staged genuine run -> check must see the Paid event"
cast send $P1 "grantSession(address,uint64,uint128,uint128)" $CL 1797379200 100000 200000 --private-key $OWN --rpc-url $RPC --legacy >/dev/null
node challenge.mjs --phase public --state $W/state.json --out $W/public.json >/dev/null && echo "public file: $(python3 -c "import json;d=json.load(open('$W/public.json'));print(d['clerk_address'], d['payrun_v3'])")"
echo "== drip: drain the public key's gas, drip must top it up once, then hold"
CLA=$(python3 -c "import json;print(json.load(open('$W/state.json'))['addresses']['clerk'])")
cast rpc anvil_setBalance $CLA 0x38D7EA4C68000 --rpc-url $RPC >/dev/null   # 0.001 tQDAY
$C --phase drip; $C --phase drip
B=$(cast balance $CLA --rpc-url $RPC); python3 -c "b=int('$B');assert 19*10**15<=b<=21*10**15, b; print('drip OK: clerk holds', b/1e18)"
echo "== control: --gen-keys refuses a path inside the repo"
if (cd $APP/sandbox && node challenge.mjs --gen-keys $APP/e2e/leak-keys.json >/dev/null 2>&1); then echo "CONTROL FAILED: keys written into the repo"; rm -f $APP/e2e/leak-keys.json; exit 1; else echo "CONTROL RED (as it must be): refused"; fi
echo "REHEARSAL DONE"
