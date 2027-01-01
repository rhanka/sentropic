export const accountsTool = {
  name: 'cluster_mesh_accounts',
  description: 'Read local subscription usage for the workstation owner.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
} as const;

export const accountsGrantError = {
  code: 'read_grant_required', message: 'Owner read grant required', retriable: false,
} as const;
