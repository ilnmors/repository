"""Apply the uncommitted client-header source delta to pinned MCP v0.4.1."""
from importlib.util import find_spec
from pathlib import Path

root = Path(find_spec('ilnmors_mcp').origin).parent
expected = {'server.py', 'context.py', 'file_transfer.py', 'file_client.py', 'transfers.py'}
changed = set()
for path in root.rglob('*.py'):
    original = path.read_text()
    updated = original.replace('X-OpenWebUI-User-', 'X-Client-User-').replace(
        'x-openwebui-user-', 'x-client-user-'
    )
    if updated != original:
        path.write_text(updated)
        changed.add(path.relative_to(root).as_posix())
if not expected.issubset(changed):
    raise SystemExit(f'Pinned header patch changed: expected {sorted(expected)}, found {sorted(changed)}')
print('Applied X-Client-User-* headers to:', ', '.join(sorted(changed)))
