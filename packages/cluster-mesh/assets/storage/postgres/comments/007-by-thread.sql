CREATE INDEX comments_by_thread ON __COMMENTS_SCHEMA__.comments_headers
  (scope_key,(links->>'threadId'));
