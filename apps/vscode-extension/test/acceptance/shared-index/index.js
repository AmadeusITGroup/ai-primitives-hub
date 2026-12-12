/* global require, module, __dirname -- real extension host entrypoint */
const path = require('node:path');
const Mocha = require('mocha');

function run() {
  const mocha = new Mocha({ ui: 'tdd', timeout: 480000, color: true });
  mocha.addFile(path.join(__dirname, 'native.test.js'));
  return new Promise((resolve, reject) => {
    mocha.run((failures) => failures ? reject(new Error(`${failures} shared-index acceptance test(s) failed`)) : resolve());
  });
}

module.exports = { run };
