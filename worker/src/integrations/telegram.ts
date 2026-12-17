export function splitTelegramMessage(text: string, limit = 4_096): string[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Telegram chunk limit must be positive");
  const chunks: string[] = [];
  let remaining = Array.from(text);
  while (remaining.length > limit) {
    const window = remaining.slice(0, limit).join("");
    let splitAt = window.lastIndexOf("\n\n");
    let delimiterLength = 2;
    if (splitAt <= 0) {
      splitAt = window.lastIndexOf("\n");
      delimiterLength = 1;
    }
    if (splitAt <= 0) {
      chunks.push(remaining.slice(0, limit).join(""));
      remaining = remaining.slice(limit);
      continue;
    }
    const consumed = Array.from(window.slice(0, splitAt + delimiterLength)).length;
    chunks.push(remaining.slice(0, consumed).join(""));
    remaining = remaining.slice(consumed);
  }
  if (remaining.length > 0 || chunks.length === 0) chunks.push(remaining.join(""));
  return chunks;
}

interface TelegramConfig {
  readonly botToken: string;
  readonly chatId: string;
}

export const TELEGRAM_PHOTO_TIMEOUT_MS = 8_000;

export interface TelegramPhotoReceipt {
  readonly messageId: number;
  readonly fileId: string;
  readonly fileUniqueId: string;
}

interface TelegramPhotoSizeReceipt {
  readonly file_id: string;
  readonly file_unique_id: string;
  readonly width: number;
  readonly height: number;
  readonly file_size?: number;
}

function photoSizeReceipt(value: unknown): TelegramPhotoSizeReceipt | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const photo = value as Record<string, unknown>;
  if (
    typeof photo.file_id !== "string" ||
    photo.file_id.length === 0 ||
    typeof photo.file_unique_id !== "string" ||
    photo.file_unique_id.length === 0 ||
    !Number.isSafeInteger(photo.width) ||
    (photo.width as number) <= 0 ||
    !Number.isSafeInteger(photo.height) ||
    (photo.height as number) <= 0 ||
    (
      photo.file_size !== undefined &&
      (!Number.isSafeInteger(photo.file_size) || (photo.file_size as number) < 0)
    )
  ) return null;
  return photo as unknown as TelegramPhotoSizeReceipt;
}

export class TelegramSendError extends Error {
  constructor(readonly status: number, readonly retryAfter: number = 0) {
    super("Telegram send rejected");
  }

  get permanent(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408 && this.status !== 429;
  }
}

export interface TelegramButton {
  readonly text: string;
  readonly callback_data: string;
}

export class TelegramAdapter {
  constructor(private readonly config: TelegramConfig) {}

  /** Sends every chunk in order and returns the Telegram message ids created. */
  async sendText(text: string): Promise<number[]> {
    const messageIds: number[] = [];
    for (const chunk of splitTelegramMessage(text)) {
      messageIds.push(await this.sendChunk(chunk));
    }
    return messageIds;
  }

  async sendChunk(text: string, buttons?: readonly TelegramButton[]): Promise<number> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.config.botToken}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: this.config.chatId,
            text,
            reply_markup: buttons?.length ? { inline_keyboard: [buttons] } : undefined,
          }),
          signal: controller.signal,
        },
      );
      const payload = await response.json<{
        ok?: boolean;
        error_code?: number;
        parameters?: { retry_after?: number };
        result?: { message_id?: number };
      }>().catch((error: unknown) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (!response.ok || payload?.ok !== true) {
        const status = response.ok ? payload?.error_code ?? response.status : response.status;
        const delay = payload?.parameters?.retry_after;
        throw new TelegramSendError(status, delay && Number.isSafeInteger(delay) && delay > 0 ? delay : 0);
      }
      const messageId = payload.result?.message_id;
      if (messageId === undefined || !Number.isSafeInteger(messageId) || messageId <= 0) {
        throw new Error("Telegram response missing message id");
      }
      return messageId;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Sends one URL or reusable file-id photo and returns its largest receipt. */
  async sendPhoto(photo: string, caption: string): Promise<TelegramPhotoReceipt> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TELEGRAM_PHOTO_TIMEOUT_MS);
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${this.config.botToken}/sendPhoto`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: this.config.chatId,
            photo,
            caption,
          }),
          signal: controller.signal,
        },
      );
      if (!response.ok) throw new Error("Telegram photo send failed");
      const payload = (await response.json()) as {
        readonly ok?: unknown;
        readonly result?: {
          readonly message_id?: unknown;
          readonly photo?: unknown;
        };
      };
      if (payload.ok !== true) throw new Error("Telegram photo send rejected");
      const messageId = payload.result?.message_id;
      if (!Number.isSafeInteger(messageId)) {
        throw new Error("Telegram photo response missing message id");
      }
      const photos = payload.result?.photo;
      if (!Array.isArray(photos) || photos.length === 0) {
        throw new Error("Telegram response missing photo receipt");
      }
      const receipts = photos.map(photoSizeReceipt);
      if (receipts.some((receipt) => receipt === null)) {
        throw new Error("Telegram response missing photo receipt");
      }
      const largest = (receipts as TelegramPhotoSizeReceipt[]).reduce((left, right) =>
        left.width * left.height >= right.width * right.height ? left : right
      );
      return {
        messageId: messageId as number,
        fileId: largest.file_id,
        fileUniqueId: largest.file_unique_id,
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}
