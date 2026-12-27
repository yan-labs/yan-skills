const mergeGate = /\bgh\s+(?:pr\s+merge|api\b[^;\n]*(?:\/pulls\/\S+\/merge|mergePullRequest))\b/i;
const reviewWrite = /\b(?:git\s+(?:push|commit)|gh\s+(?:pr|issue)\s+(?:create|edit|close|reopen|comment|review)|fleet-go\s+triage-pr\s+(?:merge|review)|fleet\s+alerts\s+(?:close|claim))\b/i;
const productionRules = [
  ['triage:block-prod-delete', /\b(?:drop\s+(?:table|schema|database)|truncate(?:\s+table)?\s+\S+|delete\s+from|(?:kubectl|aws\s+s3)\b[^;\n]*\b(?:delete|rm)\b|rm\s+[^;\n]*-[a-z]*(?:r[a-z]*f|f[a-z]*r)[a-z]*\s+[^;\n]*(?:\/var\/lib|\/opt\/[^\s/]+\/data|\/data|\/srv)\b)\b/i],
  ['triage:block-prod-migration', /\b(?:prisma\s+migrate|knex\s+migrate(?::\w+)?|alembic\s+(?:upgrade|downgrade)|(?:manage\.py|artisan)\s+migrate|(?:migrate|dbmate|flyway|liquibase)\s+(?:up|down|migrate|rollback|update)|d1\s+migrations\s+apply|(?:db:migrate|db:push|drizzle-kit\s+push)|alter\s+table|create\s+table)\b/i],
  ['triage:block-prod-data-write', /\b(?:update\s+[\w."]+\s+set|insert\s+into|replace\s+into|copy\s+[\w."]+\s+from)\b/i],
];

const safeProcessQuery = '进程查询只用 pgrep -f 模式或 ps -p PID -o pid=,comm=';

// Keep process options case-sensitive in both JS and Go (pgrep -A != -a).
const cmdStart = String.raw`(?:^|[;|&(\n])\s*(?:(?:sudo|env|command|exec|nohup|if|then|do|else|elif|[A-Za-z_]\w*=[^\s;|&]*)\s+)*(?:[^\s;|&]*/)?`;
const options = withArg => String.raw`(?:(?:-[${withArg}]\s+[^\s;|&-][^\s;|&]*|-[a-zA-Z0-9]+|--[a-z-]+(?:=[^\s;|&]+)?)\s+)*`;
const pgrepUnsafe = new RegExp(cmdStart + String.raw`pgrep\s+` + options('dgGPstuUF') +
  String.raw`(?:-[a-zA-Z]*[la][a-zA-Z]*|--list-(?:full|name))\b`);
const psUnsafe = new RegExp(cmdStart + String.raw`ps\s+(?:[a-zA-Z]*(?:aux|eww|wwe)[a-zA-Z]*\b|` +
  options('pUuGgtoO') + String.raw`(?:-[a-zA-Z]*(?:aux|eww|wwe|ef|fe|ww)[a-zA-Z]*\b|(?:-[a-zA-Z]*o\s*|--format(?:=|\s+))['"]?(?:[^\s;|&]*,)?(?:args|command|cmd)(?:[=,\s;|&'")]|$)))`);

function commandRules({ auth, readonly }) {
  return [
    [safeProcessQuery, pgrepUnsafe],
    [safeProcessQuery, psUnsafe],
    ['merge-gate', mergeGate],
    ...(readonly ? [['readonly-review', reviewWrite]] : []),
    ...(auth.includes('deploy-prod') ? productionRules : []),
  ];
}

export function triageCommandBlock(command, identity) {
  if (typeof command !== 'string' || !command.trim()) return 'unavailable';
  const normalized = command.replace(/\\\r?\n/g, '').replace(/[\x27"\x60]/g, '');
  return commandRules(identity).find(([, pattern]) => pattern.test(normalized))?.[0] ?? null;
}

export function triageAgySettings(identity) {
  // Antigravity evaluates command regexes against anchored tokens or the full
  // command. These patterns are also compatible with its Go regex engine.
  const deny = commandRules(identity).map(([, pattern]) =>
    'command(regex:' + (pattern.ignoreCase ? '(?is)' : '(?s)') + '.*' + pattern.source + '.*)');
  return {
    modelProvider: '',
    useG1Credits: false,
    permissions: { deny: [...deny, 'mcp(*)', 'execute_url(*)'] },
  };
}
