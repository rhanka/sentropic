import {
  isTrackProviderCompatible,
  PINNED_TRACK_PROVIDER,
  type TrackProviderDescriptor,
} from '../../routes/namespaces/track';

export interface PaneTrackItem {
  readonly authority: string;
  readonly ref: string;
  readonly title: string;
  readonly state: string;
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly actorRefs: readonly string[];
}

export interface PaneTrackReadResult {
  readonly items: readonly PaneTrackItem[];
  readonly journalMissing: boolean;
}

export interface PaneTrackJournalPort {
  readonly descriptor: TrackProviderDescriptor;
  readItems(input: { tenantId: string; workspaceId: string }): Promise<PaneTrackReadResult>;
}

export const isPaneTrackSourceBound = (
  track: PaneTrackJournalPort | null | undefined,
  expected: TrackProviderDescriptor = PINNED_TRACK_PROVIDER,
): track is PaneTrackJournalPort => !!track?.descriptor && isTrackProviderCompatible(track.descriptor, expected);
