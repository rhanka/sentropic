// A thread entry written with real type syntax, to prove that the runtime strips it.
import { parentPort, workerData } from 'node:worker_threads';
import { double } from './typed-helper.ts';

interface Reply { readonly doubled: number; readonly inherited: string | undefined }

const reply: Reply = { doubled: double((workerData as { value: number }).value), inherited: process.env.TYPED_PROBE };
parentPort!.postMessage(reply);
