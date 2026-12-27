// SPDX-License-Identifier: Apache-2.0

const STORE_TIMEOUT_MS = 2_000;

export async function withStoreDeadline<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('site-login: store operation timed out')), STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([deadline, operation()]);
  } finally {
    clearTimeout(timer);
  }
}
