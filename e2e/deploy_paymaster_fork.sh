#!/usr/bin/env bash
# r19 FORK ONLY: deploys contracts/src/Tusd8Paymaster.sol on a LOCAL anvil fork (refuses any other RPC) from the impersonated
# address 0x…a19d at nonce 0, so it lands at the address web/app.js pins for chain 440050 (0xf67f8bAe…E960). Then: EntryPoint
# deposit + stake, allow-list the treasury Kernel account, and (fork-only shortcut, impersonating the account) the treasury's
# tUSD8 approval to the paymaster. On testnet the approval is a Kernel UserOperation (r19/TASK-paymaster-deploy.md).
#   RPC=http://127.0.0.1:8565 e2e/deploy_paymaster_fork.sh
set -euo pipefail; cd "$(dirname "$0")/.."
R=${RPC:?local fork RPC}; case "$R" in http://127.0.0.1:*) ;; *) echo "REFUSED: fork RPC only"; exit 1;; esac
[ "$(cast chain-id --rpc-url "$R")" = 440050 ] || [ "${ALLOW_44005_FORK:-0}" = 1 ] || { echo "REFUSED: chain id is not the 440050 fork"; exit 1; }
D=0x000000000000000000000000000000000000a19d; WANT=0xf67f8bAe34eF6638b1A503770d239A50B2e9E960
EP=0x0000000071727De22E5E9d8BAf0edAc6f37da032; T=0x456569838f1d43009A91ebA4263147Afd7233483; TR=0xc0bC2ab048dCa250417bEaFf6B68A222a4ae2d1C
PRICE=${PRICE:-1000000}; CAP=${CAP:-10000000000000000}; OVERHEAD=${OVERHEAD:-35000}
[ "$(cast nonce $D --rpc-url "$R")" = 0 ] || { echo "deployer nonce is not 0"; exit 1; }
cast rpc anvil_setBalance $D 0x1BC16D674EC80000 --rpc-url "$R" >/dev/null
cast rpc anvil_impersonateAccount $D --rpc-url "$R" >/dev/null
(cd contracts && forge create src/Tusd8Paymaster.sol:Tusd8Paymaster --rpc-url "$R" --unlocked --from $D --broadcast \
  --constructor-args $EP $T $D $PRICE $CAP $OVERHEAD) | grep -E 'Deployed to|Transaction hash'
[ "$(cast codesize $WANT --rpc-url "$R")" -gt 0 ] || { echo "paymaster not at $WANT"; exit 1; }
s() { cast send --unlocked --from $D --rpc-url "$R" "$@" >/dev/null; }
s $WANT 'deposit()' --value 0.05ether
s $WANT 'addStake(uint32)' 86400 --value 0.1ether
s $WANT 'setAllowed(address,bool)' $TR true
cast rpc anvil_impersonateAccount $TR --rpc-url "$R" >/dev/null   # setup shortcut (fork only); its gas is spent before any measurement
cast send --unlocked --from $TR --rpc-url "$R" $T 'approve(address,uint256)' $WANT 100000 >/dev/null
cast rpc anvil_stopImpersonatingAccount $TR --rpc-url "$R" >/dev/null
echo "PAYMASTER $WANT deposit $(cast call $EP 'balanceOf(address)(uint256)' $WANT --rpc-url "$R") allowed $(cast call $WANT 'allowed(address)(bool)' $TR --rpc-url "$R") allowance $(cast call $T 'allowance(address,address)(uint256)' $TR $WANT --rpc-url "$R")"
