# Comments exchange contract

When an incoming message with an existing ID is in a different thread, the import plan reports a `thread` conflict with the local thread ID in `kept` and the incoming thread ID in `other`. Within the same thread, differences in author name, key or agent flag are reported as author conflicts. Import keeps the local message in either case, and `mergeExchange` keeps the message from its first file. A deletion takes precedence regardless of thread.
The import plan shows any winning change to an existing thread's place or version, and applying that change requires explicit acceptance of changes.
