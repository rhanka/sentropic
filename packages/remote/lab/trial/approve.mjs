// The phone of the lab approves the key of the sandbox, in the place of the owner. It waits for the request of ask-approval.mjs, then for its answer.
import { walk } from '../phone.mjs';
import { approveWorkstation, awaited, drop } from './screen.mjs';

let done = false;
await walk('trial-approve', async (phone) => {
  await phone.attempt('the approval of the sandbox', async () => {
    console.log('>>> h2a, in the sandbox:  node <sandbox>/ask-approval.mjs <folder of @sentropic/h2a> <exchange>');
    let request;
    do {
      request = await awaited('approval.json', 300_000);
      if (request && Date.parse(request.expiresAt) < Date.now()) { drop('approval.json'); request = undefined; } // Left by a former try.
    } while (!request);
    const seen = await approveWorkstation(phone, request);
    const { hardExpiresAt } = await awaited('enrolled.json', 30_000);
    done = true;
    return { ...seen, hardExpiresAt };
  });
  if (!done) process.exitCode = 1;
});
