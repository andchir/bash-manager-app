'use strict';

const { randomBytes } = require('crypto');

// sudo без TTY обычно привязывает кэш к PID родительской оболочки.
// exec сохраняет этот PID. До успешного sudo -v скрипт не передаётся.
function prepareSudo(bashCommand) {
  const nonce = randomBytes(16).toString('hex');
  const prompt = 'BM_PASSWORD_' + nonce;
  const ready = 'BM_READY_' + nonce;
  const start = 'BM_START_' + nonce;
  const command = [
    `/usr/bin/sudo -S -p ${prompt} -v || exit 1`,
    `printf %s ${ready} >&2`,
    // Даже при неожиданном остатке во входном потоке не выполняем его как код.
    `IFS= read -r bm_start && [ "$bm_start" = ${start} ] || exit 1`,
    `exec ${bashCommand}`,
  ].join('\n');

  function authenticate(stream, password, content, onData) {
    let pending = '';
    let sent = false;
    let phase = 'waiting';
    const timeout = setTimeout(() => fail('Истекло время ожидания ответа sudo.'), 30000);
    timeout.unref();

    function finish(result) {
      phase = result;
      clearTimeout(timeout);
      stream.stderr.off('data', onStderr);
    }

    function fail(message, closed = false) {
      if (phase !== 'waiting') return;
      finish('failed');
      onData(Buffer.from(message + '\n'), true);
      if (!closed) stream.end();
    }

    // Не журналируем диалог аутентификации. Маркер может прийти частями.
    function onStderr(chunk) {
      pending += chunk.toString('latin1');
      if (pending.includes(ready)) {
        finish('ready');
        stream.stderr.on('data', (data) => onData(data, true));
        stream.end(start + '\n' + content);
        return;
      }
      if (pending.includes(prompt)) {
        if (sent) return fail('sudo отклонил пароль SSH. Повторная отправка отключена.');
        sent = true;
        pending = '';
        stream.write(password + '\n');
        return;
      }
      pending = pending.slice(1 - Math.max(prompt.length, ready.length));
    }

    stream.stderr.on('data', onStderr);
    stream.on('data', (data) => { if (phase === 'ready') onData(data, false); });
    stream.once('close', () => fail('Не удалось выполнить sudo -v. Проверьте пароль и настройки sudo на сервере.', true));
  }

  return { command, authenticate };
}

module.exports = { prepareSudo };
