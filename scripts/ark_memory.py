#!/usr/bin/env python3
"""Usage: python3 scripts/ark_memory.py [PID ...]
Run from the repository directory on Linux with Python 3.8+ as the service user.
Supply one or more PIDs to include their same-UID descendants once per PID.
Default: detect agent service and Theia. The lib/backend/main.js path is
generic to Theia; supply PIDs instead to restrict the sample to known trees.
Pss and SwapPss have separate totals in MiB. Partial totals show coverage
as known/listed PIDs. RSS includes shared pages and is shown per PID only.
Built-in MCP subtotals cover the Exa and Playwright entry processes only.
The report omits command lines and paths. Use -h or --help for this message.
"""

import os
import re
import sys
from datetime import datetime, timezone


ENTRY_ROLES = ('agent service', 'Theia')
BUILTIN_MCP = {
    'MCP/Exa': b'/dist/agent-tools/exa-proxy.js',
    'MCP/Playwright': b'/@playwright/mcp/cli.js',
}
FIELDS = (b'Pss:', b'SwapPss:', b'Rss:')


def argument(stream):
    # Read one bounded argv item. Never collect or log a command line.
    item = bytearray()
    while len(item) < 4096:
        c = stream.read(1)
        if c == b'\0':
            return bytes(item)
        if not c:
            break
        item.extend(c)
    return b''


def role(pid):
    with open(f'/proc/{pid}/cmdline', 'rb') as stream:
        path = argument(stream)
        if os.path.basename(path) in (b'node', b'nodejs', b'electron'):
            path = argument(stream)
            while path.startswith(b'-'):
                flag = path.partition(b'=')[0]
                if flag in (b'--eval', b'--print', b'--check', b'-e', b'-p', b'-c', b'-'):
                    return 'child'
                if path in (b'-r', b'--require', b'--import', b'--loader'):
                    argument(stream)
                path = argument(stream)
    # Only the executable or Node entry script can select a process tree.
    path = b'/' + path.lstrip(b'/')
    if re.search(rb'/agent-service/(?:[^/]+/)*dist/index\.js\Z', path):
        return 'agent service'
    if path.endswith(b'/lib/backend/main.js'):
        return 'Theia'
    for label, suffix in BUILTIN_MCP.items():
        if path.endswith(suffix):
            return label
    name = os.path.basename(path).lower()
    if name in (b'plugin-host', b'plugin-host.js', b'extensionhostprocess.js'):
        return 'plugin host'
    if (b'language-server' in name or b'languageserver' in name or
            name in (b'tsserver.js', b'clangd', b'rust-analyzer', b'gopls', b'pylsp')):
        return 'language server'
    if re.search(rb'[/@._-]mcp([/._-]|$)', path.lower()):
        return 'MCP'
    return 'child'


def processes(requested):
    uid = os.getuid()
    parents, children, roles = {}, {}, {}
    selected = set(requested)
    incomplete = False
    for entry in os.listdir('/proc'):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(f'/proc/{pid}/status', 'rb') as status:
                info = {}
                for line in status:
                    if line.startswith((b'Uid:', b'PPid:')):
                        key, value, *_ = line.split()
                        info[key] = int(value)
                        if len(info) == 2:
                            break
            if info[b'Uid:'] != uid:
                continue
            parents[pid] = info[b'PPid:']
            children.setdefault(parents[pid], []).append(pid)
            if not requested:
                roles[pid] = role(pid)
                if roles[pid] in ENTRY_ROLES:
                    selected.add(pid)
        except (OSError, KeyError, ValueError):
            incomplete = True

    pending = list(selected.intersection(parents))
    while pending:
        for child in children.get(pending.pop(), ()):
            if child not in selected:
                selected.add(child)
                pending.append(child)
    if incomplete:
        print('Process scan incomplete; partial totals cover listed PIDs only.')
    for pid in sorted(selected):
        if pid not in parents:
            yield pid, None, 'unknown'
            continue
        try:
            label = roles.get(pid) or role(pid)
        except OSError:
            label = 'unknown'
        if label == 'child' and pid in requested:
            label = 'selected'
        yield pid, parents[pid], label


def memory(pid):
    values = {}
    try:
        with open(f'/proc/{pid}/smaps_rollup', 'rb') as rollup:
            for line in rollup:
                parts = line.split()
                if len(parts) == 3 and parts[0] in FIELDS and parts[2] == b'kB':
                    values[parts[0]] = int(parts[1])
    except (OSError, ValueError):
        return {}
    return values


def mib(kib):
    return 'unknown' if kib is None else f'{kib / 1024:.2f}'


def totals(rows):
    for key in FIELDS[:2]:
        known = [row[key] for row in rows if key in row]
        coverage = f' (partial: {len(known)}/{len(rows)})' if len(known) < len(rows) else ''
        yield f'{key.decode()} {mib(sum(known) if known else None)}{coverage}'


def main(args):
    if args in (['-h'], ['--help']):
        print(__doc__)
        return 0
    if any(not re.fullmatch('[1-9][0-9]{0,9}', arg) for arg in args):
        print('Usage: python3 scripts/ark_memory.py [PID ...]', file=sys.stderr)
        return 2
    print(datetime.now(timezone.utc).isoformat(timespec='seconds'), '(MiB)')
    print(f"{'PID':>8} {'PPID':>8} {'Role':<16} {'Pss':>10} {'SwapPss':>10} {'RSS':>10}")
    rows = []
    by_role = {label: [] for label in BUILTIN_MCP}
    for pid, parent, label in processes(set(map(int, args))):
        row = memory(pid) if parent is not None else {}
        rows.append(row)
        if label in by_role:
            by_role[label].append(row)
        cells = ' '.join(f'{mib(row.get(key)):>10}' for key in FIELDS)
        print(f"{pid:8} {parent if parent is not None else 'unknown':>8} {label:<16} {cells}")
    if not rows:
        print('No matching processes visible. Try explicit PIDs.')
        return 1
    builtin = [row for group in by_role.values() for row in group]
    if builtin:
        counts = ' '.join(f'{label}={len(group)}' for label, group in by_role.items())
        print('Subtotal built-in MCP:', counts, *totals(builtin))
        for label, group in by_role.items():
            if group:
                print(f'  {label}:', *totals(group))
    for total in totals(rows):
        print('Total', total)
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (OSError, AttributeError):
        sys.exit('Process data unavailable. Run on Linux with procfs mounted.')
