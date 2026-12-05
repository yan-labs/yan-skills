// Advisory only: never infer authorization or rewrite the supplied scope.
export function briefAdvice(text) {
  const s = String(text || '');
  const missing = [];
  if (!/(自有|本人|所有者|用户).{0,25}(系统|账号|仓库|授权)|授权来源|用户授权/s.test(s)) missing.push('自有对象与授权来源');
  if (!/(目的|目标|为了|业务价值)/.test(s)) missing.push('业务目的');
  if (!/(保留|维持).{0,35}(防误删|回滚|安全|防线|检查)/s.test(s)) missing.push('保留的安全防线或回滚措施');
  if (!/(执行边界|只读|只写代码|生产.{0,20}流水线|允许范围)/s.test(s)) missing.push('执行边界');
  const advice = missing.length ? [`请核实并补充：${missing.join('、')}；不适用的项目说明原因。`] : [];
  if (/绕过/.test(s)) advice.push('「绕过」：请写清具体路径、适用范围及仍执行的检查；不得声称保留未经核实的防线。');
  if (/去掉所有.{0,8}(防护|暂停)/.test(s)) advice.push('「去掉所有防护/暂停」：核实实际范围；如果仅调整性能限速，可写“性能限速改为静态配置，防误删全部保留”（仅在事实如此时）。');
  if (/关闭检查/.test(s)) advice.push('「关闭检查」：列明调整的检查、原因、范围及仍保留的检查；不要扩大授权。');
  if (/删除生产数据/.test(s)) advice.push('「删除生产数据」：列明准确对象、所有者授权、执行边界、备份及恢复方案；未经核实不得假称安全。');
  return advice;
}
