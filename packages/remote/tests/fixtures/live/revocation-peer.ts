import { createPrivateKey, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { liveRuntime } from './runtime.ts';

const [input] = await once(process, 'message');
const privateKey = createPrivateKey(input.privateKey);
const keys = { privateKey, publicKey: createPublicKey(privateKey), sessionKey: input.sessionKey };
const live = await liveRuntime({ after() {} }, input.env, input.database, {}, keys, input.cookie);
process.once('disconnect', async () => {
  const stopping = live.stop();
  live.clock.advance(5_000);
  await stopping;
});
process.send!({
  publicPort: live.publicPort,
  stepUpCallback: input.stepUpLocation && live.provider.approve(input.stepUpLocation, live.clock.now()),
});
