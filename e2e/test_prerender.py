"""Unit tests for the approval page's server render (e2e/prerender.py) with a fake chain: no network.

    python3 -m unittest e2e/test_prerender.py

Covers the judge's page findings: the headline must count held runs and invoices to check (never "Nothing is waiting"
while something is held), amounts never run into the next word ("0.45 tUSD82 invoices"), every token label is tUSD8,
expired and unreadable runs say so plainly.
"""
import html
import json
import re
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

import os
# these tests are about the PayRun / PayRunV2 render with a fake chain: no PayRunV3 pinned (the repo's e2e/testnet_v3page.json is
# for the live build); the V3 case is test_v3_pinned_labels_earlier_contracts below
os.environ["CLERK_V3PAGE"] = os.devnull + ".none"
sys.path.insert(0, str(Path(__file__).resolve().parent))
import prerender  # noqa: E402

V1 = "0x2EE29a167CDDb964aAB9C899ea9Ae89847e3Da98"
V2 = "0x89d14Bf88D8dF1AB8b0F520414fbbC9e1d69F541"
NOW = 1_800_000_000
GLOBEX = "0xdA286b3Ad1f68d4e67a70417328743d013FC6B72"
V3 = "0x1447B820a51bb83FC58fB13BF3b8c791361C682b"


def item(run, agent, name, units, ref, payrun_note=None):
    ev = {"note": payrun_note} if payrun_note else {"amount": f"Total {int(units) / 1e6:.2f}", "reference": "Invoice: " + ref, "due_date": "Due 2026-12-08"}
    return {"file": ref, "run_id": run, "agent_id": agent, "registered_name": name, "decision": "PAYABLE", "cop": "MATCH", "units": units,
            "proposed": {"vendor": name, "wallet": GLOBEX, "amount": f"{int(units) / 1e6:.2f}", "currency": "tUSD8", "reference": ref, "due_date": "2026-12-08"},
            "evidence": ev, "reasons": [], "warnings": []}


LOOKALIKE = {"file": "x.txt", "decision": "HOLD", "cop": "CLOSE_MATCH", "proposed": {"vendor": "Acme Suppiles Ltd", "amount": "0.45", "currency": "tUSD8"},
             "reasons": ["name is a close match"], "warnings": []}


class FakeChain:
    """runs[(payrun, id)] = (status, stagedAt); can[(payrun, id)] = (ok, line, reason, releaseAt) or None (v1: call reverts)."""
    def __init__(self, runs, can, unreadable=(), on_hold=()):
        self.runs, self.can, self.unreadable, self.on_hold = runs, can, set(unreadable), set(on_hold)

    def __call__(self, *a, tries=3):
        if a[0] == "block":
            return str(NOW)
        if a[0] == "block-number":
            return "123"
        if a[0] == "receipt":
            return "1"
        if a[0] == "call":
            addr, sig, args = a[1], a[2], a[3:]
            k = (addr, int(args[0])) if args else None
            if sig.startswith("runs("):
                if k in self.unreadable:
                    raise RuntimeError("cast call: rpc down")
                st, at = self.runs[k]
                return f"{st}\n0x0000000000000000000000000000000000000001\n{at} [1e9]\n100000\n1"
            if sig.startswith("canExecute("):
                c = self.can.get(k)
                if c is None:
                    raise RuntimeError("cast call: execution reverted")
                return "\n".join(str(x).lower() for x in c)
            if sig.startswith("lineMeta("):
                return f"1\n{'true' if k in self.on_hold else 'false'}"
            if sig.startswith("lineOf("):
                return f"(1699, {GLOBEX}, 100000 [1e5], 0x{'ab' * 32}, 0x{'cd' * 32})"
        raise AssertionError(f"unexpected cast {a}")


class Render(unittest.TestCase):
    def render(self, chain, v1_items, v2_items, v3_items=None):
        work = Path(__file__).resolve().parent / "work"
        work.mkdir(exist_ok=True)
        d = Path(tempfile.mkdtemp(dir=work, prefix="prerender-test-"))
        self.addCleanup(shutil.rmtree, d, True)
        shutil_src = (Path(__file__).resolve().parent.parent / "web/index.html").read_text()
        (d / "index.html").write_text(shutil_src)
        (d / "report.json").write_text(json.dumps({"payrun": V1, "items": v1_items}))
        if v2_items is not None:
            (d / "report-v2.json").write_text(json.dumps({"payrun": V2, "items": v2_items}))
        if v3_items is not None:
            (d / "report-v3.json").write_text(json.dumps({"payrun": V3, "items": v3_items}))
        old = prerender.cast
        prerender.cast = chain
        try:
            prerender.main(["prerender", str(d / "index.html")])
        finally:
            prerender.cast = old
        page = (d / "index.html").read_text()
        head = html.unescape(re.search(r'<h1 id="headline">(.*?)</h1>', page).group(1))
        text = html.unescape(re.sub(r"<[^>]+>", "", re.sub(r"<script.*?</script>|<style.*?</style>", "", page, flags=re.S)))
        return page, head, text

    def test_held_run_and_lookalike_are_counted(self):
        chain = FakeChain({(V1, 3): (2, NOW - 100), (V2, 1): (1, NOW - 100), (V2, 2): (1, NOW - 100)},
                          {(V2, 1): (False, 0, 2, NOW + 999), (V2, 2): (True, 0, 0, 0)})
        page, head, text = self.render(chain, [item(3, 1698, "Acme Supplies Ltd", "250000", "INV-1006"), item(3, 1699, "Globex Logistics", "200000", "G-79"), LOOKALIKE],
                                       [item(1, 1699, "Globex Logistics", "100000", "G-80", "test line"), item(2, 1698, "Acme Supplies Ltd", "100000", "P-1", "test line")])
        self.assertEqual(head, "1 pay run to approve, 1 held payment to confirm or reject, 1 invoice to check")
        self.assertIn("PayRunV2 run 1: Held: confirm the payee or reject", text)
        self.assertIn("Payment held.", text)
        self.assertIn("Registered wallet, on hold", text)
        # actionable runs first: the held V2 run comes before the paid v1 run
        self.assertLess(page.index("PayRunV2 run 1:"), page.index("PayRun run 3:"))

    def test_v3_pinned_labels_earlier_contracts(self):
        """r7b: once the page pins a PayRunV3, PayRun / PayRunV2 runs are labelled as history (control: unpinned, no label)."""
        tmp = Path(tempfile.mkdtemp()) / "v3.json"
        tmp.write_text(json.dumps({"payrun_v3": "0x1447B820a51bb83FC58fB13BF3b8c791361C682b", "registry": "0x428981983c3aa672c27ea5a469e2d0e37dc646a1"}))
        old = prerender.V3PAGE
        try:
            prerender.V3PAGE = tmp
            chain = FakeChain({(V2, 1): (1, NOW - 100)}, {(V2, 1): (False, 0, 2, NOW + 999)})
            _, _, text = self.render(chain, [LOOKALIKE], [item(1, 1699, "Globex Logistics", "100000", "G-80", "test line")])
            self.assertIn("PayRunV2 (earlier contract, history) run 1: Held", text)
            # r8: an expired run on an earlier contract is shown but not counted in the headline once a PayRunV3 is pinned
            chain2 = FakeChain({(V2, 1): (1, NOW - 8 * 86400)}, {(V2, 1): (False, 0, 0, 0)})
            _, head2, text2 = self.render(chain2, [], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
            self.assertIn("PayRunV2 (earlier contract, history) run 1: Expired, not paid", text2)
            self.assertEqual(head2, "Nothing is waiting for you")
        finally:
            prerender.V3PAGE = old
        _, _, text = self.render(chain, [LOOKALIKE], [item(1, 1699, "Globex Logistics", "100000", "G-80", "test line")])
        self.assertIn("PayRunV2 run 1: Held", text)

    def test_v3_pinned_hides_earlier_runs_behind_history_toggle(self):
        """r9: with PayRunV3 pinned, the V3 runs are shown and counted; PayRun/PayRunV2 runs sit in a CLOSED <details id=history>,
        never in the headline, and its summary says whether any is still open. Control: unpinned, no toggle and V2 counted."""
        tmp = Path(tempfile.mkdtemp()) / "v3.json"
        tmp.write_text(json.dumps({"payrun_v3": V3, "registry": "0x428981983c3aa672c27ea5a469e2d0e37dc646a1"}))
        old = prerender.V3PAGE
        runs = {(V1, 3): (2, NOW - 100), (V2, 1): (1, NOW - 100), (V3, 2): (1, NOW - 100)}
        can = {(V2, 1): (False, 0, 2, NOW + 999), (V3, 2): (False, 0, 2, NOW + 999)}
        v1 = [item(3, 1698, "Acme Supplies Ltd", "250000", "INV-1006")]
        v2 = [item(1, 1699, "Globex Logistics", "100000", "G-80", "test line")]
        v3 = [item(2, 1, "Acme Supplies Ltd", "50000", "INV-3002", "signed")]
        try:
            prerender.V3PAGE = tmp
            page, head, text = self.render(FakeChain(runs, can), v1, v2, v3)
            self.assertEqual(head, "1 held payment to confirm or reject", "only the PayRunV3 run is counted")
            m = re.search(r'<details class="history" id="history">(.*?)</details>', page, re.S)
            self.assertIsNotNone(m, "earlier runs are behind the history toggle")
            self.assertNotRegex(page, r'<details class="history" id="history" open', "closed by default")
            self.assertIn("History: 2 runs on the earlier PayRun and PayRunV2 contracts (1 still open)", html.unescape(m.group(1)))
            self.assertIn("PayRunV2 (earlier contract, history) run 1", html.unescape(m.group(1)))
            self.assertIn("PayRun (earlier contract, history) run 3", html.unescape(m.group(1)))
            self.assertNotIn("PayRunV3", m.group(1))
            self.assertLess(page.index("PayRunV3 run 2: Held"), page.index('<details class="history"'))
            # all earlier runs closed -> "none can pay any more"
            runs2 = dict(runs); runs2[(V2, 1)] = (3, NOW - 100)
            page2, _, _ = self.render(FakeChain(runs2, can), v1, v2, v3)
            self.assertIn("(none can pay any more)", page2)
        finally:
            prerender.V3PAGE = old
        page0, head0, _ = self.render(FakeChain(runs, can), v1, v2, None)
        self.assertNotIn('id="history"', page0, "control: no PayRunV3 pinned, no history toggle")
        self.assertEqual(head0, "1 held payment to confirm or reject")

    def test_v3_pinned_earlier_checks_are_labelled_history_not_counted(self):
        """r19 (judge 40ce70eb): with PayRunV3 pinned, a look-alike HOLD and a BLOCK from the PayRun pass are labelled with that pass's
        run as history and not counted in the headline; script-staged lines say so. Control: unpinned, the look-alike is counted."""
        tmp = Path(tempfile.mkdtemp()) / "v3.json"
        tmp.write_text(json.dumps({"payrun_v3": V3, "registry": "0x428981983c3aa672c27ea5a469e2d0e37dc646a1"}))
        old = prerender.V3PAGE
        runs = {(V1, 3): (2, NOW - 100), (V2, 1): (3, NOW - 100), (V3, 2): (1, NOW - 100)}
        can = {(V3, 2): (False, 0, 2, NOW + 999)}
        stop = dict(LOOKALIKE, decision="BLOCK", cop="MATCH", file="r.txt", proposed={"vendor": "Acme Supplies Ltd", "amount": "0.90", "currency": "tUSD8"})
        v1 = [item(3, 1698, "Acme Supplies Ltd", "250000", "INV-1006"), LOOKALIKE, stop]
        v2 = [item(1, 1699, "Globex Logistics", "100000", "G-80", "Staged by a demo script")]
        v3 = [item(2, 1, "Acme Supplies Ltd", "50000", "INV-3002", None)]
        try:
            prerender.V3PAGE = tmp
            page, head, text = self.render(FakeChain(runs, can), v1, v2, v3)
            self.assertEqual(head, "1 held payment to confirm or reject", "history look-alike is not counted")
            self.assertEqual(text.count("Clerk pass that staged PayRun run 3 (earlier contract, history: nothing to do)"), 2)
            self.assertIn("Nothing waiting.", text); self.assertIn("Nothing stopped.", text)
            m = re.search(r'<details class="history" id="history">(.*?)</details>', page, re.S)
            self.assertIn("Invoices those earlier passes held or stopped", m.group(1))
            self.assertEqual(html.unescape(m.group(1)).count("Clerk pass that staged PayRun run 3"), 2, "both earlier items sit inside History")
            open_part = page.replace(m.group(0), "")
            self.assertNotIn("Acme Suppiles", open_part, "nothing from earlier passes outside the toggle")
            self.assertIn("Test line, staged by a script", text)
        finally:
            prerender.V3PAGE = old
        _, head0, text0 = self.render(FakeChain(runs, can), v1, v2, None)
        self.assertIn("1 invoice to check", head0, "control: unpinned, the look-alike counts")
        self.assertIn("Clerk pass that staged PayRun run 3", text0); self.assertNotIn("earlier contract, history: nothing", text0)

    def test_lookalike_alone_is_not_nothing_waiting(self):
        chain = FakeChain({(V1, 3): (2, NOW - 100)}, {})
        _, head, _ = self.render(chain, [item(3, 1698, "Acme Supplies Ltd", "450000", "INV-1"), LOOKALIKE], None)
        self.assertNotIn("Nothing is waiting", head)
        self.assertEqual(head, "1 invoice to check")

    def test_nothing_waiting_only_when_true(self):
        chain = FakeChain({(V1, 3): (2, NOW - 100)}, {})
        _, head, _ = self.render(chain, [item(3, 1698, "Acme Supplies Ltd", "450000", "INV-1")], None)
        self.assertEqual(head, "Nothing is waiting for you")

    def test_amounts_never_run_together_and_say_tusd8(self):
        chain = FakeChain({(V1, 3): (2, NOW - 100)}, {})
        _, _, text = self.render(chain, [item(3, 1698, "Acme Supplies Ltd", "250000", "INV-1006"), item(3, 1699, "Globex Logistics", "200000", "G-79"), LOOKALIKE], None)
        self.assertIn("0.45 tUSD8 · 2 invoices", text)
        self.assertIsNone(re.search(r"tUSD8\d", text), "an amount runs into the next number")
        self.assertIsNone(re.search(r"tUSD(?!8)", text), "a token label without the 8")
        self.assertIsNone(re.search(r"Ltdagent|confirmedInvoice|exactAcme", text), "words run together")

    def test_expired_and_unreadable_runs_say_so(self):
        chain = FakeChain({(V2, 1): (1, NOW - 8 * 86400), (V2, 2): (1, NOW - 100)}, {(V2, 2): (True, 0, 0, 0)}, unreadable=[(V2, 2)])
        _, head, text = self.render(chain, [], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n"), item(2, 1698, "Acme Supplies Ltd", "100000", "P", "n")])
        self.assertIn("Expired, not paid: staged more than 7 days ago", text)
        self.assertIn("Could not read this run from the chain", text)
        self.assertEqual(head, "1 run that can no longer pay (reject it), 1 run could not be read from the chain")

    def test_held_text_stays_true_until_the_next_build(self):
        """r8: a line staged during the hold says only a confirmation releases it (true before AND after the hold ends), and every
        held run says until when it can be paid. Control: a reason-1 line NOT staged on hold keeps the 'hold ends' wording."""
        chain = FakeChain({(V2, 1): (1, NOW - 100)}, {(V2, 1): (False, 0, 1, NOW + 3600)}, on_hold=[(V2, 1)])
        _, head, text = self.render(chain, [], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
        self.assertEqual(head, "1 held payment to confirm or reject")
        self.assertIn("waiting won't release this run: only your confirmation does", text)
        self.assertNotIn("The hold ends", text)
        self.assertIn(f"This run can be paid until {prerender.when(NOW - 100 + 7 * 86400)}; after that it expires unpaid.", text)
        chain = FakeChain({(V2, 1): (1, NOW - 100)}, {(V2, 1): (False, 0, 1, NOW + 3600)})
        _, _, text = self.render(chain, [], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
        self.assertIn("The hold ends", text)

    def test_expired_run_is_not_paid_and_not_held(self):
        """r8: past RUN_TTL the run is 'Expired, not paid', never counted as held, even though the chain still says Staged."""
        chain = FakeChain({(V2, 1): (1, NOW - 7 * 86400 - 1)}, {(V2, 1): (False, 0, 0, 0)}, on_hold=[(V2, 1)])
        _, head, text = self.render(chain, [], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
        self.assertIn("PayRunV2 run 1: Expired, not paid", text)
        self.assertNotIn("Payment held", text)
        self.assertEqual(head, "1 run that can no longer pay (reject it)")

    def test_refresh_record_lists_the_latest_hold_restart(self):
        """r8: with a refresh in e2e/testnet_v3page.json, the testnet record lists its txs and names the live run."""
        tmp = Path(tempfile.mkdtemp()) / "v3.json"
        h = lambda c: "0x" + c * 64
        tmp.write_text(json.dumps({"payrun_v3": "0x1447B820a51bb83FC58fB13BF3b8c791361C682b", "registry": "0x428981983c3aa672c27ea5a469e2d0e37dc646a1",
                                   "payrun_v3_deploy_tx": h("1"), "setup_tx": h("2"), "stage_run": "2", "stage_tx": h("7"),
                                   "last_refresh": {"reject_tx": h("3"), "suspend_tx": h("4"), "observe_tx": h("5"), "reinstate_tx": h("6"), "run": 2}}))
        old = prerender.V3PAGE
        try:
            prerender.V3PAGE = tmp
            chain = FakeChain({(V2, 1): (3, NOW - 100)}, {})
            _, _, text = self.render(chain, [LOOKALIKE], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
        finally:
            prerender.V3PAGE = old
        for want in ("Hold restart: Acme suspended in the VendorRegistry: 0x44444444", "records the suspension (observePayee): 0x55555555",
                     "Acme reinstated with the same wallet: the contract holds it again: 0x66666666",
                     "PayRunV3 run 2 (shown above) staged by the clerk with the vendor's signature (held: Acme was suspended and reinstated",
                     "rejected by the owner's smart account before a fresh demo run (nothing was paid): 0x33333333"):
            self.assertIn(want, text)
        self.assertNotIn("PayRunV3 run 1 staged", text)

    def test_registry_v2_instance_record(self):
        """r16: the page's PayRunV3 on VendorRegistryV2: the record names it, the 48 h refresh steps and the earlier instance."""
        tmp = Path(tempfile.mkdtemp()) / "v3.json"
        h = lambda c: "0x" + c * 64
        tmp.write_text(json.dumps({"payrun_v3": "0x" + "ab" * 20, "registry": "0x31649fDbe494050a8e5E9E7000f742F8CfA51C1F",
                                   "registry_name": "VendorRegistryV2", "previous_payrun_v3": "0x1447B820a51bb83FC58fB13BF3b8c791361C682b",
                                   "payrun_v3_deploy_tx": h("1"), "setup_tx": h("2"), "stage_run": "2", "stage_tx": h("7"),
                                   "last_refresh": {"reject_tx": h("3"), "suspend_tx": h("4"), "observe_tx": h("5"), "propose_tx": h("8"),
                                                    "apply_tx": h("9"), "run": 2}}))
        old = prerender.V3PAGE
        try:
            prerender.V3PAGE = tmp
            chain = FakeChain({(V2, 1): (3, NOW - 100)}, {})
            _, _, text = self.render(chain, [LOOKALIKE], [item(1, 1699, "Globex Logistics", "100000", "G-80", "n")])
        finally:
            prerender.V3PAGE = old
        for want in ("vendors in VendorRegistryV2: every wallet change waits 48 hours in public", "Hold restart: Acme suspended in the VendorRegistryV2: 0x44444444",
                     "proposed again in VendorRegistryV2 (public for 48 hours; the verifier could cancel it): 0x88888888",
                     "Applied after the 48-hour timelock: the contract holds Acme again: 0x99999999",
                     "(held: Acme was suspended in VendorRegistryV2 and its same wallet applied again after the 48-hour timelock",
                     "PayRunV3 and VendorRegistryV2: see the README deployments table", "(history)"):
            self.assertIn(want, text)
        self.assertNotIn("reinstated with the same wallet", text)

    def test_page_keeps_csp_and_external_script(self):
        page = (Path(__file__).resolve().parent.parent / "web/index.html").read_text()
        self.assertRegex(page, r"Content-Security-Policy\" content=\"default-src 'none'; script-src 'self';")
        self.assertNotRegex(page, r"<script(?![^>]*\bsrc=)[^>]*>", "inline script would need 'unsafe-inline'")
        self.assertIn('id="howto"', page)


if __name__ == "__main__":
    unittest.main()
