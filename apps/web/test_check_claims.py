"""Synthetic checks for the landing-page honesty gate; no external requests."""
from __future__ import annotations

import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import check_claims


class ClaimsGateTest(unittest.TestCase):
    def run_page(self, html: str) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as temporary:
            page = Path(temporary) / "index.html"
            page.write_text(html, encoding="utf-8")
            with patch.object(check_claims, "PAGE", page), contextlib.redirect_stdout(
                io.StringIO()
            ) as output:
                status = check_claims.main()
                return status, output.getvalue()

    def test_repeated_unlabelled_claim_is_rejected(self) -> None:
        baseline = check_claims.PAGE.read_text(encoding="utf-8")
        unrelated = "<div>" + ("neutral " * 125) + "</div>"
        repeated = f"<p>{check_claims.HONEST_LINE}</p>"
        status, output = self.run_page(
            baseline.replace("</body>", unrelated + repeated + unrelated + "</body>")
        )
        self.assertEqual(status, 1)
        self.assertIn("lack a nearby ASSUMPTION", output)

    def test_heading_level_gap_is_rejected(self) -> None:
        baseline = check_claims.PAGE.read_text(encoding="utf-8")
        malformed = baseline.replace("<h2>How it works</h2>", "<h4>How it works</h4>")
        self.assertIn("<h4>How it works</h4>", malformed)
        status, output = self.run_page(malformed)
        self.assertEqual(status, 1)
        self.assertIn("heading hierarchy skips levels", output)

    def test_unlabelled_placeholder_link_is_rejected(self) -> None:
        baseline = check_claims.PAGE.read_text(encoding="utf-8")
        malformed = baseline.replace(' <span class="pill">launch placeholder</span>', "", 1)
        status, output = self.run_page(malformed)
        self.assertEqual(status, 1)
        self.assertIn("must carry a launch placeholder label", output)

    def test_current_page_passes(self) -> None:
        status, output = self.run_page(check_claims.PAGE.read_text(encoding="utf-8"))
        self.assertEqual(status, 0, output)



if __name__ == "__main__":
    unittest.main()
