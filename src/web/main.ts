import { integerEnvironment, requiredEnvironment } from "../infrastructure/config.js";
import { createWebServer } from "./server.js";

const server = createWebServer({
  apiUrl: process.env.API_INTERNAL_URL ?? "http://127.0.0.1:3000",
  clientCredential: requiredEnvironment("WEB_CLIENT_CREDENTIAL"),
});
server.listen(integerEnvironment("WEB_PORT", 8080), "0.0.0.0");

process.once("SIGTERM", () => server.close());
process.once("SIGINT", () => server.close());
