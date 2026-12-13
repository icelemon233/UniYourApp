import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import http from 'node:http';
import {
  validateConfig,
  changes,
  resolveConfig,
  setValue,
  readLayer,
  saveConfig,
  loadState,
  locations,
  ensurePrivateProjectDirectory,
  suggestConfig,
} from './config-core.mjs';
import { startServer } from './config-server.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const base = path.join(root, 'work', 'configuration-tests');
await fs.mkdir(base, { recursive: true });
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(base, 'case-'));
  const userDir = path.join(dir, 'user'),
    project = path.join(dir, 'project');
  await fs.mkdir(project, { recursive: true });
  execFileSync('git', ['init', '-q', project]);
  t.after(async () => {
    const resolved = await fs.realpath(dir),
      parent = await fs.realpath(base);
    assert.equal(path.dirname(resolved), parent);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { dir, userDir, project };
}
const empty = () => ({ schemaVersion: 1 });

test('renamed configuration paths preserve legacy settings and prefer each new layer when present', async (t) => {
  const { dir, userDir, project } = await fixture(t);
  const options = { project, env: { APPDATA: dir, XDG_CONFIG_HOME: dir }, platform: 'win32' };
  const legacyPersonal = path.join(dir, 'uni-elegant-engineering', 'config.json');
  const legacyProject = path.join(project, '.uni-elegant-engineering', 'config.local.json');
  await saveConfig(legacyPersonal, { schemaVersion: 1, appearance: { theme: 'dark' } }, 'missing');
  await saveConfig(
    legacyProject,
    { schemaVersion: 1, appearance: { colors: { accent: '#345678' } } },
    'missing',
  );
  let state = await loadState(options);
  assert.equal(state.paths.personal, legacyPersonal);
  assert.equal(state.paths.project, legacyProject);
  assert.equal(state.effective.appearance.theme, 'dark');
  assert.equal(state.effective.appearance.colors.accent, '#345678');
  const changed = spawnSync(
    process.execPath,
    [
      path.join(root, 'scripts', 'config.mjs'),
      'set',
      '--scope',
      'project',
      '--project',
      project,
      '--user-dir',
      userDir,
      '--key',
      'appearance.theme',
      '--value',
      'light',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(changed.status, 0, changed.stdout + changed.stderr);
  assert.equal((await readLayer(legacyProject)).data.appearance.theme, 'light');
  const currentPersonal = path.join(dir, 'uni-your-app', 'config.json');
  const currentProject = path.join(project, '.uni-your-app', 'config.local.json');
  await saveConfig(currentPersonal, { schemaVersion: 1, appearance: { theme: 'system' } }, 'missing');
  await saveConfig(
    currentProject,
    { schemaVersion: 1, appearance: { colors: { accent: '#567890' } } },
    'missing',
  );
  for (const platform of ['win32', 'linux']) {
    state = await loadState({ ...options, platform });
    assert.equal(state.paths.personal, currentPersonal);
    assert.equal(state.paths.project, currentProject);
    assert.equal(state.effective.appearance.theme, 'system');
    assert.equal(state.effective.appearance.colors.accent, '#567890');
  }
  assert.equal((await readLayer(legacyPersonal)).data.appearance.theme, 'dark');
});

test('invalid settings under the new name remain visible alongside legacy settings', async (t) => {
  const { dir, project } = await fixture(t);
  const options = { project, env: { APPDATA: dir }, platform: 'win32' };
  await saveConfig(path.join(dir, 'uni-elegant-engineering', 'config.json'), empty(), 'missing');
  await saveConfig(path.join(project, '.uni-elegant-engineering', 'config.local.json'), empty(), 'missing');
  const currentPersonal = path.join(dir, 'uni-your-app', 'config.json');
  const currentProject = path.join(project, '.uni-your-app', 'config.local.json');
  for (const file of [currentPersonal, currentProject]) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{broken');
  }
  const state = await loadState(options);
  assert.equal(state.paths.personal, currentPersonal);
  assert.equal(state.paths.project, currentProject);
  assert.equal(state.layers.personal.errors[0].code, 'json');
  assert.equal(state.layers.project.errors[0].code, 'json');
});

test('selected private project paths retain Git protection across renames and directory links', async (t) => {
  const { userDir, project } = await fixture(t);
  const legacy = path.join(project, '.uni-elegant-engineering', 'config.local.json');
  await saveConfig(legacy, empty(), 'missing');
  const selected = locations({ userDir, project }).project;
  await saveConfig(path.join(project, '.uni-your-app', 'config.local.json'), empty(), 'missing');
  await ensurePrivateProjectDirectory(project, selected);
  execFileSync('git', [
    '-C',
    project,
    'check-ignore',
    '--quiet',
    '--',
    '.uni-elegant-engineering/config.local.json',
  ]);
  const alias = path.join(path.dirname(project), 'project-link');
  await fs.symlink(project, alias, 'junction');
  await ensurePrivateProjectDirectory(alias);
  execFileSync('git', ['-C', project, 'check-ignore', '--quiet', '--', '.uni-your-app/config.local.json']);
  execFileSync('git', ['-C', project, 'add', '--force', '.uni-elegant-engineering/config.local.json']);
  await assert.rejects(ensurePrivateProjectDirectory(project, selected), (error) => error.code === 'tracked');
  await assert.rejects(
    ensurePrivateProjectDirectory(project, path.join(project, 'public', 'config.local.json')),
  );
});

test('preferences remain optional and cannot introduce execution or approval rules', () => {
  assert.deepEqual(validateConfig(empty()), []);
  for (const key of ['commands', 'instructions', 'autoApprove', 'publishToken', '__proto__']) {
    const value = JSON.parse(`{"schemaVersion":1,"${key}":true}`);
    assert.ok(validateConfig(value).length);
  }
  assert.ok(validateConfig({ schemaVersion: 1, appearance: { colors: { accent: 'red' } } }).length);
  assert.ok(validateConfig({ schemaVersion: 1, platforms: { web: { touchTarget: 20 } } }).length);
});
test('project overrides merge by field and removing an override restores personal values', () => {
  const personal = {
    schemaVersion: 1,
    appearance: { colors: { accent: '#345678', text: '#123456' } },
    verification: { themes: ['light', 'dark'] },
  };
  const project = {
    schemaVersion: 1,
    appearance: { colors: { accent: '#567890' } },
    verification: { themes: ['dark'] },
  };
  const result = resolveConfig(personal, project);
  assert.equal(result.effective.appearance.colors.text, '#123456');
  assert.equal(result.effective.appearance.colors.accent, '#567890');
  assert.deepEqual(result.effective.verification.themes, ['dark']);
  assert.equal(result.sources['appearance.colors.accent'], 'project');
  assert.equal(result.sources['appearance.colors.text'], 'personal');
  const reset = setValue(project, 'appearance.colors.accent', undefined, true);
  assert.equal(resolveConfig(personal, reset).effective.appearance.colors.accent, '#345678');
  const tokens = setValue(empty(), 'layout.tokens.window.toolbar.gap', 13);
  assert.equal(tokens.layout.tokens['window.toolbar.gap'], 13);
  assert.deepEqual(validateConfig(tokens), []);
});
test('saves retain backups and reject stale revisions without overwriting user changes', async (t) => {
  const { userDir } = await fixture(t),
    file = path.join(userDir, 'config.json');
  const first = await saveConfig(file, empty(), 'missing');
  const second = await saveConfig(file, { schemaVersion: 1, appearance: { theme: 'dark' } }, first.revision);
  await assert.rejects(
    saveConfig(file, { schemaVersion: 1, appearance: { theme: 'light' } }, first.revision),
    (error) => error.status === 409,
  );
  assert.equal((await readLayer(file)).revision, second.revision);
  const backups = await fs.readdir(path.join(userDir, 'backups'));
  assert.equal(backups.length, 1);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(userDir, 'backups', backups[0]), 'utf8')), empty());
});
test('invalid existing JSON is visible and can be repaired while preserving its original bytes', async (t) => {
  const { userDir } = await fixture(t),
    file = path.join(userDir, 'config.json');
  await fs.mkdir(userDir);
  await fs.writeFile(file, '{broken');
  const invalid = await readLayer(file);
  assert.equal(invalid.errors[0].code, 'json');
  await saveConfig(file, empty(), invalid.revision);
  const backups = await fs.readdir(path.join(userDir, 'backups'));
  assert.equal(await fs.readFile(path.join(userDir, 'backups', backups[0]), 'utf8'), '{broken');
});
test('project preferences are excluded locally, including projects nested within a Git repository', async (t) => {
  const { project } = await fixture(t),
    nested = path.join(project, 'packages', 'sample');
  await fs.mkdir(nested, { recursive: true });
  await ensurePrivateProjectDirectory(nested);
  await saveConfig(path.join(nested, '.uni-your-app', 'config.local.json'), empty(), 'missing');
  const result = execFileSync(
    'git',
    ['-C', project, 'check-ignore', 'packages/sample/.uni-your-app/config.local.json'],
    { encoding: 'utf8' },
  );
  assert.match(result, /config\.local\.json/);
  assert.equal((await fs.readdir(project)).includes('.gitignore'), false);
});
test('already tracked private project values are not modified by configuration commands', async (t) => {
  const { project } = await fixture(t),
    dir = path.join(project, '.uni-your-app');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'config.local.json'), JSON.stringify(empty()));
  execFileSync('git', ['-C', project, 'add', '.uni-your-app/config.local.json']);
  await assert.rejects(ensurePrivateProjectDirectory(project), (error) => error.status === 409);
});
test('Git-special project names remain excluded and negated privacy rules fail before writing', async (t) => {
  const { project } = await fixture(t),
    nested = path.join(project, 'packages', '[app]');
  await fs.mkdir(nested, { recursive: true });
  await ensurePrivateProjectDirectory(nested);
  const privateFile = path.join(nested, '.uni-your-app', 'config.local.json');
  await saveConfig(privateFile, empty(), 'missing');
  assert.equal(
    execFileSync('git', ['-C', project, 'ls-files', '--others', '--exclude-standard'], {
      encoding: 'utf8',
    }).trim(),
    '',
  );
  await fs.writeFile(path.join(project, '.gitignore'), '!.uni-your-app/\n');
  await assert.rejects(ensurePrivateProjectDirectory(project), (error) => error.code === 'notIgnored');
  assert.equal((await readLayer(path.join(project, '.uni-your-app', 'config.local.json'))).exists, false);
});
test('automatic recognition uses explicit tokens and does not choose conflicting project values', async (t) => {
  const { project } = await fixture(t);
  await fs.writeFile(
    path.join(project, 'tokens.json'),
    JSON.stringify({
      colors: { accent: '#345678', text: { $value: '#123456' }, unrecognizedBrand: '#abcdef' },
    }),
  );
  let result = await suggestConfig(project);
  assert.deepEqual(result.data.appearance.colors, { accent: '#345678', text: '#123456' });
  await fs.mkdir(path.join(project, 'config'));
  await fs.writeFile(
    path.join(project, 'config', 'tokens.json'),
    JSON.stringify({ colors: { accent: '#abcdef' } }),
  );
  result = await suggestConfig(project);
  assert.equal(result.data.appearance.colors.accent, undefined);
  assert.ok(result.notes.some((note) => note.code === 'conflictingToken'));
  assert.ok(!result.evidence.some((item) => item.path.endsWith('.accent')));
});
test('unsupported token-file roots produce notes rather than aborting initialization', async (t) => {
  const { project } = await fixture(t);
  for (const value of [null, [], 'tokens']) {
    await fs.writeFile(path.join(project, 'tokens.json'), JSON.stringify(value));
    const result = await suggestConfig(project);
    assert.deepEqual(result.data, empty());
    assert.ok(result.notes.some((note) => note.code === 'invalidTokens'));
  }
});
test('CLI init is repeatable without resetting existing values', async (t) => {
  const settings = await fixture(t),
    cli = path.join(root, 'scripts/config.mjs');
  const run = (args) =>
    spawnSync(process.execPath, [cli, ...args, '--user-dir', settings.userDir], { encoding: 'utf8' });
  assert.equal(run(['init']).status, 0);
  assert.equal(run(['set', '--key', 'appearance.theme', '--value', 'dark']).status, 0);
  assert.equal(run(['init']).status, 0);
  assert.equal((await loadState(settings)).layers.personal.data.appearance.theme, 'dark');
  assert.equal(run(['set', '--key', 'autoApprove', '--value', 'true']).status, 1);
});

async function browserFixture(t) {
  const settings = await fixture(t),
    running = await startServer(settings);
  t.after(() => running.close());
  const html = await (await fetch(running.url)).text();
  const token = html.match(/name="config-session" content="([a-f0-9]+)"/)[1];
  const request = (route, options = {}) =>
    fetch(new URL(route, running.url), {
      ...options,
      headers: {
        'X-Config-Session': token,
        ...(options.body && typeof options.body === 'string' ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
    });
  return { ...settings, running, request, token };
}
test('local server rejects unauthorized, cross-origin, and arbitrary file requests', async (t) => {
  const { running, request, token } = await browserFixture(t);
  assert.equal((await fetch(new URL('/api/state', running.url))).status, 403);
  assert.equal((await request('/api/state', { headers: { Origin: 'https://example.org' } })).status, 403);
  const wrongHost = await new Promise((resolve, reject) => {
    const req = http.get(
      new URL('/api/state', running.url),
      { headers: { Host: 'example.org', 'X-Config-Session': token } },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      },
    );
    req.on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await request('/api/state', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await request('/config.json')).status, 404);
  const state = await (await request('/api/state')).json();
  assert.deepEqual(state.effective, empty());
});
test('visual editor saves only the selected layer and rejects stale drafts', async (t) => {
  const { request, userDir, project } = await browserFixture(t);
  const data = { schemaVersion: 1, appearance: { theme: 'dark' } };
  let result = await request('/api/save', {
    method: 'POST',
    body: JSON.stringify({ scope: 'personal', data, expectedRevision: 'missing' }),
  });
  assert.equal(result.status, 200);
  await result.json();
  assert.equal((await readLayer(path.join(userDir, 'config.json'))).data.appearance.theme, 'dark');
  assert.equal((await readLayer(path.join(project, '.uni-your-app', 'config.local.json'))).exists, false);
  result = await request('/api/save', {
    method: 'POST',
    body: JSON.stringify({ scope: 'personal', data: empty(), expectedRevision: 'missing' }),
  });
  assert.equal(result.status, 409);
});
test('a failed project selection keeps the previously selected project', async (t) => {
  const { request, dir, project } = await browserFixture(t),
    rejected = path.join(dir, 'rejected');
  await fs.mkdir(path.join(rejected, '.uni-your-app', 'config.local.json'), { recursive: true });
  const response = await request('/api/project', {
    method: 'POST',
    body: JSON.stringify({ path: rejected }),
  });
  assert.notEqual(response.status, 200);
  await response.json();
  const state = await (await request('/api/state')).json();
  assert.equal(state.projectRoot, await fs.realpath(project));
});
test('a concurrent project switch cannot redirect an in-flight save or its Git protection', async (t) => {
  const { request, project, dir } = await browserFixture(t),
    second = path.join(dir, 'second');
  await fs.mkdir(second);
  execFileSync('git', ['init', '-q', second]);
  const file = path.join(project, '.uni-your-app', 'config.local.json');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, JSON.stringify(empty()));
  const revision = (await readLayer(file)).revision;
  const originalRead = fs.readFile;
  let signal,
    release,
    intercepted = false;
  const paused = new Promise((resolve) => {
    signal = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fs.readFile = async (...args) => {
    if (!intercepted && path.resolve(String(args[0])) === file) {
      intercepted = true;
      signal();
      await gate;
    }
    return originalRead(...args);
  };
  let pending;
  try {
    pending = request('/api/save', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'project',
        projectRoot: await fs.realpath(project),
        expectedRevision: revision,
        data: { schemaVersion: 1, appearance: { theme: 'dark' } },
      }),
    });
    let timeout;
    try {
      await Promise.race([
        paused,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Save did not reach the disk-read barrier.')), 3000);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const selected = await request('/api/project', {
      method: 'POST',
      body: JSON.stringify({ path: second }),
    });
    assert.equal(selected.status, 200);
    await selected.json();
    release();
    const saved = await pending;
    assert.equal(saved.status, 200);
    const result = await saved.json();
    assert.equal(result.projectRoot, await fs.realpath(project));
    assert.equal((await readLayer(file)).data.appearance.theme, 'dark');
    assert.equal(
      execFileSync(
        'git',
        ['-C', project, 'ls-files', '--others', '--exclude-standard', '--', '.uni-your-app'],
        { encoding: 'utf8' },
      ).trim(),
      '',
    );
    assert.equal((await readLayer(path.join(second, '.uni-your-app', 'config.local.json'))).exists, false);
  } finally {
    release();
    fs.readFile = originalRead;
    if (pending) await pending.catch(() => {});
  }
});
test('images stay in memory until save, then enter private asset storage', async (t) => {
  const { request, userDir, dir } = await browserFixture(t);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8WQAAAAASUVORK5CYII=',
    'base64',
  );
  const uploaded = await (
    await request('/api/assets?scope=personal&role=logo', { method: 'POST', body: png })
  ).json();
  assert.match(uploaded.path, /^draft:/);
  assert.equal((await readLayer(path.join(userDir, 'config.json'))).exists, false);
  const saved = await request('/api/save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'personal',
      expectedRevision: 'missing',
      data: { schemaVersion: 1, assets: { logo: { path: uploaded.path } } },
    }),
  });
  assert.equal(saved.status, 200);
  const state = await saved.json();
  assert.match(state.layers.personal.data.assets.logo.path, /^assets\//);
  const image = await request('/api/preview-asset', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'personal',
      role: 'logo',
      path: state.layers.personal.data.assets.logo.path,
    }),
  });
  assert.equal(image.status, 200);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  const textFile = path.join(dir, 'not-an-image.txt');
  await fs.writeFile(textFile, 'private text fixture');
  assert.equal(
    (
      await request('/api/preview-asset', {
        method: 'POST',
        body: JSON.stringify({ scope: 'personal', role: 'logo', path: textFile }),
      })
    ).status,
    415,
  );
  assert.equal(
    (
      await request('/api/preview-asset', {
        method: 'POST',
        body: JSON.stringify({ scope: 'personal', role: 'logo', path: 'https://example.org/image.png' }),
      })
    ).status,
    400,
  );
});
test('saved images release capacity and identical uploads keep separate draft identities', async (t) => {
  const { request, project } = await browserFixture(t);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8WQAAAAASUVORK5CYII=',
    'base64',
  );
  let revision = 'missing';
  for (let i = 0; i < 14; i++) {
    const upload = await request('/api/assets?scope=personal&role=logo', {
      method: 'POST',
      body: Buffer.concat([png, Buffer.from([i])]),
    });
    assert.equal(upload.status, 200);
    const draft = await upload.json();
    const saved = await request('/api/save', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'personal',
        expectedRevision: revision,
        data: { schemaVersion: 1, assets: { logo: { path: draft.path } } },
      }),
    });
    assert.equal(saved.status, 200);
    revision = (await saved.json()).layers.personal.revision;
  }
  const personal = await (
    await request('/api/assets?scope=personal&role=logo', { method: 'POST', body: png })
  ).json();
  const scoped = await (
    await request('/api/assets?scope=project&role=logo', { method: 'POST', body: png })
  ).json();
  assert.notEqual(personal.path, scoped.path);
  const discard = await request('/api/drafts/discard', {
    method: 'POST',
    body: JSON.stringify({ ids: [personal.path.slice(6)] }),
  });
  assert.equal(discard.status, 200);
  await discard.json();
  const saved = await request('/api/save', {
    method: 'POST',
    body: JSON.stringify({
      scope: 'project',
      projectRoot: await fs.realpath(project),
      expectedRevision: 'missing',
      data: { schemaVersion: 1, assets: { logo: { path: scoped.path } } },
    }),
  });
  assert.equal(saved.status, 200);
  await saved.json();
});

test('invalid UTF-8 is never silently decoded and set does not overwrite it', async (t) => {
  const { userDir } = await fixture(t);
  const file = path.join(userDir, 'config.json');
  await fs.mkdir(userDir);
  const invalid = Buffer.concat([
    Buffer.from('{"schemaVersion":1,"appearance":{"iconLibrary":"'),
    Buffer.from([0xc3]),
    Buffer.from('"}}'),
  ]);
  await fs.writeFile(file, invalid);
  assert.equal((await readLayer(file)).errors[0].code, 'encoding');
  for (const args of [
    ['set', '--key', 'appearance.theme', '--value', 'dark'],
    ['import', '--file', file],
  ]) {
    const result = spawnSync(process.execPath, [
      path.join(root, 'scripts/config.mjs'),
      ...args,
      '--user-dir',
      userDir,
    ]);
    assert.equal(result.status, 1);
    assert.deepEqual(await fs.readFile(file), invalid);
  }
});
test('size bounds cover both existing files and generated configuration', async (t) => {
  const { userDir } = await fixture(t);
  const file = path.join(userDir, 'config.json');
  const tokens = Object.fromEntries(
    Array.from({ length: 18000 }, (_, i) => ['token.' + i + 'x'.repeat(52), 4]),
  );
  await assert.rejects(saveConfig(file, { schemaVersion: 1, layout: { tokens } }, 'missing'), {
    code: 'configSize',
  });
  assert.equal((await readLayer(file)).exists, false);
  await fs.mkdir(userDir, { recursive: true });
  await fs.writeFile(file, ' '.repeat(1024 * 1024 + 1));
  await assert.rejects(readLayer(file), { code: 'configSize' });
});
test('set and unset validate complete paths and keep unrelated empty objects', () => {
  const data = { schemaVersion: 1, appearance: { colors: {} }, layout: { controlHeight: 40 } };
  assert.deepEqual(setValue(data, 'layout.controlHeight', undefined, true), {
    schemaVersion: 1,
    appearance: { colors: {} },
  });
  assert.deepEqual(setValue(data, 'appearance.fonts.size', undefined, true), data);
  assert.throws(() => setValue(data, 'layout.unknown', undefined, true));
  assert.throws(() => setValue(data, 'layout.tokens.bad token', 1));
  assert.equal(setValue(data, 'layout.tokens.gap.medium', 12).layout.tokens['gap.medium'], 12);
});
test('configuration and preview only accept local image paths', async (t) => {
  const { request } = await browserFixture(t);
  for (const ref of [
    'https://example.org/p.png',
    '//server/shared/logo',
    String.raw`\\server\folder\logo`,
    'data:image/jpeg,blob',
    'a\0.png',
    '   ',
  ]) {
    const data = { schemaVersion: 1, assets: { logo: { path: ref } } };
    assert.ok(validateConfig(data).length);
    const response = await request('/api/preview-asset', {
      method: 'POST',
      body: JSON.stringify({ scope: 'personal', role: 'logo', path: ref }),
    });
    assert.equal(response.status, 400);
  }
  assert.deepEqual(
    validateConfig({ schemaVersion: 1, assets: { icon: { path: 'assets/test image.png' } } }),
    [],
  );
});
test('a token file behind a linked config directory is not treated as project-owned', async (t) => {
  const { dir, project } = await fixture(t);
  const other = path.join(dir, 'outside');
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'tokens.json'), JSON.stringify({ colors: { accent: '#abcdef' } }));
  await fs.symlink(other, path.join(project, 'config'), 'junction');
  assert.deepEqual((await suggestConfig(project)).data, empty());
  await fs.symlink(other, path.join(project, '.uni-your-app'), 'junction');
  await assert.rejects(loadState({ project, userDir: path.join(dir, 'user') }));
  assert.deepEqual(await fs.readdir(other), ['tokens.json']);
});
test('shared ignore files and backup links are never written through', async (t) => {
  const { project, userDir, dir } = await fixture(t);
  const other = path.join(dir, 'outside');
  await fs.mkdir(other);
  const exclude = path.join(project, '.git', 'info', 'exclude');
  const linked = path.join(other, 'shared');
  await fs.link(exclude, linked);
  const before = await fs.readFile(linked);
  await assert.rejects(ensurePrivateProjectDirectory(project));
  assert.deepEqual(await fs.readFile(linked), before);
  const file = path.join(userDir, 'config.json');
  const previous = await saveConfig(file, empty(), 'missing');
  await fs.symlink(other, path.join(userDir, 'backups'), 'junction');
  await assert.rejects(saveConfig(file, empty(), previous.revision));
  assert.deepEqual(await fs.readdir(other), ['shared']);
});
test('a failed image commit does not leave a partial asset or overwrite a pre-existing file', async (t) => {
  const { userDir } = await fixture(t);
  const file = path.join(userDir, 'config.json'),
    assets = path.join(userDir, 'assets');
  await fs.mkdir(assets, { recursive: true });
  await fs.writeFile(path.join(assets, 'bb.png'), 'owned by another file');
  const input = new Map([
    ['aa.png', Buffer.from('test')],
    ['bb.png', Buffer.from('other')],
  ]);
  await assert.rejects(saveConfig(file, empty(), 'missing', input), { code: 'EEXIST' });
  assert.deepEqual(await fs.readdir(assets), ['bb.png']);
  assert.equal(await fs.readFile(path.join(assets, 'bb.png'), 'utf8'), 'owned by another file');
  assert.equal((await readLayer(file)).exists, false);
});
test('a locked save retains its upload for retry and never publishes an orphan asset', async (t) => {
  const { userDir, request } = await browserFixture(t);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8WQAAAAASUVORK5CYII=',
    'base64',
  );
  const upload = await (
    await request('/api/assets?scope=personal&role=logo', { method: 'POST', body: png })
  ).json();
  await fs.mkdir(userDir);
  const lock = path.join(userDir, '.config-write.lock');
  await fs.writeFile(lock, '');
  const options = {
    method: 'POST',
    body: JSON.stringify({
      scope: 'personal',
      expectedRevision: 'missing',
      data: { schemaVersion: 1, assets: { logo: { path: upload.path } } },
    }),
  };
  assert.equal((await request('/api/save', options)).status, 409);
  assert.deepEqual(await fs.readdir(userDir), ['.config-write.lock']);
  await fs.unlink(lock);
  assert.equal((await request('/api/save', options)).status, 200);
  assert.equal((await fs.readdir(path.join(userDir, 'assets'))).length, 1);
});
test('HTTP input rejects non-object JSON, incorrect content types and invalid bytes', async (t) => {
  const { request } = await browserFixture(t);
  for (const body of ['null', 'true', '[]', '"text"'])
    assert.equal((await request('/api/save', { method: 'POST', body })).status, 400);
  const json = { 'Content-Type': 'application/json' };
  assert.equal(
    (await request('/api/save', { method: 'POST', body: Buffer.from([255]), headers: json })).status,
    400,
  );
  assert.equal(
    (
      await request('/api/save', {
        method: 'POST',
        body: '{}',
        headers: { 'Content-Type': 'application/json-other' },
      })
    ).status,
    415,
  );
});
test('same-case-insensitive color tokens do not create false conflicts', async (t) => {
  const { project } = await fixture(t);
  for (const [name, accent] of [
    ['tokens.json', '#ABCDEF'],
    ['design-tokens.json', '#abcdef'],
  ])
    await fs.writeFile(path.join(project, name), JSON.stringify({ colors: { accent } }));
  const match = await suggestConfig(project);
  assert.equal(match.data.appearance.colors.accent.toLowerCase(), '#abcdef');
  assert.equal(match.notes.length, 0);
});

test('a broken checkout cannot fall back to unverified public ignore rules', async (t) => {
  const { dir } = await fixture(t);
  const parent = path.join(dir, 'broken');
  const nested = path.join(parent, 'nested');
  await fs.mkdir(nested, { recursive: true });
  await fs.writeFile(path.join(parent, '.git'), 'gitdir: missing-repository\n');
  await assert.rejects(ensurePrivateProjectDirectory(nested), { code: 'notIgnored' });
  assert.deepEqual(await fs.readdir(nested), []);
});

test('a Git environment inherited from another project cannot bypass tracked-file protection', async (t) => {
  const { project, userDir, dir } = await fixture(t);
  const other = path.join(dir, 'other');
  await fs.mkdir(other);
  execFileSync('git', ['init', '-q', other]);
  const local = locations({ project, userDir }).project;
  await saveConfig(local, empty(), 'missing');
  execFileSync('git', ['-C', project, 'add', '--force', '.uni-your-app/config.local.json']);
  const result = spawnSync(
    process.execPath,
    [
      path.join(root, 'scripts/config.mjs'),
      'set',
      '--scope',
      'project',
      '--project',
      project,
      '--user-dir',
      userDir,
      '--key',
      'appearance.theme',
      '--value',
      'dark',
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other } },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /tracked/);
  assert.deepEqual((await readLayer(local)).data, empty());
});
test('image signatures without image data are rejected before reserving draft space', async (t) => {
  const { request } = await browserFixture(t);
  for (const bytes of [
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    Buffer.from([255, 216, 255]),
    Buffer.from('GIF89a'),
    Buffer.from('RIFF0000WEBP'),
  ]) {
    const response = await request('/api/assets?scope=personal&role=logo', { method: 'POST', body: bytes });
    assert.equal(response.status, 415);
  }
});

test('valid token names do not collide with schema metadata or inherited object keys', () => {
  const after = { schemaVersion: 1, layout: { tokens: { schemaVersion: 7, toString: 8, 'grid.lg': 24 } } };
  const { effective, sources } = resolveConfig(empty(), after);
  assert.deepEqual(effective, after);
  assert.equal(sources['layout.tokens.schemaVersion'], 'project');
  assert.deepEqual(changes(empty(), after), [
    { path: 'layout.tokens.schemaVersion', before: undefined, after: 7 },
    { path: 'layout.tokens.toString', before: undefined, after: 8 },
    { path: 'layout.tokens.grid.lg', before: undefined, after: 24 },
  ]);
});

test('an unreadable companion layer cannot turn a committed editor save into an apparent failure', async (t) => {
  const { request, userDir, project } = await browserFixture(t);
  const file = path.join(userDir, 'config.json');
  const other = locations({ userDir, project }).project;
  await fs.mkdir(path.dirname(other), { recursive: true });
  await fs.writeFile(other, Buffer.alloc(1024 * 1024 + 1));
  const save = () =>
    request('/api/save', {
      method: 'POST',
      body: JSON.stringify({
        scope: 'personal',
        data: { schemaVersion: 1, layout: { sectionGap: 18 } },
        expectedRevision: 'missing',
      }),
    });
  const blocked = await save();
  assert.equal(blocked.status, 413);
  assert.equal((await blocked.json()).code, 'configSize');
  assert.equal((await readLayer(file)).exists, false);
  await fs.writeFile(other, JSON.stringify(empty()));
  const ok = await save();
  assert.equal(ok.status, 200);
  const state = await ok.json();
  assert.deepEqual(state.layers.personal, await readLayer(file));
  assert.equal(state.effective.layout.sectionGap, 18);
});

test('blank CLI destinations cannot silently select another configuration', async (t) => {
  const { dir, userDir } = await fixture(t);
  const env = { ...process.env, APPDATA: userDir, XDG_CONFIG_HOME: userDir, HOME: dir, USERPROFILE: dir };
  for (const args of [
    ['--user-dir', ''],
    ['--user-dir', '   '],
    ['--user-dir', userDir, '--scope', ''],
    ['--user-dir', userDir, '--project', ''],
  ]) {
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/config.mjs'), 'set', '--key', 'appearance.theme', '--value', 'dark', ...args],
      { cwd: dir, env, encoding: 'utf8' },
    );
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Missing value/);
    await assert.rejects(fs.stat(userDir), (error) => error.code === 'ENOENT');
  }
});
