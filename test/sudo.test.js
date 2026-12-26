'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const { Client } = require('ssh2');
const ssh = require('../electron/core/ssh');
const { prepareSudo } = require('../electron/core/sudo');

const password = " тест '$USER; $(id) \\ ";
const content = 'echo "script started"\n';

function session() {
  const { command, authenticate } = prepareSudo('bash -s');
  const prompt = command.match(/BM_PASSWORD_\w+/)[0];
  const ready = command.match(/BM_READY_\w+/)[0];
  const input = [];
  const output = [];
  const stream = new EventEmitter();
  stream.stderr = new EventEmitter();
  stream.write = (data) => input.push(data);
  stream.end = (data) => { if (data) input.push(data); };
  authenticate(stream, password, content, (data) => output.push(data.toString()));
  const stderr = (data) => stream.stderr.emit('data', Buffer.from(data));
  return { stream, prompt, ready, input, output, stderr };
}

test('повторный запрос не получает ни пароль, ни скрипт', () => {
  const { prompt, stderr, output, input } = session();
  stderr('[sudo] password: ');
  stderr(prompt.slice(0, 7));
  assert.deepEqual(input, []);
  stderr(prompt.slice(7));
  stderr(password + '\n' + prompt);
  assert.deepEqual(input, [password + '\n']);
  assert.match(output.join(''), /отклонил/);
  assert.ok(!output.join('').includes(password));
});

test('без запроса пароля sudo получает только скрипт после готовности', () => {
  const { ready, prompt, input, output, stderr } = session();
  stderr(ready.slice(0, -1));
  assert.deepEqual(input, []);
  stderr(ready.slice(-1));
  stderr(prompt);
  assert.deepEqual(output, [prompt]);
  assert.equal(input.length, 1);
  assert.ok(input[0].endsWith('\n' + content));
  assert.ok(!input[0].includes(password));
});

test('отказ sudo без запроса не запускает скрипт', () => {
  const { stream, input, output } = session();
  stream.emit('close', 1);
  assert.deepEqual(input, []);
  assert.match(output.join(''), /sudo -v/);
});

test('пароль sudo имеет приоритет, пароль SSH подходит только при входе по паролю', () => {
  assert.equal(ssh.resolveSudoPassword({ password }), password);
  assert.equal(ssh.resolveSudoPassword({ auth: 'password', password, sudoPassword: '' }), password);
  assert.equal(ssh.resolveSudoPassword({ password, sudoPassword: ' sudo ' }), ' sudo ');
  assert.equal(ssh.resolveSudoPassword({ auth: 'key', passphrase: 'phrase', sudoPassword: password }), password);
});

test('вход по ключу без пароля sudo, пустой и многострочный пароль отклоняются до подключения', async () => {
  for (const cfg of [
    { privateKeyPath: 'key', passphrase: 'phrase', password },
    { auth: 'key', password, sudoPassword: '', passphrase: 'phrase' },
    { password: '' }, { password: 'a\nb' }, { password, sudoPassword: 'a\nb' },
  ]) {
    await assert.rejects(ssh.runScript({ host: 'server', login: 'user', ...cfg },
      { sudoWithPassword: true }, {}), { code: 'SUDO_PASSWORD' });
  }
});

// Реальный Bash и каналы ввода-вывода. Вместо удалённого sudo выполняем
// локальную проверку с тестовым паролем, без повышения привилегий.
test('SSH: sudo -v и скрипт используют одну оболочку, пароль отделён от кода и логов',
  { skip: process.platform === 'win32', timeout: 5000 }, async (t) => {
    const arg = "a' b; $(id)";
    const fakeSudo = `check_sudo() {
      [[ "$1" == -S && "$2" == -p && "$4" == -v ]] || return 1
      printf %s "$3" >&2
      IFS= read -r pw && [[ "$pw" == ${ssh.quoteShell(password)} ]] || return 1
      export VALIDATED_PID=$BASHPID
    }\n`;
    t.mock.method(Client.prototype, 'connect', function (opts) {
      assert.equal(opts.sudoPassword, undefined);
      if (opts.privateKey) {
        assert.equal(opts.password, undefined);
        assert.equal(opts.passphrase, 'key-phrase');
      }
      this.emit('ready');
    });
    t.mock.method(Client.prototype, 'end', function () { this.emit('close'); });
    t.mock.method(Client.prototype, 'exec', function (cmd, opts, callback) {
      assert.ok(!cmd.includes(password));
      assert.ok(!JSON.stringify(opts).includes(password));
      const rewritten = cmd.replace('/usr/bin/sudo', 'check_sudo');
      const proc = spawn('bash', ['-c', fakeSudo + 'export -f check_sudo\n' + rewritten]);
      const channel = new EventEmitter();
      channel.stderr = proc.stderr;
      channel.write = (d) => proc.stdin.write(d);
      channel.end = (d) => proc.stdin.end(d);
      proc.stdout.on('data', (data) => channel.emit('data', data));
      proc.on('close', (code) => channel.emit('close', code));
      callback(null, channel);
    });
    for (const [enabled, credentials] of [
      [false, { password: 'ssh-only', sudoPassword: password }],
      [true, { password }],
      [true, { password: 'different-ssh-password', sudoPassword: password }],
      // Заглушка connect не разбирает ключ. Используем тестовый файл вместо настоящего ключа.
      [true, { auth: 'key', privateKeyPath: __filename, passphrase: 'key-phrase', sudoPassword: password }],
    ]) {
      const cfg = { host: 'server', login: 'user', ...credentials };
      const out = [];
      const err = [];
      const script = (enabled ? '[[ "$VALIDATED_PID" == "$BASHPID" ]] || exit 3\n' : '') +
        'set -x\nprintf "%s\\n" "$1"\necho done >&2\nexit 7\n';
      const code = await new Promise((resolve, reject) => {
        ssh.runScript(cfg, { content: script, sudoWithPassword: enabled, args: [arg] }, {
          onData: (data, isErr) => (isErr ? err : out).push(data.toString()),
          onClose: resolve,
        }).catch(reject);
      });
      assert.equal(code, 7, err.join(''));
      assert.equal(out.join(''), arg + '\n');
      assert.match(err.join(''), /done/);
      assert.ok(!err.join('').includes(password));
    }
  });
