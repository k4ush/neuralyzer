"""Redact model spans and a conservative set of recognizable identifiers.

Offsets are Python character offsets into the original text. Deterministic
rules are best-effort, not a guarantee that all sensitive text is detected.
"""

import re


_REPLACEMENT = "[REDACTED]"
_PATTERNS = (
    # Boundaries avoid matching fragments of longer addresses or identifiers.
    re.compile(r"(?<![\w.+-])[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+"),
    re.compile(r"(?<![\w\d])(?:\+1[ .-]?)?(?:\([2-9][0-9]{2}\)[ .-]?|[2-9][0-9]{2}[ .-])[2-9][0-9]{2}[ .-][0-9]{4}(?!\w)"),
    re.compile(r"(?<!\w)[0-9]{3}-[0-9]{2}-[0-9]{4}(?!\w)"),
    # Account numbers need context; arbitrary numbers are often not sensitive.
    re.compile(r"(?i)\b(?:bank\s+)?(?:account|routing)(?:\s+(?:number|no\.?|#))?\s*[:#=]\s*(?P<value>[0-9](?:[0-9 -]{3,28}[0-9]))(?![\w-])"),
    re.compile(r"""(?i)\b(?:api[_ -]?key|access[_ -]?token|secret[_ -]?key|password)["']?\s*[:=]\s*(?P<value>"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\S+)"""),
    re.compile(r"(?<![\w-])(?:sk-|pk-|ghp_|github_pat_)[A-Za-z0-9_-]{16,}(?![\w-])"),
)
_CARD_CANDIDATE = re.compile(r"(?<![\w\d])(?:[0-9][ -]?){12,18}[0-9](?![\w\d])")


def _valid_card(candidate: str) -> bool:
    digits = [int(char) for char in candidate if char.isascii() and char.isdigit()]
    total = 0
    for index, digit in enumerate(reversed(digits)):
        if index % 2:
            digit *= 2
            if digit > 9:
                digit -= 9
        total += digit
    return total % 10 == 0


def mask(text: str, entities: list[dict]) -> str:
    """Replace all supplied spans and recognized identifiers with [REDACTED].

    Invalid, empty, missing, non-integer or out-of-range bounds raise ValueError.
    Labels, scores and words do not control masking; offsets are authoritative.
    Overlapping or touching spans are replaced once, independently of input order.
    """
    spans = []
    for entity in entities:
        try:
            start, end = entity["start"], entity["end"]
        except (KeyError, TypeError):
            raise ValueError("entity must have valid start and end offsets") from None
        if type(start) is not int or type(end) is not int or not 0 <= start < end <= len(text):
            raise ValueError("entity must have valid start and end offsets")
        spans.append((start, end))

    for pattern in _PATTERNS:
        for match in pattern.finditer(text):
            spans.append(match.span("value") if "value" in pattern.groupindex else match.span())
    spans.extend(match.span() for match in _CARD_CANDIDATE.finditer(text) if _valid_card(match.group()))

    merged = []
    for start, end in sorted(spans):
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(end, merged[-1][1]))
        else:
            merged.append((start, end))

    parts = []
    position = 0
    for start, end in merged:
        parts.extend((text[position:start], _REPLACEMENT))
        position = end
    parts.append(text[position:])
    return "".join(parts)
