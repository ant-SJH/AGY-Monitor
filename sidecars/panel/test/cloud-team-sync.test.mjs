import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindCloudTeamByInviteLink,
  computeLocalEmailHash,
  fetchCloudTeamStats,
  getCloudTeamPublicStatus,
  observeLocalLedgerSnapshot,
  observeRuntimeAccountEmail,
  parseInviteLink,
  parseMacScutilProxyOutput,
  proxyAwareFetch,
  resolveCanonicalUploadModelId,
  setCloudTeamStoragePathsForTest,
  shouldUploadStepRecord,
  syncCloudTeamNow,
  unbindCloudTeam,
} from '../backend/cloud-team-sync.mjs';

test('parseInviteLink parses standard invite URLs and rejects invalid ones', () => {
  const ok1 = parseInviteLink('https://agy-team.example.workers.dev/join?token=agym_0123456789abcdef');
  assert.equal(ok1.ok, true);
  assert.equal(ok1.serverUrl, 'https://agy-team.example.workers.dev');
  assert.equal(ok1.token, 'agym_0123456789abcdef');

  const ok2 = parseInviteLink('http://127.0.0.1:8787/join?t=agym_abcdef1234567890');
  assert.equal(ok2.ok, true);
  assert.equal(ok2.serverUrl, 'http://127.0.0.1:8787');
  assert.equal(ok2.token, 'agym_abcdef1234567890');

  assert.equal(parseInviteLink('').ok, false);
  assert.equal(parseInviteLink('not-a-url').ok, false);
  assert.equal(parseInviteLink('https://example.com/join').ok, false);
});

test('resolveCanonicalUploadModelId resolves opaque MODEL_PLACEHOLDER_* via dynamic label slug', () => {
  assert.equal(
    resolveCanonicalUploadModelId(
      { rawModel: 'MODEL_PLACEHOLDER_M532', modelId: 'MODEL_PLACEHOLDER_M532', label: 'Gemini 4 Neon (High)', shortName: 'neon-4-high' },
      { modelKey: 'MODEL_PLACEHOLDER_M532', responseModel: '' }
    ),
    'gemini-4-neon-high'
  );
  assert.equal(
    resolveCanonicalUploadModelId(
      { rawModel: 'MODEL_PLACEHOLDER_M429', modelId: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      { modelKey: 'MODEL_PLACEHOLDER_M429', responseModel: '' }
    ),
    'gemini-4-carbon-high'
  );
});

test('parseMacScutilProxyOutput detects macOS HTTPS and HTTP system proxy settings', () => {
  const httpsOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
}`;
  assert.equal(parseMacScutilProxyOutput(httpsOut), 'http://127.0.0.1:7891');

  const httpOnlyOut = `
<dictionary> {
  HTTPEnable : 1
  HTTPPort : 6152
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 0
}`;
  assert.equal(parseMacScutilProxyOutput(httpOnlyOut), 'http://127.0.0.1:6152');
  assert.equal(parseMacScutilProxyOutput('HTTPEnable : 0\nHTTPSEnable : 0'), '');
});

test('cloud-team-sync uploads only bound email steps, skips other accounts, and hot-updates email hash', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cloud-team-test-'));
  const stateFile = join(dir, 'state.json');
  const lockFile = join(dir, 'sync.lock');
  setCloudTeamStoragePathsForTest(stateFile, lockFile);
  t.after(() => {
    setCloudTeamStoragePathsForTest('', '');
    rmSync(dir, { recursive: true, force: true });
  });

  const salt = 'test-salt-1234';
  const aliceHash = computeLocalEmailHash('alice@gmail.com', salt);
  const aliceNewHash = computeLocalEmailHash('alice.v2@gmail.com', salt);
  let activeServerEmailHash = aliceHash;
  const receivedIngests = [];

  const mockFetch = async (url, opts = {}) => {
    const parsed = new URL(url);
    assert.equal(opts.headers?.Authorization, 'Bearer agym_testtoken_000111222');
    if (parsed.pathname === '/api/client/bootstrap') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          team: { id: 'team_1', name: 'Ultra 家庭组', billingResetDay: 1 },
          member: {
            id: 'mem_1',
            nickname: '小明',
            emailMasked: 'al***e@gmail.com',
            emailHash: activeServerEmailHash,
            emailHashSalt: salt,
            bindingVersion: 1,
            syncFromMs: 0,
          },
          syncConfig: { intervalSec: 300 },
        }),
      };
    }
    if (parsed.pathname === '/api/client/ingest') {
      const payload = JSON.parse(opts.body);
      receivedIngests.push(payload);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          accepted: payload.steps.length,
          inserted: payload.steps.length,
          updated: 0,
          unchanged: 0,
          binding: {
            teamId: 'team_1',
            teamName: 'Ultra 家庭组',
            memberId: 'mem_1',
            nickname: '小明',
            emailMasked: 'al***e@gmail.com',
            emailHash: activeServerEmailHash,
            emailHashSalt: salt,
            bindingVersion: activeServerEmailHash === aliceNewHash ? 2 : 1,
          },
        }),
      };
    }
    if (parsed.pathname === '/api/client/team-stats') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          team: { id: 'team_1', name: 'Ultra 家庭组' },
          totals: { weightedCostUsd: 12, baseCostUsd: 4, totalTokens: 10000, calls: 1 },
          members: [{ memberId: 'mem_1', nickname: '小明', isSelf: true, sharePct: 100, weightedCostUsd: 12 }],
          activeMultipliers: [],
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ ok: false }) };
  };

  // 1. Bind via invite link
  const bindRes = await bindCloudTeamByInviteLink(
    'https://team.example.workers.dev/join?token=agym_testtoken_000111222',
    { fetchFn: mockFetch }
  );
  assert.equal(bindRes.ok, true);
  assert.equal(bindRes.status.bound, true);
  assert.equal(bindRes.status.teamName, 'Ultra 家庭组');
  // Never exposes raw token in public status
  assert.equal(JSON.stringify(bindRes.status).includes('agym_testtoken'), false);

  const nowAfterBind = Date.now() + 1000;
  const fakeSteps = [
    {
      stepIndex: 1,
      createdAtMs: nowAfterBind,
      isComplete: true,
      modelKey: 'MODEL_PLACEHOLDER_M429',
      responseModel: 'gemini-4-carbon-high',
      inputTokens: 5000,
      cacheReadTokens: 1000,
      outputTokens: 500,
    },
  ];
  const fakeCacheStore = {
    listCachedTrajectoryEntries: () => [['conv-aaa', { appSource: 'desktop', steps: fakeSteps }]],
  };

  // 2. Observed email matches Alice -> step stamped matched & uploaded
  observeRuntimeAccountEmail('ALICE@gmail.com');
  observeLocalLedgerSnapshot(fakeCacheStore, null, { force: true });
  assert.equal(getCloudTeamPublicStatus().emailMatched, 1);
  assert.equal(getCloudTeamPublicStatus().pendingCount, 1);

  const sync1 = await syncCloudTeamNow({ force: true, cacheStore: fakeCacheStore, fetchFn: mockFetch });
  assert.equal(sync1.ok, true);
  assert.equal(sync1.uploaded, 1);
  assert.equal(getCloudTeamPublicStatus().pendingCount, 0);

  // 3. Switch to another account (other@gmail.com) -> new step must NOT be uploaded
  observeRuntimeAccountEmail('other@gmail.com');
  fakeSteps.push({
    stepIndex: 2,
    createdAtMs: nowAfterBind + 2000,
    isComplete: true,
    modelKey: 'MODEL_PLACEHOLDER_M535',
    responseModel: 'gemini-4-neon-xhigh',
    inputTokens: 9000,
    cacheReadTokens: 0,
    outputTokens: 300,
  });
  observeLocalLedgerSnapshot(fakeCacheStore, null, { force: true });
  assert.equal(getCloudTeamPublicStatus().emailMatched, 0);
  assert.equal(getCloudTeamPublicStatus().pendingCount, 0);

  // Even after switching back to Alice, stepIndex 2 remains locked as unmatched!
  observeRuntimeAccountEmail('alice@gmail.com');
  observeLocalLedgerSnapshot(fakeCacheStore, null, { force: true });
  assert.equal(getCloudTeamPublicStatus().emailMatched, 1);
  assert.equal(getCloudTeamPublicStatus().pendingCount, 0);

  // 4. Admin updates member email on cloud -> next sync hot-updates binding hash
  activeServerEmailHash = aliceNewHash;
  await syncCloudTeamNow({ force: true, cacheStore: fakeCacheStore, fetchFn: mockFetch });
  assert.equal(getCloudTeamPublicStatus().emailMatched, 0); // old alice@gmail.com no longer matches
  observeRuntimeAccountEmail('alice.v2@gmail.com');
  assert.equal(getCloudTeamPublicStatus().emailMatched, 1);

  // 5. Fetch team stats via proxy
  const stats = await fetchCloudTeamStats({ range: 'month', fetchFn: mockFetch });
  assert.equal(stats.ok, true);
  assert.equal(stats.members[0].nickname, '小明');

  // 6. Unbind resets status cleanly
  const unbindRes = unbindCloudTeam();
  assert.equal(unbindRes.ok, true);
  assert.equal(unbindRes.status.bound, false);
});

test('proxyAwareFetch follows 302 redirects through HTTP proxy and preserves binary arrayBuffer', async () => {
  const { createServer } = await import('node:http');
  const seenUrls = [];
  const fakeZip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x01, 0x02, 0xff, 0xfe]);
  const proxyServer = createServer((req, res) => {
    seenUrls.push(req.url);
    if (req.url === 'http://example.test/releases/latest/download/agy-monitor.zip') {
      res.writeHead(302, { Location: 'http://cdn.example.test/assets/agy-monitor.zip' });
      res.end();
      return;
    }
    if (req.url === 'http://cdn.example.test/assets/agy-monitor.zip') {
      res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(fakeZip.length) });
      res.end(fakeZip);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
  const { port } = proxyServer.address();
  const prevHttpProxy = process.env.HTTP_PROXY;
  const prevNoProxy = process.env.NO_PROXY;
  const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.NO_PROXY;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  process.env.HTTP_PROXY = `http://127.0.0.1:${port}`;
  try {
    const res = await proxyAwareFetch('http://example.test/releases/latest/download/agy-monitor.zip', {
      method: 'GET',
      timeoutMs: 5000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.deepEqual(got, fakeZip);
    assert.deepEqual(seenUrls, [
      'http://example.test/releases/latest/download/agy-monitor.zip',
      'http://cdn.example.test/assets/agy-monitor.zip',
    ]);
  } finally {
    if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevHttpProxy;
    if (prevNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = prevNoProxy;
    if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
    await new Promise((resolve) => proxyServer.close(resolve));
  }
});

test('shouldUploadStepRecord prevents model-id ping-pong while allowing placeholder upgrades and token fixes', () => {
  assert.equal(shouldUploadStepRecord(undefined, 'gemini-4-neon-high|100|0|20|0|0'), true);
  assert.equal(
    shouldUploadStepRecord('gemini-4-neon-high|100|0|20|0|0', 'gemini-4-neon-high|100|0|20|0|0'),
    false
  );
  // One-way upgrade from opaque placeholder -> real model
  assert.equal(
    shouldUploadStepRecord('model-placeholder-m532|100|0|20|0|0', 'gemini-4-neon-high|100|0|20|0|0'),
    true
  );
  // Never downgrade real model back to placeholder
  assert.equal(
    shouldUploadStepRecord('gemini-4-neon-high|100|0|20|0|0', 'model-placeholder-m532|100|0|20|0|0'),
    false
  );
  // Never ping-pong between resolved variants when token counts are identical
  assert.equal(
    shouldUploadStepRecord('gemini-4-neon-high|100|0|20|0|0', 'gemini-4-neon|100|0|20|0|0'),
    false
  );
  // Genuine token correction still uploads
  assert.equal(
    shouldUploadStepRecord('gemini-4-neon-high|100|0|20|0|0', 'gemini-4-neon-high|150|0|25|0|0'),
    true
  );
});
