#!/usr/bin/env node
import { firstJson, opencli, parseFlags, printJson, run, showHelpIfRequested} from './opencli-core.mjs';

const flags = parseFlags(process.argv.slice(2));
showHelpIfRequested(flags, import.meta.url);
const installed = (await opencli(['--version'])).stdout.trim();
const doctor = await opencli(['doctor', '-v'], { allowFailure: true, timeoutMs: 30_000 });
let latest = null;
if (flags['check-update']) {
  const npm = await run('npm', ['view', '@jackwener/opencli', 'version', '--json'], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (npm.code === 0) {
    try { latest = firstJson(npm.stdout); } catch { latest = npm.stdout.replaceAll('"', '').trim(); }
  }
}
let doctorJson = null;
try { doctorJson = JSON.parse(doctor.stdout.trim()); } catch {
  try { doctorJson = firstJson(doctor.stdout); } catch {}
}
const d = doctorJson?.data || null;
const daemon = d ? Boolean(d.daemonRunning && !d.daemonStale) : /\[OK\] Daemon/.test(doctor.stdout);
const extension = d ? Boolean(d.extensionConnected) : /\[OK\] Extension/.test(doctor.stdout);
const connectivity = d ? Boolean(d.connectivity?.ok) : /\[OK\] Connectivity/.test(doctor.stdout);
const report = {
  ok: doctor.code === 0 && daemon && extension && connectivity,
  installed,
  latest,
  updateAvailable: Boolean(latest && latest !== installed),
  daemon,
  extension,
  connectivity,
};
printJson(report);
if (!report.ok) process.exitCode = 1;
