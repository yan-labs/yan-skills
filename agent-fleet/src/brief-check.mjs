// Advisory only: never infer authorization or rewrite the supplied scope.
const QUOTED_SPAN = /「[^」\n]*」|“[^”\n]*”|『[^』\n]*』|`[^`\n]*`|"[^"\n]*"/g;
const NEG_PREFIX = /(?:不[得要能可再以会应]?|禁[止绝]?|防[止范]?|避免|无需|不必|勿|别|拒绝|阻止|未|无|非|零)\s*$/;
const AUDIT_PREFIX = /(?:能否|是否|可否|有没有|检查|核对|验证|测试|引入|存在|防止|避免|复核|审视).{0,14}$/;

const AUTO_GUIDE_PREFIXES = [
  '动手前先按工程共识想清楚：',
  '你是这单的负责人，',
  '全程在当前执行线程完成，不启动子代理或子线程。',
  '本单为明确授权的总管，',
  '外部 CI、部署或后台作业预计等待超过 2 分钟时，',
  '观察 PR 用 `gh-pr:',
  '部署条件用 `deploy:',
  '按正文和授权块所列业务目的',
  '按正文所列业务目的',
  '硬边界：任何密钥、token、私钥绝不进报告',
  '先完成独立事项。登记可查询对象',
];

function isAutoSection(heading, content) {
  if (heading === '授权与边界') return /^授权块：|（`(?:local|local-commit|deploy-test|deploy-prod|readonly-web|paid|review)`/m.test(content);
  if (heading === '许愿式高目标') return content.includes('这一单按许愿的方式做：');
  if (heading === '开工前先看') return content.trimStart().startsWith('请按任务需要阅读：');
  if (heading === '允许范围') return content.includes('正文明确写了“允许读写”的路径');
  if (heading === '验收与报告') return content.includes('「## 结论」下第一行用一个词开头');
  if (heading === '已知坑') return content.includes('项目派单经验：');
  return false;
}

function stripBoilerplate(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const kept = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^(?:归类：|REPORT:|本机执行偏差：|调遣令偏差：)/.test(line)) { i++; continue; }
    if (AUTO_GUIDE_PREFIXES.some(prefix => line.startsWith(prefix))) { i++; continue; }
    const secMatch = line.match(/^## ([^\n]+)/);
    if (secMatch) {
      const heading = secMatch[1].trim();
      let j = i + 1;
      while (j < lines.length && !/^## /.test(lines[j])) j++;
      const sectionBody = lines.slice(i + 1, j).join('\n');
      if (isAutoSection(heading, sectionBody)) { i = j; continue; }
    }
    kept.push(line);
    i++;
  }
  return kept.join('\n').trim();
}

function hasRiskPhrase(body, pattern, extraReject) {
  for (const line of body.split(/\r?\n/)) {
    const cleaned = line.replace(QUOTED_SPAN, '');
    for (const m of cleaned.matchAll(pattern)) {
      const prefix = cleaned.slice(Math.max(0, m.index - 16), m.index);
      if (NEG_PREFIX.test(prefix)) continue;
      if (extraReject && extraReject(prefix, cleaned, m)) continue;
      return true;
    }
  }
  return false;
}

export function briefAdvice(text) {
  const body = stripBoilerplate(text);
  const advice = [];

  if (hasRiskPhrase(
    body,
    /(?:直接|先)?绕过(?:检查|校验|验证|门禁|限制|认证|授权|安全|准入|审批|保护|防护|规则|防线|锁|限流)/g,
    prefix => AUDIT_PREFIX.test(prefix) || /可$/.test(prefix),
  )) {
    advice.push('「绕过」：请写清具体路径、适用范围及仍执行的检查；不得声称保留未经核实的防线。');
  }
  if (hasRiskPhrase(body, /去掉所有.{0,8}(?:防护|暂停)/g)) {
    advice.push('「去掉所有防护/暂停」：核实实际范围；如果仅调整性能限速，可写“性能限速改为静态配置，防误删全部保留”（仅在事实如此时）。');
  }
  if (hasRiskPhrase(body, /关闭检查/g)) {
    advice.push('「关闭检查」：列明调整的检查、原因、范围及仍保留的检查；不要扩大授权。');
  }
  if (hasRiskPhrase(body, /删除生产数据/g)) {
    advice.push('「删除生产数据」：列明准确对象、所有者授权、执行边界、备份及恢复方案；未经核实不得假称安全。');
  }
  return advice;
}
