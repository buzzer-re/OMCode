// Started by omc as a stdio MCP server (Pair Programming level High). Connects to the OMCode extension's
// local socket, authenticates with the token, then copies bytes both ways until either side closes.
// Node built-ins only; runs under VS Code's Electron with ELECTRON_RUN_AS_NODE=1.
import net from "node:net";

const socketPath = process.env.OMCODE_PAIR_SOCKET;
const token = process.env.OMCODE_PAIR_TOKEN;
if (!socketPath || !token) {
  process.stderr.write("omcode relay: OMCODE_PAIR_SOCKET and OMCODE_PAIR_TOKEN must be set\n");
  process.exit(2);
}

const sock = net.connect(socketPath, () => {
  sock.write(token + "\n");
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);
});
sock.on("error", (e) => {
  process.stderr.write(`omcode relay: ${e.message}\n`);
  process.exit(1);
});
sock.on("close", () => process.exit(0));
process.stdin.on("end", () => sock.end());
