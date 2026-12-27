'use strict';

/**
 * Сквозной selftest: гоняет реальный сценарий через IPC-границу
 * (renderer -> preload -> ipcMain -> модули) в скрытом окне.
 * Запуск: electron . --selftest
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');
const settingsStore = require('./core/settings');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(win) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bm-selftest-'));
  const steps = [];
  const ok = (name, cond, extra) => {
    steps.push({ name, pass: !!cond });
    if (!cond) throw new Error(`STEP_FAIL: ${name}${extra ? ' — ' + extra : ''}`);
    console.log('ok  -', name);
  };

  const SCRIPT = `(async () => {
    const api = window.api;
    const root = ${JSON.stringify(root)};
    const results = [];
    const step = (n) => results.push(n);
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    step('setRoot');
    const st = await api.setRoot(root);
    if (!st.rootDir) throw new Error('setRoot failed');

    step('vaultSetup');
    await api.vaultSetup({ password: 'СуперПароль!123', remember: false });

    step('createGroup');
    await api.createGroup('Интеграция');

    step('createScript');
    const { file } = await api.createScript({ group: 'Интеграция', name: 'проверка', meta: { title: 'Проверка' } });
    if (file !== 'проверка.sh') throw new Error('unexpected file ' + file);

    step('saveScript');
    await api.saveScript({ group: 'Интеграция', file, content: 'echo "env=$BM_ENV"\\n' });

    step('saveMeta+env');
    let doc = await api.readScript({ group: 'Интеграция', file });
    doc.meta.env = { BM_ENV: 'значение' };
    await api.saveMeta({ group: 'Интеграция', file, meta: doc.meta });

    step('runLocal');
    const outputs = [];
    api.onRunOutput((p) => outputs.push(p));
    const exits = [];
    api.onRunExit((p) => exits.push(p));
    const { runId } = await api.runScript({ group: 'Интеграция', file, args: [], env: {} });
    let exit = null;
    for (let i = 0; i < 100 && !exit; i++) {
      await sleep(100);
      exit = exits.find((e) => e.runId === runId) || null;
    }
    if (!exit) throw new Error('no run exit event');
    if (exit.code !== 0) throw new Error('exit code ' + exit.code);
    const outText = outputs.filter((o) => o.runId === runId).map((o) => o.chunk).join('');
    if (!outText.includes('env=значение')) throw new Error('env not passed: ' + outText);

    step('history');
    const runs = await api.listRuns();
    if (runs.length !== 1 || runs[0].code !== 0) throw new Error('bad history ' + JSON.stringify(runs));
    const full = await api.readRun(runs[0].id);
    if (!full.output.includes('env=значение')) throw new Error('history output missing');

    step('lock');
    await api.vaultLock();

    step('saveMetaLocked');
    doc = await api.readScript({ group: 'Интеграция', file });
    doc.meta.ssh = { host: 'h', login: 'root', password: 'pw', sudoPassword: 'sudo-secret' };
    let lockedCode = null;
    let lockErr = '';
    try { await api.saveMeta({ group: 'Интеграция', file, meta: doc.meta }); }
    catch (e) {
      lockedCode = e && e.code;
      try { lockErr = 'name=' + (e && e.name) + ' msg=' + (e && e.message) + ' str=' + String(e) + ' keys=' + Object.keys(e || {}).join(',') + ' json=' + JSON.stringify(e); }
      catch (_) { lockErr = 'unserializable'; }
    }
    if (lockedCode !== 'LOCKED') throw new Error('expected LOCKED, got ' + lockedCode + ' / ' + lockErr);

    step('wrongPassword');
    let wrongCode = null;
    try { await api.vaultUnlock({ password: 'неверный' }); }
    catch (e) { wrongCode = e.code; }
    if (wrongCode !== 'WRONG_PASSWORD') throw new Error('expected WRONG_PASSWORD, got ' + wrongCode);

    step('unlock');
    await api.vaultUnlock({ password: 'СуперПароль!123' });

    step('encryptOnSave');
    doc.meta.git = { enabled: false, server: 'git.example.org', login: 'deploy-user', password: 'git-test-secret' };
    await api.saveMeta({ group: 'Интеграция', file, meta: doc.meta });
    const after = await api.readScript({ group: 'Интеграция', file });
    const ssh = after.meta.ssh || {};
    if (typeof ssh.login !== 'string' || !ssh.login.startsWith('enc1:')) throw new Error('login not encrypted');
    if (typeof ssh.password !== 'string' || !ssh.password.startsWith('enc1:')) throw new Error('password not encrypted');
    if (!ssh.sudoPassword?.startsWith('enc1:')) throw new Error('sudo password not encrypted');
    const raw = JSON.stringify(after.meta);
    if (!after.meta.git.credentials?.startsWith('enc1:') || raw.includes('git-test-secret') || raw.includes('deploy-user')) {
      throw new Error('Git credentials not encrypted');
    }
    if (raw.includes('"root"') || raw.includes('"pw"')) throw new Error('plaintext leak in meta');

    step('noPlaintextToRenderer');
    // renderer видит только шифртекст
    if (ssh.login === 'root' || ssh.password === 'pw') throw new Error('plaintext to renderer');

    step('changePassword');
    const ch = await api.vaultChangePassword({ oldPassword: 'СуперПароль!123', newPassword: 'Новый!Пароль456' });
    if (!ch.status.unlocked) throw new Error('not unlocked after change');
    const after2 = await api.readScript({ group: 'Интеграция', file });
    if (after2.meta.git.credentials === after.meta.git.credentials) throw new Error('Git credentials not re-encrypted');
    if (!String(after2.meta.ssh.login).startsWith('enc1:')) throw new Error('reencrypt broken');
    if (!after2.meta.ssh.sudoPassword?.startsWith('enc1:') || ssh.sudoPassword === after2.meta.ssh.sudoPassword) {
      throw new Error('sudo password not re-encrypted');
    }

    step('unlockWithNew');
    await api.vaultLock();
    await api.vaultUnlock({ password: 'Новый!Пароль456' });

    step('groupsList');
    const groups = await api.listGroups();
    if (groups.length !== 1 || groups[0].scriptCount !== 1) throw new Error('bad groups ' + JSON.stringify(groups));

    step('protectGitignore');
    const gi = await api.protectGitignore();
    if (!gi || !gi.file) throw new Error('gitignore failed');

    step('vaultFileOnDisk');
    return { root, steps: results };
  })()`;

  try {
    const result = await win.webContents.executeJavaScript(SCRIPT, true);
    // проверки на стороне main: файлы на диске
    const metaRaw = fs.readFileSync(path.join(root, 'Интеграция', 'проверка.sh.meta.json'), 'utf8');
    ok('meta-on-disk-encrypted', metaRaw.includes('enc1:') && !metaRaw.includes('"root"') && !metaRaw.includes('"pw"') && !metaRaw.includes('sudo-secret'));
    const vaultRaw = fs.readFileSync(path.join(root, '.bash-manager', 'vault.json'), 'utf8');
    ok('vaultfile-no-password', !vaultRaw.includes('СуперПароль') && !vaultRaw.includes('Новый!Пароль'));
    ok('runs-dir-exists', fs.existsSync(path.join(root, '.bash-manager', 'runs')));
    ok('gitignore-content', fs.readFileSync(path.join(root, '.gitignore'), 'utf8').includes('.bash-manager/runs/'));

    // Запоминание геометрии окна: resize -> сохранение в настройки (debounce 400 мс)
    win.setSize(520, 380, false);
    await sleep(800);
    const saved = settingsStore.load(app);
    const wb = saved.windowBounds || {};
    ok('window-bounds-saved', wb.width === 520 && wb.height === 380 && wb.maximized === false, JSON.stringify(wb));

    // --- UI-шаги: перезагрузка страницы, затем реальные клики по интерфейсу ---
    const loaded = new Promise((res) => win.webContents.once('did-finish-load', res));
    await win.webContents.executeJavaScript('location.reload()').catch(() => {});
    await loaded;
    await sleep(1200); // boot + рендер главного экрана

    const SCRIPT_UI = `(async () => {
      const api = window.api;
      const sleep = (ms) => new Promise(r => setTimeout(r, ms));
      const results = [];
      const step = (n) => results.push(n);

      step('ui-main-rendered');
      if (!document.querySelector('[data-action="new-group"]')) throw new Error('main UI not rendered');

      step('ui-about');
      document.querySelector('[data-action="open-about"]').click();
      const about = document.querySelector('#modal-root');
      if (!about.textContent.includes('v' + (await api.getState()).version)) throw new Error('About version missing');
      const link = about.querySelector('a[target="_blank"]');
      if (link?.href !== 'https://github.com/andchir/bash-manager-app') throw new Error('About repository link missing');
      about.querySelector('[data-action="modal-close"]').click();

      step('ui-new-group');
      document.querySelector('[data-action="new-group"]').click();
      await sleep(250);
      const inp = document.getElementById('prompt-input');
      if (!inp) throw new Error('prompt modal did not open (new-group broken?)');
      inp.value = 'Группа-UI';
      document.querySelector('#modal-root [data-m="ok"]').click();
      await sleep(700);
      const groups = await api.listGroups();
      if (!groups.some((g) => g.name === 'Группа-UI')) throw new Error('group not created via UI');

      step('ui-script-output');
      const group = 'Интеграция';
      const first = 'проверка.sh';
      const second = (await api.createScript({ group, name: 'второй' })).file;
      await api.saveScript({ group, file: second, content: 'echo BEFORE; sleep 1; echo AFTER; exit 7' });

      step('ui-select-group');
      const gItem = document.querySelector('[data-action="select-group"][data-group="Интеграция"]');
      if (!gItem) throw new Error('sidebar group item not found');
      gItem.click();
      await sleep(400);

      const find = (selector) => document.querySelector(selector);
      const waitFor = async (fn, label) => {
        for (let i = 0; i < 100; i++) {
          if (fn()) return;
          await sleep(50);
        }
        throw new Error('timeout: ' + label);
      };
      const select = async (file) => {
        find('[data-action="select-script"][data-file="' + file + '"]').click();
        await waitFor(() => find('#detail span[title="' + file + '"]'), file);
      };
      const output = () => find('#output-scroll')?.textContent.trim();
      const running = () => !!find('#detail [data-action="kill-run"]');
      const run = () => find('#detail [data-action="run-script"]').click();
      await select(second);
      run();
      await waitFor(() => running() && output() === 'BEFORE', 'first chunk');
      await select(first);
      if (running() || output() !== '' || find('#run-elapsed')) throw new Error('output leaked to idle script');
      await sleep(1200);
      if (output() !== '' || find('#run-elapsed')) throw new Error('background output leaked');
      run();
      await waitFor(() => !running() && output() === 'env=значение', 'first script output');
      await select(second);
      if (output() !== 'BEFORE\\nAFTER' || !find('#tab-body').textContent.includes(window.t('output.errorCode', { code: 7 }))) throw new Error('background output lost');
      find('[data-action="clear-output"]').click();
      if (output()) throw new Error('clear failed');
      await select(first);
      if (output() !== 'env=значение') throw new Error('clear affected another script');
      const prevRun = find('#output-scroll').dataset.runId;
      run();
      await waitFor(() => !running() && output() === 'env=значение' && find('#output-scroll').dataset.runId !== prevRun, 'repeat run');
      await select(second);
      if (output() !== '') throw new Error('cleared output restored');
      await select(first);
      await api.deleteScript({ group, file: second });
      await api.createScript({ group: 'Группа-UI', name: first });
      find('[data-action="select-group"][data-group="Группа-UI"]').click();
      await waitFor(() => !find('#tab-body') && !find('[data-file="второй.sh"]'), 'other group');
      await select(first);
      if (output() !== '' || find('#run-elapsed')) throw new Error('output leaked across groups');
      find('[data-action="select-group"][data-group="Интеграция"]').click();
      await waitFor(() => !find('#tab-body'), 'original group');
      await select(first);
      if (output() !== 'env=значение') throw new Error('output lost on group switch');

      step('ui-sudo');
      document.querySelector('[data-tab="meta"]').click();
      await sleep(150);
      const target = document.getElementById('m-runon');
      const sudo = document.getElementById('m-sudo');
      if (sudo.checked || !sudo.closest('.hidden')) throw new Error('sudo enabled for local script');
      target.value = 'remote';
      target.dispatchEvent(new Event('change', { bubbles: true }));
      if (sudo.closest('.hidden')) throw new Error('sudo hidden for SSH');
      if (!find('#m-ssh-wrap').inert) throw new Error('inherited SSH fields editable');
      find('#m-inherit').click();
      const sudoField = find('#m-sudoPassword');
      if (sudoField.type !== 'password' || sudoField.value) throw new Error('sudo password exposed');
      find('#m-auth').value = 'key';
      find('#m-auth').dispatchEvent(new Event('change', { bubbles: true }));
      if (sudoField.closest('.hidden') || find('#m-ssh-wrap').inert) throw new Error('sudo field unavailable for key');
      sudoField.value = 'new-sudo-secret';
      sudoField.dispatchEvent(new Event('input', { bubbles: true }));
      sudo.click();
      document.getElementById('btn-save-script').click();
      await sleep(400);
      const script = { group: 'Интеграция', file: 'проверка.sh' };
      const saved = await api.readScript(script);
      if (!saved.sudoWithPassword || saved.meta.sudoWithPassword) throw new Error('sudo permission not local');
      if (!saved.meta.ssh.sudoPassword?.startsWith('enc1:') || saved.meta.ssh.auth !== 'key') throw new Error('key and sudo not saved');
      find('[data-action="clear-sudo-password"][data-prefix="m"]').click();
      find('#btn-save-script').click();
      await waitFor(() => find('#btn-save-script').disabled, 'clear sudo password');
      if ((await api.readScript(script)).meta.ssh.sudoPassword) throw new Error('sudo password not cleared');
      let missingCode;
      try { await api.runScript({ ...script, sudoWithPassword: true }); }
      catch (e) { missingCode = e.code; }
      if (missingCode !== 'SUDO_PASSWORD') throw new Error('missing sudo password accepted for SSH key');
      await api.saveScript({ ...script, content: 'echo changed' });
      if ((await api.readScript(script)).sudoWithPassword) throw new Error('sudo permission survived edit');
      let staleCode;
      try {
        await api.saveMeta({ ...script, meta: saved.meta, sudoWithPassword: true, sudoContent: saved.content });
      } catch (e) { staleCode = e.code; }
      if (staleCode !== 'SUDO_CHANGED') throw new Error('stale sudo approval accepted');

      step('ui-delete-script');
      const delBtn = document.querySelector('[data-action="delete-script"][data-file="проверка.sh"]');
      if (!delBtn) throw new Error('delete button not found');
      delBtn.click();
      await sleep(250);
      const okBtn = document.querySelector('#modal-root [data-m="ok"]');
      if (!okBtn) throw new Error('confirm modal did not open (delete-script broken?)');
      okBtn.click();
      await sleep(700);
      const scripts = await api.listScripts('Интеграция');
      if (scripts.length !== 0) throw new Error('script not deleted via UI, left: ' + scripts.length);

      step('ui-edit-group');
      const editBtn = document.querySelector('#sidebar [data-action="edit-group"][data-group="Группа-UI"]');
      if (!editBtn) throw new Error('edit-group button not found');
      editBtn.click();
      await sleep(300);
      if (!document.getElementById('g-title')) throw new Error('group modal did not open (edit-group broken?)');
      const groupPassword = find('#g-sudoPassword');
      groupPassword.value = 'group-sudo-secret';
      groupPassword.dispatchEvent(new Event('input', { bubbles: true }));
      find('#modal-root [data-m="ok"]').click();
      await waitFor(() => !find('#g-title'), 'save group SSH settings');
      const inherited = await api.readScript({ group: 'Группа-UI', file: first });
      if (!inherited.meta.inheritSsh || !inherited.groupMeta.ssh.sudoPassword?.startsWith('enc1:') ||
          inherited.meta.ssh.sudoPassword) throw new Error('group sudo password not inherited');

      step('ui-git');
      find('#sidebar [data-action="edit-group"][data-group="Группа-UI"]').click();
      await waitFor(() => find('#g-git-enabled'), 'Git group settings');
      find('#g-git-enabled').click();
      find('#g-git-server').value = 'https://git.example.org';
      find('#g-git-login').value = 'group-user';
      find('#g-git-password').value = 'git-group-secret';
      find('#modal-root [data-m="ok"]').click();
      await waitFor(() => !find('#g-title'), 'save Git settings');
      const gitGroup = (await api.readGroupMeta('Группа-UI')).git;
      if (!gitGroup.enabled || !gitGroup.credentials.startsWith('enc1:') || gitGroup.password) throw new Error('Git group settings');
      find('[data-action="select-group"][data-group="Группа-UI"]').click();
      await waitFor(() => find('[data-action="select-script"]'), 'Git script list');
      await select(first);
      find('[data-tab="meta"]').click();
      if (!find('#m-inherit-git').checked) throw new Error('Git inheritance disabled');
      find('#m-inherit-git').click();
      find('#m-git-enabled').click();
      find('#m-git-server').value = 'git.other.example';
      find('#m-git-login').value = 'script-user';
      find('#m-git-password').value = 'git-script-secret';
      find('#btn-save-script').click();
      await waitFor(() => find('[data-prefix="m"][data-action="clear-git"]'), 'save script Git');
      const gitScript = await api.readScript({ group: 'Группа-UI', file: first });
      if (gitScript.meta.inheritGit || !gitScript.meta.git.credentials.startsWith('enc1:') || find('#m-git-password').value) {
        throw new Error('Git override failed');
      }
      find('[data-prefix="m"][data-action="clear-git"]').click();
      find('#btn-save-script').click();
      await waitFor(() => find('#btn-save-script').disabled, 'clear script Git');
      if ((await api.readScript({ group: 'Группа-UI', file: first })).meta.git) throw new Error('Git credentials not cleared');

      step('ui-delete-group');
      await api.saveGroupMeta({ group, meta: { title: group, ssh: { host: 'server.example' } } });
      find('[data-action="select-group"][data-group="Интеграция"]').click();
      await waitFor(() => find('[data-action="delete-group"][data-group="Интеграция"]'), 'return to empty group');
      const delG = document.querySelector('[data-action="delete-group"][data-group="Интеграция"]');
      if (!delG) throw new Error('delete-group button not found');
      delG.click();
      await sleep(250);
      const okG = document.querySelector('#modal-root [data-m="ok"]');
      if (!okG) throw new Error('confirm modal did not open (delete-group broken?)');
      okG.click();
      await sleep(700);
      const groups2 = await api.listGroups();
      if (groups2.some((g) => g.name === 'Интеграция')) throw new Error('group not deleted via UI');

      return { steps: results };
    })()`;
    const ui = await win.webContents.executeJavaScript(SCRIPT_UI, true);
    ok('ui-about', ui.steps.includes('ui-about'));
    ok('ui-new-group', ui.steps.includes('ui-new-group'));
    ok('ui-script-output', ui.steps.includes('ui-script-output'));
    ok('ui-sudo', ui.steps.includes('ui-sudo'));
    ok('ui-delete-script', ui.steps.includes('ui-delete-script'));
    ok('ui-edit-group', ui.steps.includes('ui-edit-group'));
    ok('ui-git', ui.steps.includes('ui-git'));
    ok('ui-delete-group', ui.steps.includes('ui-delete-group'));

    console.log('SELFTEST_PASS', JSON.stringify({ steps: result.steps.length + steps.length }));
    return true;
  } catch (e) {
    console.error('SELFTEST_FAIL:', e.message);
    console.error('completed steps:', JSON.stringify(steps));
    return false;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

module.exports = { run };
