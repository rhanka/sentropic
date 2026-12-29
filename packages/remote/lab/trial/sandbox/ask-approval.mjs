// The sandbox asks the trial site for the approval of its own key, with the ceremony of the cluster-mesh that its h2a carries.
//   node ask-approval.mjs <folder of @sentropic/h2a> <exchange folder>
// Run it in the sandbox: it makes the key in its keyring when there is none, and records the pairing there. The address and the code
// go to the exchange folder, where the phone of the lab (trial-approve) reads them; the reference comes back by the same way.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [h2a, exchange] = process.argv.slice(2).map((path) => resolve(path));
if (!h2a || !exchange) throw new Error('ask-approval.mjs <folder of @sentropic/h2a> <exchange folder>');
const site = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'site.json'), 'utf8'));
// The names of the trial exist nowhere else: a mistake here can never reach another site.
if (!new URL(site.publicOrigin).hostname.endsWith('.test')) throw new Error('this is not the trial site');
// Where `h2a remote up` looks for the key: the configuration folder of this sandbox. Never the one of the account, whose key is the real one.
const configuration = join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'), 'sentropic', 'h2a');
let account;
try { account = userInfo().homedir; } catch { /* A container may not know its user. */ }
if (account && configuration.startsWith(join(account, '.config') + '/') && process.env.TRIAL_HOME_IS_NEW !== 'yes') throw new Error('HOME is the one of the account: give the sandbox a new one, or TRIAL_HOME_IS_NEW=yes if another folder is mounted there');
const mesh = [join(h2a, 'node_modules/@sentropic/cluster-mesh'), join(h2a, '../cluster-mesh')].find((folder) => existsSync(join(folder, 'package.json')));
if (!mesh) throw new Error('this h2a carries no cluster-mesh');
const { version } = JSON.parse(readFileSync(join(mesh, 'package.json'), 'utf8'));
const { runEnrolmentCeremony } = await import(pathToFileURL(join(mesh, 'dist/workstation/enrolment-client/ceremony.js')).href);
const put = (name, value) => { const path = join(exchange, name); writeFileSync(`${path}.new`, JSON.stringify(value), { mode: 0o600 }); renameSync(`${path}.new`, path); };

const { clusterId, meshId, tenantId, publicOrigin, trunkUrl, ownerUserId } = site;
const { record } = await runEnrolmentCeremony({
  stateRootDir: configuration,
  profile: { clusterId, meshId, tenantId, publicOrigin, trunkUrl }, userId: ownerUserId,
  accessToken: '', // The page approves, not a token.
  deviceName: hostname(), clientMeta: { clientVersion: version, platform: process.platform, arch: process.arch },
  onApprovalReady({ approvalUrl, code, fingerprint, expiresAt }) {
    put('approval.json', { approvalUrl, code, fingerprint, expiresAt });
    console.log(`asked with cluster-mesh ${version}: the phone of the lab may approve until ${expiresAt}`);
  },
});
put('enrolled.json', { enrolmentRef: record.enrolmentRef, fingerprint: record.fingerprint, hardExpiresAt: record.hardExpiresAt });
console.log(`approved until ${record.hardExpiresAt}: the lab writes the four names now`);
