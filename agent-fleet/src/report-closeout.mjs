import { readFileSync, appendFileSync } from 'node:fs';
import { writeRunResult } from './pid.mjs';
import { resolve } from 'node:path';

const fields = {
  成没成: /^(?:成没成|是否完成|判定|结论|结果|完成情况|完成状态)|^(?:已完成|完成|部分完成|未完成|受阻|需裁定|可放行|不可放行|失败|通过|不通过)/,
  动了什么: /^(?:动了什么|做了什么|做过的事|改了什么|已做|已完成事项|改动|变更|实际执行|修改|执行内容|交付物|产物|修复内容|只读检查|只读核查|未改动|没有改动)/,
  没做什么: /^(?:没做什么|没做完|没验到|未做|未完成项|未执行|未覆盖|未验证|未处理|没有做|尚未|剩余|未上线|未部署|未发布|未合入|未合并|没有未完成|未完成[／/：:])/,
  意外发现: /^(?:意外发现|意外|额外发现|新发现|其他发现|异常|发现的问题|偏差|无意外|没有意外|未发现异常)/,
  要谁决定: /^(?:要谁决定|谁来决定|需(?:要)?(?:用户|派单方|主对话)?(?:决定|拍板|裁定|确认)|待(?:决定|裁定|确认|拍板)|无需(?:用户|决定|裁定|拍板)|不需要用户|不用用户|用户无需|交给派单方)/,
};

export function missingFields(report) {
  const lines = report.replace(/^```[^\n]*\n[\s\S]*?^```.*$/gm, '')
    .split(/\r?\n/).map(s => s.replace(/^[\s#>*|+\d.、)）-]+/, '').replace(/^[一二三四五六七八九十]+、/, '').replaceAll('**', '').trim()).filter(Boolean);
  return Object.keys(fields).filter(key => !lines.some((line, i) => {
    const match = line.match(fields[key]);
    if (!match) return false;
    return /[\p{L}\p{N}]/u.test(line.slice(match[0].length)) ||
      /^(?:未合入|未部署|未上线|未发布|未合并|无需裁定|无需决定|无意外|没有意外|未发现异常)[。！.!]?$/.test(line) ||
      (key === '成没成' && /^(?:完成|部分完成|受阻|需裁定|可放行|不可放行|失败|通过|不通过)[。！.!]?$/.test(line)) ||
      Boolean(lines[i + 1] && !Object.values(fields).some(re => re.test(lines[i + 1])));
  }));
}

// 收尾失败只能提示。返回原执行回执，避免覆盖提交、验收与退出状态。
export const withCloseout = run => async options => {
  const path = options.reportPath && resolve(options.cwd || '.', options.reportPath);
  const read = () => {
    try { return readFileSync(path, 'utf8'); }
    catch (err) { if (err.code !== 'ENOENT') console.error('读取交单报告失败', err.code); return ''; }
  };
  const before = path && read();
  const result = await run(options);
  if (!path || !result?.ok || result.yield || result.stopped || result.failureSignal ||
      result.externalWait?.waiting || result.continueRequired || options.noContinue ||
      process.env.FLEET_NO_CONTINUE === '1') return result;
  let report = read();
  if ((report && report === before) || /安全拒绝|巡检换班|^交单报告仍缺：/m.test(report)) return result;
  let missing = missingFields(report);
  if (!missing.length) return result;
  const resume = result.threadId || result.sessionId;
  if (resume) {
    const prompt = `只补报告 ${JSON.stringify(path)}，缺少：${missing.join('、')}。只依据本会话已有证据，保留原结论、验收和正文，补上各项（没有写无，不确定写未知）。禁止重做任务、执行验证、修改其他文件或对外操作。补完立即结束。`;
    try {
      const repair = await run({ ...options, resume, prompt, resumeInstruction: null,
        noContinue: true, handoff: false, reportPath: undefined, progress: undefined });
      if (!repair?.ok) console.error('报告补写未成功，保留原交单结果');
    } catch (err) { console.error('报告补写中断，保留原交单结果', err.name); }
    // 同一运行编号的执行器会复用结果文件。交单仍以原回复为准。
    if (result.resultPath && result.result) {
      try { writeRunResult(result.resultPath, result.result); }
      catch (err) { console.error('恢复原执行回复失败', err.code); }
    }
    report = read();
    missing = missingFields(report);
  }
  if (missing.length) {
    const note = '交单报告仍缺：' + missing.join('、');
    console.error(note);
    // 缺报告时由 fillReport 原子回填原回复，不能先创建只含提示的文件。
    if (!report) return result;
    try { appendFileSync(path, '\n\n' + note + '\n', { flag: 'a' }); }
    catch (err) { console.error('记录报告缺项失败', err.code); }
  }
  return result;
};
