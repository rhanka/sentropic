// SPDX-License-Identifier: Apache-2.0

import { isAbsolute, join } from 'node:path';
import { recordAdapter, type RecordPorts } from '../gemini/record-adapter.js';
import { fields, within } from '../gemini/record-input.js';
import { recordOwners } from '../gemini/record-owner.js';
import { projectAgy } from './records.js';

export function createAgyAdapter(ports?: RecordPorts) {
  return recordAdapter({
    cli: 'agy',
    version: '1.6.4',
    matches({ binding, directory, hook, path }) {
      const event = fields(hook);
      return isAbsolute(binding.cwd) && /^[a-zA-Z0-9_-]{1,128}$/.test(binding.nativeId) &&
        (event?.hookEventName === 'SessionStart' || event?.hookEventName === 'PreInvocation' ||
          event?.hookEventName === 'PostInvocation' || event?.hookEventName === 'PostToolUse' ||
          event?.hookEventName === 'Stop') &&
        event.cwd === binding.cwd && event.conversationId === binding.nativeId && event.transcriptPath === path &&
        (event.rootConversationId === undefined || event.rootConversationId === binding.nativeId) &&
        Array.isArray(event.workspacePaths) && event.workspacePaths.some(workspace =>
          typeof workspace === 'string' && (workspace === binding.cwd || within(workspace, binding.cwd))) &&
        path === join(directory, 'brain', binding.nativeId, '.system_generated', 'logs', 'transcript.jsonl');
    },
    project: projectAgy,
  }, ports);
}

const owners = recordOwners();
export const attachAgyOwner = owners.attach;
export const adapter = createAgyAdapter(owners);
