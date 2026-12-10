'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  RENOVATE_APP_ID,
  RULESET_PATH,
  applyRuleset,
  checkRuleset,
  diffRuleset,
  loadRuleset,
  main,
  parseArgs,
  rulesetsEqual,
} = require('./ruleset.cjs');

const REPO = 'owner/repo';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// A fake `gh` runner: records every call, serves repo view / ruleset list +
// get from in-memory state, and applies POST/PUT writes to that state.
// It never touches the network or a real `gh` binary.
function makeFakeGh({ rulesets = [], nameWithOwner = REPO, failListWith = null, failRepoViewWith = null } = {}) {
  const state = { rulesets: clone(rulesets) };
  const calls = [];
  let nextId = 9000;

  function runGh(args, opts = {}) {
    calls.push({ args: [...args], input: opts.input ?? null, cwd: opts.cwd ?? null });
    const json = (value, status = 0) => ({ status, stdout: JSON.stringify(value), stderr: '' });

    if (args[0] === 'repo' && args[1] === 'view') {
      if (failRepoViewWith) return failRepoViewWith;
      return json({ nameWithOwner });
    }
    if (args[0] !== 'api') return { status: 1, stdout: '', stderr: `unexpected gh args: ${args.join(' ')}` };

    const endpoint = args.find((a) => String(a).startsWith('repos/'));
    const methodIdx = args.indexOf('--method');
    const method = methodIdx === -1 ? 'GET' : args[methodIdx + 1];

    if (method === 'GET' && /\/rulesets\?/.test(endpoint)) {
      if (failListWith) return failListWith;
      return json(clone(state.rulesets));
    }
    if (method === 'GET') {
      const id = Number(endpoint.split('/').pop());
      const found = state.rulesets.find((r) => r.id === id);
      return found ? json(clone(found)) : { status: 404, stdout: '', stderr: 'HTTP 404: Not Found' };
    }
    if (method === 'POST') {
      const body = JSON.parse(opts.input);
      const created = { ...body, id: nextId++ };
      state.rulesets.push(created);
      return json(clone(created), 201);
    }
    if (method === 'PUT') {
      const id = Number(endpoint.split('/').pop());
      const idx = state.rulesets.findIndex((r) => r.id === id);
      const body = JSON.parse(opts.input);
      const updated = { ...body, id };
      if (idx === -1) state.rulesets.push(updated);
      else state.rulesets[idx] = updated;
      return json(clone(updated));
    }
    return { status: 1, stdout: '', stderr: `unhandled ${method} ${endpoint}` };
  }

  return { runGh, calls, state };
}

// The ruleset as the API would return it for a repo where it already
// matches main.json: server-added fields everywhere, defaulted rule
// parameters the desired JSON does not set, and reversed array order.
function serverCopyOf(desired) {
  const copy = clone(desired);
  copy.id = 42;
  copy.node_id = 'R_kgDOexample';
  copy.source_type = 'Repository';
  copy.source = REPO;
  copy.current_user_can_bypass = 'never';
  copy.created_at = '2026-01-01T00:00:00Z';
  copy.updated_at = '2026-01-02T00:00:00Z';
  copy._links = {
    self: { href: `https://api.github.com/repos/${REPO}/rulesets/42` },
    html: { href: `https://github.com/${REPO}/rulesets/42` },
  };
  copy.bypass_actors = clone(desired.bypass_actors).reverse();
  copy.rules = clone(desired.rules).reverse();
  for (const rule of copy.rules) {
    if (rule.type === 'pull_request') {
      rule.parameters.allowed_merge_methods = ['merge', 'squash', 'rebase'];
      rule.parameters.dismissal_restriction = { enabled: false, allowed_actors: [] };
    }
    if (rule.type === 'required_status_checks') {
      rule.parameters.do_not_enforce_on_create = false;
      rule.parameters.required_status_checks = rule.parameters.required_status_checks
        .reverse()
        .map((check) => ({ ...check, integration_id: 12345 }));
    }
  }
  return copy;
}

function writeCalls(fake) {
  return fake.calls.filter((c) => c.args.includes('--method'));
}

test('bundled main.json is the intended policy for the default branch', () => {
  const desired = loadRuleset(RULESET_PATH);
  assert.equal(desired.name, 'main');
  assert.equal(desired.target, 'branch');
  assert.equal(desired.enforcement, 'active');
  assert.deepEqual(desired.conditions, { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } });

  assert.equal(RENOVATE_APP_ID, 2740);
  assert.deepEqual(desired.bypass_actors, [
    { actor_id: 2740, actor_type: 'Integration', bypass_mode: 'always' },
    { actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' },
  ]);

  assert.deepEqual(
    desired.rules.map((r) => r.type).sort(),
    ['deletion', 'non_fast_forward', 'pull_request', 'required_linear_history', 'required_status_checks'],
  );
  const pullRequest = desired.rules.find((r) => r.type === 'pull_request');
  assert.equal(pullRequest.parameters.required_approving_review_count, 0);
  const checks = desired.rules.find((r) => r.type === 'required_status_checks');
  assert.equal(checks.parameters.strict_required_status_checks_policy, true);
  assert.deepEqual(
    checks.parameters.required_status_checks.map((c) => c.context),
    ['check', 'gitleaks'],
  );
});

test('apply creates the ruleset when it is missing (POST with JSON on stdin)', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({ rulesets: [{ id: 7, name: 'other-ruleset' }] });

  const res = applyRuleset({ repo: REPO, desired, runGh: fake.runGh });

  assert.equal(res.status, 'created');
  assert.equal(res.repo, REPO);
  assert.deepEqual(res.differences, []);
  const writes = writeCalls(fake);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].args, ['api', '--method', 'POST', `repos/${REPO}/rulesets`, '--input', '-']);
  assert.deepEqual(JSON.parse(writes[0].input), desired);

  // And a follow-up apply against the created state is a no-op.
  const again = applyRuleset({ repo: REPO, desired, runGh: fake.runGh });
  assert.equal(again.status, 'unchanged');
  assert.equal(writeCalls(fake).length, 1);
});

test('apply updates the ruleset (PUT by id) when a field differs', () => {
  const desired = loadRuleset(RULESET_PATH);
  const current = serverCopyOf(desired);
  current.enforcement = 'disabled';
  const fake = makeFakeGh({ rulesets: [current] });

  const res = applyRuleset({ repo: REPO, desired, runGh: fake.runGh });

  assert.equal(res.status, 'updated');
  assert.deepEqual(res.differences, ['enforcement']);
  const writes = writeCalls(fake);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].args, ['api', '--method', 'PUT', `repos/${REPO}/rulesets/42`, '--input', '-']);
  assert.deepEqual(JSON.parse(writes[0].input), desired);
});

test('apply is a no-op when the server ruleset matches modulo server-added fields', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({ rulesets: [serverCopyOf(desired)] });

  const res = applyRuleset({ repo: REPO, desired, runGh: fake.runGh });

  assert.equal(res.status, 'unchanged');
  assert.equal(writeCalls(fake).length, 0);
  // Only reads happened: the ruleset list.
  assert.ok(fake.calls.length >= 1);
  assert.ok(fake.calls.every((c) => !c.args.includes('--method')));
  assert.equal(rulesetsEqual(desired, fake.state.rulesets[0]), true);
  assert.deepEqual(diffRuleset(desired, fake.state.rulesets[0]), []);
});

test('server-field normalisation: extra/reordered server fields do not read as drift', () => {
  const desired = loadRuleset(RULESET_PATH);
  const server = serverCopyOf(desired);
  // Server-added noise at every level, plus a bypass_mode the server
  // happened to omit (its documented default is "always").
  server.rules.find((r) => r.type === 'required_status_checks')
    .parameters.required_status_checks[0].integration_id = 999;
  delete server.bypass_actors.find((a) => a.actor_type === 'Integration').bypass_mode;

  assert.equal(rulesetsEqual(desired, server), true);

  const missingPullRequestParam = clone(server);
  missingPullRequestParam.rules.find((r) => r.type === 'pull_request')
    .parameters.required_approving_review_count = 1;
  assert.deepEqual(diffRuleset(desired, missingPullRequestParam), [
    'rules[pull_request].parameters.required_approving_review_count',
  ]);
});

test('check reports drift (which fields differ) and changes nothing', () => {
  const desired = loadRuleset(RULESET_PATH);
  const current = serverCopyOf(desired);
  current.enforcement = 'disabled';
  current.rules.find((r) => r.type === 'required_status_checks')
    .parameters.strict_required_status_checks_policy = false;
  current.rules.find((r) => r.type === 'required_status_checks')
    .parameters.required_status_checks = [{ context: 'check', integration_id: 12345 }];
  current.bypass_actors = current.bypass_actors
    .filter((a) => a.actor_type !== 'Integration');
  const fake = makeFakeGh({ rulesets: [current] });

  const res = checkRuleset({ repo: REPO, desired, runGh: fake.runGh });

  assert.equal(res.status, 'drift');
  assert.ok(res.differences.includes('enforcement'));
  assert.ok(res.differences.some((d) => d.includes('strict_required_status_checks_policy')));
  assert.ok(res.differences.some((d) => d.includes('required_status_checks[gitleaks]')));
  assert.ok(res.differences.some((d) => d.includes('bypass_actors[Integration:2740]')));
  assert.equal(writeCalls(fake).length, 0);

  // Via main(): drift exits 1.
  const lines = [];
  const code = main(['check', '--repo', REPO], {
    desired,
    runGh: fake.runGh,
    log: (s) => lines.push(s),
    errorLog: (s) => lines.push(s),
  });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => l.includes('enforcement')));
});

test('check reports a missing ruleset as drift without writing', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({ rulesets: [] });

  const res = checkRuleset({ repo: REPO, desired, runGh: fake.runGh });
  assert.equal(res.status, 'missing');
  assert.deepEqual(res.differences, ['missing ruleset "main"']);
  assert.equal(writeCalls(fake).length, 0);

  const code = main(['check', '--repo', REPO], {
    desired,
    runGh: fake.runGh,
    log: () => {},
    errorLog: () => {},
  });
  assert.equal(code, 1);
});

test('summary list entries (no rules) are fetched in full before comparing', () => {
  const desired = loadRuleset(RULESET_PATH);
  const full = serverCopyOf(desired);
  // The state holds the full ruleset; the list call is faked to return a
  // summary by hand-rolling a runner on top of the fake.
  const fake = makeFakeGh({ rulesets: [full] });
  const runGh = (args, opts) => {
    const res = fake.runGh(args, opts);
    if (args[0] === 'api' && /\/rulesets\?/.test(args.find((a) => String(a).startsWith('repos/')))) {
      const list = JSON.parse(res.stdout);
      return {
        status: 0,
        stdout: JSON.stringify(list.map(({ id, name }) => ({ id, name }))),
        stderr: '',
      };
    }
    return res;
  };

  const res = applyRuleset({ repo: REPO, desired, runGh });
  assert.equal(res.status, 'unchanged');
  assert.ok(fake.calls.some((c) => c.args.includes(`repos/${REPO}/rulesets/42`)));
  assert.equal(writeCalls(fake).length, 0);
});

test('unauthenticated gh produces a clear error', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({
    failListWith: {
      status: 4,
      stdout: '',
      stderr: 'gh: not logged into any GitHub hosts. Run `gh auth login` to authenticate.',
    },
  });
  assert.throws(
    () => applyRuleset({ repo: REPO, desired, runGh: fake.runGh }),
    /not authenticated.*gh auth login/is,
  );
});

test('missing gh binary produces a clear error', () => {
  const desired = loadRuleset(RULESET_PATH);
  const enoent = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
  const runGh = () => ({ status: -1, stdout: '', stderr: '', error: enoent });
  assert.throws(
    () => applyRuleset({ repo: REPO, desired, runGh }),
    /`gh` CLI not found on PATH.*install the GitHub CLI/is,
  );
});

test('a repository that does not exist yet produces a clear error', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({
    failListWith: { status: 404, stdout: '', stderr: '{"message":"Not Found"}' },
  });
  assert.throws(
    () => checkRuleset({ repo: REPO, desired, runGh: fake.runGh }),
    /does not exist yet.*create the repository on GitHub first/is,
  );
});

test('repo is resolved via `gh repo view` when --repo is not given', () => {
  const desired = loadRuleset(RULESET_PATH);
  const fake = makeFakeGh({ rulesets: [serverCopyOf(desired)], nameWithOwner: 'some-owner/some-repo' });

  const res = checkRuleset({ desired, runGh: fake.runGh });

  assert.equal(res.status, 'ok');
  assert.equal(res.repo, 'some-owner/some-repo');
  assert.deepEqual(fake.calls[0].args, ['repo', 'view', '--json', 'nameWithOwner']);
});

test('parseArgs accepts apply/check with --repo in both forms and rejects junk', () => {
  assert.deepEqual(parseArgs(['apply']), { command: 'apply', repo: null, help: false });
  assert.deepEqual(parseArgs(['check', '--repo', 'owner/repo']), { command: 'check', repo: 'owner/repo', help: false });
  assert.deepEqual(parseArgs(['check', '--repo=owner/repo']), { command: 'check', repo: 'owner/repo', help: false });
  assert.throws(() => parseArgs(['bogus']), /unknown command "bogus"/);
  assert.throws(() => parseArgs(['apply', '--bogus']), /unknown option "--bogus"/);
  assert.throws(() => parseArgs(['apply', '--repo', 'no-slash']), /owner\/name form/);
  assert.throws(() => parseArgs(['apply', 'extra']), /unexpected argument "extra"/);
});
