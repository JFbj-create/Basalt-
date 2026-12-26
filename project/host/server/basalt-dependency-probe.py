"""Read-only check of exact upstream pins; unsupported PEP 508 forms fall back to uv."""
import ast
import importlib.metadata
import json
import re
import sys
from pathlib import Path


def marker(node):
    if isinstance(node, ast.Expression):
        return marker(node.body)
    if isinstance(node, ast.BoolOp) and isinstance(node.op, (ast.And, ast.Or)):
        values = [marker(value) for value in node.values]
        return all(values) if isinstance(node.op, ast.And) else any(values)
    if not (isinstance(node, ast.Compare) and len(node.ops) == len(node.comparators) == 1
            and isinstance(node.left, ast.Name) and node.left.id in ("python_version", "sys_platform")
            and isinstance(node.comparators[0], ast.Constant) and isinstance(node.comparators[0].value, str)):
        raise ValueError("unsupported requirement marker")
    right = node.comparators[0].value
    if node.left.id == "python_version":
        if not re.fullmatch(r"\d+\.\d+", right):
            raise ValueError("unsupported Python version marker")
        left, right = sys.version_info[:2], tuple(map(int, right.split(".")))
    else:
        left = sys.platform
    operation = node.ops[0]
    if isinstance(operation, ast.Eq):
        return left == right
    if isinstance(operation, ast.NotEq):
        return left != right
    if isinstance(operation, ast.GtE):
        return left >= right
    if isinstance(operation, ast.Gt):
        return left > right
    if isinstance(operation, ast.LtE):
        return left <= right
    if isinstance(operation, ast.Lt):
        return left < right
    raise ValueError("unsupported requirement comparison")


def probe(requirements):
    # Match the actual server's overlay precedence without changing shared Python.
    sys.path.insert(0, str(requirements.parent.parent / "python-deps"))
    packages = {}
    for raw in requirements.read_text(encoding="utf-8-sig").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        pin = re.fullmatch(r"([A-Za-z0-9][A-Za-z0-9_.-]*)\s*==\s*([A-Za-z0-9_.+!-]+)(?:\s*;\s*(.+))?", line)
        if not pin:
            raise ValueError("unsupported requirement pin")
        name, expected, condition = pin.groups()
        if condition and not marker(ast.parse(condition, mode="eval")):
            continue
        actual = importlib.metadata.version(name)
        if actual != expected:
            raise ValueError(f"{name}: expected {expected}, installed {actual}")
        packages[name] = actual
    if not packages:
        raise ValueError("empty active dependency list")
    return {"satisfied": True, "packages": packages}


if __name__ == "__main__":
    try:
        result = probe(Path(sys.argv[1]))
    except Exception as error:
        result = {"satisfied": False, "reason": str(error)}
    print(json.dumps(result, ensure_ascii=True))
