"use strict";
const { createInterface } = require("node:readline");

// The service may stop between its activity reply and our detach, including
// while a native dialog is open. Both readline and the socket emit errors.
module.exports = function serviceChannel(
  socket,
  receive,
  disconnected,
  detached,
) {
  let ended = false,
    done = false;
  function complete(error) {
    if (done) return;
    done = true;
    if (!socket.destroyed) socket.destroy();
    if (ended) detached();
    else disconnected(error || Error("The local Atlas service disconnected."));
  }
  socket.on("error", complete);
  socket.once("close", () => complete());
  const lines = createInterface({ input: socket });
  lines.on("error", complete);
  lines.on("line", (line) => {
    if (done || ended) return;
    try {
      receive(JSON.parse(line));
    } catch (error) {
      complete(error);
    }
  });
  function write(value, last) {
    if (done || ended) return;
    ended = last;
    if (socket.destroyed || socket.writableEnded || !socket.writable)
      return complete();
    try {
      const data = JSON.stringify(value) + "\n";
      if (last) socket.end(data, complete);
      else
        socket.write(data, (error) => {
          if (error) complete(error);
        });
    } catch (error) {
      complete(error);
    }
  }
  return {
    get writable() {
      return !done && !ended && socket.writable;
    },
    send: (value) => write(value, false),
    detach: (quit) => write({ event: "detach", quit }, true),
    destroy() {
      done = true;
      socket.destroy();
    },
  };
};
