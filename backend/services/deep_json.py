"""JSON for nested charts of any depth.

The stock serializer recurses and gives up at 255 levels, which a chart reaches
at about 127 generations (each one nests a marriage AND a person). This walks
the same models with an explicit stack instead.
"""
from __future__ import annotations

import json

from fastapi import Response
from pydantic import BaseModel


def dumps(root: BaseModel) -> bytes:
    out: list[str] = []
    stack: list = [root]
    while stack:
        item = stack.pop()
        if isinstance(item, str):  # finished text
            out.append(item)
            continue
        parts: list = []
        text = "{"
        for i, name in enumerate(type(item).model_fields):
            value = getattr(item, name)
            text += f'{"," if i else ""}"{name}":'
            if isinstance(value, BaseModel):
                parts += [text, value]
                text = ""
            elif isinstance(value, list):
                text += "["
                for j, child in enumerate(value):
                    parts += [text + ("," if j else ""), child]
                    text = ""
                text += "]"
            else:
                text += json.dumps(value, ensure_ascii=False, default=str)  # str: UUIDs
        parts.append(text + "}")
        stack.extend(reversed(parts))
    return "".join(out).encode("utf-8")


def chart_response(root: BaseModel) -> Response:
    return Response(content=dumps(root), media_type="application/json")
