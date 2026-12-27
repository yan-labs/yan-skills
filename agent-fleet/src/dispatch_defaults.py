"""只读本机登记，不根据历史任务推断项目或业务线。"""
from pathlib import Path
import json
import re
import subprocess


def git_project(path):
    if path:
        root = Path(path).expanduser()
        result = subprocess.run(['git', '-C', str(root), 'rev-parse', '--show-toplevel', 'HEAD'],
                                capture_output=True, text=True) if root.is_dir() else None
        if result and not result.returncode:
            repo, commit = result.stdout.strip().splitlines()
            return str(root.resolve()), repo, commit
    raise ValueError('缺写入范围，未找到 Git 项目。请给 --project <Git 仓库绝对路径> 或 --write <绝对路径>；已有单用 fleet-go amend <名> --write <绝对路径>。')


def default_line(project):
    if project:
        try:
            config = json.loads((Path(project) / '.agent-fleet/project.json').read_text())
            line = config.get('defaultLine') if isinstance(config, dict) else None
        except (FileNotFoundError, NotADirectoryError, json.JSONDecodeError):
            return None
        if isinstance(line, str) and line != 'unknown' and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', line):
            return line


def decisions(project, task):
    files = [(Path.home() / '.agents/AGENTS.md').resolve().with_name('decisions.md')]
    if project:
        files[:0] = [Path(project) / p for p in ('.rankup/decision-rules.md', '.rankup/decisions.md', 'decisions.md')]
    matches = {}
    task = task.casefold()
    focus = task[:450]
    subject = focus[:90]
    for path in files:
        try:
            lines = path.read_text().splitlines()
        except (FileNotFoundError, NotADirectoryError):
            continue
        section = ''
        user_file = path == files[-1] or any('没标的都是用户定' in s for s in lines[:5])
        for n, line in enumerate(lines, 1):
            if line.startswith('#'):
                section = line
            match = re.fullmatch(r'- (?:〔用户定〕|【用户已定】)?\s*\*\*([^*]+)\*\*[：: ]+(.{2,300})', line)
            if not match and re.search('用户已定|用户定', section + line):
                match = re.fullmatch(r'- (.{2,40}?)[：:](.{2,300})', line)
            if not match or line.endswith(('：', ':')) or (n < len(lines) and lines[n].startswith('  ')):
                continue
            title = match[1].strip().casefold()
            if '〔主线〕' in line or not (user_file or re.search('用户已定|用户定|用户拍板', section + line)):
                continue
            product = re.match(r'#+ ([a-zA-Z][a-zA-Z0-9.-]+) ', section)
            if product and product[1].casefold() not in task:
                continue
            key = re.sub(r'[〔【（]?(?:用户已定|用户定|用户拍板)[〕】）]?', '', title).strip()
            names = [re.split(r'[（，]', key)[0], *re.findall(r'`([a-z0-9_]{7,})`', key)]
            global_rule = path == files[-1]
            if global_rule and re.fullmatch(r'[a-z0-9.-]+', key):
                # 网站名可能只是对照对象。决定的内容也要和任务相符。
                terms = re.findall(r'[一-龥]{2,}', match[2])
                if not any(t in focus for t in terms):
                    continue
            if not global_rule:
                names.extend(word[:6] for word in re.findall(r'[一-龥]{7,}', key))
            if any(len(k) >= 4 and re.search(r'(?<![a-z0-9])' + re.escape(k) + r'(?![a-z0-9])',
                                           subject if global_rule else focus) for k in names):
                matches.setdefault(key, f'> {line[2:]} （{path}:{n}）')
    return [matches[k] for k in sorted(matches, key=len, reverse=True)[:5]]


def same_tree(meta, writes, worktree):
    original = (meta.get('worktree') or {}).get('path') or (meta.get('object') or {}).get('repo')
    def root(path):
        p = Path(path).expanduser().resolve()
        return next((d for d in (p, *p.parents) if (d / '.git').exists()), p)
    old = [original] if original else meta.get('writes') or (meta.get('object') or {}).get('writes') or []
    if worktree is not None:
        if not worktree.startswith(('/', '~')):
            return False
        writes = [worktree]
    return any(root(a) == root(b) or Path(a).resolve() in Path(b).resolve().parents
               for a in old for b in writes)
