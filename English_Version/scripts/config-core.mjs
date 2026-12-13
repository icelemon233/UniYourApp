import fs from 'node:fs/promises';
import { lstatSync, constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createConfigTools, ConfigError, clone } from './config-values.mjs';
const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const runtimeRoot = path.dirname(fileURLToPath(import.meta.url));
export const schemaPath = path.join(runtimeRoot, '..', 'config.schema.json');
export const schema = JSON.parse(await fs.readFile(schemaPath, 'utf8'));
export { ConfigError, clone };
export const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const { validateConfig, assertConfig, resolveConfig, changes, setValue } = createConfigTools(schema);

function configurationDirectory(base, name, legacyName, filename) {
  const current = path.join(base, name);
  const legacy = path.join(base, legacyName);
  for (const directory of [current, legacy]) {
    try {
      lstatSync(path.join(directory, filename));
      return directory;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return current;
}
export function personalDirectory({ userDir, env = process.env, platform = process.platform } = {}) {
  if (userDir) return path.resolve(userDir);
  const base =
    platform === 'win32'
      ? env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
      : env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return configurationDirectory(base, 'uni-your-app', 'uni-elegant-engineering', 'config.json');
}
export function locations({ userDir, project, env, platform } = {}) {
  const projectDirectory = project
    ? configurationDirectory(
        path.resolve(project),
        '.uni-your-app',
        '.uni-elegant-engineering',
        'config.local.json',
      )
    : null;
  return {
    personal: path.join(personalDirectory({ userDir, env, platform }), 'config.json'),
    project: projectDirectory ? path.join(projectDirectory, 'config.local.json') : null,
  };
}
export const maxConfigBytes = 1024 * 1024;
export function decodeConfig(bytes) {
  if (bytes.length > maxConfigBytes)
    throw new ConfigError('Configuration exceeds 1 MiB.', 413, [], 'configSize');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ConfigError('Use UTF-8 encoded JSON.', 400, [], 'encoding');
  }
}
async function assertDirectory(dir) {
  try {
    const stat = await fs.lstat(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new ConfigError('Configuration directory must be a local directory without links.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
async function regularFile(file) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new ConfigError('Configuration must be a regular file.');
    return stat;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
export async function readLayer(file) {
  if (!file)
    return { file: null, revision: 'missing', data: { schemaVersion: 1 }, exists: false, errors: [] };
  await assertDirectory(path.dirname(file));
  const stat = await regularFile(file);
  if (!stat) return { file, revision: 'missing', data: { schemaVersion: 1 }, exists: false, errors: [] };
  if (stat.size > maxConfigBytes)
    throw new ConfigError(
      'Configuration exceeds 1 MiB. The original file was left untouched.',
      413,
      [],
      'configSize',
    );
  const bytes = await fs.readFile(file);
  const revision = digest(bytes);
  let raw;
  try {
    raw = decodeConfig(bytes);
  } catch (error) {
    if (error.code !== 'encoding') throw error;
    return {
      file,
      revision,
      data: { schemaVersion: 1 },
      raw: '',
      exists: true,
      errors: [{ path: '', code: 'encoding' }],
    };
  }
  try {
    const data = JSON.parse(raw);
    const errors = validateConfig(data);
    return { file, revision, data: errors.length ? { schemaVersion: 1 } : data, raw, exists: true, errors };
  } catch {
    return {
      file,
      revision,
      data: { schemaVersion: 1 },
      raw,
      exists: true,
      errors: [{ path: '', code: 'json' }],
    };
  }
}
export async function loadState(options = {}) {
  const paths = locations(options);
  const [personal, project] = await Promise.all([readLayer(paths.personal), readLayer(paths.project)]);
  return {
    paths,
    projectRoot: options.project ? path.resolve(options.project) : null,
    layers: { personal, project },
    ...resolveConfig(personal.data, project.data),
  };
}
export async function ensurePrivateProjectDirectory(project, file = locations({ project }).project) {
  const root = await fs.realpath(project);
  const name = path.basename(path.dirname(file));
  const dir = path.join(root, name);
  if (
    !['.uni-your-app', '.uni-elegant-engineering'].includes(name) ||
    path.resolve(file) !== path.join(path.resolve(project), name, 'config.local.json')
  ) {
    throw new ConfigError('Project configuration must use its private configuration directory.');
  }
  try {
    if ((await fs.lstat(dir)).isSymbolicLink())
      throw new ConfigError('Project configuration directory cannot be a link.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let exclude,
    exclusion = `/${name}/`;
  const gitEnv = { ...process.env };
  // Shells launched from a hook can carry another repository's index and work tree.
  for (const key of Object.keys(gitEnv))
    if (/^GIT_(DIR|COMMON_DIR|INDEX_FILE|WORK_TREE|PREFIX|CEILING_DIRECTORIES)$/i.test(key))
      delete gitEnv[key];
  const gitOptions = {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    env: gitEnv,
    windowsHide: true,
  };
  let gitRoot;
  try {
    gitRoot = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], gitOptions).trim();
  } catch {
    // A missing Git binary and a broken checkout cannot establish whether a path is tracked.
    for (let current = root; ; current = path.dirname(current)) {
      try {
        await fs.lstat(path.join(current, '.git'));
        throw new ConfigError('Git could not verify the private project directory.', 409, [], 'notIgnored');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (current === path.dirname(current)) break;
    }
  }
  if (gitRoot) {
    exclude = execFileSync(
      'git',
      ['-C', root, 'rev-parse', '--path-format=absolute', '--git-path', 'info/exclude'],
      gitOptions,
    ).trim();
    const prefix = path.relative(gitRoot, root).split(path.sep).join('/');
    if (prefix === '..' || prefix.startsWith('../') || path.isAbsolute(prefix))
      throw new ConfigError('The repository does not own this project path.', 409, [], 'notIgnored');
    const escaped = prefix.replace(/([\\*?\[\]#! ])/g, '\\$1');
    exclusion = `/${escaped ? escaped + '/' : ''}${name}/`;
    const tracked = execFileSync('git', ['-C', root, 'ls-files', '--', name], gitOptions).trim();
    if (tracked)
      throw new ConfigError(
        'Private configuration is already tracked by Git. Move it out of tracked content before saving.',
        409,
        [],
        'tracked',
      );
  } else exclude = path.join(root, '.gitignore');
  await assertDirectory(path.dirname(exclude));
  const ignoreFile = await regularFile(exclude);
  if (ignoreFile?.nlink > 1) throw new ConfigError('Refusing to modify a shared ignore file.');
  let existing = '';
  try {
    existing = await fs.readFile(exclude, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!existing.split(/\r?\n/).some((line) => line.trim() === exclusion)) {
    await fs.mkdir(path.dirname(exclude), { recursive: true });
    await fs.appendFile(exclude, `${existing && !existing.endsWith('\n') ? '\n' : ''}${exclusion}\n`, {
      mode: 0o600,
    });
  }
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if (gitRoot) {
    const relative = path.relative(gitRoot, dir).split(path.sep).join('/');
    for (const target of [relative + '/', relative + '/config.local.json']) {
      try {
        execFileSync(
          'git',
          ['-C', gitRoot, 'check-ignore', '--no-index', '--quiet', '--', target],
          gitOptions,
        );
      } catch {
        throw new ConfigError(
          `Project ignore rules expose private configuration. Add /${name}/ to the project .gitignore before saving.`,
          409,
          [],
          'notIgnored',
        );
      }
    }
  }
  return dir;
}
export async function saveConfig(file, data, expectedRevision, assets = new Map()) {
  assertConfig(data);
  const serialized = JSON.stringify(data, null, 2) + '\n';
  if (Buffer.byteLength(serialized) > maxConfigBytes)
    throw new ConfigError('Configuration exceeds 1 MiB.', 413, [], 'configSize');
  if (!file) throw new ConfigError('Select a project first.');
  if (typeof expectedRevision !== 'string') throw new ConfigError('Expected file revision is required.');
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  if ((await fs.lstat(dir)).isSymbolicLink())
    throw new ConfigError('Configuration directory cannot be a link.');
  const lockFile = path.join(dir, '.config-write.lock');
  let lock;
  try {
    lock = await fs.open(lockFile, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST')
      throw new ConfigError(
        'Another writer holds this configuration. Inspect a stale lock before removing it.',
        409,
        [],
        'locked',
      );
    throw error;
  }
  const temp = path.join(dir, `.config-${crypto.randomUUID()}.tmp`);
  const created = [];
  let committed = false;
  try {
    const previous = await readLayer(file);
    if (previous.revision !== expectedRevision)
      throw new ConfigError('Configuration changed on disk. Reload before saving.', 409, [], 'conflict');
    if (assets.size) {
      const assetDir = path.join(dir, 'assets');
      await fs.mkdir(assetDir, { recursive: true, mode: 0o700 });
      await assertDirectory(assetDir);
      for (const [id, bytes] of assets) {
        if (!/^[a-f0-9-]+\.(png|jpg|gif|webp)$/.test(id) || !Buffer.isBuffer(bytes))
          throw new ConfigError('Invalid draft image.');
        const target = path.join(assetDir, id);
        const handle = await fs.open(target, 'wx', 0o600);
        try {
          created.push([target, await handle.stat()]);
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
    }
    if (previous.exists) {
      const backups = path.join(dir, 'backups');
      await fs.mkdir(backups, { recursive: true, mode: 0o700 });
      if ((await fs.lstat(backups)).isSymbolicLink())
        throw new ConfigError('Backup directory cannot be a link.');
      await fs.copyFile(
        file,
        path.join(
          backups,
          `${new Date().toISOString().replace(/[:.]/g, '-')}-${previous.revision.slice(0, 12)}-${crypto.randomUUID().slice(0, 8)}.json`,
        ),
        constants.COPYFILE_EXCL,
      );
    }
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(serialized, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await readLayer(file)).revision !== previous.revision)
      throw new ConfigError('Configuration changed during save. Reload before saving.', 409, [], 'conflict');
    await fs.rename(temp, file);
    committed = true;
    // A second read could fail or return a different writer's revision after this commit.
    return {
      file,
      revision: digest(serialized),
      data: JSON.parse(serialized),
      raw: serialized,
      exists: true,
      errors: [],
    };
  } finally {
    if (!committed) {
      for (const [target, owned] of created) {
        const actual = await fs.lstat(target).catch(() => null);
        if (actual?.isFile() && owned.dev === actual.dev && owned.ino === actual.ino)
          await fs.unlink(target).catch(() => {});
      }
    }
    await lock.close();
    await fs.unlink(lockFile).catch(() => {});
    await fs.unlink(temp).catch(() => {});
  }
}

export async function suggestConfig(project) {
  const data = { schemaVersion: 1 },
    evidence = [],
    notes = [],
    conflicts = new Set();
  if (!project) return { data, evidence, notes };
  const root = await fs.realpath(project);
  // Only explicit semantic keys in known project-owned token files are considered.
  const candidates = ['design-tokens.json', 'tokens.json', 'config/design-tokens.json', 'config/tokens.json'];
  for (const relative of candidates) {
    const file = path.join(root, relative);
    let source;
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 262144) continue;
      if ((await fs.realpath(file)) !== file) continue;
      source = JSON.parse(decodeConfig(await fs.readFile(file)));
    } catch (error) {
      if (error.code !== 'ENOENT') notes.push({ file: relative, code: 'unreadableTokens' });
      continue;
    }
    if (!plain(source)) {
      notes.push({ file: relative, code: 'invalidTokens' });
      continue;
    }
    const sourceColors = source.colors || source.color;
    if (!plain(sourceColors)) continue;
    for (const role of Object.keys(schema.properties.appearance.properties.colors.properties)) {
      if (conflicts.has(role)) continue;
      const value = typeof sourceColors[role] === 'string' ? sourceColors[role] : sourceColors[role]?.$value;
      if (typeof value !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(value)) continue;
      data.appearance ||= {};
      data.appearance.colors ||= {};
      if (
        data.appearance.colors[role] &&
        data.appearance.colors[role].toLowerCase() !== value.toLowerCase()
      ) {
        notes.push({ file: relative, path: `appearance.colors.${role}`, code: 'conflictingToken' });
        delete data.appearance.colors[role];
        conflicts.add(role);
        continue;
      }
      data.appearance.colors[role] = value;
      evidence.push({ path: `appearance.colors.${role}`, file: relative });
    }
  }
  return {
    data: assertConfig(data),
    evidence: evidence.filter((item) => !conflicts.has(item.path.split('.').at(-1))),
    notes,
  };
}
