export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string | undefined;
  username?: string | undefined;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string | undefined;
  username?: string | undefined;
  first_name?: string | undefined;
  last_name?: string | undefined;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string | undefined;
  mime_type?: string | undefined;
  file_size?: number | undefined;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data?: string | undefined;
  url?: string | undefined;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser | undefined;
  chat: TelegramChat;
  date: number;
  text?: string | undefined;
  document?: TelegramDocument | undefined;
  caption?: string | undefined;
  reply_markup?: TelegramInlineKeyboardMarkup | undefined;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage | undefined;
  data?: string | undefined;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage | undefined;
  callback_query?: TelegramCallbackQuery | undefined;
}

export interface TelegramFileResult {
  file_id: string;
  file_unique_id: string;
  file_size?: number | undefined;
  file_path?: string | undefined;
}

export interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T | undefined;
  description?: string | undefined;
  error_code?: number | undefined;
  parameters?: { retry_after?: number };
}
