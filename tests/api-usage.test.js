const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const apiUsage = require('../src/agent/api-usage');

describe('Suivi de consommation et jauges quota API (api-usage.js)', () => {
  const tempDirs = [];

  function makeTempUsageFile() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'civis-usage-'));
    tempDirs.push(dir);
    const file = path.join(dir, 'api-usage.json');
    apiUsage.setUsageFileForTests(file);
    return file;
  }

  afterEach(() => {
    apiUsage.setUsageFileForTests(null);
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('enregistre les requetes, tokens, cascades, 429 et calcule le RPM sur 60s', () => {
    const file = makeTempUsageFile();
    const baseMs = Date.parse('2026-11-29T12:00:00.000Z');

    apiUsage.recordApiCall({
      userId: 'u-1',
      provider: 'gemini',
      model: 'gemini-4-hydrogen',
      ok: true,
      statusCode: 200,
      stats: { promptTokens: 100, completionTokens: 50, thoughtTokens: 20, totalTokens: 170 },
      nowMs: baseMs,
    });

    // Appel 70s plus tard : le premier doit sortir de la fenetre RPM 60s
    const snap = apiUsage.recordApiCall({
      userId: 'u-1',
      provider: 'gemini',
      model: 'gemini-3.8-flash',
      ok: true,
      statusCode: 200,
      cascade: true,
      hadRateLimit: true,
      stats: { promptTokens: 200, completionTokens: 80, totalTokens: 280 },
      nowMs: baseMs + 70_000,
    });

    assert.equal(snap.requestsToday, 2);
    assert.equal(snap.cascadesToday, 1);
    assert.equal(snap.rateLimitErrorsToday, 1);
    assert.equal(snap.rpm, 1);
    assert.equal(snap.lastStatus, 'cascade');
    assert.deepEqual(snap.tokensToday, {
      input: 300,
      output: 130,
      thought: 20,
      cached: 0,
      total: 450,
    });

    // Verification persistance 0o600
    assert.equal(fs.existsSync(file), true);
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);

    // Changement de jour -> compteurs remis a zero
    const nextDay = apiUsage.getUsageSnapshot('u-1', {
      nowMs: Date.parse('2026-11-30T00:05:00.000Z'),
    });
    assert.equal(nextDay.requestsToday, 0);
    assert.equal(nextDay.tokensToday.total, 0);
  });

  it('extrait les headers x-ratelimit-* et formate la jauge visuelle', () => {
    makeTempUsageFile();
    const headers = new Headers({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '70',
      'x-ratelimit-reset-requests': '12s',
      'x-ratelimit-limit-tokens': '10000',
      'x-ratelimit-remaining-tokens': '1500',
      'x-ratelimit-reset-tokens': '45s',
    });

    const snap = apiUsage.recordApiCall({
      userId: 'u-openai',
      provider: 'openai',
      model: 'gpt-4o-mini',
      ok: true,
      statusCode: 200,
      headers,
    });

    assert.ok(snap.providerRateLimit);
    assert.equal(snap.providerRateLimit.limitRequests, 100);
    assert.equal(snap.providerRateLimit.remainingRequests, 70);
    assert.equal(snap.providerRateLimit.limitTokens, 10000);
    assert.equal(snap.providerRateLimit.remainingTokens, 1500);

    const barHigh = apiUsage.formatQuotaBar(70, 100);
    assert.match(barHigh, /🟩/);
    assert.match(barHigh, /\*\*70%\*\*/);
    assert.match(barHigh, /70\/100/);

    const barMid = apiUsage.formatQuotaBar(30, 100);
    assert.match(barMid, /🟨/);

    const barLow = apiUsage.formatQuotaBar(15, 100);
    assert.match(barLow, /🟥/);

    apiUsage.clearUserUsage('u-openai');
    assert.equal(apiUsage.getUsageSnapshot('u-openai').requestsToday, 0);
  });
});
