/* global require, module, __dirname, process -- real extension host entrypoint */
const path = require('node:path');
const Mocha = require('mocha');

function run() {
  const live = Boolean(process.env.APH_SHARED_INDEX_LIVE);
  const mocha = new Mocha({ ui: 'tdd', timeout: live ? 900000 : 480000, color: true });
  mocha.addFile(path.join(__dirname, live ? 'live.test.js' : 'native.test.js'));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => failures ? reject(new Error(`${failures} shared-index acceptance test(s) failed`)) : resolve());
  });
}

module.exports = { run };
