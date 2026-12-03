#!/usr/bin/env python3
"""r16: rewrite the README's canonical set for the approval page's PayRunV3 on VendorRegistryV2 (after e2e/switch_v3page.sh reg2).
Reads the address and deploy tx from e2e/testnet_v3page.json (must be the reg2 instance) and edits README.md in place. Every anchor
must be found exactly once, else nothing is written (fail closed). Idempotent: a second run finds the new text and exits 0.
    python3 e2e/readme_reg2.py --date "5 Dec 2026" [--verified "yes (5 Dec 2026)"]   (--verified: what verify_explorer_v3.sh --status said)
"""
import argparse, json, re, sys
from pathlib import Path

APP = Path(__file__).resolve().parent.parent
EX = "https://explorer-test.qday.info"
OLD_V3, OLD_REG, REG2 = "0x1447B820a51bb83FC58fB13BF3b8c791361C682b", "0x428981983c3aa672c27ea5a469e2d0e37dc646a1", "0x31649fDbe494050a8e5E9E7000f742F8CfA51C1F"

ap = argparse.ArgumentParser()
ap.add_argument("--date", required=True, help='e.g. "5 Dec 2026"')
ap.add_argument("--verified", default="submitted (see `verify_explorer_v3.sh --status`)")
ap.add_argument("--state", default=str(APP / "e2e/testnet_v3page.json"))
ap.add_argument("--readme", default=str(APP / "README.md"))
a = ap.parse_args()
if not re.fullmatch(r"\d{1,2} (Nov|Dec) 2026", a.date): sys.exit("--date like '5 Dec 2026'")
if not re.fullmatch(r"[A-Za-z0-9 ()`._,/-]{1,80}", a.verified): sys.exit("--verified: plain text only")
st = json.loads(Path(a.state).read_text())
v3, tx = st.get("payrun_v3", ""), st.get("payrun_v3_deploy_tx", "")
if not (re.fullmatch(r"0x[0-9a-fA-F]{40}", v3) and re.fullmatch(r"0x[0-9a-fA-F]{64}", tx)): sys.exit("state: payrun_v3 / deploy tx missing")
if st.get("registry", "").lower() != REG2.lower() or v3.lower() == OLD_V3.lower():
    sys.exit("state is not the VendorRegistryV2 instance: run e2e/switch_v3page.sh reg2 first")
p = Path(a.readme); s = p.read_text()
if f"`{v3}`" in s and "approval page's contract, reading VendorRegistryV2" in s:
    print(f"README already names PayRunV3 {v3} on VendorRegistryV2: nothing to do"); sys.exit(0)
d = a.date
L = lambda addr, text=None: f"[{text or '`' + addr + '`'}]({EX}/address/{addr})"
edits = [
    # canonical set
    (f"- **[PayRunV3]({EX}/address/{OLD_V3}) `{OLD_V3}`**: the approval page's contract (payee checks, payee-change hold, vendor-signed invoices).\n"
     f"- **[VendorRegistry]({EX}/address/{OLD_REG}) `{OLD_REG}`**: our vendor registry, ERC-8004 read interface.\n",
     f"- **[PayRunV3]({EX}/address/{v3}) `{v3}`**: the approval page's contract, reading VendorRegistryV2 (payee checks, payee-change hold, vendor-signed invoices). Since {d}.\n"
     f"- **[VendorRegistryV2]({EX}/address/{REG2}) `{REG2}`**: our vendor registry, ERC-8004 read interface; every wallet change waits 48 hours in public and a second key (the verifier) can cancel it.\n"
     f"- Before {d} the page's PayRunV3 was [`0x1447…682b`]({EX}/address/{OLD_V3}) on the first, owner-curated [VendorRegistry `0x4289…46a1`]({EX}/address/{OLD_REG}) (same source; history).\n"),
    # trust model
    ("**Trust model in one sentence:** the registry is owner-curated (only the payer adds a vendor or changes its wallet); vendor signatures and the payee-change hold protect against a compromised clerk, and the hold also covers a wallet change in the registry itself. [VendorRegistryV2](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes) adds a brake on the registry owner too: every wallet change waits 48 hours in public and a second key can cancel it (tested, and live on testnet next to the canonical set since 28 Nov: a redirect was proposed and cancelled by the verifier on 30 Nov, [below](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes)).",
     f"**Trust model in one sentence:** only the payer adds a vendor or changes its wallet, and since {d} the approval page's PayRunV3 reads [VendorRegistryV2](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes), where every such change waits 48 hours in public and a second key can cancel it; vendor signatures and the payee-change hold protect against a compromised clerk, and the hold also covers a wallet change that does land (a redirect was proposed and cancelled by the verifier on testnet on 30 Nov, [below](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes))."),
    # deployments table: old page row -> history; new row after it
    (f"| PayRunV3 (approval page) | [`{OLD_V3}`]({EX}/address/{OLD_V3}) | the approval page's live contract (canonical); one run kept held for the owner ([how](#the-approval-pages-held-run-is-kept-live); Demo Day step) |",
     f"| PayRunV3 (approval page on VendorRegistryV2) | [`{v3}`]({EX}/address/{v3}) | the approval page's live contract since {d} (canonical), reading VendorRegistryV2; one run kept held for the owner ([how](#the-approval-pages-held-run-is-kept-live); Demo Day step) | [{tx[:10]}…]({EX}/tx/{tx}) | {a.verified} |\n"
     f"| PayRunV3 (approval page until {d}) | [`{OLD_V3}`]({EX}/address/{OLD_V3}) | the approval page's contract 27 Nov - {d}, on the first VendorRegistry (history) |"),
    ("| VendorRegistry | [`0x428981983c3aa672c27ea5a469e2d0e37dc646a1`](https://explorer-test.qday.info/address/0x428981983c3aa672c27ea5a469e2d0e37dc646a1) | our own vendor registry (ERC-8004 read interface), used by the PayRunV3 eval |",
     f"| VendorRegistry | [`0x428981983c3aa672c27ea5a469e2d0e37dc646a1`](https://explorer-test.qday.info/address/0x428981983c3aa672c27ea5a469e2d0e37dc646a1) | our first vendor registry (owner-curated, ERC-8004 read interface): the PayRunV3 eval and the approval page until {d} |"),
    (f"| VendorRegistryV2 (demonstrator) | [`{REG2}`]({EX}/address/{REG2}) | 48 h public timelock + verifier key on registry changes, next to the canonical set (",
     f"| VendorRegistryV2 (canonical) | [`{REG2}`]({EX}/address/{REG2}) | 48 h public timelock + verifier key on registry changes; the approval page's PayRunV3 reads it since {d} ("),
    # threat table row
    ("| VendorRegistry today: the change lands at once, then PayRunV3's hold and owner confirmation above still block payment. [VendorRegistryV2](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes): the change only applies",
     f"| the approval page's PayRunV3 reads [VendorRegistryV2](#vendorregistryv2-a-48-hour-timelock-and-a-second-key-on-registry-changes) since {d} (the first VendorRegistry let the change land at once; PayRunV3's hold and owner confirmation still blocked payment): the change only applies"),
    # held run paragraph
    ("A run that does expire is shown as \"Expired, not paid\".\n",
     f"A run that does expire is shown as \"Expired, not paid\". Since {d} the page's PayRunV3 reads VendorRegistryV2, so the refresh obeys the same 48-hour brake as anyone: `PHASE=start` suspends Acme (immediate) and proposes its same wallet again, `PHASE=finish` applies it 48 hours later and stages the fresh held run; in between the registry shows the change pending in public.\n"),
]
for old, new in edits:
    n = s.count(old)
    if n != 1: sys.exit(f"README anchor found {n} times (want 1), nothing written: {old[:90]!r}")
    s = s.replace(old, new)
p.write_text(s)
print(f"README: canonical set = PayRunV3 {v3} on VendorRegistryV2 since {d}; {len(edits)} edits")
