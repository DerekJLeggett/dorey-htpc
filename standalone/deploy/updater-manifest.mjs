import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function versionOf(name) {
  return /(\d+\.\d+\.\d+)/.exec(name)?.[1] ?? null;
}

/**
 * Numeric order, not filename order. `TheDorey_0.2.883` sorts above
 * `TheDorey_0.2.1018` as text, and that is how a deploy came to publish the
 * previous version's installer as the newest one.
 */
export function compareVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] - right[index];
    }
  }
  return 0;
}

/**
 * The newest installer in a bundle directory, by version, or null.
 *
 * This is the fixed-name copy the About page links, and it is chosen by
 * version rather than by name for the reason `compareVersions` gives.
 */
export function findInstaller(directory) {
  if (!existsSync(directory)) {
    return null;
  }
  const installers = readdirSync(directory)
    .filter((name) => name.endsWith('-setup.exe') && versionOf(name))
    .sort((a, b) => compareVersions(versionOf(a), versionOf(b)));
  const exe = installers[installers.length - 1];
  return exe ? { exe, version: versionOf(exe) } : null;
}

/**
 * The signed archive a Tauri build leaves for the updater, or null.
 *
 * `createUpdaterArtifacts: true` writes whatever the bundle signs: Tauri 2.10
 * signs the NSIS installer itself (`-setup.exe` + `.exe.sig`); older builds
 * left a `.nsis.zip` + `.sig`. Both are updater artifacts to the plugin, so
 * both are candidates here. A feed without the signature is a 401 for every
 * install, so an archive with no signature beside it is not one.
 */
export function findUpdater(directory) {
  if (!existsSync(directory)) {
    return null;
  }
  const candidates = readdirSync(directory)
    .map((name) => ({ name, version: versionOf(name) }))
    .filter(
      ({ name, version }) =>
        version &&
        (name.endsWith('.nsis.zip') || name.endsWith('-setup.exe')) &&
        existsSync(join(directory, `${name}.sig`)),
    )
    .sort((a, b) => compareVersions(a.version, b.version));
  const newest = candidates[candidates.length - 1];
  if (!newest) {
    return null;
  }
  return {
    archive: newest.name,
    signature: readFileSync(join(directory, `${newest.name}.sig`), 'utf8').trim(),
    version: newest.version,
  };
}

/**
 * The JSON Tauri's updater polls at /downloads/latest.json.
 *
 * The signature is the one the build produced, not one made here: only the
 * private key that matches the app's compiled-in pubkey can sign an update, and
 * a deploy has no business holding it.
 */
export function updaterManifest({ archive, signature, version, site, notes = '', date = new Date() }) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`version "${version}" is not x.y.z`);
  }
  if (!archive.endsWith('.nsis.zip') && !archive.endsWith('-setup.exe')) {
    throw new Error(`"${archive}" is neither a .nsis.zip nor a -setup.exe`);
  }
  if (!signature.trim()) {
    throw new Error('the updater signature is empty');
  }
  if (!/^(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}$/.test(site)) {
    throw new Error(`site "${site}" is not a host name`);
  }
  return {
    version,
    notes,
    pub_date: date.toISOString(),
    platforms: {
      'windows-x86_64': {
        signature: signature.trim(),
        url: `https://${site}/downloads/${encodeURIComponent(archive)}`,
      },
    },
  };
}
