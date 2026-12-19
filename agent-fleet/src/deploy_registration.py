"""Shared validation for project release branch registrations."""
from pathlib import Path
import re
import subprocess

TEST_MERGE_BRANCHES = ('test', 'test-oversea', 'ai-dev', 'ai-dev-oversea')
REPO_KEY = re.compile(r'[a-z0-9][a-z0-9_.-]*/[a-z0-9_.-]+')
SERVICE_KEY = re.compile(r'[a-z0-9][a-z0-9-]*')


def valid_deploy_merge_branch(tier, branch, *, explicit=False):
    if not isinstance(branch, str) or not branch:
        return False
    if tier == 'test':
        return branch in TEST_MERGE_BRANCHES
    return (tier == 'prod' and not branch.startswith('-') and (explicit or branch not in TEST_MERGE_BRANCHES)
            and subprocess.run(['git', 'check-ref-format', f'refs/heads/{branch}'],
                               capture_output=True, timeout=5).returncode == 0)


def repo_slug(value):
    """把 owner/repo、https 或 ssh 形式的 GitHub 地址规范成小写 owner/repo；认不出返回空。"""
    match = re.fullmatch(r'(?:(?:https://|ssh://git@|git@)?github\.com[:/])?([A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9_.-]+?)(?:\.git)?/?', (value or '').strip())
    return match.group(1).lower() if match else ''


def task_origin_repo(meta):
    """本单登记的仓库的 origin（owner/repo）。只取最具体的那一个登记：本单 worktree，没有就取入口仓库，再没有才是项目根；
    取到的那个读不出 origin 就返回空，不往下一个猜。"""
    path = (meta.get('worktree') or {}).get('path') or (meta.get('object') or {}).get('repo') or meta.get('project')
    if not path or not Path(path).is_dir():
        return '', path
    result = subprocess.run(['git', '-C', str(path), 'remote', 'get-url', 'origin'], capture_output=True, text=True)
    return (repo_slug(result.stdout) if result.returncode == 0 else ''), path


def merge_branches_by_repo(registration):
    if 'mergeBranchesByRepo' not in registration:
        return {}
    branches = registration['mergeBranchesByRepo']
    if registration.get('tier') != 'prod' or not isinstance(branches, dict):
        raise ValueError('mergeBranchesByRepo 必须是生产目标中的仓库到分支映射。')
    for repo, branch in branches.items():
        if not REPO_KEY.fullmatch(repo) or not valid_deploy_merge_branch('prod', branch, explicit=True):
            raise ValueError('mergeBranchesByRepo 须使用小写 owner/repo 和有效生产分支。')
    return branches


def merge_branches_by_service(registration):
    if 'mergeBranchesByService' not in registration:
        return {}
    repos = registration['mergeBranchesByService']
    if registration.get('tier') != 'prod' or not isinstance(repos, dict):
        raise ValueError('mergeBranchesByService 必须是生产目标中的仓库到服务分支映射。')
    for repo, services in repos.items():
        if not REPO_KEY.fullmatch(repo) or not isinstance(services, dict) or not services:
            raise ValueError('mergeBranchesByService 须使用小写 owner/repo 和非空服务映射。')
        for service, branch in services.items():
            if not SERVICE_KEY.fullmatch(service) or not valid_deploy_merge_branch('prod', branch, explicit=True):
                raise ValueError('mergeBranchesByService 须使用小写服务名和有效生产分支。')
    return repos


def registered_merge_branch(registration, tier, repo, service=None):
    if registration.get('tier') != tier:
        return None
    repo_branches = merge_branches_by_repo(registration)
    service_branches = merge_branches_by_service(registration).get(repo)
    if service is not None or service_branches is not None:
        return (service_branches or {}).get(service)
    if repo in repo_branches:
        return repo_branches[repo]
    branch = registration.get('mergeBranch')
    return branch if valid_deploy_merge_branch(tier, branch) else None
