import {
  type ProfileGuideRequestMessage,
  type ProfileStatusEntry,
  type ProfileStatusHarness,
  type UUID,
  createError,
  createProfileStatusResponse,
  errorToString,
  escapeUnsafeText,
  replaceLocalPaths,
} from '@remi/shared';
import {
  type ProfileCheckScheduler,
  createCheckScheduler,
} from '../../profiles/check-scheduler.ts';
import { buildProfileGuideResponse } from '../../profiles/guides.ts';
import {
  type Profiles,
  profileCheckIntervalSeconds,
  profileCheckTimeoutSeconds,
} from '../../profiles/profile-config.ts';
import { buildProfileSettingsResponse } from '../../profiles/settings-view.ts';
import { isProfileHidden, isProfileSelectable } from '../../profiles/visibility.ts';
import { SessionRegistryFile } from '../../session/session-registry-file.ts';
import { SessionStore } from '../../session/session-store.ts';
import { logError } from '../logger.ts';
import type { SendToConnection } from './trivial-events.ts';

function effectiveDefaultProfileId(
  profiles: Exclude<Profiles, { error: string }>,
  remiProfileEnv: string | undefined,
): string {
  if (
    remiProfileEnv !== undefined &&
    (remiProfileEnv === 'default' || Object.hasOwn(profiles.entries, remiProfileEnv))
  ) {
    return remiProfileEnv;
  }
  return profiles.default ?? 'default';
}

export function createProfileStatusHandlers(deps: {
  readonly profiles: () => Profiles;
  readonly remiProfileEnv?: string | undefined;
  readonly scheduler?: ProfileCheckScheduler;
  readonly onCheckChanged?:
    | ((profileId: string, harness: ProfileStatusHarness['harness']) => void)
    | undefined;
  readonly liveRegistry?: SessionRegistryFile;
  readonly sessionStore?: SessionStore;
  readonly send: SendToConnection;
  readonly log?: (line: string) => void;
}) {
  const log = deps.log ?? logError;
  const scheduler =
    deps.scheduler ??
    createCheckScheduler({ log, ...(deps.onCheckChanged && { onChanged: deps.onCheckChanged }) });
  const liveRegistry = deps.liveRegistry ?? new SessionRegistryFile();
  const sessionStore = deps.sessionStore ?? new SessionStore();

  return {
    async onProfileStatusRequest(connectionId: UUID, requestId: UUID): Promise<void> {
      try {
        let current = deps.profiles();
        if ('error' in current) {
          deps.send(connectionId, createProfileStatusResponse(requestId, [], 'profiles_invalid'));
          return;
        }
        const checked = new Map<
          string,
          { readonly revision: string; readonly harnesses: readonly ProfileStatusHarness[] }
        >();
        for (let pass = 0; pass < 3; pass++) {
          const policy = current;
          const visible = Object.entries(policy.entries).filter(
            ([id, profile]) =>
              !isProfileHidden(id, policy) && checked.get(id)?.revision !== profile.revision,
          );
          if (visible.length === 0) break;
          const timeoutMs = profileCheckTimeoutSeconds(policy) * 1000;
          const results = await Promise.all(
            visible.map(async ([id, profile]) => ({
              id,
              revision: profile.revision,
              harnesses: await scheduler.ensureChecked(id, profile, { timeoutMs }),
            })),
          );
          for (const item of results) {
            checked.set(item.id, { revision: item.revision, harnesses: item.harnesses });
          }
          current = deps.profiles();
          if ('error' in current) {
            deps.send(connectionId, createProfileStatusResponse(requestId, [], 'profiles_invalid'));
            return;
          }
        }
        const finalProfiles = current;
        const defaultId = effectiveDefaultProfileId(finalProfiles, deps.remiProfileEnv);
        const defaultVisible = !isProfileHidden(defaultId, finalProfiles);
        const entries: ProfileStatusEntry[] = [
          {
            id: 'default',
            label: 'Default sign-in',
            isDefault: defaultVisible && defaultId === 'default',
            selectable: true,
            harnesses: [],
          },
          ...Object.entries(finalProfiles.entries)
            .filter(([id]) => !isProfileHidden(id, finalProfiles))
            .map(([id, profile]) => ({
              id,
              label: profile.label,
              isDefault: defaultVisible && defaultId === id,
              selectable: isProfileSelectable(id, finalProfiles),
              harnesses:
                checked.get(id)?.revision === profile.revision
                  ? (checked.get(id)?.harnesses ?? [])
                  : [],
            })),
        ];
        deps.send(connectionId, createProfileStatusResponse(requestId, entries));
      } catch (error) {
        log(escapeUnsafeText(replaceLocalPaths(errorToString(error))));
        deps.send(
          connectionId,
          createError('INTERNAL_ERROR', 'Failed to read profile status', { requestId }),
        );
      }
    },

    async onProfileCheckRequest(
      connectionId: UUID,
      requestId: UUID,
      profileId: string,
    ): Promise<void> {
      try {
        const initial = deps.profiles();
        if ('error' in initial) {
          deps.send(connectionId, createProfileStatusResponse(requestId, [], 'profiles_invalid'));
          return;
        }
        if (typeof profileId !== 'string' || isProfileHidden(profileId, initial)) {
          deps.send(connectionId, createProfileStatusResponse(requestId, [], 'unknown_profile'));
          return;
        }
        if (profileId === 'default') {
          const defaultId = effectiveDefaultProfileId(initial, deps.remiProfileEnv);
          const defaultVisible = !isProfileHidden(defaultId, initial);
          deps.send(
            connectionId,
            createProfileStatusResponse(requestId, [
              {
                id: 'default',
                label: 'Default sign-in',
                isDefault: defaultVisible && defaultId === 'default',
                selectable: true,
                harnesses: [],
              },
            ]),
          );
          return;
        }

        let current: Exclude<Profiles, { error: string }> = initial;
        let harnesses: readonly ProfileStatusHarness[] = [];
        let lastCheckedRevision: string | undefined;
        for (let pass = 0; pass < 2; pass++) {
          const target = current.entries[profileId];
          if (!target || isProfileHidden(profileId, current)) {
            deps.send(connectionId, createProfileStatusResponse(requestId, [], 'unknown_profile'));
            return;
          }
          const checkedRevision = target.revision;
          harnesses = await scheduler.check(profileId, target, {
            intervalMs: profileCheckIntervalSeconds(current) * 1000,
            timeoutMs: profileCheckTimeoutSeconds(current) * 1000,
          });
          lastCheckedRevision = checkedRevision;
          const after = deps.profiles();
          if ('error' in after) {
            deps.send(connectionId, createProfileStatusResponse(requestId, [], 'profiles_invalid'));
            return;
          }
          current = after;
          const refreshed = current.entries[profileId];
          if (!refreshed || isProfileHidden(profileId, current)) {
            deps.send(connectionId, createProfileStatusResponse(requestId, [], 'unknown_profile'));
            return;
          }
          if (refreshed.revision === checkedRevision) break;
        }

        const profile = current.entries[profileId];
        if (!profile || isProfileHidden(profileId, current)) {
          deps.send(connectionId, createProfileStatusResponse(requestId, [], 'unknown_profile'));
          return;
        }
        const defaultId = effectiveDefaultProfileId(current, deps.remiProfileEnv);
        const defaultVisible = !isProfileHidden(defaultId, current);
        deps.send(
          connectionId,
          createProfileStatusResponse(requestId, [
            {
              id: profileId,
              label: profile.label,
              isDefault: defaultVisible && defaultId === profileId,
              selectable: isProfileSelectable(profileId, current),
              harnesses: lastCheckedRevision === profile.revision ? harnesses : [],
            },
          ]),
        );
      } catch (error) {
        log(escapeUnsafeText(replaceLocalPaths(errorToString(error))));
        deps.send(
          connectionId,
          createError('INTERNAL_ERROR', 'Failed to check profile', { requestId }),
        );
      }
    },

    onProfileSettingsRequest(connectionId: UUID, requestId: UUID, profileId: string): void {
      deps.send(connectionId, buildProfileSettingsResponse(requestId, profileId, deps.profiles()));
    },

    onProfileGuideRequest(
      connectionId: UUID,
      requestId: UUID,
      request: Omit<ProfileGuideRequestMessage, 'type' | 'id' | 'timestamp'>,
    ): void {
      deps.send(
        connectionId,
        buildProfileGuideResponse(requestId, request, deps.profiles(), {
          liveRegistry,
          sessionStore,
        }),
      );
    },
  };
}
