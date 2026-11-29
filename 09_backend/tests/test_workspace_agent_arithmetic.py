import pytest

from smhai_backend.domains.workspace_agent_arithmetic import calculate


@pytest.mark.parametrize(
    ("expression", "exact"),
    [
        (r"\tfrac{3}{4}+\frac{1}{2}", "5/4"),
        (r"\left(\frac{1}{\frac{2}{3}}-1\right)\times 6", "3"),
        ("（０．１＋０．２）×３", "9/10"),
        ("2+3*4", "14"),
        ("-2^2", "-4"),
        ("(−2)^2", "4"),
        ("2^3^2", "512"),
        ("2^-3", "1/8"),
        ("12.%*25", "3"),
        (r"\sqrt{\frac{9}{16}}", "3/4"),
        ("√[81] ÷ 3", "3"),
    ],
)
def test_returns_exact_values(expression, exact):
    assert calculate(expression)["exact"] == exact


def test_labels_rounded_decimals():
    assert calculate(" 1/3 ") == {
        "expression": "1/3",
        "exact": "1/3",
        "decimal": "0.333333333333",
        "approximate_decimal": True,
    }
    assert calculate("5/4") == {
        "expression": "5/4",
        "exact": "5/4",
        "decimal": "1.25",
        "approximate_decimal": False,
    }


@pytest.mark.parametrize(
    ("expression", "code"),
    [
        ("", "unsupported_expression"),
        ("(2+1]", "unsupported_expression"),
        ("2(3+4)", "unsupported_expression"),
        ("x+2=3", "unsupported_expression"),
        ("log(8)", "unsupported_expression"),
        ("7/(2-2)", "division_by_zero"),
        ("0^-1", "division_by_zero"),
        ("0^0", "undefined_power"),
        ("2^0.5", "non_integer_exponent"),
        ("√(-1)", "invalid_root"),
        ("sqrt(2)", "inexact_root"),
        ("1" * 181, "calculation_limit"),
        ("1" * 33, "calculation_limit"),
        ("+" * 120 + "1", "calculation_limit"),
        ("7^33", "calculation_limit"),
        ("9" * 20 + "^32", "calculation_limit"),
    ],
)
def test_errors_do_not_echo_invalid_inputs(expression, code):
    assert calculate(expression) == {"error": code}
