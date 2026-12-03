import * as fs from 'node:fs';
import * as path from 'node:path';
import { type Profiles, builtinProfileRoot } from './profile-config.ts';
import { resolveProfile } from './resolve-profile.ts';

export function isProfileHidden(id: string, profiles: Profiles): boolean {
  if (id === 'default') return false;
  if ('error' in profiles) return true;
  return profiles.entries[id]?.remoteVisible !== true;
}

/** At least one configured profile, or a configuration in error: remote policy is in force. */
export function profilesInUse(profiles: Profiles): boolean {
  return 'error' in profiles || Object.keys(profiles.entries).length > 0;
}

export function isProfileSelectable(id: string, profiles: Profiles): boolean {
  if (id === 'default') return true;
  if ('error' in profiles) return false;
  const profile = profiles.entries[id];
  return profile?.remoteVisible === true && profile.remoteSelectable;
}

/** Compare existing projects roots only; failures leave them independent. */
export function sameProjectsRoot(first: string, second: string): boolean {
  try {
    return fs.realpathSync(first) === fs.realpathSync(second);
  } catch {
    return false;
  }
}

export function profileTranscriptPrimary(
  claudeDir: string,
  profile: string | undefined,
  builtinProjects = path.join(builtinProfileRoot('claude'), 'projects'),
): { projectsDir?: string; primaryProfile?: string } {
  const projectsDir = path.join(claudeDir, 'projects');
  return sameProjectsRoot(projectsDir, builtinProjects)
    ? {}
    : { projectsDir, ...(profile !== undefined && { primaryProfile: profile }) };
}

/** Limit discovery before its result cap, using strict policy for visibility. */
export function visibleProfileRoots(
  profiles: Profiles,
  policy: Profiles,
  builtinProjects = path.join(builtinProfileRoot('claude'), 'projects'),
) {
  if ('error' in profiles) return [];
  const included = [builtinProjects];
  const roots: { profile: string; projectsDir: string }[] = [];
  for (const [profile, entry] of Object.entries(profiles.entries)) {
    if (!entry.claude || isProfileHidden(profile, policy)) continue;
    const projectsDir = path.join(entry.claude.dir, 'projects');
    if (included.some((root) => sameProjectsRoot(root, projectsDir))) continue;
    included.push(projectsDir);
    roots.push({ profile, projectsDir });
  }
  return roots;
}

/** Discovery's first visible owner for an existing shared projects root. */
export function visibleProjectsOwner(profiles: Profiles, projectsDir: string): string | undefined {
  const builtinProjects = path.join(builtinProfileRoot('claude'), 'projects');
  if (sameProjectsRoot(projectsDir, builtinProjects)) return 'default';
  return visibleProfileRoots(profiles, profiles, builtinProjects).find((root) =>
    sameProjectsRoot(projectsDir, root.projectsDir),
  )?.profile;
}

export function deviceDefault(directory: string, profiles: Profiles, remiProfileEnv?: string) {
  if ('error' in profiles) return profiles;
  const result = resolveProfile({
    cwd: directory,
    profiles,
    ...(remiProfileEnv !== undefined && { envValue: remiProfileEnv }),
  });
  if ('error' in result) return result;
  return {
    id: result.id,
    source:
      result.source === 'folder'
        ? ('folder' as const)
        : result.source === 'built_in'
          ? ('built_in' as const)
          : ('machine_default' as const),
  };
}

/** Resolve symlinks even when the final path does not exist yet. */
export function canonicalDirectory(dir: string): string {
  let ancestor = path.resolve(dir);
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(ancestor), ...tail);
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return path.resolve(dir);
      tail.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export function isInside(root: string, dir: string): boolean {
  const relative = path.relative(root, dir);
  return (
    relative === '' ||
    (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
  );
}

/** Precompute hidden roots once for a directory listing walk. */
export function hiddenDirectoryPredicate(
  profiles: Profiles,
  canonicalize: (dir: string) => string = canonicalDirectory,
): (dir: string) => boolean {
  if ('error' in profiles) return () => true;
  const hidden = Object.values(profiles.entries).filter((profile) => !profile.remoteVisible);
  if (hidden.length === 0) return () => false;
  const roots = hidden.flatMap((profile) =>
    [...profile.folders, profile.claude?.dir, profile.codex?.dir]
      .filter((root): root is string => root !== undefined)
      .map(canonicalize),
  );
  return (dir) => {
    const resolved = canonicalize(dir);
    return roots.some((root) => isInside(root, resolved));
  };
}

/** Directory listings hide the configured roots of every hidden profile. */
export function hiddenDirectory(dir: string, profiles: Profiles): boolean {
  return hiddenDirectoryPredicate(profiles)(dir);
}
