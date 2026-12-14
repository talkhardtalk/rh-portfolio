import assert from 'node:assert/strict';
import test from 'node:test';
import { portfolioFreshness, wasPortfolioOutageReported } from './portfolio-alert.mjs';

const now = Date.parse('2026-12-14T06:30:00Z');
const oldSnapshot = '2026-12-14T05:30:00Z';
const newerButStaleSnapshot = '2026-12-14T05:59:59Z';

test('one alert covers all stale snapshots until a fresh one is observed', async () => {
  const fresh = await portfolioFreshness('2026-12-14T06:00:00Z', () => assert.fail('Unexpected history request'), now);
  assert.equal(fresh, 'fresh');
  assert.equal(await portfolioFreshness(oldSnapshot, () => false, now), 'alert');
  assert.equal(await portfolioFreshness(newerButStaleSnapshot, () => true, now), 'reported');
});

const freshStep = 'Record fresh public portfolio';
const alertStep = 'Report stale public portfolio';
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
