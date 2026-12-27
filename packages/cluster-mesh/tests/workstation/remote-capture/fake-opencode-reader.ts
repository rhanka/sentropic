// SPDX-License-Identifier: Apache-2.0

export const fakeOpenCodeReader = `
  process.exitCode = 2;
  const { createConnection } = require('node:net');
  const { createInterface } = require('node:readline');
  const socket = createConnection(process.argv[1]);
  const lines = createInterface({ input: socket });
  lines.once('line', challenge => {
    const request = { ...JSON.parse(challenge), method: 'get', path: '/session/ses_first', sourceKey: process.argv[2], revision: 'share' };
    socket.write(JSON.stringify(request) + '\\n');
    lines.once('line', reply => {
      const body = JSON.parse(Buffer.from(JSON.parse(reply).body, 'base64'));
      process.exit(body.fixture === true ? 0 : 1);
    });
  });
`;
