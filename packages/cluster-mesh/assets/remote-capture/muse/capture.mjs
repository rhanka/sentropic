// SPDX-License-Identifier: Apache-2.0

import { forward } from '../common/send.mjs';

await forward('muse', ['hook_event_name', 'session_id', 'cwd', 'agent_id', 'agent_type'],
  ['prompt', 'last_assistant_message']);
