// Loaded by every package's test runner before its tests (vitest setupFiles).
//
// Tests run on a PC that somebody uses, where Subtitly itself may be installed and running on 127.0.0.1:47123. No test
// process may talk to that app: a connection to that port from here fails at once, with a message that says why.
// (Browsers and programs a test starts are covered where they are started: the extension is loaded from a copy without
// that port (packages/extension/scripts/safe-copy.mjs), the app refuses to start in a test without a port of its own
// (packages/app/src/main.ts), and the helper's defaults in a test are another port and another folder (paths.ts).)
import net from "node:net";

const REAL_APP_PORT = 47123;
if (!net.Socket.prototype.__subtitlyGuard) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.__subtitlyGuard = true;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const port = first !== null && typeof first === "object" ? first.port : first;
    if (Number(port) === REAL_APP_PORT) {
      const e = Object.assign(new Error(`a test tried to reach the Subtitly app that runs on this PC (port ${REAL_APP_PORT}); a test uses a port of its own`), { code: "ESUBTITLYREALAPP" });
      queueMicrotask(() => this.destroy(e));
      return this;
    }
    return connect.apply(this, args);
  };
}
