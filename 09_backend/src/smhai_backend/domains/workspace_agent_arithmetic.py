"""Bounded arithmetic for workspace tool calls."""

from __future__ import annotations

import re
from decimal import Decimal, localcontext
from fractions import Fraction
from math import isqrt

MAX_EXPRESSION_LENGTH = 180
MAX_EXPRESSIONS = 8
_MAX_TOKENS = 120
_MAX_NUMBER_DIGITS = 32
_MAX_RESULT_BITS = 512
_MAX_EXPONENT = 32
_NUMBER = re.compile(r"(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)")
_TOKEN = re.compile(
    r"\s+|(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)|\\(?:dfrac|tfrac|frac|cdot|times|div|sqrt)"
    r"|sqrt|[+*/^%(){}\[\]√-]"
)
_TRANSLATION = str.maketrans(
    "０１２３４５６７８９＋－−＊／＾％（）．×÷·",
    "0123456789+--*/^%().*/*",
)
_MACROS = {
    r"\dfrac": "frac", r"\tfrac": "frac", r"\frac": "frac", r"\cdot": "*",
    r"\times": "*", r"\div": "/", r"\sqrt": "sqrt", "√": "sqrt",
}
_DELIMITERS = {"(": ")", "{": "}", "[": "]"}
_LATEX_DELIMITERS = re.compile(r"\\(?:left(?=\s*[\[(])|right(?=\s*[\])]))")


class _InvalidExpression(ValueError):
    """Domain error represented by a stable, displayable code."""


def _tokens(expression: str) -> list[str]:
    expression = _LATEX_DELIMITERS.sub("", expression.translate(_TRANSLATION))
    tokens: list[str] = []
    position = 0
    while position < len(expression):
        match = _TOKEN.match(expression, position)
        if match is None:
            raise _InvalidExpression("unsupported_expression")
        token = match[0]
        position = match.end()
        if token.isspace():
            continue
        if len(tokens) >= _MAX_TOKENS or len(token.replace(".", "")) > _MAX_NUMBER_DIGITS:
            raise _InvalidExpression("calculation_limit")
        tokens.append(_MACROS.get(token, token))
    return tokens


def _bounded(value: Fraction) -> Fraction:
    if max(value.numerator.bit_length(), value.denominator.bit_length()) > _MAX_RESULT_BITS:
        raise _InvalidExpression("calculation_limit")
    return value


class _Expression:
    def __init__(self, tokens: list[str]):
        self.tokens = tokens
        self.index = 0

    def _peek(self) -> str:
        return self.tokens[self.index] if self.index < len(self.tokens) else ""

    def _accept(self, token: str) -> bool:
        if self._peek() != token:
            return False
        self.index += 1
        return True

    def _group(self, opener: str) -> Fraction:
        if not self._accept(opener):
            raise _InvalidExpression("unsupported_expression")
        value = self._sum()
        if not self._accept(_DELIMITERS[opener]):
            raise _InvalidExpression("unsupported_expression")
        return value

    def _atom(self) -> Fraction:
        token = self._peek()
        if token in _DELIMITERS:
            return self._group(token)
        if self._accept("frac"):
            return _bounded(self._group("{") / self._group("{"))
        if self._accept("sqrt"):
            value = self._atom()
            if value < 0:
                raise _InvalidExpression("invalid_root")
            numerator, denominator = isqrt(value.numerator), isqrt(value.denominator)
            if numerator**2 != value.numerator or denominator**2 != value.denominator:
                raise _InvalidExpression("inexact_root")
            return Fraction(numerator, denominator)
        if not _NUMBER.fullmatch(token):
            raise _InvalidExpression("unsupported_expression")
        self.index += 1
        return Fraction(token)

    def _signed(self) -> Fraction:
        if self._accept("+"):
            return self._signed()
        if self._accept("-"):
            return -self._signed()
        value = self._atom()
        if self._accept("%"):
            value = _bounded(value / 100)
        if self._accept("^"):
            exponent = self._signed()
            if exponent.denominator != 1:
                raise _InvalidExpression("non_integer_exponent")
            if abs(exponent) > _MAX_EXPONENT:
                raise _InvalidExpression("calculation_limit")
            if not value and not exponent:
                raise _InvalidExpression("undefined_power")
            value = _bounded(value ** exponent.numerator)
        return value

    def _product(self) -> Fraction:
        value = self._signed()
        while (operator := self._peek()) in {"*", "/"}:
            self.index += 1
            operand = self._signed()
            value = _bounded(value * operand if operator == "*" else value / operand)
        return value

    def _sum(self) -> Fraction:
        value = self._product()
        while (operator := self._peek()) in {"+", "-"}:
            self.index += 1
            operand = self._product()
            value = _bounded(value + operand if operator == "+" else value - operand)
        return value

    def value(self) -> Fraction:
        value = self._sum()
        if self._peek():
            raise _InvalidExpression("unsupported_expression")
        return value


def calculate(expression: str) -> dict:
    try:
        if len(expression) > MAX_EXPRESSION_LENGTH:
            raise _InvalidExpression("calculation_limit")
        value = _Expression(_tokens(expression)).value()
    except ZeroDivisionError:
        return {"error": "division_by_zero"}
    except _InvalidExpression as exc:
        return {"error": str(exc)}
    result = {"expression": expression.strip(), "exact": str(value)}
    if value.denominator != 1:
        with localcontext() as context:
            context.prec = 12
            decimal = Decimal(value.numerator) / Decimal(value.denominator)
        result["decimal"] = str(decimal)
        result["approximate_decimal"] = Fraction(decimal) != value
    return result
