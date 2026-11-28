import { loadTelegramConfig } from "./config.js";
import { HttpTelegramApiClient } from "./api-client.js";
import { HttpPlatformClient } from "./platform-client.js";
import {
  RedisTelegramStateStore,
  type TelegramStateStore,
} from "./state-store.js";
import { TelegramAdapter } from "./adapter.js";
import { createHash } from "node:crypto";
import { createRedisClient } from "../infrastructure/redis.js";

const config = loadTelegramConfig(process.env);

if (!config.botToken || !config.ownerUserId) {
  // Redact secrets, print safe diagnostic
  process.stdout.write(
    "[telegram] TELEGRAM_BOT_TOKEN or numeric TELEGRAM_OWNER_USER_ID is missing. Telegram adapter is standing by in idle mode.\n",
  );

  const keepAlive = setInterval(() => {}, 60_000);
  const shutdown = () => {
    clearInterval(keepAlive);
    process.exit(0);
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} else {
  // Configured bots require durable state; do not acknowledge updates with a volatile fallback.
  if (!config.redisUrl) throw new Error("Telegram adapter requires REDIS_URL for durable cursor storage");
  const redisClient = createRedisClient(config.redisUrl);
  redisClient.on("error", () => {});
  await redisClient.connect();
  const botKey = createHash("sha256").update(config.botToken).digest("hex").slice(0, 16);
  const stateStore: TelegramStateStore = new RedisTelegramStateStore(redisClient,
    `telegram:${config.clientInstanceId}:${config.ownerUserId}:${botKey}:`);

  const telegramApi = new HttpTelegramApiClient({
    baseUrl: config.telegramApiBaseUrl,
    token: config.botToken,
  });

  const platform = new HttpPlatformClient({
    apiUrl: config.apiInternalUrl,
    clientCredential: config.clientCredential,
  });

  const adapter = new TelegramAdapter({
    config,
    telegramApi,
    platform,
    stateStore,
  });

  process.stdout.write(`[telegram] Starting Telegram adapter for owner user ID ${config.ownerUserId}...\n`);
  await adapter.start();

  const shutdown = async () => {
    process.stdout.write("[telegram] Shutting down Telegram adapter...\n");
    await adapter.stop();
    if (redisClient) {
      await redisClient.quit().catch(() => {});
    }
    process.exit(0);
  };

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
