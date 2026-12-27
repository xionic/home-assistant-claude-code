#!/usr/bin/env python3
"""
PreToolUse hook on Write and Edit: refuse to save a .yaml/.yml file that would
not parse. Claude Code sends the call as JSON on stdin; exit 2 blocks it and
gives Claude what is on stderr.

This checks syntax only, with PyYAML, the parser Home Assistant itself uses. The
document is composed but never constructed, so Home Assistant's and ESPHome's own
tags (!include, !secret, !input, !lambda …) are accepted without a list of them.

If the check itself cannot run, it says so and exits 1, which Claude Code reports
without blocking the save: a broken checker must neither stop all editing nor
pass for a check that succeeded.
"""
import json
import sys


def content_after(tool_name, tool_input, path):
    """(what the file will contain, what it contains now or None), or None when
    the call cannot succeed anyway and is Claude Code's to refuse."""
    try:
        # newline='' keeps CRLF as it is, so an Edit's old_string is compared
        # with the text Claude Code matches (it reads files with LF endings).
        with open(path, encoding='utf-8', newline='') as f:
            current = f.read().replace('\r\n', '\n')
    except (OSError, UnicodeDecodeError):
        current = None
    if tool_name == 'Write':
        return tool_input.get('content', ''), current
    old, new = tool_input.get('old_string', ''), tool_input.get('new_string', '')
    if current is None or not old:
        return (new, current) if not old else None
    if old not in current:
        return None
    return current.replace(old, new, -1 if tool_input.get('replace_all') else 1), current


def yaml_error(text):
    import yaml
    loader = getattr(yaml, 'CSafeLoader', yaml.SafeLoader)
    try:
        for _ in yaml.compose_all(text, Loader=loader):
            pass
    except yaml.YAMLError as e:
        # The C and Python parsers word a stray tab differently, so look for it.
        mark = getattr(e, 'problem_mark', None)
        line = text.split('\n')[mark.line:mark.line + 1] if mark else []
        tab = line and '\t' in line[0][:len(line[0]) - len(line[0].lstrip())]
        return ('YAML indentation must be spaces, never tabs.\n' if tab else '') + str(e)
    return None


def main():
    call = json.load(sys.stdin)
    tool_input = call.get('tool_input') or {}
    path = tool_input.get('file_path') or ''
    if not path.lower().endswith(('.yaml', '.yml')):
        return 0

    result = content_after(call.get('tool_name'), tool_input, path)
    if result is None:
        return 0
    after, before = result
    error = yaml_error(after)
    if not error:
        return 0
    # A file that is already broken may take more than one Edit to repair, so an
    # Edit is only refused when it is what breaks the file.
    if call.get('tool_name') == 'Edit' and before is not None and yaml_error(before):
        return 0

    print(f'Not saved: {path} would not be valid YAML.\n{error}', file=sys.stderr)
    return 2


try:
    sys.exit(main())
except Exception as e:  # noqa: BLE001 — see the module docstring
    print(f'YAML check could not run: {type(e).__name__}: {e}', file=sys.stderr)
    sys.exit(1)
