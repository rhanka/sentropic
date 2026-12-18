// A packed consumer must resolve the public M4 export without the source condition.
import { isSxRecord, isSxWatch, sxWireVectors } from '#cluster-mesh/trunk';
import type { SxRecord, SxWatch } from '@sentropic/cluster-mesh/trunk';

const { nodeToApp, appToNode } = sxWireVectors();
nodeToApp satisfies SxRecord[];
appToNode satisfies (SxRecord | SxWatch)[];
isSxRecord satisfies (value: unknown) => value is SxRecord;
isSxWatch satisfies (value: unknown) => value is SxWatch;
