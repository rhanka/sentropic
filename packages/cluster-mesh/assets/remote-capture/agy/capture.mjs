// SPDX-License-Identifier: Apache-2.0

import { forward } from '../common/send.mjs';

await forward('agy', ['hookEventName', 'conversationId', 'rootConversationId', 'cwd', 'workspacePaths',
  'transcriptPath']);
