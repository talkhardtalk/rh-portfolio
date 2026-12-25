import assert from 'node:assert/strict';
import test from 'node:test';
import { portfolioHealth, wasPortfolioOutageReported } from './portfolio-alert.mjs';

const now = Date.parse('2026-12-14T06:30:00Z');
const oldSnapshot = '2026-12-14T05:30:00Z';
const newerButStaleSnapshot = '2026-12-14T05:59:59Z';
const healthySync = { purchases: { ok: true }, sales: { ok: true } };

test('one alert covers all stale snapshots until a fresh one is observed', async () => {
  const fresh = await portfolioHealth({ asOf: '2026-12-14T06:00:00Z', sync: healthySync },
    () => assert.fail('Unexpected history request'), now);
  assert.equal(fresh.status, 'healthy');
  assert.equal((await portfolioHealth({ asOf: oldSnapshot, sync: healthySync }, () => false, now)).status, 'alert');
  assert.equal((await portfolioHealth({ asOf: newerButStaleSnapshot, sync: healthySync }, () => true, now)).status, 'reported');
});

const freshStep = 'Record healthy public portfolio';
const alertStep = 'Report portfolio incident';
const options = {
  apiUrl: 'https://api.github.example',
  repository: 'owner/repo',
  branch: 'main',
  runId: '105',
  runAttempt: 1,
  token: 'test',
};

function completedStep(name, conclusion, completedAt) {
  return { jobs: [{ name: 'deploy', conclusion, steps: [{ name, conclusion, completed_at: completedAt }] }] };
}

test('six consecutive scan failures produce one alert, then recovery permits a new alert', async () => {
  const asOf = new Date(now).toISOString();
  const purchases = { ok: false, error: 'eth_getLogs: failed to call backend endpoint' };
  const sales = { ok: false, error: '429 Too Many Requests' };
  const failures = [
    { purchases }, { sales }, { sales }, { sales }, { purchases }, { purchases },
  ];
  let previous = completedStep(freshStep, 'success', asOf);
  const request = async (url) => new URL(url).pathname.endsWith('/jobs')
    ? Response.json(previous)
    : Response.json({ workflow_runs: [{ id: 104, updated_at: asOf }] });
  const check = (sync) => portfolioHealth({ asOf, sync },
    () => wasPortfolioOutageReported({ ...options, request }), now);

  const results = [];
  for (const failed of failures) {
    const result = await check({ ...healthySync, ...failed });
    results.push(result.status);
    assert.match(result.reason, new RegExp(Object.keys(failed)[0]));
    previous = completedStep(alertStep, result.status === 'alert' ? 'failure' : 'success', asOf);
  }
  assert.deepEqual(results, ['alert', 'reported', 'reported', 'reported', 'reported', 'reported']);
  assert.equal((await check({ purchases: healthySync.purchases })).status, 'reported');
  assert.equal((await check(healthySync)).status, 'healthy');
  previous = completedStep(freshStep, 'success', asOf);
  assert.equal((await check({ purchases, sales })).status, 'alert');
});

test('a scan error during an open Pages incident does not create another alert', async () => {
  const request = async (url) => new URL(url).pathname.endsWith('/jobs')
    ? Response.json(completedStep('Report stale public portfolio', 'failure', oldSnapshot))
    : Response.json({ workflow_runs: [{ id: 104, updated_at: oldSnapshot }] });
  const snapshot = { asOf: new Date(now).toISOString(), sync: { ...healthySync, sales: { ok: false } } };
  const result = await portfolioHealth(snapshot, () => wasPortfolioOutageReported({ ...options, request }), now);
  assert.equal(result.status, 'reported');
});

test('history ignores unrelated failures and resets the incident after recovery', async () => {
  const runs = [
    { id: 104, conclusion: 'failure', updated_at: '2026-12-14T06:20:00Z' },
    { id: 103, conclusion: 'success', updated_at: '2026-12-14T06:10:00Z' },
    { id: 102, conclusion: 'failure', updated_at: '2026-12-14T06:05:00Z' },
  ];
  const request = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/workflows/pages.yml/runs')) return Response.json({ workflow_runs: runs });
    if (path.endsWith('/104/jobs')) return Response.json(completedStep('Deploy to GitHub Pages', 'failure', runs[0].updated_at));
    if (path.endsWith('/103/jobs')) return Response.json(completedStep(freshStep, 'success', runs[1].updated_at));
    if (path.endsWith('/102/jobs')) return Response.json(completedStep(alertStep, 'failure', '2026-12-14T06:05:00Z'));
    assert.fail(`Unexpected URL ${url}`);
  };
  assert.equal(await wasPortfolioOutageReported({ ...options, request }), false);
  runs.splice(1, 1);
  assert.equal(await wasPortfolioOutageReported({ ...options, request }), true);
});

test('a repeated stale result and a re-run of the first alert both suppress duplicates', async () => {
  const request = async (url) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/workflows/pages.yml/runs')) {
      return Response.json({ workflow_runs: [{ id: 104, conclusion: 'success', updated_at: '2026-12-14T06:10:00Z' }] });
    }
    if (path.endsWith('/104/jobs')) {
      return Response.json(completedStep(alertStep, 'success', '2026-12-14T06:09:00Z'));
    }
    if (path.endsWith('/105/attempts/1/jobs')) {
      return Response.json(completedStep(alertStep, 'failure', '2026-12-14T06:20:00Z'));
    }
    assert.fail(`Unexpected URL ${url}`);
  };
  assert.equal(await wasPortfolioOutageReported({ ...options, request }), true);
  assert.equal(await wasPortfolioOutageReported({ ...options, request, runAttempt: 2 }), true);
});
