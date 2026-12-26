'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const git = require('../electron/core/git-auth');
const runner = require('../electron/core/runner');
const history = require('../electron/core/history');

const key = Buffer.alloc(32, 1);
const auth = { host: 'git.example.org:8443', login: 'deploy-user', password: "tok'$& enтест" };
const config = { enabled: true, server: 'https://GIT.example.org:8443/', login: auth.login, password: auth.password };

test('Git: шифрование, наследование, замена токена, отключение и смена сервера', () => {
  const block = git.save(key, config);
  assert.deepEqual(Object.keys(block).sort(), ['credentials', 'enabled', 'server']);
  assert.ok(block.credentials.startsWith('enc1:'));
  assert.deepEqual(git.unlock(key, block), auth);
  assert.deepEqual(git.save(key, block), block);
  assert.deepEqual(git.effective({}, { git: block }), block);
  assert.equal(git.effective({ inheritGit: false }, { git: block }), undefined);
  const own = git.save(key, { ...block, password: 'new-token' });
  assert.equal(git.unlock(key, git.effective({ inheritGit: false, git: own }, { git: block })).password, 'new-token');
  assert.equal(git.save(key, { ...own, enabled: false }).enabled, false);
  assert.throws(() => git.save(null, config), { code: 'LOCKED' });
  assert.throws(() => git.unlock(key, { ...block, server: 'other.example.org' }), { code: 'GIT_SERVER_CHANGED' });
  assert.throws(() => git.save(key, { ...block, server: 'other.example.org', login: 'x' }), { code: 'GIT_SERVER_CHANGED' });
});

test('Git: отклоняет небезопасные адреса и неполные данные', () => {
  for (const server of ['http://example.org', 'user@git.example.org', 'https://git.example.org/path', 'a:99999', 'a:0', 'a?b', '*']) {
    assert.throws(() => git.save(key, { ...config, server }), { code: 'GIT_SERVER' });
  }
  for (const password of ['', 'a\nb', 'a\0b']) {
    assert.throws(() => git.save(key, { ...config, password }), { code: 'GIT_CREDENTIALS' });
  }
});

test('Git: скрывает токен и HTTP Basic в разных фрагментах вывода', () => {
  const out = [[], []];
  const filter = git.filterOutput(auth, (d, err) => out[Number(err)].push(d));
  const basic = Buffer.from(auth.login + ':' + auth.password).toString('base64');
  for (const ch of Buffer.from('ok:' + auth.password + ' ' + encodeURIComponent(auth.password))) {
    filter.write(Buffer.from([ch]), false);
  }
  filter.write(Buffer.from(basic), true);
  filter.flush();
  assert.equal(Buffer.concat(out[0]).toString(), 'ok:*** ***');
  assert.equal(Buffer.concat(out[1]).toString(), '***');
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // Emulate sudo's environment reset without changing user or gaining privileges.
  fs.writeFileSync(path.join(root, 'sudo'), `#!/bin/bash
[[ "$1" == -u && "$2" == www-data ]] || exit 25
shift 2
exec env -i PATH="$PATH" HOME="$HOME" GIT_CONFIG_NOSYSTEM=1 "$@"
`, { mode: 0o700 });
  const env = { HOME: root, PATH: root + ':/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1' };
  return { root, env };
}

const linux = { skip: process.platform !== 'linux', timeout: 15000 };
test('Git: HTTPS-запросы из bash -s и sudo -u www-data в изолированном окружении', linux, (t) => {
  const { root, env } = fixture(t);
  const { frame, args } = git.prepare(auth, 'remote', ['test arg']);
  assert.ok(!JSON.stringify(args).includes(auth.password));
  const script = `set -euo pipefail
[[ "$1" == 'test arg' ]]
printf 'protocol=https\\nhost=git.example.org:8443\\n\\n' | git credential fill
printf 'protocol=https\\nhost=git.example.org:8443\\n\\n' | sudo -u www-data git credential fill
for url in http://git.example.org:8443 https://git.example.org https://git.example.org.evil:8443 https://other@git.example.org:8443; do
  if printf 'url=%s\\n\\n' "$url" | git credential fill 2>/dev/null; then exit 6; fi
done
`;
  const r = spawnSync('/usr/bin/python3', args, { cwd: root, env, input: frame + script, encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.split('password=' + auth.password).length, 3);
  assert.ok(!r.stderr.includes(auth.password));
});

test('Git: локальный запуск сохраняет аргументы и маскирует пароль до записи в историю', linux, async (t) => {
  const { root, env } = fixture(t);
  fs.mkdirSync(path.join(root, 'test'));
  fs.writeFileSync(path.join(root, 'test', 'run.sh'), `echo "$1"
printf 'protocol=https\\nhost=git.example.org:8443\\n\\n' | git credential fill
`);
  let text = '';
  runner.init((event, p) => { if (event === 'run:output') text += p.chunk; });
  await runner.runLocal(root, { runId: 'git', group: 'test', file: 'run.sh', git: auth, env, args: ['test arg'], timeoutMs: 10000 });
  assert.match(text, /test arg/);
  assert.match(text, /password=\*\*\*/);
  assert.ok(!text.includes(auth.password));
  const [entry] = await history.list(root);
  assert.equal((await history.read(root, entry.id)).output, text);
});
