const STALE_AFTER_MS = 30 * 60 * 1000;
const RECOVERY_CHECKS = 3;

export async function portfolioHealth(snapshot, wasReported, now = Date.now()) {
  const failedScans = ['purchases', 'sales'].filter((name) => snapshot.sync?.[name]?.ok !== true);
  for (const name of failedScans) {
    const detail = String(snapshot.sync?.[name]?.error ?? 'Missing confirmation').replace(/[\r\n]+/g, ' ');
    console.warn(`Published snapshot has an incomplete ${name} scan: ${detail}`);
  }
  const reasons = [];
  if (failedScans.length) reasons.push(`Incomplete scans: ${failedScans.join(', ')}`);
  if (now - Date.parse(snapshot.asOf) > STALE_AFTER_MS) reasons.push('Public snapshot is more than 30 minutes old');
  if (!reasons.length) return { status: 'healthy', reason: '' };
  return { status: await wasReported() ? 'reported' : 'alert', reason: reasons.join('. ') };
}

function portfolioObservation(jobs) {
  const deploy = jobs.find((job) => job.name === 'deploy');
  if (!deploy || deploy.conclusion === 'cancelled') return;

  const steps = deploy.steps ?? [];
  const fresh = steps.find((step) => step.name === 'Record healthy public portfolio'
    || step.name === 'Record fresh public portfolio');
  if (fresh?.conclusion === 'success') {
    return { reported: false, at: Date.parse(fresh.completed_at) };
  }

  const incident = steps.find((step) => step.name === 'Report portfolio incident'
    || step.name === 'Report stale public portfolio');
  if (incident?.conclusion === 'failure' || incident?.conclusion === 'success') {
    return { reported: true, at: Date.parse(incident.completed_at) };
  }

  // Before alert tracking, this step succeeded only on the newly generated snapshot.
  const legacyVerification = steps.find((step) => step.name === 'Verify actual public snapshot and page');
  if (!fresh && !incident && legacyVerification?.conclusion === 'success') {
    return { reported: false, at: Date.parse(legacyVerification.completed_at) };
  }
}

export async function wasPortfolioOutageReported({
  apiUrl, repository, branch, runId, runAttempt, token, request = fetch,
}) {
  const actionsUrl = `${apiUrl}/repos/${repository}/actions`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' };
  const get = async (path) => {
    const response = await request(`${actionsUrl}/${path}`, { headers, signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Could not read the portfolio alert history: GitHub API HTTP ${response.status}`);
    return response.json();
  };

  let previousAttempt;
  if (runAttempt > 1) {
    const { jobs } = await get(`runs/${runId}/attempts/${runAttempt - 1}/jobs`);
    previousAttempt = portfolioObservation(jobs);
  }

  // Only completed portfolio checks count. A successful run can also be a suppressed alert.
  let healthyChecks = 0;
  const pageSize = 10;
  const query = new URLSearchParams({ branch, status: 'completed', per_page: String(pageSize) });
  // The filtered GitHub endpoint exposes at most 1,000 runs.
  for (let page = 1; page * pageSize <= 1000; page++) {
    query.set('page', String(page));
    const { workflow_runs: runs } = await get(`workflows/pages.yml/runs?${query}`);
    // A re-run can complete after a run with a higher run number.
    runs.sort((left, right) => Date.parse(right.updated_at) - Date.parse(left.updated_at));
    for (const run of runs) {
      if (run.conclusion === 'cancelled' || String(run.id) === String(runId)) continue;
      const { jobs } = await get(`runs/${run.id}/jobs`);
      const observation = portfolioObservation(jobs);
      if (!observation) continue;
      // Merge the previous attempt at its actual time, even when re-running an older job.
      if (previousAttempt && previousAttempt.at >= observation.at) {
        if (previousAttempt.reported) return true;
        healthyChecks += 1;
        previousAttempt = undefined;
        if (healthyChecks >= RECOVERY_CHECKS) return false;
      }
      if (observation.reported) return true;
      healthyChecks += 1;
      if (healthyChecks >= RECOVERY_CHECKS) return false;
    }
    if (runs.length < pageSize) break;
  }
  return previousAttempt?.reported ?? false;
}
