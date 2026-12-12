const { engines } = require('../package.json');

const [major, minor] = process.versions.node.split('.').map(Number);
const supported = major > 24 || (major === 24 && minor >= 12);

if (!supported) {
  console.error(`KIN requires Node.js ${engines.node}. Found ${process.version}.`);
  process.exitCode = 1;
}
