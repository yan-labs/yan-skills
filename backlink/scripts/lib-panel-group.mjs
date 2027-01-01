import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';

let owned;
const panelEntry = /^(?:semrush|similarweb|tools-share)-.*\.mjs$/;
function invoke(args) {
  const result = spawnSync('opencli', args, { encoding: 'utf8', timeout: 20000, env: process.env });
  if (result.error || result.status !== 0) throw new Error('OpenCLI group operation failed; check browser connectivity and group state');
  return JSON.parse(result.stdout);
}

export function ensurePanelGroup(args, options = {}) {
  if (!panelEntry.test(basename(process.argv[1] || '')) || args[0] !== 'browser' || process.env.OPENCLI_GROUP || options.env?.OPENCLI_GROUP) return;
  const name = `panel-${randomUUID()}`;
  try { invoke(['browser', 'group', 'open', name]); }
  catch (error) { throw new Error(`OpenCLI group could not be created: ${error.message}`); }
  owned = name;
  process.env.OPENCLI_GROUP = name;
  process.once('exit', cleanupPanelGroup);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { cleanupPanelGroup(); process.exit(signal === 'SIGINT' ? 130 : 143); });
}

export function cleanupPanelGroup() {
  if (!owned) return;
  const name = owned;
  owned = undefined;
  try {
    const result = invoke(['browser', 'group', 'status', name]);
    const sessions = new Set((result.data?.tabs || []).map(tab => tab.session).filter(Boolean));
    for (const session of sessions) invoke(['browser', '--session', session, 'close']);
    const remaining = invoke(['browser', 'group', 'status', name]).data?.tabs || [];
    for (const tab of remaining) {
      if (!tab.session || tab.tabId == null) throw new Error('group contains a tab without a session or id');
      invoke(['browser', '--session', tab.session, 'tab', 'close', String(tab.tabId)]);
    }
    invoke(['browser', 'group', 'close', name]);
  } catch (error) {
    console.error('OpenCLI group cleanup failed: ' + error.message);
    process.exitCode = process.exitCode || 1;
  }
}
