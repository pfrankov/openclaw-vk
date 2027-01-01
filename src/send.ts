import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { enqueueKeyedTask } from "openclaw/plugin-sdk/core";
import { fetchWithSsrFGuard, SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import { VK, getRandomId, type Params } from "vk-io";
import { describeMissingVkToken, resolveVkAccount } from "./accounts.js";
import { describeVkSourceKind, resolveVkDiagLevel, vkDiag, vkDiagFailure } from "./diagnostics.js";
import { readVkErrorCode, readVkErrorMessage, readVkErrorSystemCode } from "./vk-errors.js";
import {
  cleanupAudioSegments,
  getVkAudioMessageMaxMs,
  probeAudioDurationMs,
  audioFileExtension,
  splitAudioAtSilence,
} from "./audio-chunk.js";
import {
  renderVkMarkdownChunks,
  type VkPreparedFormattedMessage,
} from "./format.js";
import { buildVkKeyboard, buildVkKeyboardRemoval, resolveVkButtonsFromPayload } from "./keyboard.js";
import { loadVkOutboundMedia } from "./media.js";
import {
  buildVkQuestionKeyboard,
  buildVkQuestionKeyboardRemoval,
  formatVkQuestionStatusLine,
  handOffVkDraftsBeforeQuestion,
  loadVkQuestionRuntime,
  markVkQuestionTerminal,
  readVkQuestionPrompt,
  rememberVkQuestionDelivery,
  type VkQuestionPrompt,
  withoutVkQuestionReplyGuidance,
} from "./question.js";
import { getVkRuntime, readVkRuntimeConfig } from "./runtime.js";
import { vkPositiveSetting } from "./settings.js";
import { isVkGroupPeerId, normalizeVkTargetId } from "./send-support.js";
import type { CoreConfig, ResolvedVkAccount, VkReplyButtons } from "./types.js";
export {
  applyVkAllowlistConfigEdit,
  isVkGroupPeerId,
  normalizeVkDirectoryEntries,
  normalizeVkSenderAllowEntry,
  normalizeVkTargetId,
  readVkAllowlistConfig,
  resolveVkDirectoryGroups,
  resolveVkDirectoryPeers,
} from "./send-support.js";

const VK_MESSAGE_TEXT_LIMIT = 4096;
const VK_TRANSIENT_RETRY_ATTEMPTS = 3;
const VK_REMOTE_MEDIA_FETCH_TIMEOUT_MS = 15_000;

/** Download ceiling for remote media: the URL comes from a model reply. */
function getVkRemoteMediaMaxBytes(): number {
  return vkPositiveSetting({ env: "VK_REMOTE_AUDIO_MAX_BYTES", section: "audio", key: "remoteMaxBytes", fallback: 128 * 1024 * 1024 });
}
const DEFAULT_ACCOUNT_ID = "default";
const VK_MEDIA_SCOPE_FALLBACK_NOTICE =
  "Attachment could not be delivered; sent as text instead.";

const MARKDOWN_LINK_RE = /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g;

/**
 * A remote media source refused by policy — too large, wrong type, unreachable
 * within the deadline. The refusal ends that media path: the URL is never handed
 * to vk-io, which would fetch the very bytes the ceiling just refused.
 */
export class VkMediaRejectedError extends Error {
  constructor(readonly reason: VkRemoteMediaRejection) {
    super(`VK media source rejected: ${reason}`);
    this.name = "VkMediaRejectedError";
  }
}

/**
 * Some messages of a split voice reply reached the recipient and a later one
 * did not. Pre-uploading makes the uploads atomic, not the sends: this is
 * reported as what it is, never replayed as text on top of what was delivered
 * and never counted as a full delivery.
 */
export class VkPartialDeliveryError extends Error {
  constructor(
    readonly delivered: number,
    readonly total: number,
    override readonly cause: unknown,
  ) {
    super(`VK voice reply partially delivered: ${delivered} of ${total} messages`);
    this.name = "VkPartialDeliveryError";
  }
}

function isAbortError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === "object" &&
    ((error as { name?: unknown }).name === "AbortError" ||
      (error as { code?: unknown }).code === "ABORT_ERR")
  );
}

/**
 * A voice message went to `messages.send` and failed without an answer from VK:
 * a timeout, a dropped connection. VK may still have accepted it — the retries
 * reuse one `random_id`, so the attempt reported as failed may be the one that
 * went through — and a fallback on top would reach the recipient twice. A
 * failure with a VK error code is VK's definite refusal and keeps its fallback.
 */
export class VkSendOutcomeUnknownError extends Error {
  constructor(override readonly cause: unknown) {
    super("VK voice message outcome unknown: the send failed without an answer from VK");
    this.name = "VkSendOutcomeUnknownError";
  }
}

/**
 * What a failed voice send means for the fallback. Only a numeric VK error code
 * is an answer: a DOMException carries a numeric `code` of its own (20 for
 * `AbortError`), a legacy DOM code that says nothing about what VK did. A stop
 * is reported as a stop — the send may never have been tried.
 */
function voiceSendFailure(error: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted) {
    return error;
  }
  const answeredByVk = !(error instanceof DOMException) && readVkErrorCode(error) !== undefined;
  return answeredByVk ? error : new VkSendOutcomeUnknownError(error);
}

/**
 * A failure that must end the media path, never be swallowed into a fallback:
 * a stop, a reply that reached the recipient in part, and a voice message VK
 * may already have accepted. A fallback after either of the last two would put
 * a duplicate in front of the recipient.
 *
 * The stop is the gateway's signal, not the error's name: the splitter's private
 * deadline and vk-io's own request timeout both surface as `AbortError` too, and
 * those are ordinary failures with a fallback — unless the timeout hit a voice
 * send, which makes its outcome unknown.
 */
function isDeliveryStop(error: unknown, signal?: AbortSignal): boolean {
  return (
    error instanceof VkPartialDeliveryError ||
    error instanceof VkSendOutcomeUnknownError ||
    signal?.aborted === true
  );
}

export type SendVkOptions = {
  /**
   * Gateway stop. Reaches external processes (ffmpeg while splitting voice
   * messages): without it a shutdown left them running with nobody left to
   * collect the result.
   */
  abortSignal?: AbortSignal;
  cfg?: CoreConfig;
  accountId?: string;
  replyTo?: string;
  buttons?: VkReplyButtons;
  clearKeyboard?: boolean;
  /**
   * A keyboard already serialized for VK, for the last message. Question
   * prompts use it: their inline callback buttons are not `VkReplyButtons`,
   * which describe text buttons carrying a command.
   */
  keyboard?: string;
  mediaLocalRoots?: readonly string[];
  forceDocument?: boolean;
};

export type SendVkResult = {
  messageId: string;
  chatId: string;
};

export type VkOutboundPayloadLike = {
  text?: string;
  mediaUrl?: string;
  mediaUrls?: string[];
  replyToId?: string;
  channelData?: Record<string, unknown>;
};

type VkOutboundMediaReference = {
  url: string;
  title?: string;
  mimeType?: string;
};

type VkClientState = {
  vk: VK;
  groupId?: number;
  groupName?: string;
  groupIdPromise?: Promise<number | undefined>;
};

const vkInstances = new Map<string, VkClientState>();

function getOrCreateVkState(token: string): VkClientState {
  let state = vkInstances.get(token);
  if (!state) {
    state = {
      vk: new VK({ token, apiLimit: 20 }),
    };
    vkInstances.set(token, state);
  }
  return state;
}

function getOrCreateVk(token: string): VK {
  return getOrCreateVkState(token).vk;
}

/**
 * Pause that a stop cuts short. The caller has already checked the signal, so
 * this only has to notice a stop that arrives during the pause. The listener is
 * removed when the pause ends: the account's stop signal lives as long as the
 * gateway, and every retry would otherwise leave one behind on it.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isVkScopeDeniedError(error: unknown): boolean {
  if (readVkErrorCode(error) === 15) {
    return true;
  }
  const message = readVkErrorMessage(error).toLowerCase();
  return message.includes("access denied") && message.includes("scope");
}

/**
 * VK answers with code 100 "X is undefined" when it did not accept the source:
 * `photo` at the save stage, `file` on a truncated multipart upload. The wording
 * is the same for both, so the parsing is shared.
 */
function isVkUndefinedSourceError(error: unknown, subject: "file" | "photo"): boolean {
  if (readVkErrorCode(error) !== 100) {
    return false;
  }
  const message = readVkErrorMessage(error).toLowerCase();
  return message.includes(`${subject} is undefined`) || message.includes(`${subject} undefined`);
}

function isVkPhotoSourceRejectedError(error: unknown): boolean {
  return isVkUndefinedSourceError(error, "photo");
}

function isVkImageUploadFallbackError(error: unknown): boolean {
  return isVkScopeDeniedError(error) || isVkPhotoSourceRejectedError(error);
}

/**
 * Retry a PHOTO upload on code 100 "photo is undefined".
 *
 * This failure was long treated as a verdict on the source and went straight to
 * the photo-to-document fallback, so the recipient got a grey file card instead
 * of a picture. Measurement showed the opposite: a 177 KB frame failed on
 * attempt 1, the same bytes went through as a document eight seconds later, and
 * the next two frames uploaded as photos on the first try. It is the same
 * truncated multipart as "file is undefined" on voice messages, only on the
 * photo endpoint.
 *
 * If the source really is unusable as a photo, the retries cost under a second
 * and the document fallback still fires — its predicate is untouched.
 */
function isVkRetryablePhotoUploadError(error: unknown): boolean {
  return isVkTransientFileUndefinedError(error) || isVkPhotoSourceRejectedError(error);
}

/**
 * Transient UPLOAD failure: a truncated multipart transfer, where VK answers
 * with code 100 "file is undefined". The request is idempotent, so a retry
 * goes through.
 */
function isVkTransientFileUndefinedError(error: unknown): boolean {
  return isVkUndefinedSourceError(error, "file");
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** Never let vk-io resolve or fetch an untrusted upload source itself. */
async function materializeVkUploadSource(
  source: string | Buffer,
  title: string,
  signal?: AbortSignal,
  contentTypePrefix?: string,
): Promise<{ source: string | Buffer; cleanup: () => Promise<void> }> {
  signal?.throwIfAborted();
  if (typeof source !== "string" || !isHttpUrl(source)) {
    return { source, cleanup: async () => {} };
  }
  const local = await downloadVkRemoteMediaFile(
    source,
    title,
    signal,
    contentTypePrefix,
  );
  if (local.kind === "rejected") {
    throw new VkMediaRejectedError(local.reason);
  }
  return { source: local.path, cleanup: local.cleanup };
}

function isRetryableVkError(error: unknown): boolean {
  const errorCode = readVkErrorCode(error);
  if (errorCode === 6 || errorCode === 9 || errorCode === 10) {
    return true;
  }
  const message = readVkErrorMessage(error).toLowerCase();
  return /time-?out|timed out|temporar|econnreset|socket hang up|too many requests|rate limit|not allowed|abort|429|5\d\d/.test(
    message,
  );
}

/**
 * Attachment delivery diagnostics.
 *
 * Written to the same VK_VOICE_DEBUG_LOG that already holds the media path
 * traces (ENTRY sendPayloadVk, uploadVkAudioMessage): one timeline for the whole
 * send path is readable, one split across two sinks is not. The first version
 * logged through runtime.logging and turned out to be mute — success there sits
 * behind the verbose gate, and that gate is closed in production.
 *
 * Failures are mirrored into the general runtime log, which is not gated and is
 * visible without the opt-in file.
 *
 * Only safe fields: attachment kind, size, attempt number, error code. No URLs,
 * no paths, no peer ids — such records leak easily into bug reports.
 */
type MediaUploadKind = "photo" | "document" | "audio";

type VkUploader = VK["upload"];

/**
 * What the upload server answered during one attempt.
 *
 * vk-io posts the file, parses the JSON and spreads it straight into the save
 * call, so all that reaches us is the save call's "file is undefined" or "photo
 * is undefined": the answer that lacked the field is gone. Without it a refusal
 * by VK, a file VK did not like and a cut transfer read the same, and any retry
 * policy for them is a guess: three attempts in a row failing on one 116 KB
 * voice message do not look like the cut transfer the retry was written for.
 */
type VkUploadServerTrace = {
  /**
   * How far the POST to the upload server got in this attempt: never sent (the
   * address request failed, or the stop came first), sent but no JSON answer
   * came back (a broken connection, a non-2xx status or a body that is not
   * JSON — vk-io throws on all of them; `errorName`/`errno` tell which), or
   * answered with JSON.
   */
  post: "not-started" | "failed" | "answered";
  response?: unknown;
};

/**
 * The uploader for one attempt, with the upload server's answer recorded.
 *
 * Only the POST to the upload server is wrapped, and only on an object made for
 * this call: vk-io is not patched, and every other step runs through the real
 * instance, reached through the prototype.
 */
function traceVkUploadServer(upload: VkUploader, trace: VkUploadServerTrace): VkUploader {
  return Object.create(upload, {
    upload: {
      value: async (...args: Parameters<VkUploader["upload"]>) => {
        let response: unknown;
        try {
          response = await upload.upload(...args);
        } catch (error) {
          trace.post = "failed";
          throw error;
        }
        trace.post = "answered";
        trace.response = response;
        return response;
      },
    },
  }) as VkUploader;
}

/** Longer values in the upload server's answer are logged by length. */
const UPLOAD_ANSWER_VALUE_SHOWN = 64;

/**
 * Fields of the upload server's answer that the save call takes as credentials.
 * Their values are dropped by name, whatever their length: `hash` is 32
 * characters and a `file` can be short, so a length cutoff lets both through.
 */
const UPLOAD_ANSWER_SECRET_FIELDS = new Set(["file", "photo", "hash"]);

function redactVkUploadAnswerValue(key: string, value: unknown): unknown {
  if (UPLOAD_ANSWER_SECRET_FIELDS.has(key)) {
    return typeof value === "string" ? `<redacted, ${value.length} chars>` : "<redacted>";
  }
  return typeof value === "string" && value.length > UPLOAD_ANSWER_VALUE_SHOWN
    ? `<${value.length} chars>`
    : value;
}

/**
 * The upload server's answer as log fields. `payloadField` is what the save call
 * needs from it: `file` for documents and voice messages, `photo` for photos.
 * Keys, the presence of the payload and a token-shaped error pass at every
 * level; the answer's text is kept at `full` only, as any other text.
 */
function describeVkUploadServerAnswer(
  trace: VkUploadServerTrace,
  payloadField: "file" | "photo",
): Record<string, unknown> {
  if (trace.post !== "answered") {
    return { uploadPost: trace.post };
  }
  const response = trace.response;
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return {
      uploadPost: "answered",
      uploadAnswerType: Array.isArray(response) ? "array" : typeof response,
      // vk-io hands a non-object answer to the save call as it is: a string
      // here is the credential itself, with no field name to drop it by.
      uploadAnswer: typeof response === "string" ? `<${response.length} chars>` : undefined,
    };
  }
  const record = response as Record<string, unknown>;
  const payload = record[payloadField];
  return {
    uploadPost: "answered",
    uploadKeys: Object.keys(record).slice(0, 16),
    uploadHasPayload: payload !== undefined && payload !== null && payload !== "",
    uploadError: typeof record.error === "string" ? record.error : undefined,
    uploadAnswer: JSON.stringify(record, redactVkUploadAnswerValue),
  };
}

function logMediaUploadOutcome(params: {
  kind: MediaUploadKind;
  source: string | Buffer;
  mime?: string;
  bytes?: number;
  attempt: number;
  /** How long this attempt ran before it finished or failed. */
  elapsedMs?: number;
  error?: unknown;
  /** Failure-only fields from the caller, such as the upload server's answer. */
  failureFields?: Record<string, unknown>;
}): void {
  const fields = {
    kind: params.kind,
    source: params.source,
    mime: params.mime,
    bytes: params.bytes,
    attempt: params.attempt,
    elapsedMs: params.elapsedMs,
    // Only on failure, and only the errno-shaped token: it separates a broken
    // connection from a refusal by VK, which the numeric code cannot do.
    errno: params.error ? readVkErrorSystemCode(params.error) : undefined,
    ...(params.error ? params.failureFields : undefined),
  };
  if (params.error) {
    vkDiagFailure("vk upload failed", params.error, fields);
    return;
  }
  vkDiag("vk upload ok", fields);
}

/**
 * Upload queue: one transfer at a time per token.
 *
 * Within a single reply media already goes sequentially (sendPayloadMediaVk
 * awaits every attachment), but separate replies are independent — trailing
 * voice parts, parallel conversations — and reach the upload server at the same
 * time. Keying by token keeps order where the state is shared without making one
 * account wait for another.
 *
 * Retries and the pauses between them are deliberately OUTSIDE the queue:
 * holding the lock while sleeping would stall other uploads for no gain.
 */
const mediaUploadTails = new Map<string, Promise<void>>();


/** Jittered pause: spreads retries of different sends so they do not converge. */
function retryDelayMs(attempt: number): number {
  const base = 250 * attempt;
  return base + Math.floor(Math.random() * base);
}

/**
 * Attachment upload: queued for the transfer, retried on transient failures,
 * with one shared diagnostic. The caller only has to say what it is uploading.
 */
/**
 * Local file size for the log. Byte counts are among the safe fields, but this
 * one was only computed for buffers, leaving a hole for on-disk files exactly
 * where the number tells an empty render from a complete one.
 *
 * Gating lives in the caller, not here: on the happy path the size is measured only
 * when diagnostics are on, so a successful send with `off` still touches no disk;
 * on failure it is measured regardless, because failures are logged at every level
 * and that is exactly where the number tells an empty render from a complete one.
 */
async function localSourceSize(source: string | Buffer): Promise<number | undefined> {
  if (Buffer.isBuffer(source)) {
    return source.byteLength;
  }
  if (describeVkSourceKind(source) !== "local") {
    return undefined;
  }
  try {
    const path = source.startsWith("file://") ? fileURLToPath(source) : source;
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}

async function runMediaUpload<T>(params: {
  kind: MediaUploadKind;
  source: string | Buffer;
  mime?: string;
  token: string;
  /**
   * One attempt. `trace` is new for every attempt, so a failure is never
   * described with an earlier attempt's answer.
   */
  upload: (trace: VkUploadServerTrace) => Promise<T>;
  /**
   * The field the save call needs from the upload server's answer. When set, a
   * failed attempt's log line describes what the upload server did.
   */
  uploadPayloadField?: "file" | "photo";
  /** Per-kind retry policy, when this attachment kind differs from the default. */
  retry?: {
    extraRetryableCodes?: readonly number[];
    extraRetryablePredicate?: (error: unknown) => boolean;
    maxAttempts?: number;
  };
  /** Gateway stop: no queued transfer and no retry starts after it. */
  signal?: AbortSignal;
}): Promise<T> {
  // Happy path keeps its old cost: nothing is measured while diagnostics are off.
  let bytes =
    resolveVkDiagLevel() === "off" ? undefined : await localSourceSize(params.source);
  let attempt = 0;
  return await withVkRetry(
    async () => {
      attempt += 1;
      // Measured per attempt, not per upload: an instant refusal and a transfer
      // that ran for seconds and then failed look identical in the log without
      // it, and they have opposite causes. Three failed attempts once
      // took 11 seconds between them, which is what showed the file was actually
      // being sent.
      const startedAt = Date.now();
      const trace: VkUploadServerTrace = { post: "not-started" };
      try {
        const result = await enqueueKeyedTask({
          tails: mediaUploadTails,
          key: params.token,
          // Checked again when the queue reaches this transfer: the stop
          // may have arrived while it waited behind an earlier upload on
          // the same token.
          task: async () => {
            params.signal?.throwIfAborted();
            return await params.upload(trace);
          },
        });
        logMediaUploadOutcome({
          kind: params.kind,
          source: params.source,
          mime: params.mime,
          bytes,
          attempt,
          elapsedMs: Date.now() - startedAt,
        });
        return result;
      } catch (error) {
        // A failure is logged even at `off`, and the byte count is a safe field —
        // measure it now if the happy path skipped it.
        if (bytes === undefined) {
          bytes = await localSourceSize(params.source);
        }
        logMediaUploadOutcome({
          kind: params.kind,
          source: params.source,
          mime: params.mime,
          bytes,
          attempt,
          elapsedMs: Date.now() - startedAt,
          error,
          failureFields: params.uploadPayloadField
            ? describeVkUploadServerAnswer(trace, params.uploadPayloadField)
            : undefined,
        });
        throw error;
      }
    },
    {
      ...(params.retry ?? { extraRetryablePredicate: isVkTransientFileUndefinedError }),
      signal: params.signal,
    },
  );
}

async function withVkRetry<T>(
  operation: () => Promise<T>,
  opts?: {
    extraRetryableCodes?: readonly number[];
    extraRetryablePredicate?: (error: unknown) => boolean;
    maxAttempts?: number;
    /**
     * Gateway stop, checked before every attempt and cutting the pause short.
     * Without it a retry went out after the stop: "abort" is in the retryable
     * set, so even the stop's own error was replayed.
     */
    signal?: AbortSignal;
  },
): Promise<T> {
  const maxAttempts = opts?.maxAttempts ?? VK_TRANSIENT_RETRY_ATTEMPTS;
  let attempt = 0;
  while (true) {
    opts?.signal?.throwIfAborted();
    try {
      return await operation();
    } catch (error) {
      attempt += 1;
      const code = readVkErrorCode(error);
      const retryable =
        isRetryableVkError(error) ||
        (code !== undefined && (opts?.extraRetryableCodes?.includes(code) ?? false)) ||
        (opts?.extraRetryablePredicate?.(error) ?? false);
      if (attempt >= maxAttempts || !retryable || opts?.signal?.aborted) {
        throw error;
      }
      await sleep(retryDelayMs(attempt), opts?.signal);
    }
  }
}

function getLastSendResult(results: readonly SendVkResult[]): SendVkResult | null {
  return results.length > 0 ? (results[results.length - 1] ?? null) : null;
}

function buildVkUploadSource(params: {
  source: string | Buffer;
  filename?: string;
  contentType?: string;
}): { value: string | Buffer; filename?: string; contentType?: string } {
  return {
    value: params.source,
    ...(params.filename ? { filename: params.filename } : {}),
    ...(params.contentType ? { contentType: params.contentType } : {}),
  };
}

function prepareVkMessageChunks(text: string): VkPreparedFormattedMessage[] {
  return renderVkMarkdownChunks(text, { chunkSize: VK_MESSAGE_TEXT_LIMIT }).filter((chunk) => chunk.text.length > 0);
}

function toPreparedVkMessages(
  message: string | VkPreparedFormattedMessage | undefined,
): VkPreparedFormattedMessage[] {
  if (!message) {
    return [{ text: "" }];
  }
  if (typeof message !== "string") {
    return [message];
  }

  const chunks = prepareVkMessageChunks(message);
  return chunks.length > 0 ? chunks : [{ text: "" }];
}

function resolveVkKeyboard(opts: SendVkOptions): string | undefined {
  if (opts.keyboard) {
    return opts.keyboard;
  }
  return opts.clearKeyboard === true ? buildVkKeyboardRemoval() : buildVkKeyboard(opts.buttons);
}

function dedupeVkMediaReferences(
  refs: VkOutboundMediaReference[],
): VkOutboundMediaReference[] {
  const byUrl = new Map<string, VkOutboundMediaReference>();
  for (const ref of refs) {
    const normalizedUrl = ref.url.trim();
    if (!normalizedUrl) {
      continue;
    }
    const existing = byUrl.get(normalizedUrl);
    if (!existing) {
      byUrl.set(normalizedUrl, { ...ref, url: normalizedUrl });
      continue;
    }
    byUrl.set(normalizedUrl, {
      url: normalizedUrl,
      title: existing.title ?? ref.title,
      mimeType: existing.mimeType ?? ref.mimeType,
    });
  }
  return Array.from(byUrl.values());
}

function resolvePayloadMediaReferences(payload: VkOutboundPayloadLike): VkOutboundMediaReference[] {
  const rawUrls = payload.mediaUrls?.length
    ? payload.mediaUrls
    : payload.mediaUrl
      ? [payload.mediaUrl]
      : [];
  return dedupeVkMediaReferences(
    rawUrls
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((url) => ({ url })),
  );
}

function isLikelyVkMediaReference(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (isHttpUrl(trimmed) || /^data:/i.test(trimmed) || trimmed.startsWith("file://")) {
    return true;
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return true;
  }
  return /\.(?:apng|avif|bmp|gif|heic|heif|jpeg|jpg|png|webp|aac|flac|m4a|mp3|oga|ogg|opus|wav|pdf|mp4|webm)(?:$|[?#])/i.test(
    trimmed,
  );
}

function isLikelyVkAttachmentLinkTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  if (
    trimmed.startsWith("file://") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    /^data:/i.test(trimmed) ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return true;
  }

  return /\.(?:txt|md|json|csv|tsv|log|pdf|doc|docx|xls|xlsx|ppt|pptx|zip|tar|gz|tgz|png|jpg|jpeg|webp|gif|mp3|wav|ogg|opus|mp4|webm)(?:$|[?#])/i.test(
    trimmed,
  );
}

function isLikelyVkAttachmentTitle(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }
  return /\.(?:txt|md|json|csv|tsv|log|pdf|doc|docx|xls|xlsx|ppt|pptx|zip|tar|gz|tgz|png|jpg|jpeg|webp|gif|mp3|wav|ogg|opus|mp4|webm)$/i.test(
    trimmed,
  );
}

function resolveVkMarkdownAttachmentPayload(text: string): {
  text: string;
  mediaRefs: VkOutboundMediaReference[];
  /** The markdown links that were taken out, as written. */
  sources: string[];
} {
  const mediaRefs: VkOutboundMediaReference[] = [];
  const sources: string[] = [];
  const stripped = text.replace(MARKDOWN_LINK_RE, (fullMatch, bang: string, label: string, rawUrl: string) => {
    const candidate = rawUrl.trim();
    const shouldExtract =
      bang === "!"
        ? isLikelyVkMediaReference(candidate)
        : isLikelyVkAttachmentLinkTarget(candidate);

    if (!shouldExtract) {
      return fullMatch;
    }
    const trimmedLabel = label.trim();
    sources.push(fullMatch);
    mediaRefs.push({
      url: candidate,
      ...(bang !== "!" && isLikelyVkAttachmentTitle(trimmedLabel)
        ? { title: trimmedLabel }
        : {}),
    });
    return "";
  });

  const normalizedText = stripped
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return {
    text: normalizedText,
    mediaRefs: dedupeVkMediaReferences(mediaRefs),
    sources,
  };
}

/**
 * Split an answer into its text and the markdown links the send path turns
 * into attachments (`![…](url)`, `[file.pdf](/path)`), exactly as
 * `sendPayloadVk` decides it. For callers that put the text somewhere of their
 * own — the step draft — and still have to deliver the attachments: sending the
 * returned `attachments` joined as a payload's text goes the ordinary way and
 * leaves no caption behind.
 */
export function splitVkMarkdownAttachments(text: string): {
  text: string;
  attachments: string[];
} {
  const parsed = resolveVkMarkdownAttachmentPayload(text);
  return { text: parsed.text, attachments: parsed.sources };
}

function resolveVkPayloadParts(
  payload: VkOutboundPayloadLike,
  opts: SendVkOptions,
): {
  text: string;
  mediaRefs: VkOutboundMediaReference[];
  buttons: VkReplyButtons | undefined;
  replyTo: string | undefined;
  clearKeyboard: boolean;
} {
  const parsedText = resolveVkMarkdownAttachmentPayload(payload.text ?? "");
  const text = parsedText.text;
  const mediaRefs = dedupeVkMediaReferences([
    ...resolvePayloadMediaReferences(payload),
    ...parsedText.mediaRefs,
  ]);
  const buttons = opts.buttons ?? resolveVkButtonsFromPayload(payload);
  const replyTo = payload.replyToId ?? opts.replyTo;
  const clearKeyboard = opts.clearKeyboard === true && !buttons;

  return {
    text,
    mediaRefs,
    buttons,
    replyTo,
    clearKeyboard,
  };
}

function recordOutboundActivity(accountId: string): void {
  getVkRuntime().channel.activity.record({
    channel: "vk",
    accountId,
    direction: "outbound",
    at: Date.now(),
  });
}

async function resolveSendTarget(params: { cfg?: CoreConfig; accountId?: string; to: string }) {
  const runtime = getVkRuntime();
  const cfg = params.cfg ?? readVkRuntimeConfig(runtime);
  const account = resolveVkAccount({ cfg, accountId: params.accountId });
  if (!account.token) {
    throw new Error(describeMissingVkToken(account));
  }

  const normalizedTo = normalizeVkTargetId(params.to);
  const peerId = Number(normalizedTo);
  if (Number.isNaN(peerId)) {
    throw new Error(`Invalid VK peer ID: ${params.to}`);
  }

  return {
    account,
    peerId,
    to: normalizedTo,
  };
}

/**
 * VK's `reply_to` must be a positive message id. OpenClaw can hand us a reply
 * target that is not one (e.g. a proactive `message` tool send), and passing it
 * through as `NaN`/`0` makes VK reject the whole send with "reply_to not
 * integer". Anything that is not a plain positive safe integer is dropped, so
 * the message still goes out, just without a quote.
 */
function parseVkReplyTo(value: string | number | undefined | null): number | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = typeof value === "number" ? String(value) : value.trim();
  if (!/^[0-9]+$/.test(raw)) return undefined;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

async function sendVkApiMessage(params: {
  to: string;
  peerId: number;
  account: ResolvedVkAccount;
  formatted: VkPreparedFormattedMessage;
  attachment?: string;
  opts?: SendVkOptions;
}): Promise<SendVkResult> {
  const vk = getOrCreateVk(params.account.token);
  const keyboard = resolveVkKeyboard(params.opts ?? {});
  const formatData =
    params.formatted.formatData && params.formatted.formatData.items.length > 0
      ? JSON.stringify(params.formatted.formatData)
      : undefined;
  const replyTo = parseVkReplyTo(params.opts?.replyTo);
  const randomId = getRandomId();
  // Every message of every path goes out through here, so this is where a stop
  // is honoured per message: after an upload, between chunks, before a retry.
  const messageId = await withVkRetry(
    async () => {
      return await vk.api.messages.send({
        peer_id: params.peerId,
        message: params.formatted.text,
        random_id: randomId,
        ...(params.attachment ? { attachment: params.attachment } : {}),
        ...(keyboard ? { keyboard } : {}),
        ...(replyTo !== undefined ? { reply_to: replyTo } : {}),
        ...(formatData ? { format_data: formatData } : {}),
      });
    },
    { signal: params.opts?.abortSignal },
  );

  recordOutboundActivity(params.account.accountId);
  return { messageId: String(messageId), chatId: params.to };
}

async function resolveVkGroupId(state: VkClientState): Promise<number | undefined> {
  if (typeof state.groupId === "number") {
    return state.groupId;
  }
  if (!state.groupIdPromise) {
    state.groupIdPromise = state.vk.api.groups
      .getById({})
      .then(({ groups }) => {
        const groupId = groups[0]?.id;
        state.groupId = typeof groupId === "number" ? groupId : undefined;
        state.groupName = groups[0]?.name?.trim() || undefined;
        return state.groupId;
      })
      .catch(() => undefined);
  }
  return await state.groupIdPromise;
}

export function primeVkGroupId(token: string, groupId: number, groupName?: string): void {
  const trimmedToken = token.trim();
  if (!trimmedToken || !Number.isInteger(groupId) || groupId <= 0) {
    return;
  }
  const state = getOrCreateVkState(trimmedToken);
  state.groupId = groupId;
  state.groupName = groupName?.trim() || undefined;
  state.groupIdPromise = Promise.resolve(groupId);
}

/** The community this token speaks for, if it is a community token. */
export async function resolveVkOwnGroup(
  token: string,
): Promise<{ id: number; name?: string } | undefined> {
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    return undefined;
  }
  const state = getOrCreateVkState(trimmedToken);
  const id = await resolveVkGroupId(state);
  return id === undefined ? undefined : { id, name: state.groupName };
}

export async function sendMessageVk(
  to: string,
  text: string,
  opts: SendVkOptions = {},
): Promise<SendVkResult> {
  vkDiag("send text", { to, textLen: (text ?? "").length });
  const parsed = resolveVkMarkdownAttachmentPayload(text);
  const results = await sendPayloadResultsVk({
    to,
    text: parsed.text,
    mediaRefs: parsed.mediaRefs,
    opts,
  });

  return getLastSendResult(results) ?? { messageId: "", chatId: normalizeVkTargetId(to) };
}

/**
 * Sends an attachment with its caption, then any overflow chunks.
 *
 * The three attachment senders (photo, document, voice) ended with the same
 * block: split the caption, put the first chunk on the attachment, send the rest
 * as plain messages. The rule that keyboards belong on the last message and
 * `replyTo` on the first lived in each copy separately, which is how three
 * copies of one invariant drift apart without anyone noticing.
 */
async function sendVkAttachmentWithCaption(params: {
  to: string;
  peerId: number;
  account: ResolvedVkAccount;
  attachment: string;
  text?: string | VkPreparedFormattedMessage;
  opts: SendVkOptions;
}): Promise<SendVkResult> {
  const [firstChunk, ...tailChunks] = toPreparedVkMessages(params.text);
  const firstResult = await sendVkApiMessage({
    to: params.to,
    peerId: params.peerId,
    account: params.account,
    formatted: firstChunk ?? { text: "" },
    attachment: params.attachment,
    opts: {
      ...params.opts,
      // Buttons ride the last message of the reply, so they wait if more chunks
      // are coming.
      buttons: tailChunks.length === 0 ? params.opts.buttons : undefined,
      clearKeyboard: tailChunks.length === 0 ? params.opts.clearKeyboard : undefined,
    },
  });

  if (tailChunks.length === 0) {
    return firstResult;
  }

  const tailResults = await sendMessageChunksVk({
    to: params.to,
    chunks: tailChunks,
    // `replyTo` belongs to the first message only; repeating it would quote the
    // same message on every chunk.
    opts: { ...params.opts, replyTo: undefined },
  });

  return getLastSendResult(tailResults) ?? firstResult;
}

export async function sendPhotoVk(
  to: string,
  photoSource: string | Buffer,
  text?: string | VkPreparedFormattedMessage,
  opts: SendVkOptions = {},
  uploadMeta?: {
    filename?: string;
    contentType?: string;
    /**
     * Whether to retry "photo is undefined" instead of failing immediately. The
     * caller decides whether a failed photo should get another upload attempt
     * before it falls back to a document. Every attempt uses the same bytes.
     */
    retryTransientPhotoErrors?: boolean;
  },
): Promise<SendVkResult> {
  const { account, peerId, to: normalizedTo } = await resolveSendTarget({
    cfg: opts.cfg,
    accountId: opts.accountId,
    to,
  });
  const vk = getOrCreateVk(account.token);
  const local = await materializeVkUploadSource(photoSource, uploadMeta?.filename ?? "photo", opts.abortSignal, "image/");
  photoSource = local.source;
  const attachment = await runMediaUpload({
    kind: "photo",
    source: photoSource,
    mime: uploadMeta?.contentType,
    token: account.token,
    retry:
      uploadMeta?.retryTransientPhotoErrors === true
        ? { extraRetryablePredicate: isVkRetryablePhotoUploadError }
        : undefined,
    signal: opts.abortSignal,
    uploadPayloadField: "photo",
    upload: (trace) =>
      traceVkUploadServer(vk.upload, trace).messagePhoto({
        peer_id: peerId,
        source: buildVkUploadSource({
          source: photoSource,
          filename: uploadMeta?.filename,
          contentType: uploadMeta?.contentType,
        }),
      }),
  }).finally(local.cleanup);
  return await sendVkAttachmentWithCaption({
    to: normalizedTo,
    peerId,
    account,
    attachment: String(attachment),
    text: text,
    opts,
  });
}

export async function sendDocumentVk(
  to: string,
  docSource: string | Buffer,
  title: string,
  text?: string | VkPreparedFormattedMessage,
  opts: SendVkOptions = {},
  uploadMeta?: { contentType?: string },
): Promise<SendVkResult> {
  const { account, peerId, to: normalizedTo } = await resolveSendTarget({
    cfg: opts.cfg,
    accountId: opts.accountId,
    to,
  });
  const vk = getOrCreateVk(account.token);
  const local = await materializeVkUploadSource(docSource, title, opts.abortSignal);
  docSource = local.source;
  const attachment = await runMediaUpload({
    kind: "document",
    source: docSource,
    mime: uploadMeta?.contentType,
    token: account.token,
    signal: opts.abortSignal,
    uploadPayloadField: "file",
    upload: (trace) =>
      traceVkUploadServer(vk.upload, trace).messageDocument({
        peer_id: peerId,
        source: buildVkUploadSource({
          source: docSource,
          filename: title,
          contentType: uploadMeta?.contentType,
        }),
        title,
      }),
  }).finally(local.cleanup);
  return await sendVkAttachmentWithCaption({
    to: normalizedTo,
    peerId,
    account,
    attachment: String(attachment),
    text: text,
    opts,
  });
}

/** Why a remote download was refused; logged as a token, never with the URL. */
type VkRemoteMediaRejection = "unavailable" | "unsafe-url" | "content-type" | "too-large" | "empty" | "timeout";

type VkRemoteMediaRead = { ok: true; bytes: number } | { ok: false; reason: VkRemoteMediaRejection };

function readRejection(read: VkRemoteMediaRead): VkRemoteMediaRejection | null {
  return read.ok ? null : read.reason;
}

/**
 * Streams a remote media body with a byte ceiling, handing chunks to `sink`.
 *
 * The SDK checks every destination and redirect and pins DNS for the connection.
 * Media streams straight to disk so queued uploads do not hold entire files
 * in memory while waiting for another transfer to finish.
 *
 * A refusal says why, because the caller must tell a policy refusal apart from
 * "not a remote source": the former ends the media path, and the URL is never
 * handed to vk-io afterwards. A cancellation through `opts.signal` is rethrown.
 */
async function streamBoundedRemoteMedia(
  url: string,
  opts: { maxBytes: number; contentTypePrefix?: string; signal?: AbortSignal },
  sink: (chunk: Buffer) => Promise<void> | void,
): Promise<VkRemoteMediaRead> {
  if (typeof fetch !== "function") {
    return { ok: false, reason: "unavailable" };
  }
  opts.signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(VK_REMOTE_MEDIA_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let guarded: Awaited<ReturnType<typeof fetchWithSsrFGuard>> | undefined;
  try {
    guarded = await fetchWithSsrFGuard({ url, signal, mode: "strict", pinDns: true });
    const { response } = guarded;
    if (!response.ok || !response.body) {
      return { ok: false, reason: "unavailable" };
    }
    if (opts.contentTypePrefix) {
      const contentType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (contentType && !contentType.startsWith(opts.contentTypePrefix)) {
        return { ok: false, reason: "content-type" };
      }
    }
    // The declared size is a cheap early exit; the counter below is what
    // actually enforces the ceiling, since the header can lie or be absent.
    const declared = Number(response.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > opts.maxBytes) {
      return { ok: false, reason: "too-large" };
    }
    let total = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > opts.maxBytes) {
        return { ok: false, reason: "too-large" };
      }
      await sink(Buffer.from(chunk));
    }
    return total > 0 ? { ok: true, bytes: total } : { ok: false, reason: "empty" };
  } catch (error) {
    if (opts.signal?.aborted) {
      throw error;
    }
    return {
      ok: false,
      reason: error instanceof SsrFBlockedError ? "unsafe-url" : timeout.aborted ? "timeout" : "unavailable",
    };
  } finally {
    await guarded?.release();
  }
}

/**
 * A local file ffmpeg can open for `audioSource`, with its cleanup.
 *
 * Three outcomes, and the caller must tell them apart:
 * - `local`: a path to measure and, if needed, split;
 * - `unsupported`: not something we download or copy (a data URI, `file://`, or
 *   a buffer we could not spill to disk) — the source itself goes to vk-io;
 * - `rejected`: a remote download refused by policy. This one ends the media
 *   path: handing the URL to vk-io would fetch the very bytes just refused.
 */
type VkDownloadedMediaFile =
  | { kind: "local"; path: string; cleanup: () => Promise<void> }
  | { kind: "rejected"; reason: VkRemoteMediaRejection };

type VkLocalAudioFile = VkDownloadedMediaFile | { kind: "unsupported" };

/** A bounded local copy, shared by every remote upload path. */
async function downloadVkRemoteMediaFile(
  url: string,
  title: string,
  signal?: AbortSignal,
  contentTypePrefix?: string,
): Promise<VkDownloadedMediaFile> {
  signal?.throwIfAborted();
  let dir: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "vk-media-src-"));
  } catch {
    return { kind: "rejected", reason: "unavailable" };
  }
  // Keep the display title in upload metadata, not in the local path. A short
  // portable extension preserves the container ffmpeg uses for audio splits.
  const extension = extname(title);
  const safeExtension = /^\.[a-z0-9]{1,10}$/i.test(extension) ? extension : "";
  const path = join(dir, `source${safeExtension}`);
  const cleanup = async () => {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  };
  const handle = await open(path, "w").catch(() => null);
  if (!handle) {
    await cleanup();
    return { kind: "rejected", reason: "unavailable" };
  }
  const read = await streamBoundedRemoteMedia(
    url,
    { maxBytes: getVkRemoteMediaMaxBytes(), signal, contentTypePrefix },
    async (chunk) => {
      await handle.writeFile(chunk);
    },
  ).catch(async (error: unknown) => {
    await handle.close().catch(() => {});
    await cleanup();
    throw error;
  });
  await handle.close().catch(() => {});
  const rejection = readRejection(read);
  if (rejection) {
    await cleanup();
    return { kind: "rejected", reason: rejection };
  }
  return { kind: "local", path, cleanup };
}

async function materializeLocalAudioFile(
  audioSource: string | Buffer,
  title: string,
  signal?: AbortSignal,
): Promise<VkLocalAudioFile> {
  if (Buffer.isBuffer(audioSource)) {
    let dir: string;
    try {
      dir = await mkdtemp(join(tmpdir(), "vk-voice-src-"));
    } catch {
      return { kind: "unsupported" };
    }
    try {
      const safeName = title.replace(/[\\/]/g, "_") || "voice.ogg";
      const path = join(dir, safeName);
      await writeFile(path, audioSource);
      return {
        kind: "local",
        path,
        cleanup: async () => {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        },
      };
    } catch {
      // The directory was created but the write failed — clean up after
      // ourselves. This path used to leave an empty directory in /tmp per
      // failure.
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      return { kind: "unsupported" };
    }
  }

  // The same guarded, bounded download used for photos and documents also
  // gives ffmpeg a local file to measure and split.
  if (isHttpUrl(audioSource)) {
    return await downloadVkRemoteMediaFile(audioSource, title, signal);
  }

  // data: and file:// are left alone: the first is already in memory and arrives
  // as a buffer, the second the core expands into a plain path before us.
  if (/^data:/i.test(audioSource) || audioSource.startsWith("file://")) {
    return { kind: "unsupported" };
  }
  return { kind: "local", path: audioSource, cleanup: async () => {} };
}

async function uploadVkAudioMessage(params: {
  vk: VK;
  token: string;
  peerId: number;
  source: string | Buffer;
  filename: string;
  contentType?: string;
  signal?: AbortSignal;
}): Promise<string> {
  // Guard against an invalid peer_id (would surface from VK as a misleading
  // error 15 "access denied … with current scopes", even though the token's
  // scopes are fine). Fail loud and accurate instead.
  if (!Number.isFinite(params.peerId) || params.peerId <= 0) {
    vkDiagFailure("audio upload aborted: invalid peer", null, {
      peerId: params.peerId,
      filename: params.filename,
    });
    throw new Error(
      `VK audio upload aborted: invalid peer_id (${JSON.stringify(params.peerId)}); peer_id is required for audio_message uploads`,
    );
  }
  vkDiag("audio upload start", {
    source: params.source,
    mime: params.contentType,
    peerId: params.peerId,
    filename: params.filename,
  });
  // The retry targets EXACTLY the upload-server request, not the whole upload.
  //
  // Under load `docs.getMessagesUploadServer(type=audio_message)` returns
  // code=15 transiently (measured: ~20% versus zero when sending sequentially),
  // and a repeat request goes through. Wrapping the whole pipeline (get server →
  // upload → save) in a retry would be wrong: a genuine permission failure is
  // permanent, and a retry after a successful upload can create the document
  // twice.
  //
  // The address is fetched for EVERY upload attempt rather than once: VK's
  // upload_url is short-lived and effectively single-use, so replaying multipart
  // against a spent address would always fail and the "file is undefined" retry
  // would be pointless.
  const requestUploadUrl = (): Promise<string> =>
    withVkRetry(
      async () => {
        const server = (await params.vk.api.docs.getMessagesUploadServer({
          type: "audio_message",
          peer_id: params.peerId,
        })) as { upload_url?: string };
        if (!server?.upload_url) {
          throw new Error("VK audio upload: getMessagesUploadServer returned no upload_url");
        }
        return server.upload_url;
      },
      { extraRetryableCodes: [15], signal: params.signal },
    );

  const attachment = await runMediaUpload({
    kind: "audio",
    source: params.source,
    mime: params.contentType,
    token: params.token,
    uploadPayloadField: "file",
    upload: async (trace) => {
      const uploadUrl = await requestUploadUrl();
      // The address request is a round trip of its own; a stop during it must
      // not be followed by the transfer.
      params.signal?.throwIfAborted();
      return await traceVkUploadServer(params.vk.upload, trace).audioMessage({
        peer_id: params.peerId,
        source: {
          uploadUrl,
          values: [
            buildVkUploadSource({
              source: params.source,
              filename: params.filename,
              contentType: params.contentType,
            }),
          ],
        },
        title: params.filename,
      });
    },
    // A truncated multipart transfer (code=100 "file is undefined") is retried:
    // the file never reached VK, so there can be no duplicate.
    retry: { extraRetryablePredicate: isVkTransientFileUndefinedError },
    signal: params.signal,
  });
  return String(attachment);
}

/** Duration, or null when it cannot be measured; a cancellation is rethrown. */
async function measureAudioMs(path: string, signal?: AbortSignal): Promise<number | null> {
  try {
    return await probeAudioDurationMs(path, signal);
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    return null;
  }
}

/**
 * A source measured over the voice limit never goes out as a single voice
 * message again: VK would reject it exactly as it rejected the original. Either
 * a fully validated split is delivered, or the original goes as a document.
 *
 * The two outcomes that are neither: a cancellation, which ends the path with
 * nothing sent, and a failure after the first voice message reached the
 * recipient, which is reported as a partial delivery rather than papered over
 * with a document on top.
 */
async function sendOverLimitAudio(params: {
  to: string;
  peerId: number;
  account: ResolvedVkAccount;
  vk: VK;
  path: string;
  measuredMs: number;
  maxMs: number;
  title: string;
  contentType?: string;
  text?: string | VkPreparedFormattedMessage;
  firstChunk?: VkPreparedFormattedMessage;
  tailChunks: VkPreparedFormattedMessage[];
  opts: SendVkOptions;
}): Promise<SendVkResult> {
  const signal = params.opts.abortSignal;
  let segments: string[] = [];
  try {
    segments = await splitAudioAtSilence(params.path, params.maxMs, {
      knownDurationMs: params.measuredMs,
      signal,
    });
  } catch {
    // A failed split; whether it was a stop is checked below.
  }
  if (signal?.aborted) {
    // The stop arrived while ffmpeg was cutting: nothing is uploaded, and what
    // it produced is not left behind in the temp dir.
    await cleanupAudioSegments(segments);
    signal.throwIfAborted();
  }

  if (segments.length >= 2) {
    try {
      return await sendVkAudioSegments({
        to: params.to,
        peerId: params.peerId,
        account: params.account,
        vk: params.vk,
        segments,
        contentType: params.contentType,
        firstChunk: params.firstChunk,
        tailChunks: params.tailChunks,
        opts: params.opts,
      });
    } catch (error) {
      if (isDeliveryStop(error, signal)) {
        throw error;
      }
      // Every upload happens before the first send, and a send VK may have
      // accepted does not get here, so a failure here means nothing has
      // reached the recipient — the document below is a replacement, not a
      // duplicate.
      vkDiagFailure("voice segments failed before delivery", error, {
        segments: segments.length,
      });
    } finally {
      await cleanupAudioSegments(segments);
    }
  }

  signal?.throwIfAborted();
  vkDiag("voice over limit, sending document", {
    measuredMs: params.measuredMs,
    maxMs: params.maxMs,
    segments: segments.length,
  });
  return await sendDocumentVk(params.to, params.path, params.title, params.text, params.opts, {
    contentType: params.contentType,
  });
}

export async function sendAudioMessageVk(
  to: string,
  audioSource: string | Buffer,
  title: string,
  text?: string | VkPreparedFormattedMessage,
  opts: SendVkOptions = {},
  uploadMeta?: { contentType?: string },
): Promise<SendVkResult> {
  const { account, peerId, to: normalizedTo } = await resolveSendTarget({
    cfg: opts.cfg,
    accountId: opts.accountId,
    to,
  });
  const vk = getOrCreateVk(account.token);
  const [firstChunk, ...tailChunks] = toPreparedVkMessages(text);

  // ── Measure, and take an over-limit source off the voice path ─────────────
  const signal = opts.abortSignal;
  const local = await materializeLocalAudioFile(audioSource, title, signal);
  if (local.kind === "rejected") {
    // The refusal is the end of this media path. The URL is not handed to
    // vk-io: that would fetch the very bytes the ceiling just refused.
    vkDiagFailure("audio source rejected", null, { source: audioSource, reason: local.reason });
    throw new VkMediaRejectedError(local.reason);
  }
  // Source for a single send. For a URL this is the file we downloaded, not the
  // URL itself: otherwise vk-io would pull the same bytes a second time — we
  // already fetched them to measure the duration.
  let uploadSource: string | Buffer = audioSource;
  let uploadCleanup: (() => Promise<void>) | null = null;
  if (local.kind === "local") {
    let handedOver = false;
    try {
      const maxMs = getVkAudioMessageMaxMs();
      const measuredMs = await measureAudioMs(local.path, signal);
      signal?.throwIfAborted();
      if (measuredMs !== null && measuredMs > maxMs) {
        return await sendOverLimitAudio({
          to: normalizedTo,
          peerId,
          account,
          vk,
          path: local.path,
          measuredMs,
          maxMs,
          title,
          contentType: uploadMeta?.contentType,
          text,
          firstChunk,
          tailChunks,
          opts,
        });
      }
      if (typeof audioSource === "string" && isHttpUrl(audioSource)) {
        // Keep the download until the send finishes, then clean it up.
        uploadSource = local.path;
        uploadCleanup = local.cleanup;
        handedOver = true;
      }
    } finally {
      if (!handedOver) {
        await local.cleanup();
      }
    }
  }

  // ── Single-message path (short audio, or a source we neither copy nor measure) ─
  // A stop during the upload is honoured by the send below.
  const attachment = await uploadVkAudioMessage({
    vk,
    token: account.token,
    peerId,
    source: uploadSource,
    filename: title,
    contentType: uploadMeta?.contentType,
    signal,
  }).finally(async () => {
    await uploadCleanup?.();
  });
  // No fallback after a send with no answer from VK: see VkSendOutcomeUnknownError.
  const firstResult = await sendVkApiMessage({
    to: normalizedTo,
    peerId,
    account,
    formatted: firstChunk ?? { text: "" },
    attachment,
    opts: {
      ...opts,
      buttons: tailChunks.length === 0 ? opts.buttons : undefined,
      clearKeyboard: tailChunks.length === 0 ? opts.clearKeyboard : undefined,
    },
  }).catch((error: unknown) => {
    throw voiceSendFailure(error, signal);
  });

  if (tailChunks.length === 0) {
    return firstResult;
  }

  const tailResults = await sendMessageChunksVk({
    to: normalizedTo,
    chunks: tailChunks,
    opts: {
      ...opts,
      replyTo: undefined,
    },
  });

  return getLastSendResult(tailResults) ?? firstResult;
}

/**
 * Sends N audio segments as separate VK voice messages in order, then the
 * remaining text chunks. The first text chunk + replyTo ride the first voice;
 * buttons/clearKeyboard apply only to the very last sent message.
 */
/** Segment file extension: after `-c copy` the container stays as it was. */
async function sendVkAudioSegments(params: {
  to: string;
  peerId: number;
  account: ResolvedVkAccount;
  vk: VK;
  segments: readonly string[];
  contentType?: string;
  firstChunk?: VkPreparedFormattedMessage;
  tailChunks: VkPreparedFormattedMessage[];
  opts: SendVkOptions;
}): Promise<SendVkResult> {
  const { segments, tailChunks, opts } = params;
  const hasTail = tailChunks.length > 0;
  const results: SendVkResult[] = [];

  // Upload ALL segments first, and only then send them.
  //
  // Each segment used to be sent right after its own upload, so a failure on the
  // second left the recipient with a truncated answer: the first half of the
  // phrase delivered, the second never coming. Uploading shows the recipient
  // nothing, so its failure can be handled as a whole — and the caller then
  // falls back to sending a single file.
  const signal = opts.abortSignal;
  const attachments: string[] = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index] as string;
    signal?.throwIfAborted();
    attachments.push(
      await uploadVkAudioMessage({
        vk: params.vk,
        token: params.account.token,
        peerId: params.peerId,
        source: segment,
        // Take the extension from the segment itself: splitting uses `-c copy`,
        // so the container stays as it was, and naming an mp3 segment ".ogg"
        // would lie to VK about the format.
        filename: `voice-${String(index + 1).padStart(2, "0")}${audioFileExtension(segment)}`,
        contentType: params.contentType,
        signal,
      }),
    );
  }

  // From the first send on, a failure is a partial delivery: the uploads were
  // atomic as a group, the sends are not, and a reply that reached the
  // recipient in part must be reported as such — not replayed, not counted
  // as delivered.
  const total = segments.length + tailChunks.length;
  const partial = (error: unknown): Error =>
    results.length > 0 ? new VkPartialDeliveryError(results.length, total, error) : (error as Error);
  const stopIfAborted = (): void => {
    if (signal?.aborted) {
      throw partial(signal.reason ?? new DOMException("aborted", "AbortError"));
    }
  };

  for (let index = 0; index < segments.length; index += 1) {
    const isFirst = index === 0;
    const isLastSegment = index === segments.length - 1;
    const applyKeyboard = isLastSegment && !hasTail;
    const attachment = attachments[index] as string;

    stopIfAborted();
    try {
      results.push(
        await sendVkApiMessage({
          to: params.to,
          peerId: params.peerId,
          account: params.account,
          formatted: isFirst ? params.firstChunk ?? { text: "" } : { text: "" },
          attachment,
          opts: {
            ...opts,
            replyTo: isFirst ? opts.replyTo : undefined,
            buttons: applyKeyboard ? opts.buttons : undefined,
            clearKeyboard: applyKeyboard ? opts.clearKeyboard : undefined,
          },
        }),
      );
    } catch (error) {
      // Partial delivery wins when something already went out; otherwise a
      // send with no answer from VK still keeps the document fallback away.
      throw partial(voiceSendFailure(error, signal));
    }
  }

  if (hasTail) {
    stopIfAborted();
    try {
      // Counted per chunk, not on return: a stop between tail chunks must
      // report the chunks that already went out as delivered.
      await sendMessageChunksVk({
        to: params.to,
        chunks: tailChunks,
        opts: {
          ...opts,
          replyTo: undefined,
        },
        onSent: (result) => {
          results.push(result);
        },
      });
    } catch (error) {
      throw partial(error);
    }
  }

  return getLastSendResult(results) ?? { messageId: "", chatId: params.to };
}

export async function sendFormattedTextVk(
  to: string,
  text: string,
  opts: SendVkOptions = {},
): Promise<SendVkResult[]> {
  const parsed = resolveVkMarkdownAttachmentPayload(text);
  return await sendPayloadResultsVk({
    to,
    text: parsed.text,
    mediaRefs: parsed.mediaRefs,
    opts,
  });
}

export async function sendFormattedMediaVk(
  to: string,
  text: string,
  mediaUrl: string,
  opts: SendVkOptions = {},
): Promise<SendVkResult> {
  vkDiag("send media", { to, mediaUrl, textLen: (text ?? "").length });
  const result = await sendPayloadVk(
    to,
    {
      text,
      mediaUrl,
    },
    opts,
  );
  if (!result) {
    throw new Error("VK formatted media delivery produced no result");
  }
  return result;
}

// With community tokens, VK can reject these direct calls in chats even when
// the same call succeeds through execute without group_id.
async function executeVkChatAction(
  vk: VK,
  method: "setActivity" | "deleteReaction",
  params: Params.MessagesSetActivityParams | Params.MessagesDeleteReactionParams,
): Promise<void> {
  const code = `return API.messages.${method}(${JSON.stringify(params)});`;
  await withVkRetry(async () => {
    const { response, errors } = await vk.api.execute<unknown>({ code });
    // We need to handle "execute" method (VKScript) errors:
    // vk-io doesn't throw them directly, and creating another PR in vk-io
    // just for this is just silly
    if (errors.length > 0)
      throw errors[0];
    if (response !== 1)
      throw new Error(`VK execute did not confirm messages.${method}`);
  });
}

export async function sendTypingVk(to: string, account: ResolvedVkAccount): Promise<void> {
  if (!account.token) {
    return;
  }

  const peerId = Number(normalizeVkTargetId(to));
  if (Number.isNaN(peerId)) {
    return;
  }

  const state = getOrCreateVkState(account.token);

  if (isVkGroupPeerId(peerId))
    return executeVkChatAction(state.vk, "setActivity", { peer_id: peerId, type: "typing" });

  const groupId = await resolveVkGroupId(state);

  await withVkRetry(async () => {
    await state.vk.api.messages.setActivity({
      peer_id: peerId,
      type: "typing",
      ...(typeof groupId === "number" ? { group_id: groupId } : {}),
    });
  });
}

export async function markMessageReadVk(
  to: string,
  messageId: string,
  account: ResolvedVkAccount,
): Promise<void> {
  if (!account.token) {
    return;
  }

  const peerId = Number(normalizeVkTargetId(to));
  const startMessageId = Number(messageId);
  if (Number.isNaN(peerId) || Number.isNaN(startMessageId)) {
    return;
  }

  const vk = getOrCreateVk(account.token);
  await withVkRetry(async () => {
    await vk.api.messages.markAsRead({
      peer_id: peerId,
      start_message_id: startMessageId,
      mark_conversation_as_read: true,
    });
  });
}

// VK reaction id catalog as returned by messages.getReactionsAssets (16 items):
//   1=❤️ 2=🔥 3=😂 4=👍 5=💩 6=⁉️ 7=😭 8=😡
//   9=👎 10=👌 11=😄 12=🤔 13=🙏 14=😘 15=😍 16=🎉
const VK_REACTION_ID_DEFAULT = 4; // 👍

const VK_REACTION_ID_BY_EMOJI: Readonly<Record<string, number>> = {
  "❤️": 1,
  "❤": 1,
  "🔥": 2,
  "😂": 3,
  "🤣": 3,
  "👍": 4,
  "💩": 5,
  "⁉️": 6,
  "⁉": 6,
  "😭": 7,
  "😡": 8,
  "👎": 9,
  "👌": 10,
  "😄": 11,
  "🤔": 12,
  "🙏": 13,
  "😘": 14,
  "😍": 15,
  "🎉": 16,
};

export function mapEmojiToVkReactionId(emoji: string): number {
  return VK_REACTION_ID_BY_EMOJI[emoji] ?? VK_REACTION_ID_DEFAULT;
}

export async function sendReactionVk(
  to: string,
  cmid: number,
  emoji: string,
  account: ResolvedVkAccount,
): Promise<boolean> {
  if (!account.token) {
    return false;
  }
  const peerId = Number(normalizeVkTargetId(to));
  if (Number.isNaN(peerId) || !Number.isFinite(cmid)) {
    return false;
  }
  const reactionId = mapEmojiToVkReactionId(emoji);
  const vk = getOrCreateVk(account.token);
  await withVkRetry(async () => {
    await vk.api.messages.sendReaction({
      peer_id: peerId,
      cmid,
      reaction_id: reactionId,
    });
  });
  return true;
}

export async function deleteReactionVk(
  to: string,
  cmid: number,
  account: ResolvedVkAccount,
): Promise<void> {
  if (!account.token) {
    return;
  }
  const peerId = Number(normalizeVkTargetId(to));
  if (Number.isNaN(peerId) || !Number.isFinite(cmid)) {
    return;
  }
  const vk = getOrCreateVk(account.token);

  if (isVkGroupPeerId(peerId))
    return executeVkChatAction(vk, "deleteReaction", { peer_id: peerId, cmid });

  await withVkRetry(async () => {
    await vk.api.messages.deleteReaction({
      peer_id: peerId,
      cmid,
    });
  });
}

/**
 * Edit an already-sent bot message in place. Used by the step-progress draft
 * (progress-draft.ts) to rewrite a single "live" message with the running list
 * of execution steps. `messageId` is the value returned as `SendVkResult.messageId`
 * (the message_id from messages.send). Returns false when the account/target is
 * unusable so the caller can fall back to a fresh send.
 */
export async function editMessageVk(
  to: string,
  messageId: number,
  text: string,
  account: ResolvedVkAccount,
  opts: { formatData?: VkPreparedFormattedMessage["formatData"]; keyboard?: string } = {},
): Promise<boolean> {
  if (!account.token) {
    return false;
  }
  const peerId = Number(normalizeVkTargetId(to));
  if (Number.isNaN(peerId) || !Number.isFinite(messageId) || messageId <= 0) {
    return false;
  }
  const vk = getOrCreateVk(account.token);
  const editParams: Record<string, unknown> = {
    peer_id: peerId,
    message_id: messageId,
    message: text,
    keep_forward_messages: 1,
    keep_snippets: 1,
  };
  // format_data carries VK's rich-text runs (markdown). It is a real messages.edit
  // param but not typed by vk-io, so build the params loosely and cast on the call.
  if (opts.formatData && opts.formatData.items.length > 0) {
    editParams.format_data = JSON.stringify(opts.formatData);
  }
  if (opts.keyboard) {
    editParams.keyboard = opts.keyboard;
  }
  await withVkRetry(async () => {
    await vk.api.messages.edit(
      editParams as unknown as Parameters<typeof vk.api.messages.edit>[0],
    );
  });
  return true;
}

/**
 * Delete a bot message the plugin previously sent (e.g. drop the progress draft
 * when the final answer is delivered as a separate message). Transient VK
 * errors are retried; anything else is thrown to the caller, which treats the
 * delete as best-effort and never lets it block delivery.
 */
export async function deleteMessageVk(
  to: string,
  messageId: number,
  account: ResolvedVkAccount,
): Promise<void> {
  if (!account.token) {
    return;
  }
  const peerId = Number(normalizeVkTargetId(to));
  if (Number.isNaN(peerId) || !Number.isFinite(messageId) || messageId <= 0) {
    return;
  }
  const vk = getOrCreateVk(account.token);
  await withVkRetry(async () => {
    await vk.api.messages.delete({
      peer_id: peerId,
      message_ids: [messageId],
      delete_for_all: 1,
    });
  });
}

async function sendMessageChunksVk(params: {
  to: string;
  chunks: VkPreparedFormattedMessage[];
  opts: SendVkOptions;
  /** Called after each delivered chunk, for callers that report partial delivery. */
  onSent?: (result: SendVkResult) => void;
}): Promise<SendVkResult[]> {
  const { account, peerId, to: normalizedTo } = await resolveSendTarget({
    cfg: params.opts.cfg,
    accountId: params.opts.accountId,
    to: params.to,
  });

  const results: SendVkResult[] = [];
  for (let index = 0; index < params.chunks.length; index += 1) {
    const chunk = params.chunks[index];
    if (!chunk || !chunk.text) {
      continue;
    }
    const isLast = index === params.chunks.length - 1;
    const result = await sendVkApiMessage({
      to: normalizedTo,
      peerId,
      account,
      formatted: chunk,
      opts: {
        ...params.opts,
        replyTo: index === 0 ? params.opts.replyTo : undefined,
        buttons: isLast ? params.opts.buttons : undefined,
        clearKeyboard: isLast ? params.opts.clearKeyboard : undefined,
        keyboard: isLast ? params.opts.keyboard : undefined,
      },
    });
    results.push(result);
    params.onSent?.(result);
  }
  return results;
}

async function sendResolvedMediaVk(params: {
  to: string;
  media: VkOutboundMediaReference;
  caption?: VkPreparedFormattedMessage;
  opts: SendVkOptions;
}): Promise<SendVkResult> {
  const media = await loadVkOutboundMedia({
    mediaUrl: params.media.url,
    mediaLocalRoots: params.opts.mediaLocalRoots,
    forceDocument: params.opts.forceDocument,
    preferredName: params.media.title,
    preferredMimeType: params.media.mimeType,
    abortSignal: params.opts.abortSignal,
  });
  const sourceUrl = isHttpUrl(media.mediaUrl) ? media.mediaUrl : undefined;

  const sendSourceUrlFallback = async (): Promise<SendVkResult> => {
    if (!sourceUrl) {
      const captionText = params.caption?.text.trim();
      const fallbackText = captionText
        ? `${captionText}\n${VK_MEDIA_SCOPE_FALLBACK_NOTICE}`
        : VK_MEDIA_SCOPE_FALLBACK_NOTICE;
      return await sendMessageVk(params.to, fallbackText, params.opts);
    }
    const captionText = params.caption?.text.trim();
    const fallbackText = captionText ? `${captionText}\n${sourceUrl}` : sourceUrl;
    return await sendMessageVk(params.to, fallbackText, params.opts);
  };

  if (media.kind === "image") {
    let local: Awaited<ReturnType<typeof materializeVkUploadSource>>;
    try {
      local = await materializeVkUploadSource(media.source, media.title, params.opts.abortSignal, "image/");
    } catch (error) {
      if (isDeliveryStop(error, params.opts.abortSignal) || !(error instanceof VkMediaRejectedError)) {
        throw error;
      }
      return await sendSourceUrlFallback();
    }
    // Keep one local copy alive across retries and the document fallback.
    try {
      let photoError: unknown;
      try {
        return await sendPhotoVk(params.to, local.source, params.caption, params.opts, {
          filename: media.title,
          contentType: media.mimeType,
          retryTransientPhotoErrors: true,
        });
      } catch (error) {
        photoError = error;
      }

      if (!isVkImageUploadFallbackError(photoError)) {
        throw photoError;
      }
      try {
        return await sendDocumentVk(params.to, local.source, media.title, params.caption, params.opts, {
          contentType: media.mimeType,
        });
      } catch (documentError) {
        if (!isVkImageUploadFallbackError(documentError)) {
          throw documentError;
        }
        return await sendSourceUrlFallback();
      }
    } finally {
      await local.cleanup();
    }
  }
  if (media.kind === "audio_message") {
    try {
      return await sendAudioMessageVk(params.to, media.source, media.title, params.caption, params.opts, {
        contentType: media.mimeType,
      });
    } catch (audioError) {
      if (isDeliveryStop(audioError, params.opts.abortSignal)) {
        // A stop ends the path with nothing more sent, and neither a reply
        // that reached the recipient in part nor a voice message VK may
        // already have accepted is re-sent as text on top of it.
        throw audioError;
      }
      // Voice is best-effort: log the *real* VK error (code/message) for
      // diagnosis, then fall back to text rather than dropping the reply or
      // mislabelling it as a scopes problem.
      vkDiagFailure("audio send failed", audioError, {
        to: params.to,
        scopeDenied: isVkScopeDeniedError(audioError),
      });
      return await sendSourceUrlFallback();
    }
  }
  try {
    return await sendDocumentVk(params.to, media.source, media.title, params.caption, params.opts, {
      contentType: media.mimeType,
    });
  } catch (documentError) {
    if (!isVkScopeDeniedError(documentError)) {
      throw documentError;
    }
    return await sendSourceUrlFallback();
  }
}

async function sendPayloadMediaVk(params: {
  to: string;
  mediaRefs: VkOutboundMediaReference[];
  text: string;
  opts: SendVkOptions;
}): Promise<SendVkResult[]> {
  const textChunks = prepareVkMessageChunks(params.text);
  let firstCaption = textChunks.shift();
  const results: SendVkResult[] = [];

  for (let index = 0; index < params.mediaRefs.length; index += 1) {
    const mediaRef = params.mediaRefs[index];
    const isLastMedia = index === params.mediaRefs.length - 1;
    const shouldApplyKeyboard = isLastMedia && textChunks.length === 0;
    const result = await sendResolvedMediaVk({
      to: params.to,
      media: mediaRef as VkOutboundMediaReference,
      caption: firstCaption,
      opts: {
        ...params.opts,
        replyTo: index === 0 ? params.opts.replyTo : undefined,
        buttons: shouldApplyKeyboard ? params.opts.buttons : undefined,
        clearKeyboard: shouldApplyKeyboard ? params.opts.clearKeyboard : undefined,
      },
    });
    // Closes the send-path trace: the upload reported above, and here we see
    // whether the attachment made it into the message. Without this, "the image
    // did not arrive" is indistinguishable from "the image was never sent".
    vkDiag("media sent", {
      index: index + 1,
      total: params.mediaRefs.length,
      messageId: result.messageId || null,
    });
    results.push(result);
    firstCaption = undefined;
  }

  if (textChunks.length > 0) {
    const textResults = await sendMessageChunksVk({
      to: params.to,
      chunks: textChunks,
      opts: {
        ...params.opts,
        replyTo: undefined,
      },
    });
    results.push(...textResults);
  }

  return results;
}

async function sendPayloadResultsVk(params: {
  to: string;
  text: string;
  mediaRefs: VkOutboundMediaReference[];
  opts: SendVkOptions;
}): Promise<SendVkResult[]> {
  if (!params.text && params.mediaRefs.length === 0) {
    return [];
  }

  if (params.mediaRefs.length > 0) {
    return await sendPayloadMediaVk(params);
  }

  return await sendMessageChunksVk({
    to: params.to,
    chunks: prepareVkMessageChunks(params.text),
    opts: params.opts,
  });
}

/**
 * The status line appended to a finished question, within VK's message limit.
 *
 * It goes at the end, so the rich-text runs of the question keep their
 * offsets. When the two no longer fit, the question text gives way, and runs
 * that would point past its new end are dropped rather than sent broken.
 */
export function appendVkQuestionStatus(
  message: VkPreparedFormattedMessage,
  status: string,
): VkPreparedFormattedMessage {
  const separator = "\n\n";
  const room = VK_MESSAGE_TEXT_LIMIT - separator.length - status.length;
  const truncated = message.text.length > room;
  const body = truncated ? message.text.slice(0, Math.max(0, room - 1)) : message.text;
  const items =
    message.formatData?.items.filter((item) => item.offset + item.length <= body.length) ?? [];
  return {
    text: `${body}${truncated ? "…" : ""}${separator}${status}`,
    ...(items.length > 0 ? { formatData: { version: 1 as const, items } } : {}),
  };
}

/**
 * A question from the core: its text, and under it one button per option.
 *
 * The keyboard goes on the last message of the prompt, and that message is
 * handed to the core's question runtime: when the question is answered,
 * expires or is cancelled, the core calls `finalize` with a status line, and
 * the message is edited to carry it. The edit sends an empty inline keyboard,
 * so the buttons go away and a finished question cannot be pressed again.
 *
 * Without the runtime (a core older than 2026.9.6) the prompt goes out as plain
 * text, exactly as before.
 */
async function sendVkQuestionPayload(params: {
  to: string;
  text: string;
  question: VkQuestionPrompt;
  opts: SendVkOptions;
}): Promise<SendVkResult | null> {
  const runtime = await loadVkQuestionRuntime();
  const { account, peerId } = await resolveSendTarget({
    cfg: params.opts.cfg,
    accountId: params.opts.accountId,
    to: params.to,
  });
  const accountId = account.accountId;
  // A group chat answers by buttons only: a typed message there is never taken
  // as an answer (see `inbound.ts`), so "Свой вариант" would lead nowhere.
  const inGroup = isVkGroupPeerId(peerId);
  const question = inGroup ? { ...params.question, customInput: false } : params.question;
  const keyboard = runtime ? buildVkQuestionKeyboard(question) : undefined;
  // The turn waiting on this question moves its step draft out of the way
  // first, so the question is the last message and what follows lands below.
  await handOffVkDraftsBeforeQuestion({ accountId, peerId });
  // Cut before chunking, so `finalize` edits the same text that went out.
  const chunks = prepareVkMessageChunks(inGroup ? withoutVkQuestionReplyGuidance(params.text) : params.text);
  const results = await sendMessageChunksVk({
    to: params.to,
    chunks,
    opts: { ...params.opts, buttons: undefined, clearKeyboard: undefined, keyboard },
  });
  const last = getLastSendResult(results);
  const lastChunk = chunks.at(-1);
  const messageId = Number(last?.messageId);
  vkDiag("question sent", {
    questionId: question.questionId,
    options: question.options.length,
    customInput: question.customInput,
    keyboard: Boolean(keyboard),
    messageId: last?.messageId ?? null,
  });
  if (!runtime || !last || !lastChunk || !Number.isFinite(messageId) || messageId <= 0) {
    return last;
  }
  const questionId = params.question.questionId;
  // Remembered before registering: the core finalizes an already-finished
  // question synchronously inside `registerChannelDelivery`.
  rememberVkQuestionDelivery(questionId, { accountId, peerId, messageId }, question);
  runtime.registerChannelDelivery({
    questionId,
    deliveryId: `vk:${accountId}:${peerId}:${messageId}`,
    finalize: async (statusLine) => {
      markVkQuestionTerminal(questionId);
      const current = resolveVkAccount({ cfg: readVkRuntimeConfig(), accountId });
      const finished = appendVkQuestionStatus(lastChunk, formatVkQuestionStatusLine(statusLine));
      await editMessageVk(String(peerId), messageId, finished.text, current, {
        formatData: finished.formatData,
        // Only a prompt that had buttons: a text-only one is edited as before.
        keyboard: keyboard ? buildVkQuestionKeyboardRemoval() : undefined,
      });
      vkDiag("question finalized", { questionId, messageId, status: statusLine });
    },
  });
  return last;
}

export async function sendPayloadVk(
  to: string,
  payload: VkOutboundPayloadLike,
  opts: SendVkOptions = {},
): Promise<SendVkResult | null> {
  const { text, mediaRefs, buttons, replyTo, clearKeyboard } = resolveVkPayloadParts(payload, opts);
  vkDiag("send payload", {
    to,
    media: (mediaRefs ?? []).length,
    mediaRefs: (mediaRefs ?? []).map((r) => r?.url),
    textLen: (text ?? "").length,
  });

  // A question prompt carries no media: it is text the person answers.
  const question = readVkQuestionPrompt(payload);
  if (question && text && mediaRefs.length === 0) {
    return await sendVkQuestionPayload({ to, text, question, opts: { ...opts, replyTo } });
  }

  return getLastSendResult(
    await sendPayloadResultsVk({
      to,
      text,
      mediaRefs,
      opts: {
        ...opts,
        replyTo,
        buttons,
        clearKeyboard,
      },
    }),
  );
}

export function clearVkInstances(): void {
  vkInstances.clear();
}
