import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { portfolioFreshness, wasPortfolioOutageReported } from './portfolio-alert.mjs';

export function publicationMatches(snapshot, expectedAsOf, expectedRunId) {
  return Number.isFinite(Date.parse(expectedAsOf))
    && snapshot?.asOf === expectedAsOf
    && snapshot?.publication?.runId === expectedRunId;
}

export async function verifyPublication({ url, expectedAsOf, expectedRunId, timeoutMs = 300_000 }) {
  if (!Number.isFinite(Date.parse(expectedAsOf)) || !expectedRunId) {
    throw new Error('Missing expected snapshot timestamp or workflow run ID');
  }
  const deadline = Date.now() + timeoutMs;
  let lastError;
  let delayedAsOf;
  do {
    delayedAsOf = undefined;
    try {
      const options = { cache: 'no-store', headers: { 'cache-control': 'no-cache' }, signal: AbortSignal.timeout(12_000) };
      const snapshotUrl = new URL('portfolio.json', url);
      snapshotUrl.searchParams.set('verify', `${expectedRunId}-${Date.now()}`);
      const response = await fetch(snapshotUrl, options);
      if (!response.ok) throw new Error(`Snapshot HTTP ${response.status}`);
      const snapshot = await response.json();
      const currentPublication = publicationMatches(snapshot, expectedAsOf, expectedRunId);
      const delayedPublication = Date.parse(snapshot?.asOf) < Date.parse(expectedAsOf);
      if (!currentPublication && !delayedPublication) {
        throw new Error(`Pages serves ${snapshot?.asOf ?? 'no timestamp'} (run ${snapshot?.publication?.runId ?? 'unknown'}), expected ${expectedAsOf} (run ${expectedRunId})`);
      }
      const pageUrl = new URL(url);
      pageUrl.searchParams.set('verify', `${expectedRunId}-${Date.now()}`);
      const pageResponse = await fetch(pageUrl, { ...options, signal: AbortSignal.timeout(12_000) });
      if (!pageResponse.ok || !(await pageResponse.text()).includes(snapshot.asOf)) {
        throw new Error('The JSON snapshot and HTML page are out of sync');
      }
      for (const [name, scan] of Object.entries(snapshot.sync ?? {})) {
        if (scan.ok === false) throw new Error(`Published snapshot has failed ${name} scan: ${scan.error}`);
      }
      if (currentPublication) {
        console.log(`Verified public JSON and HTML: ${expectedAsOf}, run ${expectedRunId}`);
        return expectedAsOf;
      }

      delayedAsOf = new Date(snapshot.asOf).toISOString();
      lastError = new Error(`Pages still serves ${delayedAsOf}, expected ${expectedAsOf} (run ${expectedRunId})`);
    } catch (error) {
      lastError = error;
    }
    console.warn(`Publication not verified yet: ${lastError.message}`);
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(15_000, remaining)));
  } while (Date.now() < deadline);
  if (delayedAsOf) {
    console.warn(`::warning title=GitHub Pages publication delayed::${lastError.message}`);
    return delayedAsOf;
  }
  throw new Error(`Public deployment verification failed: ${lastError?.message}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const asOf = await verifyPublication({
    url: process.env.PORTFOLIO_URL,
    expectedAsOf: process.env.EXPECTED_AS_OF,
    expectedRunId: process.env.EXPECTED_RUN_ID,
  });
  if (process.env.GITHUB_OUTPUT) {
    const freshness = await portfolioFreshness(asOf, () => wasPortfolioOutageReported({
      apiUrl: process.env.GITHUB_API_URL,
      repository: process.env.GITHUB_REPOSITORY,
      branch: process.env.GITHUB_REF_NAME,
      runId: process.env.GITHUB_RUN_ID,
      runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT),
      token: process.env.GH_TOKEN,
    }));
    await appendFile(process.env.GITHUB_OUTPUT, `freshness=${freshness}\n`);
  }
}
