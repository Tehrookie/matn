export interface TelegramConfig {
  botToken?: string | undefined;
  ownerUserId: number | null;
  clientCredential: string;
  clientInstanceId: string;
  telegramApiBaseUrl: string;
  apiInternalUrl: string;
  localWebUrl?: string | undefined;
  localApiUrl?: string;
  redisUrl?: string | undefined;
  pollTimeoutSeconds: number;
}

export function parseTelegramOwnerUserId(raw?: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

export function loadTelegramConfig(env: NodeJS.ProcessEnv = process.env): TelegramConfig {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const ownerUserId = parseTelegramOwnerUserId(env.TELEGRAM_OWNER_USER_ID);
  const clientCredential =
    env.TELEGRAM_CLIENT_CREDENTIAL?.trim() || "local-telegram-development-credential";
  const clientInstanceId =
    env.TELEGRAM_CLIENT_INSTANCE_ID?.trim() || "local-telegram-1";
  const telegramApiBaseUrl =
    (env.TELEGRAM_API_BASE_URL?.trim() || "https://api.telegram.org").replace(/\/+$/, "");
  const apiInternalUrl =
    (env.API_INTERNAL_URL?.trim() || "http://127.0.0.1:3000").replace(/\/+$/, "");
  const redisUrl = env.REDIS_URL?.trim() || undefined;

  let pollTimeoutSeconds = 30;
  if (env.TELEGRAM_POLL_TIMEOUT_SECONDS) {
    const parsed = Number(env.TELEGRAM_POLL_TIMEOUT_SECONDS);
    if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 120) {
      pollTimeoutSeconds = parsed;
    }
  }

  return {
    botToken,
    ownerUserId,
    clientCredential,
    clientInstanceId,
    telegramApiBaseUrl,
    apiInternalUrl,
    localWebUrl: (env.WEB_PUBLIC_URL?.trim() || "http://127.0.0.1:8080").replace(/\/+$/, ""),
    localApiUrl: env.TELEGRAM_LOCAL_API_URL?.trim() || "http://127.0.0.1:3000",
    redisUrl,
    pollTimeoutSeconds,
  };
}
