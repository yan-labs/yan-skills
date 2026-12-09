/** 统一过滤日志、失败证据及裁判请求；连接配置整值隐藏，裸 URL 只隐藏密码以保留定位信息。 */
export function redactEvidence(value) {
  const redactText = text => {
    for (const [name, secret] of Object.entries(process.env)) {
      if (/(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(name) && secret?.length >= 4) text = text.split(secret).join('[REDACTED]');
    }
    return text.replace(/(\b[\w.-]+_(?:URL|DSN)["']?\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}]+)/gi, '$1[REDACTED]')
      .replace(/(\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]*:)[^\s/@]*@/gi, '$1[REDACTED]@')
      .replace(/\b(?:Bearer\s+|sk-)[\w.+/=-]+/gi, '[REDACTED]')
      .replace(/((?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]');
  };
  if (typeof value === 'string') {
    try { value = JSON.parse(value); }
    catch { return redactText(value); }
  }
  return JSON.stringify(value ?? null, (key, item) =>
    /(?:api[_-]?key|token|password|secret|authorization|_url|_dsn)$/i.test(key) ? '[REDACTED]'
      : typeof item === 'string' ? redactText(item) : item);
}
