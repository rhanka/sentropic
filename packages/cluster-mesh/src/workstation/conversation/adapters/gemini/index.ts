// SPDX-License-Identifier: Apache-2.0

import { isAbsolute } from 'node:path';
import { recordAdapter, type RecordPorts } from './record-adapter.js';
import { fields } from './record-input.js';
import { recordOwners } from './record-owner.js';
import { projectGemini } from './records.js';

export function createGeminiAdapter(ports?: RecordPorts) {
  return recordAdapter({
    cli: 'gemini',
    version: '0.71.1',
    matches({ binding, hook, path }) {
      const event = fields(hook);
      return isAbsolute(binding.cwd) && path.endsWith('.jsonl') &&
        (event?.hook_event_name === 'SessionStart' || event?.hook_event_name === 'BeforeAgent' ||
          event?.hook_event_name === 'AfterAgent') &&
        event.cwd === binding.cwd && event.session_id === binding.nativeId && event.transcript_path === path;
    },
    project: projectGemini,
  }, ports);
}

const owners = recordOwners();
export const attachGeminiOwner = owners.attach;
export const adapter = createGeminiAdapter(owners);
