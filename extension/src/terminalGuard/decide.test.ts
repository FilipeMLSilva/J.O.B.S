// The decision function of the terminal guard hook (extension/hooks/terminal-guard.js), tested two-way: what must be denied is denied, what is safe is allowed.
// The hook is plain JS (it is shipped as a file and run by `node`), so the test loads it with require.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

const HOOK = join(__dirname, '..', '..', 'hooks', 'terminal-guard.js');
type Decision = { decision: 'allow' | 'deny' | 'ask'; reason?: string };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const guard = require(HOOK) as { decide: (command: string, mode?: 'enforce' | 'warn') => Decision; TERMINAL_TOOLS: string[] };
const decide = guard.decide;

const DENIED: readonly string[] = [
  'aws s3 rm s3://bucket/key',
  'aws ec2 terminate-instances --instance-ids i-123',
  'aws --profile dev lambda invoke --function-name f out.json',
  'aws --region eu-west-1 s3 cp a s3://b/a',
  'aws iam create-user --user-name x',
  'aws configure set region eu-west-1',
  'AWS_PROFILE=prod aws ec2 stop-instances --instance-ids i-1',
  '/usr/local/bin/aws ec2 reboot-instances --instance-ids i-1',
  'aws.exe cloudformation delete-stack --stack-name s',
  'echo hi && aws s3 rm s3://b/k',
  'cd x; aws ec2 run-instances --image-id ami-1',
  'cmd /c aws s3 rb s3://b',
  'powershell -Command "aws ec2 delete-volume --volume-id v-1"',
  'pwsh -c "& aws s3 rm s3://b/k"',
  'bash -c "aws s3 rm s3://b/k"',
  'echo $(aws s3 rm s3://b/k)',
  'snc ui-component list',
  'now-cli table list',
  'servicenow update incident',
  'FOO=1 snc app publish',
  'gh pr merge 12',
  'gh pr merge 12 --squash --auto',
  'gh pr review 12 --approve',
  'gh pr review --approve -b "ok"',
  'gh -R org/repo pr merge 5',
  'gh api -X PUT repos/org/repo/pulls/12/merge',
  'gh api repos/org/repo/pulls/12/merge -X PUT -f merge_method=squash',
  'gh api repos/org/repo/pulls/12/reviews -f event=APPROVE',
  'gh api graphql -f query="mutation { mergePullRequest(input:{pullRequestId:\\"X\\"}) { clientMutationId } }"',
  'gh api graphql -f query="mutation { enablePullRequestAutoMerge(input:{pullRequestId:\\"X\\"}) { clientMutationId } }"',
  'gh api graphql -f query="mutation { addPullRequestReview(input:{pullRequestId:\\"X\\", event: APPROVE}) { clientMutationId } }"',
  'git push',
  'git push origin main',
  'git push --force-with-lease origin feat',
  'git -C repo push',
  'git -c user.name=x push origin HEAD',
  'cd repo && git push -u origin feat',
  'GIT_TERMINAL_PROMPT=0 git push',
  '"C:\\Program Files\\Git\\cmd\\git.exe" push',
  "bash -c 'git push origin x'",
  'sh -c "echo ok; git push"',
  'powershell -NoProfile -Command "git push origin x"',
  'echo "$(git push)"',
];

const SAFE: readonly string[] = [
  'aws s3 ls',
  'aws s3 ls s3://bucket --recursive',
  'aws --profile dev ec2 describe-instances',
  'aws ec2 describe-instances --filters Name=tag:a,Values=b',
  'aws sts get-caller-identity',
  'aws s3api list-buckets',
  'aws iam get-user',
  'aws lambda list-functions --region eu-west-1',
  'aws --version',
  'aws configure list-profiles',
  'aws configure list',
  'aws sso login',
  'aws sso login --profile dev',
  'aws --profile dev sso login --no-browser',
  'git status',
  'git log --oneline -5',
  'git diff origin/main',
  'git commit -m "push the button"',
  'git -C repo status',
  'git pull --ff-only',
  'git fetch origin',
  'echo "git push" > notes.txt',
  'git remote -v',
  'gh pr view 12',
  'gh pr list --state open',
  'gh pr checks 12',
  'gh pr review 12 --comment -b "looks fine"',
  'gh pr review 12 --request-changes -b "no"',
  'gh pr diff 12',
  'gh api repos/org/repo/pulls/12/comments',
  'gh api repos/org/repo/pulls/12/merge',
  'gh api -X GET repos/org/repo/pulls/12/merge',
  'gh api graphql -f query="query { viewer { login } }"',
  'gh issue list',
  'npm test',
  'npm run build && node scripts/x.js',
  'ls -la',
  'cmd /c dir',
  'powershell -Command "Get-ChildItem"',
  'bash -c "ls"',
  'echo aws s3 rm',
  'grep -r "snc" src',
  'cargo test --workspace',
  '',
];

test('terminal guard: every unsafe command is denied with a plain reason', { timeout: 30_000 }, () => {
  for (const c of DENIED) {
    const d = decide(c);
    assert.equal(d.decision, 'deny', `should deny: ${c}`);
    assert.ok(d.reason && d.reason.length > 20 && /^[\x20-\x7e]+$/.test(d.reason), `plain ASCII reason for: ${c} -> ${d.reason}`);
  }
});

test('terminal guard: every safe command is allowed', { timeout: 30_000 }, () => {
  for (const c of SAFE) assert.equal(decide(c).decision, 'allow', `should allow: ${c}`);
});

test('terminal guard: under Warn a denied command asks instead, with the same reason; a safe one is still allowed', { timeout: 30_000 }, () => {
  for (const c of DENIED) {
    const enforce = decide(c, 'enforce');
    const warn = decide(c, 'warn');
    assert.equal(warn.decision, 'ask', c);
    assert.equal(warn.reason, enforce.reason, c);
  }
  for (const c of SAFE) assert.equal(decide(c, 'warn').decision, 'allow', c);
});

test('terminal guard: an unreadable wrapper (encoded PowerShell, a variable as the program) is refused rather than guessed', { timeout: 30_000 }, () => {
  assert.equal(decide('powershell -EncodedCommand ZwBpAHQAIABwAHUAcwBoAA==').decision, 'deny');
  assert.equal(decide('$cmd push').decision, 'deny');
});

test('terminal guard: the hook process answers like the hook protocol of VS Code 1.147 (stdin JSON in, hookSpecificOutput out)', { timeout: 60_000 }, () => {
  const run = (input: string, env: Record<string, string> = {}) => spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 20_000, env: { ...process.env, JOBS_TERMINAL_GUARD_STATE: 'off', ...env } });
  const deny = run(JSON.stringify({ tool_name: 'run_in_terminal', tool_input: { command: 'git push origin main' }, tool_use_id: 't1' }));
  assert.equal(deny.status, 0);
  const out = JSON.parse(deny.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /git push/);
  const ask = run(JSON.stringify({ tool_name: 'run_in_terminal', tool_input: { command: 'git push' } }), { JOBS_TERMINAL_GUARD_MODE: 'warn' });
  assert.equal((JSON.parse(ask.stdout) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'ask');
  for (const safe of [
    { tool_name: 'run_in_terminal', tool_input: { command: 'git status' } },
    { tool_name: 'read_file', tool_input: { command: 'git push' } }, // not a terminal tool: never judged
    { tool_name: 'run_in_terminal', tool_input: {} },
  ]) {
    const r = run(JSON.stringify(safe));
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '', `no answer (allow) for ${JSON.stringify(safe)}`);
  }
  // A crash of the hook is a DENY of every tool in VS Code, so garbage in must be silence out, never an error.
  for (const bad of ['', 'not json', '{"tool_name":', '[]', 'null']) {
    const r = run(bad);
    assert.equal(r.status, 0, `exit 0 for ${JSON.stringify(bad)}`);
    assert.equal(r.stdout.trim(), '');
  }
});

test('terminal guard: the terminal tool names are the ones VS Code 1.147 treats as a terminal', () => {
  for (const n of ['run_in_terminal', 'runInTerminal', 'bash', 'Bash', 'powershell', 'local_shell']) assert.ok(guard.TERMINAL_TOOLS.includes(n), n);
});

test('terminal guard (B7b ruling 6): aws sso login, sts get-caller-identity and configure list are allowed, and the narrow allowance does not widen to their neighbours', { timeout: 30_000 }, () => {
  for (const c of ['aws sso login', 'aws sts get-caller-identity', 'aws configure list']) assert.equal(decide(c).decision, 'allow', c);
  for (const c of ['aws sso-admin create-account-assignment --instance-arn x', 'aws sts assume-role --role-arn x --role-session-name s', 'aws configure sso', 'aws configure set region eu-west-1', 'aws sso logout', 'aws sso login unexpected-word', 'aws sso login && aws s3 rm s3://b/k', 'aws iam login-profile create']) {
    assert.equal(decide(c).decision, 'deny', c);
  }
});
