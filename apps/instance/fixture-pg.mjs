// Admit the broker lease and Pages import, leaving the audit sink offline.
export const queries = new Set();
export default {
  Pool: class {
    on() {}
    async connect() { return this; }
    release() {}
    async query(statement, params) {
      const sql = statement.text ?? statement;
      queries.add(sql);
      if (sql.includes('v0_import_completions')) return { rowCount: 1 };
      if (sql.includes('schema_meta')) return { rows: [{ value: '5' }] };
      if (sql.includes('select broker_generation')) return { rows: [{ broker_generation: 0 }] };
      if (sql.includes('broker_generation = broker_generation +')) {
        return { rows: [{ broker_generation: 1, boot_id: params[0], state_generation: 1,
          fenced_through_generation: 0, revoked_node_fingerprints: [], run_state: 'running' }] };
      }
      if (sql.includes('audit')) throw Error('offline');
      return { rows: [], rowCount: 0 };
    }
    async end() {}
  }
};
