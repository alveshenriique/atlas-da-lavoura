"""The README's finding: written from serve_analysis_headline by scripts/make_readme_chart.py."""

import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location(
    "make_readme_chart", ROOT / "scripts" / "make_readme_chart.py"
)
chart = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chart)

HEADLINE = {
    "mean_def": -8.99,
    "mean_other": 3.06,
    "hit": 72.73,
    "base": 43.02,
    "state_years": 537,
    "deficit_years": 88,
    "first_year": 1991,
    "last_year": 2025,
    "regions_positive": 197,
    "regions": 217,
}


def test_the_finding_says_the_numbers_of_the_view_and_that_it_is_an_association():
    text = chart.finding_markdown(HEADLINE)
    for piece in (
        "**88 safras estaduais**",
        "de 1991 a 2025",
        "**73%**",
        "**43%** de todas as 537",
        "**197 das 217**",
    ):
        assert piece in text
    assert "associação, não uma causa" in text


def test_large_counts_use_the_brazilian_thousands_separator():
    assert chart.integer(5571) == "5.571"
    assert chart.integer(19237) == "19.237"


def test_the_finding_replaces_only_what_is_between_the_markers():
    readme = f"# Title\n\n{chart.FINDING_START}\nold text\n{chart.FINDING_END}\n\n## Next\n"
    out = chart.replace_finding(readme, "new text")
    assert out == f"# Title\n\n{chart.FINDING_START}\nnew text\n{chart.FINDING_END}\n\n## Next\n"
    with pytest.raises(SystemExit):
        chart.replace_finding("# no markers\n", "new text")


def test_the_readme_carries_one_finding_block():
    readme = (ROOT / "README.md").read_text(encoding="utf-8")
    assert readme.count(chart.FINDING_START) == 1
    assert readme.count(chart.FINDING_END) == 1
