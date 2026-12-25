import type { LocalCallV1 } from './frame.js';
import type { LocalModuleName } from './module-process.js';
import { LocalRefusal } from './server.js';
import type { LocalService } from './service.js';

const MODULES: readonly unknown[] = ['memory', 'messaging', 'remote'];

/** `{ module }`, and nothing else. */
function moduleOf(message: unknown): LocalModuleName {
  const module = typeof message === 'object' && message !== null && Object.keys(message).length === 1
    ? (message as { module?: unknown }).module : undefined;
  if (!MODULES.includes(module)) throw new LocalRefusal('module-unknown');
  return module as LocalModuleName;
}

/**
 * The operations of `control.sock`: `status`, and `enable`, `disable` and `restart` with a module name.
 * There is no token: the 0700 folder and the 0600 socket already limit the caller to the owner's account.
 */
export function controlHandler(service: LocalService): (call: LocalCallV1) => unknown {
  return ({ operation, message }) => {
    switch (operation) {
      case 'status': return service.status();
      case 'enable': return service.enable(moduleOf(message));
      case 'disable': return service.disable(moduleOf(message));
      case 'restart': return service.restart(moduleOf(message));
      default: throw new LocalRefusal('operation-unknown');
    }
  };
}
