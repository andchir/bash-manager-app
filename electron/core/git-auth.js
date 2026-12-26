'use strict';

const fs = require('fs');
const path = require('path');
const vault = require('../crypto/vault');

function invalid(code = 'GIT_CREDENTIALS') {
  throw Object.assign(new Error('Проверьте настройки авторизации Git'), { code });
}

function parseHost(value) {
  const match = /^(?:https:\/\/)?([a-z0-9._-]+|\[[a-f0-9:]+\])(:[0-9]+)?\/?$/i.exec(String(value || '').trim());
  if (!match) invalid('GIT_SERVER');
  let url;
  try { url = new URL('https://' + match[1] + (match[2] || '')); }
  catch { invalid('GIT_SERVER'); }
  if (url.port === '0') invalid('GIT_SERVER');
  return url.host;
}

function check(auth) {
  for (const field of [auth.login, auth.password]) {
    if (typeof field !== 'string' || !field || /[\r\n\0]/.test(field) || Buffer.byteLength(field) > 16000) invalid();
  }
  if (auth.login.includes(':')) invalid();
  return auth;
}

// Keep server, username and token together inside the authenticated ciphertext.
// Editing the public server field cannot redirect saved credentials.
function unlock(key, block) {
  if (!key) invalid('LOCKED');
  if (!vault.isEncrypted(block?.credentials)) invalid();
  const auth = JSON.parse(vault.decryptField(key, block.credentials));
  if (parseHost(block.server) !== auth.host) invalid('GIT_SERVER_CHANGED');
  return check(auth);
}

function save(key, block) {
  const enabled = block.enabled === true;
  const server = block.server ? parseHost(block.server) : '';
  const credentials = block.credentials || '';
  if (credentials && !vault.isEncrypted(credentials)) invalid();
  if (!block.login && !block.password) {
    if (enabled && !credentials) invalid();
    if (credentials && key) unlock(key, block);
    return { enabled, server, credentials };
  }
  if (!key) invalid('LOCKED');
  if (!server) invalid('GIT_SERVER');
  const previous = credentials && (!block.login || !block.password) ? unlock(key, block) : {};
  const auth = check({ host: server, login: block.login || previous.login, password: block.password || previous.password });
  return { enabled, server, credentials: vault.encryptField(key, JSON.stringify(auth)) };
}

function effective(meta, groupMeta) {
  return meta?.inheritGit === false ? meta.git : groupMeta?.git;
}

function prepare(auth, mode, args, timeoutMs) {
  const source = fs.readFileSync(path.join(__dirname, 'git-auth.sh'), 'utf8').replace(/\r\n/g, '\n');
  check(auth);
  const frame = [parseHost(auth.host), auth.login, auth.password, ''].join('\n');
  const ttl = timeoutMs > 0 ? Math.ceil(timeoutMs / 1000) + 10 : 900;
  return { args: ['-c', source, 'bash', mode, String(ttl), ...args], frame };
}

// Hold only a possible partial match across output chunks (stdout and stderr
// are independent). Filter before the renderer and run history see the bytes.
function filterOutput(auth, emit) {
  if (!auth) return { write: emit, flush() {} };
  const secrets = [...new Set([auth.password, encodeURIComponent(auth.password),
    Buffer.from(auth.login + ':' + auth.password).toString('base64')])].map((s) => Buffer.from(s));
  const pending = [Buffer.alloc(0), Buffer.alloc(0)];
  function write(chunk, isErr, final = false) {
    const index = Number(isErr);
    let data = Buffer.concat([pending[index], chunk]);
    pending[index] = Buffer.alloc(0);
    for (const secret of secrets) {
      let pos = data.indexOf(secret);
      if (pos < 0) continue;
      const parts = [];
      while (pos >= 0) {
        parts.push(data.subarray(0, pos), Buffer.from('***'));
        data = data.subarray(pos + secret.length);
        pos = data.indexOf(secret);
      }
      parts.push(data);
      data = Buffer.concat(parts);
    }
    let keep = 0;
    if (!final) {
      for (const secret of secrets) {
        for (let n = Math.min(data.length, secret.length - 1); n > keep; n--) {
          if (data.subarray(-n).equals(secret.subarray(0, n))) { keep = n; break; }
        }
      }
    }
    if (keep) pending[index] = data.subarray(-keep);
    if (data.length > keep) emit(data.subarray(0, data.length - keep), isErr);
  }
  return { write, flush() { for (const err of [false, true]) write(Buffer.alloc(0), err, true); } };
}

module.exports = { effective, save, unlock, prepare, filterOutput };
