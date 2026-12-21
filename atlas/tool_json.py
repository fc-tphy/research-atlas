"""JSON decoding restricted to provider tool frames and argument objects."""

import json
import re

from .store import AtlasError

INVALID_BATCH = "模型返回的工具参数格式有误，本批操作未执行。可以从已保存的进度继续。"


class InvalidBatch(AtlasError):
    """Raised only during preflight, before dispatching any call in the batch."""

    def __init__(self, reason="arguments"):
        super().__init__(INVALID_BATCH, 502)
        self.reason = reason


# Match pairs first so an already escaped slash never gets escaped again.
# Leave all JSON escapes (including incomplete Unicode escapes) to the decoder.
_LITERAL = re.compile(r'\\\\|\\(?=[^"\\/bfnrtu\x00-\x1f])')


def _unique_fields(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("Ambiguous duplicate tool field")
    return data


def decode(raw, *, frame=False):
    r"""Accept a literal backslash such as a regex \. only in otherwise valid JSON."""
    def parse(text, *, strict=True):
        decoder = json.JSONDecoder(strict=strict, object_pairs_hook=_unique_fields)
        if frame:
            # Some text-only adapters append commentary after the first object.
            obj, end = decoder.raw_decode(text)
            tail = text[end:].lstrip()
            if tail.startswith(("{", "[")) or re.search(r'\{\s*"atlas_(?:tool_calls|progress)"', tail):
                # A second structured value is not commentary. Never run just the first.
                raise ValueError("Multiple tool frames")
            return obj
        return decoder.decode(text)

    try:
        return parse(raw)
    except json.JSONDecodeError as exc:
        if not exc.msg.startswith(("Invalid \\escape", "Invalid control character")):
            raise
    # Never invent missing quotes, values, brackets or calls.
    if re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", raw):
        raise ValueError("Invalid control character")
    return parse(_LITERAL.sub(r"\\\\", raw), strict=False)


def arguments(value):
    if isinstance(value, str):
        try:
            value = decode(value)
            # Some adapters JSON-encode the native argument string a second time.
            if isinstance(value, str) and value.lstrip().startswith("{"):
                value = decode(value)
        except (ValueError, RecursionError) as exc:
            raise InvalidBatch() from exc
    if not isinstance(value, dict):
        raise InvalidBatch()
    try:
        # Lone surrogates and non-finite numbers otherwise fail much later,
        # e.g. when writing a receipt after a sibling has already run.
        json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    except (ValueError, TypeError, RecursionError) as exc:
        raise InvalidBatch() from exc
    return value
