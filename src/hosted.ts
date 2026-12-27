/** Starts the hosted server. The container image runs this; the npm command does not. */

import { hostedConfig, hostedServer } from "./http.js";

const port = Number(process.env.PORT || 3002);
const server = hostedServer(hostedConfig());
server.listen(port, () => console.error(`EuroMail MCP server listening on port ${port}`));

// The rollout sends SIGTERM and waits; calls under way get to finish.
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});
