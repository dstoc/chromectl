const {readFileSync} = require("node:fs");
const {runInNewContext} = require("node:vm");

const source = readFileSync(require.resolve("../../extension/consent.js"), "utf8");
const popup = "chrome-extension://fbebcdbjhhaapckapokefcbliemflipo/permissions.html";
const sender = {id: "fbebcdbjhhaapckapokefcbliemflipo", url: popup, frameId: 0};

function memoryStore(initial) {
  let record = initial;
  return {
    read: async () => structuredClone(record),
    write: async value => { record = structuredClone(value); },
  };
}

function install(chrome, invalidate, store) {
  const setup = runInNewContext(source + "\ninstallSessionConsent;", {chrome});
  return setup(invalidate, store);
}

module.exports = {install, memoryStore, popup, sender};
