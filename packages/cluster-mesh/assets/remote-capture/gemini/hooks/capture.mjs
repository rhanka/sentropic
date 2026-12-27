// SPDX-License-Identifier: Apache-2.0

import { forward } from '../../common/send.mjs';

await forward('gemini', ['hook_event_name', 'session_id', 'cwd', 'transcript_path']);
