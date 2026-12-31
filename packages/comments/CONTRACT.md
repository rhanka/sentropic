# Comments exchange contract

When an incoming message with an existing ID disagrees on the author's name, key or agent flag, the import plan reports an author conflict and both import and `mergeExchange` keep the local message.
The import plan shows any winning change to an existing thread's place or version, and applying that change requires explicit acceptance of changes.
