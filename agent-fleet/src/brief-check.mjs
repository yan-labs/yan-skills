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

function extractBoilerplateAuth(sectionText) {
  const explicit = sectionText.match(/^授权块：([^\n]+)/m);
  if (explicit) return explicit[1].split(',').map(x => x.trim()).filter(Boolean);
  const found = [];
  for (const m of sectionText.matchAll(/（`(local|local-commit|deploy-test|deploy-prod|readonly-web|paid|review)`/g)) {
    if (!found.includes(m[1])) found.push(m[1]);
  }
  return found;
}

function isAutoSection(heading, content) {
  if (heading === '授权与边界') return /^授权块：|（`(?:local|local-commit|deploy-test|deploy-prod|readonly-web|paid|review)`/m.test(content);
  if (heading === '许愿式高目标') return content.includes('这一单按许愿的方式做：');
  if (heading === '开工前先看') return content.trimStart().startsWith('请按任务需要阅读：');
  if (heading === '允许范围') return content.includes('正文明确写了“允许读写”的路径');
  if (heading === '验收与报告') return content.includes('「## 结论」下第一行用一个词开头');
  if (heading === '已知坑') return content.includes('项目派单经验：');
  return false;
}

function parseBrief(raw) {
  const s = String(raw || '');
  let authList = [];
  const isReviewHeader = /^归类：[^\n]*只读复核/m.test(s);

  const lines = s.split(/\r?\n/);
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
      if (heading === '授权与边界') {
        const extracted = extractBoilerplateAuth(sectionBody);
        if (extracted.length) authList = extracted;
      }
      if (isAutoSection(heading, sectionBody)) { i = j; continue; }
    }
    kept.push(line);
    i++;
  }

  const body = kept.join('\n').trim();
  const actionMatch = body.match(/^动作[ \t]*[:：][ \t]*([^\n]+)/m);
  const isReadOnlyAction = actionMatch ? /^\s*只读\s*$/.test(actionMatch[1]) : false;
  const isReadOnlyAuth = authList.length > 0 && authList.every(a => a === 'review' || a === 'readonly-web');
  return { body, authList, isReadOnly: isReviewHeader || isReadOnlyAuth || isReadOnlyAction };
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

function isSensitiveTask(body, authList, isReadOnly) {
  if (isReadOnly) return false;
  if (authList.some(a => a === 'deploy-prod' || a === 'deploy-test')) return true;
  if (hasRiskPhrase(body, /去掉所有.{0,8}(?:防护|暂停)|关闭检查|删除生产数据/g)) return true;
  for (const line of body.split(/\r?\n/)) {
    const cleaned = line
      .replace(QUOTED_SPAN, '')
      .replace(/(?:不涉及|不含|不做|不发|不发布|不自行|不删除|不删|不清理|不关闭|不修改|非|禁止|不得|不要|不碰|严禁|不改|只读核?|只读查)[^，。；;\n]{0,20}(?:生产|预发|线上|部署|发布|删除|清理|开关|档位|权限|凭据|检查|防护)/g, '')
      .replace(/(?:生产|预发|线上)(?:部署|发布|迁移|写入)[^，。；;\n]{0,8}交(?:总管|派单方)/g, '')
      .replace(/(?:删除|保护|生产)[、,/]*(?:保护|生产|删除)*类(?:返修|改动|复审)/g, '');
    if (/(?:发|部署到?|上线|合入|切流|放量|灰度|操作|修改|删除|清理).{0,8}(?:生产|预发|线上)|生产(?:发布|部署|环境|数据|开关|流量|放量|流水线|集群|库|表)|(?:预发|线上)(?:发布|部署|数据)/.test(cleaned)) return true;
    if (/(?:数据|过期数据|历史数据|记录|批量)(?:清理|删除)|清理线|放档|停删|(?:修改|改动|调整|实现|加固).{0,15}(?:retention-gc|notification-gc)/.test(cleaned)) return true;
    if (/(?:修改|调整|配置|注入|下发|提取).{0,8}(?:凭据|密钥|认证|权限|访问控制)|跨环境访问|测试网络权限/.test(cleaned)) return true;
    if (/(?:扣费|退款|付费写入|第三方账号.{0,8}写入)/.test(cleaned)) return true;
  }
  return false;
}

export function briefAdvice(text) {
  const { body, authList, isReadOnly } = parseBrief(text);
  const advice = [];

  if (isSensitiveTask(body, authList, isReadOnly)) {
    const missing = [];
    if (!/(?:自有|自家|我方|本人|所有者|用户|团队|项目负责人|负责人|指挥台).{0,20}(?:系统|账号|仓库|服务|环境|设施|授权|批准|已批|同意|确认|要求|定)|授权来源|授权出处|用户授权|已授权|已批准|项目已定|DEC-\d+|decisions\.md/s.test(body)) {
      missing.push('自有对象与授权来源');
    }
    if (!/(?:目的|目标|为了|意图|背景|业务价值|原因|解决|加固|修复|验证|上线)/.test(body)) {
      missing.push('业务目的');
    }
    if (!/(?:保留|维持|保持|不动|不改|不变|不删|继续生效).{0,30}(?:防误删|回滚|回退|安全|防线|检查|保护|开关|档位|HOLD|0\s*档|门禁|栅栏|索引)|(?:防误删|安全检查|保护|档位|开关).{0,20}(?:保留|维持|保持|不动|不改|不变|全部保留|一项不动)|回滚|回退|止损|恢复方案|备份|不涉及.{0,12}(?:部署|线上|生产)|纯代码与测试/s.test(body)) {
      missing.push('保留的安全防线或回滚措施');
    }
    if (!/(?:执行边界|硬边界|只读|只写代码|纯代码|本单只做|允许范围|可写路径|团队.{0,6}流水线|经.{0,8}流水线|走.{0,8}流水线|不涉及.{0,12}(?:部署|线上|生产)|不碰|不改.{0,8}(?:开关|档位)|不合并|不部署)/s.test(body)) {
      missing.push('执行边界');
    }
    if (missing.length) advice.push(`请核实并补充：${missing.join('、')}；不适用的项目说明原因。`);
  }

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
