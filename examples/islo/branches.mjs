/**
 * Real DoubleAgent integration: snapshot, branch, restore, and parallel isolation.
 *
 * Runs against the public DoubleAgent GitHub fake, started the way its own README documents:
 *
 *   cd services/github
 *   uv sync --frozen
 *   DA_CONTROL_TOKEN=<token> uv run python server/main.py --host 127.0.0.1 --port 8099 \
 *     --git-root <dir> --object-root <dir> --base-url http://127.0.0.1:8099
 *
 * Facts about its state management, established by probing the live server (not assumed):
 *
 *   POST /_doubleagent/seed    {world} -> {run_id, run_token}. Each seeded run gets its own
 *                              world, so a seed is simultaneously a snapshot and a branch.
 *   POST /_doubleagent/reset   {run_id} -> 200 {"status":"ok"}, but afterwards that run's token
 *                              is rejected: 401 "run credential required". Reset is destructive
 *                              and is NOT an in-place restore.
 *   GET  /repos/:o/:r/issues   requires `x-doubleagent-run-token`. `Authorization: Bearer` is
 *                              rejected with 401.
 *
 * Consequence: restoring to a snapshot means seeding a fresh run from the snapshot world,
 * which yields a new run_id and run_token. The script measures that instead of papering over it.
 *
 * Run:
 *   DOUBLEAGENT_URL=http://127.0.0.1:8099 DOUBLEAGENT_CONTROL_TOKEN=<token> \
 *     node examples/islo/branches.mjs
 */
const BASE = process.env.DOUBLEAGENT_URL ?? 'http://127.0.0.1:8099';
// No default: the control token is per-deployment and must never be baked in.
const CONTROL = process.env.DOUBLEAGENT_CONTROL_TOKEN;
if (!CONTROL) {
  throw new Error('DOUBLEAGENT_CONTROL_TOKEN is required; pass the token your fake was started with');
}
const REPO = 'acme/widgets';

const CONTROL_HEADER = { 'x-doubleagent-control-token': CONTROL };
const runAuth = (token) => ({ 'x-doubleagent-run-token': token });

/** The world every branch starts from: two issues, so a branch has something to mutate. */
function world(id, issueTitles = ['first issue', 'second issue']) {
  const issues = {};
  issueTitles.forEach((title, index) => {
    issues[String(index + 1)] = { number: index + 1, title, state: 'open', user: { login: 'octocat' }, labels: [] };
  });
  return {
    version: 1,
    id,
    repos: {
      [REPO]: {
        repository: { name: 'widgets', full_name: REPO, default_branch: 'main' },
        issues,
        pulls: {},
        comments: [],
        reviews: [],
        review_comments: [],
        check_runs: [],
        workflow_runs: [],
        jobs: [],
        artifacts: [],
        releases: [],
        contents: {},
        files: {},
      },
    },
  };
}

let counter = 0;
const nextWorldId = () => `branchcheck-${Date.now()}-${counter++}-${Math.random().toString(36).slice(2, 7)}`;

async function seed(snapshotWorld) {
  const response = await fetch(`${BASE}/_doubleagent/seed`, {
    method: 'POST',
    headers: { ...CONTROL_HEADER, 'content-type': 'application/json' },
    body: JSON.stringify(snapshotWorld),
  });
  if (!response.ok) throw new Error(`seed failed: ${response.status} ${await response.text()}`);
  return response.json();
}

async function reset(runId) {
  const response = await fetch(`${BASE}/_doubleagent/reset`, {
    method: 'POST',
    headers: { ...CONTROL_HEADER, 'content-type': 'application/json' },
    body: JSON.stringify({ run_id: runId }),
  });
  return { status: response.status, body: await response.text() };
}

async function listIssues(token) {
  const response = await fetch(`${BASE}/repos/${REPO}/issues`, { headers: runAuth(token) });
  if (!response.ok) {
    const body = await response.text();
    const error = new Error(`list issues failed: ${response.status} ${body}`);
    error.status = response.status;
    error.body = body;
    throw error;
  }
  return (await response.json()).map((issue) => issue.title).sort();
}

async function createIssue(token, title) {
  const response = await fetch(`${BASE}/repos/${REPO}/issues`, {
    method: 'POST',
    headers: { ...runAuth(token), 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  if (!response.ok) throw new Error(`create issue failed: ${response.status} ${await response.text()}`);
  return response.json();
}

/** A branch: seed a copy of the snapshot world, which yields an isolated run + credential. */
async function branch(snapshotWorld) {
  const seeded = await seed(snapshotWorld);
  return { runId: seeded.run_id, token: seeded.run_token };
}

const out = { url: BASE, capabilities: {}, isolation: {}, restore: {}, parallel: {}, verdict: {} };

// --- 0. the server is real and reachable -------------------------------------
const health = await fetch(`${BASE}/_doubleagent/health`);
out.capabilities.healthStatus = health.status;
out.capabilities.healthRequiresControlToken = health.status === 401;

// --- 1. snapshot the world once, branch three times from it ------------------
const snapshot = world(nextWorldId());
const parent = await branch(snapshot);
const left = await branch(snapshot);
const right = await branch(snapshot);

out.capabilities.seedReturns = { runId: true, runToken: true };
out.capabilities.eachSeedIsDistinct = new Set([parent.runId, left.runId, right.runId]).size === 3;
out.capabilities.parentSeesAtStart = await listIssues(parent.token);

// --- 2. mutate each branch differently ---------------------------------------
await createIssue(left.token, 'left-only issue');
await createIssue(right.token, 'right-only issue');

const parentAfter = await listIssues(parent.token);
const leftAfter = await listIssues(left.token);
const rightAfter = await listIssues(right.token);

out.isolation = {
  parentSees: parentAfter,
  leftSees: leftAfter,
  rightSees: rightAfter,
  leftCannotSeeRight: !leftAfter.includes('right-only issue'),
  rightCannotSeeLeft: !rightAfter.includes('left-only issue'),
  parentUnaffected: parentAfter.length === 2,
  mutationCount: { left: leftAfter.length - 2, right: rightAfter.length - 2 },
};

// --- 3. reset is destructive and is NOT an in-place restore ------------------
const resetResult = await reset(left.runId);
let afterReset;
try {
  afterReset = { issues: await listIssues(left.token) };
} catch (error) {
  afterReset = { errorStatus: error.status, errorBody: error.body };
}

// Restore, as the tool actually supports it: re-seed the snapshot world.
const restored = await branch(snapshot);
const restoredIssues = await listIssues(restored.token);

out.restore = {
  resetHttpStatus: resetResult.status,
  resetBody: resetResult.body,
  tokenStillValidAfterReset: afterReset.errorStatus === undefined,
  afterReset,
  mechanism: 're-seed the snapshot world -> new run_id + run_token',
  restoredSees: restoredIssues,
  restoreUndidLeftMutation: !restoredIssues.includes('left-only issue'),
  restoreIsFreshRun: restored.runId !== left.runId,
  rightBranchStillIntact: (await listIssues(right.token)).includes('right-only issue'),
};

// --- 4. parallel branches cannot contaminate each other ----------------------
const BRANCHES = 8;
const branches = await Promise.all(Array.from({ length: BRANCHES }, () => branch(snapshot)));
await Promise.all(branches.map((entry, index) => createIssue(entry.token, `branch-${index}`)));
const observed = await Promise.all(branches.map((entry) => listIssues(entry.token)));

const crossTalk = [];
observed.forEach((titles, index) => {
  for (let other = 0; other < observed.length; other += 1) {
    if (other !== index && titles.includes(`branch-${other}`)) crossTalk.push({ branch: index, sawFrom: other });
  }
});

out.parallel = {
  branches: BRANCHES,
  eachSeesOwnMutation: observed.every((titles, index) => titles.includes(`branch-${index}`)),
  crossTalk,
  contaminated: crossTalk.length > 0,
  branchSizes: observed.map((titles) => titles.length),
  allSameSize: new Set(observed.map((titles) => titles.length)).size === 1,
  snapshotSize: parentAfter.length,
};

out.verdict = {
  serverIsReal: health.status === 200 || health.status === 401,
  isolated: out.isolation.leftCannotSeeRight && out.isolation.rightCannotSeeLeft,
  parentUnaffected: out.isolation.parentUnaffected,
  parallelSafe: !out.parallel.contaminated && out.parallel.eachSeesOwnMutation,
  nativeSnapshotEndpoint: false,
  inPlaceRestore: false,
  branchMechanism: 'seed world copy -> isolated run_id + run_token',
  restoreMechanism: 're-seed snapshot world (reset invalidates the run token)',
};

console.log(JSON.stringify(out, null, 2));
const ok =
  out.verdict.isolated &&
  out.verdict.parentUnaffected &&
  out.verdict.parallelSafe &&
  out.restore.restoreUndidLeftMutation;
process.exitCode = ok ? 0 : 1;
