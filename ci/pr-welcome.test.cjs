const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

// Exercise the actual inline scripts without checking out or executing PR code.
// YAML syntax is checked separately; only literal script blocks are extracted here.
const workflow = fs.readFileSync(path.join(__dirname, '../.github/workflows/pr-welcome.yml'), 'utf8');
const scripts = {};
let job;
const lines = workflow.split('\n');
for (let i = 0; i < lines.length; i++) {
  const match = lines[i].match(/^  ([a-z-]+):$/);
  if (match) job = match[1];
  if (lines[i] === '          script: |') {
    const body = [];
    while (i + 1 < lines.length && (lines[i + 1].startsWith('            ') || lines[i + 1] === '')) {
      body.push(lines[++i].slice(12));
    }
    scripts[job] = body.join('\n');
  }
}
assert.deepEqual(Object.keys(scripts).sort(), ['collect-tickets', 'sync-jira', 'sync-labels', 'welcome-comment']);

function scenario(options = {}) {
  const outputs = {};
  const warnings = [];
  const failures = [];
  const requests = [];
  const tokenRequests = [];
  const maskedSecrets = [];
  const pr = {
    number: 42, state: 'open', draft: false, user: { login: 'contributor' },
    title: 'OMA-123 | fix: discovery', body: null,
    html_url: 'https://github.com/kubev2v/example/pull/42',
    ...options.pr,
  };
  const comments = options.comments || (options.comment ? [options.comment] : []);
  const commentWrites = [];
  const labels = new Set();
  const core = {
    info() {}, error() {}, setSecret(value) { maskedSecrets.push(value); },
    setOutput(name, value) { outputs[name] = value; },
    warning(message) { warnings.push(message); },
    setFailed(message) { failures.push(message); },
    summary: { addRaw() { return this; }, async write() {} },
  };
  const github = {
    rest: {
      pulls: { async get() { return { data: pr }; }, listCommits: 'commits' },
      issues: {
        listComments: 'comments',
        async getComment({ comment_id }) { return { data: { ...comments.find(c => c.id === comment_id) } }; },
        async createComment(data) {
          const comment = { ...data, id: Math.max(9, ...comments.map(c => c.id)) + 1, user: { login: 'github-actions[bot]' } };
          comments.push(comment);
          commentWrites.push({ method: 'POST', ...data });
        },
        async updateComment(data) {
          if (options.beforeUpdate) await options.beforeUpdate(comments, data);
          comments.find(c => c.id === data.comment_id).body = data.body;
          commentWrites.push({ method: 'PATCH', ...data });
        },
        async listLabelsOnIssue() { return { data: [...labels].map(name => ({ name })) }; },
        async getLabel() {},
        async addLabels(data) { data.labels.forEach(label => labels.add(label)); },
        async removeLabel(data) { labels.delete(data.name); },
      },
    },
    async paginate(method) {
      if (method === 'commits') return (options.commits || []).map(message => ({ commit: { message } }));
      if (method === 'comments') {
        const snapshot = comments.map(c => ({ ...c }));
        if (options.afterListComments) await options.afterListComments(comments);
        return snapshot;
      }
      throw new Error(`Unexpected pagination: ${method}`);
    },
  };
  const env = {
    SKIP_AUTHORS_JSON: '[]', JIRA_TICKET_PREFIX: 'OMA',
    JIRA_TICKETS_JSON: '["OMA-123"]', PR_AUTHOR: 'contributor',
    JIRA_BASE_URL: 'https://jira.example.test',
    JIRA_CLOUD_ID: '12345678-abcd-1234-abcd-123456789abc',
    JIRA_CLIENT_ID: 'client-id', JIRA_CLIENT_SECRET: 'client-secret',
    PR_TITLE: pr.title, PR_URL: pr.html_url,
    ...options.env,
  };
  return {
    outputs, warnings, failures, requests, tokenRequests, maskedSecrets, env, pr,
    comments, commentWrites, labels,
    get comment() { return comments.find(c => c.body.includes('<!-- pr-welcome-bot -->')); },
    get jiraComment() { return comments.find(c => c.body.includes('<!-- pr-welcome-jira-bot -->')); },
    async run(name) {
      const result = new vm.Script(`(async () => {\n${scripts[name]}\n})()`).runInNewContext({
        core, github, process: { env }, Buffer, URL, URLSearchParams, AbortSignal,
        context: { repo: { owner: 'kubev2v', repo: 'example' }, payload: { pull_request: { number: 42 }, issue: { number: 42, pull_request: {} }, comment: comments.find(c => c.body.includes('<!-- pr-welcome-bot -->')) } },
        setTimeout(callback) { callback(); },
        async fetch(url, init) {
          if (url === 'https://auth.atlassian.com/oauth/token') {
            tokenRequests.push({ url, ...init });
            if (options.fetchToken) return options.fetchToken(url, init);
            return new Response(JSON.stringify({ access_token: 'oauth-access-token', token_type: 'Bearer', expires_in: 3600 }));
          }
          requests.push({ url, ...init, json: init.body && JSON.parse(init.body) });
          if (options.fetch) return options.fetch(url, init, requests.length);
          return new Response(init.method === 'GET' ? '[]' : '{}', { status: 200 });
        },
      });
      await result;
    },
  };
}

test('collects latest title, body, and commits; normalizes and deduplicates bounded ticket keys', async () => {
  const s = scenario({
    pr: { title: 'oma-123, MTV-5', body: 'OMA-456 OMA-123 NOTOMA-777 OMA-1suffix' },
    commits: ['Fix OMA-789', 'OMA-456'], env: { JIRA_TICKET_PREFIX: 'OMA|MTV' },
  });
  await s.run('collect-tickets');
  assert.deepEqual(JSON.parse(s.outputs.tickets), ['MTV-5', 'OMA-123', 'OMA-456', 'OMA-789']);
  assert.equal(s.outputs.enabled, 'true');
});

for (const [name, options] of [
  ['draft', { pr: { draft: true } }],
  ['closed', { pr: { state: 'closed' } }],
  ['excluded author', { env: { SKIP_AUTHORS_JSON: '["contributor"]' } }],
]) {
  test(`skips ${name}`, async () => {
    const s = scenario(options);
    await s.run('collect-tickets');
    assert.equal(s.outputs.enabled, undefined);
  });
}

test('empty prefix disables ticket collection while still enabling welcome', async () => {
  const s = scenario({ env: { JIRA_TICKET_PREFIX: '' } });
  await s.run('collect-tickets');
  assert.equal(s.outputs.tickets, '[]');
  assert.equal(s.outputs.enabled, 'true');
});

test('rejects malformed skip-author configuration', async () => {
  await assert.rejects(scenario({ env: { SKIP_AUTHORS_JSON: '{}' } }).run('collect-tickets'), /JSON array/);
});

test('refreshes only the Jira comment, preserving welcome checkboxes and surrounding text', async () => {
  const s = scenario();
  s.env.JIRA_BASE_URL += '/browse/';
  await s.run('welcome-comment');
  s.comment.body = s.comment.body.replace('- [ ] **Hold**', '- [x] **Hold**') + '\nKeep this note.';
  const welcomeBody = s.comment.body;
  const jiraId = s.jiraComment.id;
  s.jiraComment.body += '\nJira note.';
  s.env.JIRA_TICKETS_JSON = '["OMA-123","OMA-456"]';
  await s.run('welcome-comment');
  assert.equal(s.comments.length, 2);
  assert.equal(s.comment.body, welcomeBody);
  assert.equal(s.jiraComment.id, jiraId);
  assert.match(s.jiraComment.body, /OMA-456\]\(https:\/\/jira.example.test\/browse\/OMA-456\)/);
  assert.match(s.jiraComment.body, /Jira note\.$/);
  assert.equal(s.jiraComment.body.match(/### 🔗 Jira Tickets/g).length, 1);
  assert.doesNotMatch(s.comment.body, /Jira Tickets/);
});

for (const marked of [false, true]) {
  test(`imports historical links without rewriting the ${marked ? 'marked' : 'legacy'} checkbox comment`, async () => {
    const section = '### 🔗 Jira Tickets\n- [OMA-1](https://old.test/OMA-1)';
    const body = '<!-- pr-welcome-bot -->\n- [x] **Hold**\n\n'
      + (marked ? `<!-- pr-welcome-jira-start -->\n${section}\n<!-- pr-welcome-jira-end -->` : section)
      + '\nKeep this note.\n## Custom\nText';
    const s = scenario({ comment: { id: 8, user: { login: 'github-actions[bot]' }, body } });
    await s.run('welcome-comment');
    assert.equal(s.comment.body, body);
    assert.match(s.jiraComment.body, /OMA-123/);
    assert.match(s.jiraComment.body, /\[OMA-1\]\(https:\/\/old\.test\/OMA-1\) \(removed\)/);
    assert.ok(s.commentWrites.every(write => write.comment_id !== 8));
    // Once migrated, do not re-import references from the frozen welcome list.
    s.comment.body += '\n- [OMA-999](https://old.test/OMA-999)';
    await s.run('welcome-comment');
    assert.doesNotMatch(s.jiraComment.body, /OMA-999/);
  });
}

test('retains removed ticket links across reruns and clears the marker when mentioned again', async () => {
  const s = scenario({ env: { JIRA_TICKETS_JSON: '["OMA-123","OMA-456"]' } });
  await s.run('welcome-comment');
  s.comment.body = s.comment.body.replace('- [ ] **Hold**', '- [x] **Hold**');
  s.env.JIRA_TICKETS_JSON = '["OMA-456","OMA-789"]';
  await s.run('welcome-comment');
  assert.match(s.jiraComment.body, /\[OMA-123\]\(https:\/\/jira.example.test\/OMA-123\) \(removed\)/);
  assert.match(s.jiraComment.body, /\[OMA-456\]\([^\n]+\)\n/);
  assert.match(s.jiraComment.body, /\[OMA-789\]/);
  const removedBody = s.jiraComment.body;
  const writeCount = s.commentWrites.length;
  await s.run('welcome-comment');
  assert.equal(s.jiraComment.body, removedBody);
  assert.equal(s.commentWrites.length, writeCount);
  s.env.JIRA_TICKETS_JSON = '["OMA-123","OMA-456","OMA-789"]';
  await s.run('welcome-comment');
  assert.doesNotMatch(s.jiraComment.body, /\(removed\)/);
  assert.match(s.comment.body, /- \[x\] \*\*Hold\*\*/);
  assert.equal(s.requests.length, 0);
});

test('keeps every historical link marked removed when all ticket references disappear', async () => {
  const s = scenario({ env: { JIRA_TICKETS_JSON: '["OMA-123","OMA-456"]' } });
  await s.run('welcome-comment');
  s.jiraComment.body += '\nUnrelated link: [OMA-999](https://jira.example.test/OMA-999)';
  s.env.JIRA_TICKETS_JSON = '[]';
  await s.run('welcome-comment');
  assert.equal(s.jiraComment.body.match(/\(removed\)/g).length, 2);
  assert.match(s.jiraComment.body, /\[OMA-123\].*\(removed\)/);
  assert.match(s.jiraComment.body, /\[OMA-456\].*\(removed\)/);
  assert.doesNotMatch(s.jiraComment.body, /No Jira tickets found/);
  assert.match(s.jiraComment.body, /Unrelated link: \[OMA-999\]\(https:\/\/jira.example.test\/OMA-999\)$/);
});

test('shows no-ticket message, then removes Jira section if prefix is disabled', async () => {
  const s = scenario({ env: { JIRA_TICKETS_JSON: '[]' } });
  await s.run('welcome-comment');
  assert.match(s.jiraComment.body, /No Jira tickets found/);
  s.env.JIRA_TICKET_PREFIX = '';
  await s.run('welcome-comment');
  assert.doesNotMatch(s.jiraComment.body, /Jira Tickets/);
  assert.match(s.comment.body, /\*\*Hold\*\*/);
});

test('disabled scanning creates only the checkbox comment', async () => {
  const s = scenario({ env: { JIRA_TICKET_PREFIX: '' } });
  await s.run('welcome-comment');
  await s.run('welcome-comment');
  assert.equal(s.comments.length, 1);
  assert.equal(s.jiraComment, undefined);
});

for (const timing of ['afterListComments', 'beforeUpdate']) {
  test(`preserves concurrent checkbox edits ${timing} and keeps labels consistent`, async () => {
    let edit = false;
    const s = scenario({ [timing](comments) {
      if (!edit) return;
      const welcome = comments.find(c => c.body.includes('<!-- pr-welcome-bot -->'));
      welcome.body = welcome.body.replace('- [ ] **Hold**', '- [x] **Hold**');
    } });
    await s.run('welcome-comment');
    edit = true;
    s.env.JIRA_TICKETS_JSON = '["OMA-456"]';
    await s.run('welcome-comment');
    await s.run('sync-labels');
    assert.match(s.comment.body, /- \[x\] \*\*Hold\*\*/);
    assert.ok(s.labels.has('auto-label/on-hold'));
    assert.match(s.jiraComment.body, /OMA-456/);
    assert.ok(s.commentWrites.filter(write => write.method === 'PATCH')
      .every(write => write.comment_id === s.jiraComment.id));
  });
}

for (const missing of ['JIRA_CLOUD_ID', 'JIRA_CLIENT_ID', 'JIRA_CLIENT_SECRET']) {
  test(`missing ${missing} skips Jira without making a request or blocking welcome`, async () => {
    const s = scenario({ env: { [missing]: '' } });
    await s.run('sync-jira');
    assert.equal(s.requests.length, 0);
    assert.equal(s.tokenRequests.length, 0);
    assert.match(s.warnings[0], /credentials are missing or incomplete/);
    assert.equal(s.failures.length, 0);
    await s.run('welcome-comment');
    assert.match(s.comment.body, /Thanks for your contribution/);
  });
}

test('repeated syncs upsert stable links, and edits add tickets while keeping older links', async () => {
  const links = new Map();
  const s = scenario({ fetch(url, init) {
    if (init.method === 'GET') return new Response(JSON.stringify(links.get(url) || []));
    const payload = JSON.parse(init.body);
    const existing = links.get(url) || [];
    const index = existing.findIndex(link => link.globalId === payload.globalId);
    if (index === -1) existing.push(payload);
    else existing[index] = payload;
    links.set(url, existing);
    return new Response('{}');
  } });
  await s.run('sync-jira');
  s.env.JIRA_TICKETS_JSON = '["OMA-123","OMA-456"]';
  s.env.PR_TITLE = 'Updated title';
  await s.run('sync-jira');
  s.env.JIRA_TICKETS_JSON = '["OMA-456"]';
  await s.run('sync-jira');
  assert.equal(links.size, 2);
  for (const entries of links.values()) {
    assert.equal(entries.length, 1);
    assert.equal(entries[0].globalId, 'github:kubev2v/example:pull:42');
    assert.equal(entries[0].object.url, s.pr.html_url);
    assert.match(entries[0].object.title, /Updated title/);
  }
});

test('adopts a legacy PR link instead of creating a duplicate', async () => {
  const s = scenario({ fetch(url, init) {
    return new Response(init.method === 'GET'
      ? JSON.stringify([{ id: 7, object: { url: 'https://github.com/kubev2v/example/pull/42' } }])
      : '{}');
  } });
  await s.run('sync-jira');
  assert.equal(s.requests[1].method, 'PUT');
  assert.match(s.requests[1].url, /remotelink\/7$/);
});

for (const status of [401, 403, 500]) {
  test(`HTTP ${status} fails Jira visibly, while welcome still works`, async () => {
    const s = scenario({ fetch() { return new Response('{}', { status }); } });
    await s.run('sync-jira');
    assert.match(s.failures[0], /OMA-123/);
    assert.equal(s.requests.length, status === 500 ? 3 : 1);
    await s.run('welcome-comment');
    assert.match(s.jiraComment.body, /OMA-123/);
  });
}

test('unavailable tickets warn and do not prevent linking remaining tickets', async () => {
  const s = scenario({ env: { JIRA_TICKETS_JSON: '["OMA-123","OMA-456"]' }, fetch(url, init) {
    if (url.includes('OMA-123')) return new Response('{}', { status: 404 });
    return new Response(init.method === 'GET' ? '[]' : '{}');
  } });
  await s.run('sync-jira');
  assert.match(s.warnings[0], /OMA-123/);
  assert.equal(s.failures.length, 0);
  assert.equal(s.requests.at(-1).method, 'POST');
});

test('retries rate limits and uses OAuth Bearer auth with redirects disabled', async () => {
  const s = scenario({ fetch(url, init, count) {
    return count === 1
      ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } })
      : new Response(init.method === 'GET' ? '[]' : '{}');
  } });
  await s.run('sync-jira');
  assert.equal(s.requests.length, 3);
  assert.equal(s.failures.length, 0);
  assert.equal(s.requests[0].redirect, 'error');
  assert.equal(s.requests[0].headers.Authorization, 'Bearer oauth-access-token');
  assert.match(s.requests[0].url, /^https:\/\/api\.atlassian\.com\/ex\/jira\/12345678-abcd-1234-abcd-123456789abc\/rest\/api\/3\//);
});

for (const cloudId of ['not-a-cloud-id', '../another-site']) {
  test(`rejects invalid Cloud ID ${JSON.stringify(cloudId)} when credentials are present`, async () => {
    const s = scenario({ env: { JIRA_CLOUD_ID: cloudId } });
    await assert.rejects(s.run('sync-jira'), /JIRA_CLOUD_ID/);
    assert.equal(s.requests.length, 0);
    assert.equal(s.tokenRequests.length, 0);
    await s.run('welcome-comment');
    assert.match(s.comment.body, /Thanks for your contribution/);
  });
}

test('exchanges client credentials as form data and masks the returned access token', async () => {
  const s = scenario({ env: { JIRA_CLIENT_SECRET: 'secret+with&special=characters' } });
  await s.run('sync-jira');
  assert.equal(s.tokenRequests.length, 1);
  const request = s.tokenRequests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.redirect, 'error');
  assert.equal(request.headers['Content-Type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(Object.fromEntries(new URLSearchParams(request.body)), {
    grant_type: 'client_credentials', client_id: 'client-id', client_secret: 'secret+with&special=characters',
  });
  assert.deepEqual(s.maskedSecrets, ['oauth-access-token']);
  assert.ok(s.requests.every(request => !request.url.includes('client-secret')));
});

test('no matching tickets makes no token exchange or Jira requests', async () => {
  const s = scenario({ env: { JIRA_TICKETS_JSON: '[]' } });
  await s.run('sync-jira');
  assert.equal(s.tokenRequests.length, 0);
  assert.equal(s.requests.length, 0);
});

for (const status of [400, 401, 403, 500]) {
  test(`OAuth HTTP ${status} fails visibly without calling Jira or blocking welcome`, async () => {
    const s = scenario({ fetchToken() { return new Response('{}', { status }); } });
    await assert.rejects(s.run('sync-jira'), new RegExp(`token exchange failed: HTTP ${status}`));
    assert.equal(s.requests.length, 0);
    await s.run('welcome-comment');
    assert.match(s.comment.body, /Thanks for your contribution/);
  });
}

for (const payload of [{}, { access_token: '' }, { access_token: 'token', token_type: 'Basic' }]) {
  test(`rejects malformed OAuth response ${JSON.stringify(payload)}`, async () => {
    const s = scenario({ fetchToken() { return new Response(JSON.stringify(payload)); } });
    await assert.rejects(s.run('sync-jira'), /must contain an access token with Bearer token type/);
    assert.equal(s.requests.length, 0);
  });
}
