// SPDX-License-Identifier: Apache-2.0

import type { childRights } from './child-rights.js';
import type { Nickname, Row } from './rules.js';

interface FamilyReads {
  rights: ReturnType<typeof childRights>;
  person(id: string): Row | undefined;
  session(id: string): Row | undefined;
  children(parentId: string): readonly Row[];
  devices(childId: string): number;
  isOpen(parent: Row | undefined): boolean;
  onlyKnown(): boolean;
  noticeVersion(): string | undefined;
}

export function parentalFamily(deps: FamilyReads) {
  const { rights, noticeVersion } = deps;
  const accepted = (childId: string, version: string | undefined) => !!version && rights.latest(childId)?.version === version;
  const view = (child: Row, open: boolean, version: string | undefined) => {
    const status = rights.state(child.id)!;
    return {
      ...status, nickname: JSON.parse(child.nickname!) as Nickname,
      rights: open && status.state === 'active' && accepted(child.id, version) ? status.rights : rights.noGrants,
    };
  };
  return {
    accepted,
    reads: {
      family(session: string) {
        const parent = deps.session(session);
        if (parent?.kind !== 'adult') return undefined;
        const version = noticeVersion();
        const open = !deps.onlyKnown() && deps.isOpen(parent);
        return {
          parentId: parent.id, noticeVersion: version, children: deps.children(parent.id).map((child) => ({
            ...view(child, open, version), devices: deps.devices(child.id), notices: rights.notices(child.id),
          })),
        };
      },
      child(session: string) {
        const child = deps.session(session);
        if (child?.kind !== 'child' || !child.guardian) return undefined;
        return view(child, !deps.onlyKnown() && deps.isOpen(deps.person(child.guardian)), noticeVersion());
      },
    },
  };
}
