// Routing is conservative: an entire caller workflow must opt in before its
// session can move away from Chrome. Never retry an executed browser operation
// in another backend: it may already have produced side effects.
export function resolveBackend({ requested = 'auto', eligible = false, url, commands = [], egoAvailable = true, toolsShareDomain = '', allowedHosts = [] } = {}) {
  if (!['auto', 'ego', 'opencli'].includes(requested)) throw new Error(`Invalid OPENCLI_BACKEND: ${requested}`);
  const hosts = [];
  for (const target of [url, ...commands.filter((step) => step.cmd === 'open').map((step) => step.args?.url)]) {
    try { const parsed = new URL(target); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('bad protocol'); hosts.push(parsed.hostname.toLowerCase()); }
    catch { return { backend: 'opencli', fallbackReason: 'unknown-target' }; }
  }
  const domain = String(toolsShareDomain).toLowerCase();
  const isHost = (host, suffix) => host === suffix || host.endsWith(`.${suffix}`);
  const shared = (host) => isHost(host, 'semrush.com') || isHost(host, 'similarweb.com') ||
      (domain && ['dash', 'sem', 'sim'].some((p) => isHost(host, `${p}.${domain}`)));
  if (hosts.some(shared)) {
    return { backend: 'opencli', fallbackReason: 'shared-account' };
  }
  if (requested === 'opencli') return { backend: 'opencli', fallbackReason: null };
  if (!eligible) return { backend: 'opencli', fallbackReason: 'workflow-not-migrated' };
  if (!commands.every((step) => ['open', 'eval', 'wait'].includes(step.cmd) &&
      (step.cmd !== 'wait' || Number.isFinite(Number(step.args?.seconds))) &&
      (step.cmd !== 'eval' || (typeof step.args?.js === 'string' && step.args?.frame == null)) &&
      (step.cmd !== 'open' || typeof step.args?.url === 'string')))  {
    return { backend: 'opencli', fallbackReason: 'unsupported-command' };
  }
  if (!egoAvailable) return { backend: 'opencli', fallbackReason: 'ego-unavailable' };
  const allowed = Array.isArray(allowedHosts) ? allowedHosts.map((h) => String(h).toLowerCase()) : [];
  if (allowed.some(shared)) return { backend: 'opencli', fallbackReason: 'shared-account' };
  // Without the shared-service domain we cannot prove arbitrary hosts are
  // unrelated to it. Only audited public workflows and loopback fixtures
  // may opt in until the domain is configured.
  if (!domain && [...hosts, ...allowed].some((host) => !['app.appfigures.com', 'chrome-stats.com', 'www.trustpilot.com', '127.0.0.1', 'localhost'].includes(host))) {
    return { backend: 'opencli', fallbackReason: 'shared-domain-unconfigured' };
  }
  if (!allowed.length || hosts.some((host) => !allowed.includes(host))) return { backend: 'opencli', fallbackReason: 'target-not-allowlisted' };
  return { backend: 'ego', fallbackReason: null };
}

export function compileEgoBatch(session, commands, allowedHosts = []) {
  const encoded = JSON.stringify({ name: `oc:${session}`, commands, allowedHosts: allowedHosts.map((h) => String(h).toLowerCase()) });
  return `const input = ${encoded};
const task = await taskSpace(input.name);
console.log('OPENCLI_EGO_SPACE=' + JSON.stringify(task.spaceId));
const page = task.page('p1');
const results = [];
const verifyUrl = async () => {
  const current = new URL(await page.url());
  if (!['http:', 'https:'].includes(current.protocol) || !input.allowedHosts.includes(current.hostname.toLowerCase())) throw new Error('navigation outside allowed hosts');
};
  for (const [index, step] of input.commands.entries()) {
    let result = null;
    try {
      if (step.cmd === 'open') { await page.goto(step.args.url); await verifyUrl(); }
      else if (step.cmd === 'eval') { await verifyUrl(); result = await page.evaluate(step.args.js); await verifyUrl(); }
      else if (step.cmd === 'wait') { await verifyUrl(); await page.waitForTimeout(Math.max(0, Number(step.args.seconds)) * 1000); await verifyUrl(); }
      else throw new Error('unsupported command');
      results.push({cmd:step.cmd,index,ok:true,result});
    } catch (error) {
      results.push({cmd:step.cmd,index,ok:false,error:String(error.message || error)});
      break;
    }
  }
console.log('OPENCLI_EGO_RESULT=' + JSON.stringify(results));`;
}
