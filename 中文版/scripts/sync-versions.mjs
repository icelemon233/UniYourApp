import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const editionNames = ['中文版', 'English_Version'];
export const skillName = 'uni-your-app';
export const runtimeFiles = [
  'config.schema.json',
  'scripts/config.mjs',
  'scripts/config-core.mjs',
  'scripts/config-values.mjs',
  'scripts/config-server.mjs',
  'web/index.html',
  'web/styles.css',
  'web/app.js',
  'web/locales.js',
];
export const maintenanceFiles = [
  '.gitattributes',
  '.gitignore',
  'LICENSE',
  '.github/workflows/validate.yml',
  'scripts/sync-versions.mjs',
  'scripts/validate.mjs',
  'scripts/config.test.mjs',
  'scripts/validate.test.mjs',
];
export const commonFiles = [...runtimeFiles, ...maintenanceFiles, 'assets/readme-hero.png'];

async function isFile(file) {
  try {
    return (await fs.stat(file)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function findRepositoryRoot(start) {
  const location = path.resolve(start);
  for (const candidate of [location, path.dirname(location)]) {
    const entries = ['README.md', ...editionNames.map((name) => path.join(name, 'SKILL.md'))];
    const present = await Promise.all(entries.map((file) => isFile(path.join(candidate, file))));
    if (present.every(Boolean)) return candidate;
  }
  return null;
}

export async function syncVersions(sourceDirectory) {
  const source = path.resolve(sourceDirectory);
  const repository = await findRepositoryRoot(source);
  if (!repository || !editionNames.includes(path.basename(source))) {
    throw new Error('Run synchronization from a checkout containing both language editions.');
  }
  const targetName = editionNames.find((name) => name !== path.basename(source));
  const target = path.join(repository, targetName);
  // Check both trees before replacing any file. Never follow a linked edition or subdirectory.
  for (const base of [source, target]) {
    if ((await fs.lstat(base)).isSymbolicLink()) throw new Error('Edition directory cannot be a link.');
    for (const relative of commonFiles) {
      const parts = relative.split('/');
      let current = base;
      for (const [i, part] of parts.entries()) {
        current = path.join(current, part);
        let stat;
        try {
          stat = await fs.lstat(current);
        } catch (error) {
          if (base === target && error.code === 'ENOENT') break;
          throw error;
        }
        if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))
          throw new Error(`Unexpected path in a language edition: ${relative}`);
      }
    }
  }
  for (const relative of commonFiles) {
    const destination = path.join(target, relative);
    const temporary = destination + '.' + randomUUID() + '.tmp';
    await fs.mkdir(path.dirname(destination), { recursive: true });
    try {
      await fs.copyFile(path.join(source, relative), temporary, fs.constants.COPYFILE_EXCL);
      await fs.rename(temporary, destination);
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }
  return { source: path.basename(source), target: targetName, files: commonFiles.length };
}

if (process.argv[1] && (await fs.realpath(process.argv[1])) === fileURLToPath(import.meta.url)) {
  const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  console.log(await syncVersions(source));
}
