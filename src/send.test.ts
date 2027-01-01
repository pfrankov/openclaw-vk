import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { VK } from "vk-io";
import { SsrFBlockedError } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  applyVkAllowlistConfigEdit,
  clearVkInstances,
  isVkGroupPeerId,
  mapEmojiToVkReactionId,
  markMessageReadVk,
  normalizeVkDirectoryEntries,
  normalizeVkSenderAllowEntry,
  normalizeVkTargetId,
  primeVkGroupId,
  resolveVkOwnGroup,
  readVkAllowlistConfig,
  resolveVkDirectoryGroups,
  resolveVkDirectoryPeers,
  sendDocumentVk,
  sendAudioMessageVk,
  sendFormattedMediaVk,
  sendFormattedTextVk,
  sendMessageVk,
  sendPayloadVk,
  sendPhotoVk,
  sendReactionVk,
  deleteReactionVk,
  deleteMessageVk,
  editMessageVk,
  sendTypingVk,
  splitVkMarkdownAttachments,
  type SendVkOptions,
} from "./send.js";
import { makeAccount } from "./test-helpers.js";

// ── SDK mocks (for transitive accounts.ts import) ───────────────────────────

vi.mock("openclaw/plugin-sdk/core", () => ({
  DEFAULT_ACCOUNT_ID: "default",
  tryReadSecretFileSync: vi.fn(),
  // The core serializes tasks by key; this is the same semantics in three lines,
  // so the tests observe real ordering instead of a pass-through stub.
  enqueueKeyedTask: async <T,>({
    tails,
    key,
    task,
  }: {
    tails: Map<string, Promise<void>>;
    key: string;
    task: () => Promise<T>;
  }): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    tails.set(
      key,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return await next;
  },
  parseStrictPositiveInteger: (v: unknown) => {
    const n = Number.parseInt(String(v ?? ""), 10);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  },
}));

vi.mock("openclaw/plugin-sdk/logging-core", () => ({
  redactIdentifier: (value?: string) => `sha256:${String(value ?? "-").length}`,
  redactSensitiveText: (text: string) => text,
}));

vi.mock("openclaw/plugin-sdk/account-id", () => ({
  DEFAULT_ACCOUNT_ID: "default",
  normalizeAccountId: (id?: string) => id?.trim() || "default",
}));

const mockUploadLogger = vi.hoisted(() => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const mockGetVkRuntime = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    channel: {
      activity: { record: vi.fn() },
    },
    config: { current: vi.fn().mockReturnValue({}) },
    logging: {
      shouldLogVerbose: vi.fn().mockReturnValue(false),
      getChildLogger: vi.fn().mockReturnValue(mockUploadLogger),
    },
  }),
);

vi.mock("./runtime.js", () => ({
  getVkRuntime: mockGetVkRuntime,
  tryGetVkRuntime: mockGetVkRuntime,
}));

const mockMessagesSend = vi.hoisted(() => vi.fn());
const mockExecute = vi.hoisted(() => vi.fn());
const mockGetMessagesUploadServer = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ upload_url: "https://upload.vk.example/audio" }),
);
const mockMessagesMarkAsRead = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockSetActivity = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockSendReaction = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockDeleteReaction = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockMessagesEdit = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockMessagesDelete = vi.hoisted(() => vi.fn().mockResolvedValue(1));
const mockUploadPhoto = vi.hoisted(() => vi.fn().mockResolvedValue("photo123_456"));
const mockUploadDocument = vi.hoisted(() => vi.fn().mockResolvedValue("doc123_789"));
const mockUploadAudioMessage = vi.hoisted(() => vi.fn().mockResolvedValue("audio_message123_789"));
// vk-io's POST to the upload server; the upload methods reach it as `this.upload`.
const mockUploadServerPost = vi.hoisted(() => vi.fn());
const mockGroupsGetById = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ groups: [{ id: 12345678, name: "Test Group" }] }),
);
const mockGetRandomId = vi.hoisted(() => vi.fn().mockReturnValue(99999));
const mockFetch = vi.hoisted(() => vi.fn());
const mockGuardedFetch = vi.hoisted(() => vi.fn());
const mockReleaseRemoteMedia = vi.hoisted(() => vi.fn());

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mockGuardedFetch,
  SsrFBlockedError: class SsrFBlockedError extends Error {},
}));

vi.mock("vk-io", () => ({
  // Must use a regular function (not an arrow) so `new VK(...)` works.
  VK: vi.fn().mockImplementation(function () {
    return {
      api: {
        execute: mockExecute,
        docs: {
          getMessagesUploadServer: mockGetMessagesUploadServer,
        },
        groups: {
          getById: mockGroupsGetById,
        },
        messages: {
          send: mockMessagesSend,
          markAsRead: mockMessagesMarkAsRead,
          setActivity: mockSetActivity,
          sendReaction: mockSendReaction,
          deleteReaction: mockDeleteReaction,
          edit: mockMessagesEdit,
          delete: mockMessagesDelete,
        },
      },
      upload: {
        messagePhoto: mockUploadPhoto,
        messageDocument: mockUploadDocument,
        audioMessage: mockUploadAudioMessage,
        upload: mockUploadServerPost,
      },
    };
  }),
  getRandomId: mockGetRandomId,
}));
vi.stubGlobal("fetch", mockFetch as unknown as typeof fetch);

// A fresh stream for every public photo/document download.
const REMOTE_MEDIA_BYTES = Buffer.from("downloaded-media");

/**
 * A remote audio body for the bounded reader. Remote audio is always downloaded
 * first — measured, split if needed, and uploaded from the copy — so every test
 * that sends a URL has to answer the download.
 */
function stubAudioDownload(bytes = 2048, contentLength: string | null = String(bytes)): Buffer {
  const audio = Buffer.alloc(bytes, 7);
  mockFetch.mockResolvedValueOnce({
    ok: true,
    headers: { get: (k: string) => (k.toLowerCase() === "content-length" ? contentLength : null) },
    body: (async function* () {
      yield new Uint8Array(audio);
    })(),
  } as unknown as Response);
  return audio;
}

const abortError = () => new DOMException("The operation was aborted", "AbortError");

// ── audio-chunk mocks (ffmpeg/ffprobe split) ────────────────────────────────
const mockProbeAudioDurationMs = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const mockSplitAudioAtSilence = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const mockCleanupAudioSegments = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("./audio-chunk.js", () => ({
  getVkAudioMessageMaxMs: () => 270_000,
  probeAudioDurationMs: mockProbeAudioDurationMs,
  splitAudioAtSilence: mockSplitAudioAtSilence,
  cleanupAudioSegments: mockCleanupAudioSegments,
  // Real implementation: the send path asks it for a segment's extension, and
  // the answer has to match what splitting actually produced.
  audioFileExtension: (file: string) => file.slice(file.lastIndexOf(".")) || ".ogg",
}));

const TOKEN = "test-token";
const cfg = { channels: { vk: { token: TOKEN } } } as never;

type VkSendCall = Record<string, unknown> & {
  message?: string;
  format_data?: string;
  keyboard?: string;
};

type VkFormatDataPayload = {
  version: number;
  items: Array<{ type: string; offset: number; length: number; url?: string }>;
};

type VkKeyboardPayload = {
  one_time: boolean;
  buttons: Array<Array<{ action: { label: string; payload: string }; color: string }>>;
};

function getSendCall(index = 0): VkSendCall {
  const call = mockMessagesSend.mock.calls[index]?.[0] as VkSendCall | undefined;
  expect(call).toBeDefined();
  return call as VkSendCall;
}

function expectChatExecute(method: string, params: Record<string, unknown>) {
  expect(mockExecute).toHaveBeenCalledOnce();
  const { code } = mockExecute.mock.calls[0][0];
  const call = /^return API\.messages\.(\w+)\((.*)\);$/.exec(code);
  expect(call?.[1]).toBe(method);
  expect(JSON.parse(call![2])).toEqual(params);
}

function parseVkFormatData(value: unknown): VkFormatDataPayload {
  expect(value).toBeTypeOf("string");
  return JSON.parse(value as string) as VkFormatDataPayload;
}

function parseVkKeyboard(value: unknown): VkKeyboardPayload {
  expect(value).toBeTypeOf("string");
  return JSON.parse(value as string) as VkKeyboardPayload;
}

beforeEach(() => {
  clearVkInstances();
  mockMessagesSend.mockReset();
  mockExecute.mockReset().mockResolvedValue({ response: 1, errors: [] });
  mockMessagesMarkAsRead.mockReset().mockResolvedValue(1);
  mockSetActivity.mockReset().mockResolvedValue(1);
  mockSendReaction.mockReset().mockResolvedValue(1);
  mockDeleteReaction.mockReset().mockResolvedValue(1);
  mockUploadPhoto.mockReset().mockResolvedValue("photo123_456");
  mockUploadDocument.mockReset().mockResolvedValue("doc123_789");
  mockUploadAudioMessage.mockReset().mockResolvedValue("audio_message123_789");
  mockGetMessagesUploadServer
    .mockReset()
    .mockResolvedValue({ upload_url: "https://upload.vk.example/audio" });
  mockGroupsGetById.mockReset().mockResolvedValue({ groups: [{ id: 12345678, name: "Test Group" }] });
  mockFetch.mockReset().mockImplementation(async () =>
    new Response(REMOTE_MEDIA_BYTES, { headers: { "content-type": "image/png" } }),
  );
  mockReleaseRemoteMedia.mockReset().mockImplementation(async (response: Response) => {
    await response.body?.cancel?.();
  });
  mockGuardedFetch.mockReset().mockImplementation(async ({ url, init, signal }) => {
    const response = await mockFetch(url, { ...init, signal });
    return { response, finalUrl: url, release: () => mockReleaseRemoteMedia(response) };
  });
  mockProbeAudioDurationMs.mockReset().mockResolvedValue(null);
  mockSplitAudioAtSilence.mockReset().mockResolvedValue([]);
  mockCleanupAudioSegments.mockReset().mockResolvedValue(undefined);
  // Reset constructor counters between tests.
  vi.mocked(VK).mockClear();
});

describe("splitVkMarkdownAttachments", () => {
  it("takes out the links the send path turns into attachments, as written", () => {
    expect(
      splitVkMarkdownAttachments(
        "График: ![chart](https://example.com/c.png)\nОтчёт: [отчёт.pdf](/tmp/report.pdf)",
      ),
    ).toEqual({
      text: "График:\nОтчёт:",
      attachments: ["![chart](https://example.com/c.png)", "[отчёт.pdf](/tmp/report.pdf)"],
    });
  });

  it("leaves an ordinary web link in the text", () => {
    expect(splitVkMarkdownAttachments("См. [страница](https://example.com/page)")).toEqual({
      text: "См. [страница](https://example.com/page)",
      attachments: [],
    });
  });
});

describe("sendMessageVk", () => {
  it("sends a text message and returns messageId + chatId", async () => {
    mockMessagesSend.mockResolvedValueOnce(42);

    const result = await sendMessageVk("123456", "hello", { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith({
      peer_id: 123456,
      message: "hello",
      random_id: 99999,
    });
    expect(result).toEqual({ messageId: "42", chatId: "123456" });
  });

  it("adds format_data when markdown formatting is present", async () => {
    mockMessagesSend.mockResolvedValueOnce(99);

    await sendMessageVk(
      "123456",
      "**bold** and *italic* and ***both*** with [link](https://example.com)",
      { cfg },
    );

    const call = getSendCall();
    expect(call.message).toBe("bold and italic and both with link");
    const formatData = parseVkFormatData(call.format_data);
    expect(formatData.version).toBe(1);
    expect(formatData.items).toEqual(
      expect.arrayContaining([
        { type: "bold", offset: 0, length: 4 },
        { type: "italic", offset: 9, length: 6 },
        { type: "bold", offset: 20, length: 4 },
        { type: "italic", offset: 20, length: 4 },
        { type: "url", offset: 30, length: 4, url: "https://example.com" },
      ]),
    );
  });

  it("throws when peer ID is not a number", async () => {
    await expect(
      sendMessageVk("not-a-number", "text", { cfg }),
    ).rejects.toThrow("Invalid VK peer ID: not-a-number");
  });

  it("accepts vk-prefixed direct targets", async () => {
    mockMessagesSend.mockResolvedValueOnce(43);

    const result = await sendMessageVk("vk:123456", "hello", { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ peer_id: 123456 }),
    );
    expect(result).toEqual({ messageId: "43", chatId: "123456" });
  });

  it("throws when no token is configured", async () => {
    await expect(
      sendMessageVk("123", "text", { cfg: {} as never }),
    ).rejects.toThrow("VK token not configured");
  });

  it("sends long text in multiple 4096-character chunks", async () => {
    mockMessagesSend.mockResolvedValueOnce(1).mockResolvedValueOnce(2);
    const longText = "a".repeat(5000);

    const result = await sendMessageVk("123", longText, { cfg });

    expect(result).toEqual({ messageId: "2", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(getSendCall(1).message).toBe("a".repeat(904));
  });

  it("includes reply_to when provided", async () => {
    mockMessagesSend.mockResolvedValueOnce(5);

    await sendMessageVk("123", "reply", { cfg, replyTo: "77" });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ reply_to: 77 }),
    );
  });

  it("does not include reply_to when not provided", async () => {
    mockMessagesSend.mockResolvedValueOnce(5);

    await sendMessageVk("123", "msg", { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.not.objectContaining({ reply_to: expect.anything() }),
    );
  });

  it.each([
    ["non-numeric", "current"],
    ["blank", ""],
    ["whitespace", "   "],
    ["zero", "0"],
    ["negative", "-5"],
    ["fractional", "7.5"],
    ["unsafe integer", "9007199254740993"],
  ])("omits reply_to when replyTo is %s", async (_label, replyTo) => {
    mockMessagesSend.mockResolvedValueOnce(5);

    await sendMessageVk("123", "proactive", { cfg, replyTo });

    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(getSendCall(0)).not.toHaveProperty("reply_to");
  });

  it("accepts a replyTo with surrounding whitespace", async () => {
    mockMessagesSend.mockResolvedValueOnce(5);

    await sendMessageVk("123", "reply", { cfg, replyTo: " 77 " });

    expect(getSendCall(0)).toMatchObject({ reply_to: 77 });
  });

  it("forwards keyboard when buttons are provided", async () => {
    mockMessagesSend.mockResolvedValueOnce(7);

    await sendMessageVk("123", "menu", {
      cfg,
      buttons: [[{ text: "Browse providers", callback_data: "/models", style: "primary" }]],
    });

    const call = getSendCall();
    const keyboard = parseVkKeyboard(call.keyboard);
    expect(keyboard.one_time).toBe(true);
    expect(keyboard.buttons[0]?.[0]?.action.label).toBe("Browse providers");
    expect(keyboard.buttons[0]?.[0]?.action.payload).toBe(JSON.stringify({ oc: "/models" }));
  });

  it("reuses the same VK instance for the same token", async () => {
    mockMessagesSend.mockResolvedValue(1);

    await sendMessageVk("1", "a", { cfg });
    await sendMessageVk("2", "b", { cfg });

    expect(vi.mocked(VK)).toHaveBeenCalledTimes(1);
  });

  it("creates a separate VK instance for a different token", async () => {
    mockMessagesSend.mockResolvedValue(1);

    await sendMessageVk("1", "a", { cfg });
    await sendMessageVk("1", "b", {
      cfg: { channels: { vk: { token: "other-token" } } } as never,
    });

    expect(vi.mocked(VK)).toHaveBeenCalledTimes(2);
  });

  it("works with group chat peer IDs (>= 2_000_000_000)", async () => {
    mockMessagesSend.mockResolvedValueOnce(10);
    const groupPeerId = "2000000001";

    const result = await sendMessageVk(groupPeerId, "hi group", { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ peer_id: 2_000_000_001 }),
    );
    expect(result.chatId).toBe(groupPeerId);
  });

  it("treats markdown image syntax in text as outbound media", async () => {
    mockMessagesSend.mockResolvedValueOnce(41);

    const result = await sendMessageVk(
      "123",
      "Держи:\n\n![картинка](https://example.com/reply-back.jpg)",
      { cfg },
    );

    expect(result).toEqual({ messageId: "41", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "reply-back.jpg",
        contentType: "image/jpeg",
      },
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Держи:",
        attachment: "photo123_456",
      }),
    );
  });

  it("treats local markdown file links in text as outbound documents", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-doc-"));
    const filePath = join(tempDir, "artifact");
    await writeFile(filePath, "hello");
    mockMessagesSend.mockResolvedValueOnce(45);

    const result = await sendMessageVk(
      "123",
      `Да — вот небольшой файл:\n\n[test-small.txt](${pathToFileURL(filePath).toString()})`,
      { cfg, mediaLocalRoots: [tempDir] },
    );

    expect(result).toEqual({ messageId: "45", chatId: "123" });
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.any(Buffer),
        filename: "test-small.txt",
        contentType: "text/plain",
      },
      title: "test-small.txt",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Да — вот небольшой файл:",
        attachment: "doc123_789",
      }),
    );
  });
});

describe("sendFormattedTextVk", () => {
  it("returns one delivery result per rendered VK chunk", async () => {
    mockMessagesSend.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    const result = await sendFormattedTextVk("123", `**${"a".repeat(5000)}**`, { cfg });

    expect(result).toEqual([
      { messageId: "1", chatId: "123" },
      { messageId: "2", chatId: "123" },
    ]);
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(parseVkFormatData(getSendCall(0).format_data).items).toEqual([
      { type: "bold", offset: 0, length: 4096 },
    ]);
    expect(getSendCall(1).message).toBe("a".repeat(904));
    expect(parseVkFormatData(getSendCall(1).format_data).items).toEqual([
      { type: "bold", offset: 0, length: 904 },
    ]);
  });

  it("routes markdown image syntax through media delivery instead of plain text", async () => {
    mockMessagesSend.mockResolvedValueOnce(43);

    const result = await sendFormattedTextVk(
      "123",
      "Держи:\n\n![картинка](https://example.com/reply-back.jpg)",
      { cfg },
    );

    expect(result).toEqual([{ messageId: "43", chatId: "123" }]);
    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "reply-back.jpg",
        contentType: "image/jpeg",
      },
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Держи:",
        attachment: "photo123_456",
      }),
    );
  });

  it("routes local markdown file links through document delivery", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-doc-"));
    const filePath = join(tempDir, "artifact");
    await writeFile(filePath, "hello");
    mockMessagesSend.mockResolvedValueOnce(46);

    const result = await sendFormattedTextVk(
      "123",
      `Да — вот небольшой файл:\n\n[test-small.txt](${pathToFileURL(filePath).toString()})`,
      { cfg, mediaLocalRoots: [tempDir] },
    );

    expect(result).toEqual([{ messageId: "46", chatId: "123" }]);
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.any(Buffer),
        filename: "test-small.txt",
        contentType: "text/plain",
      },
      title: "test-small.txt",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Да — вот небольшой файл:",
        attachment: "doc123_789",
      }),
    );
  });
});

describe.each([
  {
    name: "plain text",
    send: (url: string, opts: SendVkOptions) => sendMessageVk("123", `[voice.mp3](${url})`, opts),
  },
  {
    name: "formatted text",
    send: (url: string, opts: SendVkOptions) => sendFormattedTextVk("123", `[voice.mp3](${url})`, opts),
  },
  {
    name: "payload Markdown",
    send: (url: string, opts: SendVkOptions) => sendPayloadVk("123", { text: `[voice.mp3](${url})` }, opts),
  },
  {
    name: "payload media",
    send: (url: string, opts: SendVkOptions) => sendPayloadVk("123", { mediaUrl: url }, opts),
  },
  {
    name: "formatted media",
    send: (url: string, opts: SendVkOptions) => sendFormattedMediaVk("123", "Voice", url, opts),
  },
])("$name local media policy", ({ send }) => {
  it.each(["omitted", "empty", "outside"])("rejects %s roots before upload or fallback", async (policy) => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-local-policy-"));
    try {
      const filePath = join(tempDir, "voice.mp3");
      await writeFile(filePath, "private fixture");
      const allowedDir = join(tempDir, "allowed");
      await mkdir(allowedDir);
      const mediaLocalRoots = policy === "omitted" ? undefined : policy === "empty" ? [] : [allowedDir];
      await expect(
        send(pathToFileURL(filePath).href, { cfg, mediaLocalRoots }),
      ).rejects.toThrow("outside allowed roots");
      expect(mockUploadPhoto).not.toHaveBeenCalled();
      expect(mockUploadDocument).not.toHaveBeenCalled();
      expect(mockUploadAudioMessage).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

// ── sendPhotoVk ──────────────────────────────────────────────────────────────

describe("sendPhotoVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesSend.mockReset();
    mockUploadPhoto.mockReset().mockResolvedValue("photo123_456");
    vi.mocked(VK).mockClear();
  });

  it("uploads photo and sends message with attachment", async () => {
    mockMessagesSend.mockResolvedValueOnce(99);

    const result = await sendPhotoVk("123", "https://example.com/img.png", "caption", { cfg });

    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: { value: expect.stringContaining(join(tmpdir(), "vk-media-src-")) },
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        peer_id: 123,
        message: "caption",
        attachment: "photo123_456",
      }),
    );
    expect(result).toEqual({ messageId: "99", chatId: "123" });
  });

  it("serializes concurrent uploads for one account so transfers never overlap", async () => {
    const gates: Array<() => void> = [];
    let inFlight = 0;
    let peak = 0;
    mockUploadPhoto.mockReset().mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise<void>((resolve) => gates.push(resolve));
      inFlight -= 1;
      return "photo123_456";
    });
    mockMessagesSend.mockResolvedValue(1);

    const sends = [
      sendPhotoVk("123", Buffer.from("a"), undefined, { cfg }),
      sendPhotoVk("456", Buffer.from("b"), undefined, { cfg }),
    ];

    // Both sends have started, but exactly one reached the upload server: the
    // second is queued. Without the queue there would be two at once.
    await vi.waitFor(() => expect(gates.length).toBe(1));
    gates[0]?.();
    await vi.waitFor(() => expect(gates.length).toBe(2));
    gates[1]?.();
    await Promise.all(sends);

    expect(peak).toBe(1);
    expect(mockUploadPhoto).toHaveBeenCalledTimes(2);
  });

  it("retries a local photo on transient «photo is undefined» instead of falling back to a document", async () => {
    // A real case: a 177 KB frame failed on attempt 1 and the recipient got a
    // grey "JPG · 173 KB" card instead of the picture — the document fallback
    // fired on a failure that a retry gets through.
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-photo-"));
    const filePath = join(tempDir, "frame.jpg");
    await writeFile(filePath, "jpeg-bytes");
    const transient = Object.assign(
      new Error("Code №100 - One of the parameters specified was missing or invalid: photo is undefined"),
      { code: 100 },
    );
    mockUploadPhoto
      .mockReset()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce("photo123_456");
    mockUploadDocument.mockReset();
    mockMessagesSend.mockResolvedValueOnce(77);

    const result = await sendPayloadVk(
      "123",
      { text: "кадр", mediaUrl: pathToFileURL(filePath).toString() },
      { cfg, mediaLocalRoots: [tempDir] },
    );

    expect(mockUploadPhoto).toHaveBeenCalledTimes(2);
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(result).toEqual({ messageId: "77", chatId: "123" });
  });

  it("logs a failed upload with the VK error code and no payload details", async () => {
    const failure = Object.assign(new Error("boom"), { code: 100 });
    mockUploadPhoto.mockReset().mockRejectedValue(failure);
    mockMessagesSend.mockResolvedValue(1);

    await expect(
      sendPhotoVk("123", Buffer.from("png"), undefined, { cfg }),
    ).rejects.toThrow();

    expect(mockUploadLogger.error).toHaveBeenCalledWith(
      "vk upload failed",
      expect.objectContaining({ kind: "photo", vkCode: 100, bytes: 3 }),
    );
    // Attachment content is never logged — a Buffer becomes the source kind.
    const [, meta] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect((meta as { source?: unknown })?.source).toBe("buffer");
  });

  it("times each attempt, so a refusal is told apart from a transfer that broke", async () => {
    // Three failed attempts that took 11 seconds between them showed the file
    // was actually being sent and not rejected outright. Without a duration the
    // log cannot make that distinction.
    mockUploadPhoto.mockReset().mockImplementation(
      () => new Promise((_resolve, reject) => setTimeout(() => reject(new Error("boom")), 20)),
    );

    await expect(
      sendPhotoVk("123", Buffer.from("png"), undefined, { cfg }),
    ).rejects.toThrow();

    const [, meta] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect((meta as { elapsedMs?: number })?.elapsedMs).toBeGreaterThanOrEqual(15);
  });

  it("names the system error behind a failure without logging its text", async () => {
    // A truncated upload arrives from vk-io looking exactly like a refusal by VK:
    // same shape, message buried under `cause`. The errno is the one safe field
    // that separates them.
    const failure = Object.assign(new Error("Code №100 - photo is undefined"), {
      code: 100,
      cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
    });
    mockUploadPhoto.mockReset().mockRejectedValue(failure);

    await expect(
      sendPhotoVk("123", Buffer.from("png"), undefined, { cfg }),
    ).rejects.toThrow();

    expect(mockUploadLogger.error).toHaveBeenLastCalledWith(
      "vk upload failed",
      expect.objectContaining({ vkCode: 100, errno: "ECONNRESET" }),
    );
  });

  it("finds the system error inside an AggregateError under the cause", async () => {
    // A happy-eyeballs connect fails with an AggregateError that keeps the real
    // codes in `errors`, one level below vk-io's own wrapper.
    const failure = Object.assign(new Error("Code №100 - photo is undefined"), {
      code: 100,
      cause: new AggregateError([{ code: "ECONNREFUSED" }, { code: "ENETUNREACH" }], "connect failed"),
    });
    mockUploadPhoto.mockReset().mockRejectedValue(failure);

    await expect(sendPhotoVk("123", Buffer.from("png"), undefined, { cfg })).rejects.toThrow();

    expect(mockUploadLogger.error).toHaveBeenLastCalledWith(
      "vk upload failed",
      expect.objectContaining({ vkCode: 100, errno: "ECONNREFUSED" }),
    );
  });

  it("checks a photo upload's answer for the photo field, not file", async () => {
    mockUploadServerPost.mockReset().mockResolvedValue({ server: 1, photo: "", hash: "h" });
    mockUploadPhoto.mockReset().mockImplementation(async function (this: {
      upload: (url: string, options: object) => Promise<unknown>;
    }) {
      await this.upload("https://upload.vk.example/photo", {});
      throw Object.assign(new Error("Code №100 - photo is undefined"), { code: 100 });
    });

    await expect(sendPhotoVk("123", Buffer.from("png"), undefined, { cfg })).rejects.toThrow();

    // The answer came, and the field the save call needs was empty in it.
    expect(mockUploadLogger.error).toHaveBeenLastCalledWith(
      "vk upload failed",
      expect.objectContaining({
        uploadPost: "answered",
        uploadHasPayload: false,
        uploadKeys: ["server", "photo", "hash"],
      }),
    );
  });

  it("drops a photo answer's `photo` and 32-character `hash` by name, even at full", async () => {
    // The review's input: `hash` is 32 characters, under the length cutoff, and
    // photos.save takes it together with `photo` and `server`.
    const hash = "0123456789abcdef0123456789abcdef";
    mockUploadServerPost.mockReset().mockResolvedValue({ server: 1, photo: '[{"p":"SYNTH"}]', hash });
    mockUploadPhoto.mockReset().mockImplementation(async function (this: {
      upload: (url: string, options: object) => Promise<unknown>;
    }) {
      await this.upload("https://upload.vk.example/photo", {});
      throw Object.assign(new Error("Code №100 - photo is undefined"), { code: 100 });
    });
    process.env.VK_DIAG_LEVEL = "full";
    try {
      await expect(sendPhotoVk("123", Buffer.from("png"), undefined, { cfg })).rejects.toThrow();
    } finally {
      delete process.env.VK_DIAG_LEVEL;
    }

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({
      uploadHasPayload: true,
      uploadAnswer: '{"server":1,"photo":"<redacted, 15 chars>","hash":"<redacted, 32 chars>"}',
    });
    expect(JSON.stringify(fields)).not.toContain(hash);
    expect(JSON.stringify(fields)).not.toContain("SYNTH");
  });

  it("measures an on-disk file of a failed upload even with diagnostics off", async () => {
    // Failures are logged at every level, and the byte count is a safe field: it
    // tells an empty render from a complete one. Buffers always carried it, files
    // on disk did not — the size was measured only when diagnostics were on, which
    // is never in production. The happy path still touches no disk while off.
    const dir = await mkdtemp(join(tmpdir(), "vk-send-test-"));
    const file = join(dir, "frame.jpg");
    await writeFile(file, Buffer.alloc(2048, 7));
    mockUploadPhoto.mockReset().mockRejectedValue(new Error("boom"));

    try {
      await expect(sendPhotoVk("123", file, undefined, { cfg })).rejects.toThrow();

      expect(mockUploadLogger.error).toHaveBeenLastCalledWith(
        "vk upload failed",
        expect.objectContaining({ bytes: 2048, source: "local" }),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("sends empty message text when no caption", async () => {
    mockMessagesSend.mockResolvedValueOnce(1);

    await sendPhotoVk("123", Buffer.from("png"), undefined, { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ message: "" }),
    );
  });

  it("sends long photo captions as attachment text plus tail chunks", async () => {
    mockMessagesSend.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    const result = await sendPhotoVk("123", "src", "a".repeat(5000), { cfg });

    expect(result).toEqual({ messageId: "2", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(getSendCall(0).attachment).toBe("photo123_456");
    expect(getSendCall(1).message).toBe("a".repeat(904));
    expect(getSendCall(1)).not.toHaveProperty("attachment");
  });

  it("throws when token is not configured", async () => {
    await expect(
      sendPhotoVk("123", "src", undefined, { cfg: {} as never }),
    ).rejects.toThrow("VK token not configured");
  });

  it("throws when peer ID is invalid", async () => {
    await expect(
      sendPhotoVk("abc", "src", undefined, { cfg }),
    ).rejects.toThrow("Invalid VK peer ID: abc");
  });
});

// ── sendDocumentVk ───────────────────────────────────────────────────────────

describe("sendDocumentVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesSend.mockReset();
    mockUploadDocument.mockReset().mockResolvedValue("doc123_789");
    vi.mocked(VK).mockClear();
  });

  it("uploads document and sends message with attachment", async () => {
    mockMessagesSend.mockResolvedValueOnce(77);

    const result = await sendDocumentVk("456", Buffer.from("pdf"), "report.pdf", "Here is the report", { cfg });

    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 456,
      source: { value: Buffer.from("pdf"), filename: "report.pdf" },
      title: "report.pdf",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        peer_id: 456,
        message: "Here is the report",
        attachment: "doc123_789",
      }),
    );
    expect(result).toEqual({ messageId: "77", chatId: "456" });
  });

  // vk-io's save call for a document, after the POST to the upload server.
  const postThenFileUndefined = (answer: unknown) =>
    async function (this: { upload: (url: string, options: object) => Promise<unknown> }) {
      mockUploadServerPost.mockResolvedValueOnce(answer);
      await this.upload("https://upload.vk.example/doc", {});
      throw Object.assign(new Error("Code №100 - file is undefined"), { code: 100 });
    };

  it("drops a long `file` from the upload server's answer by name, even at full", async () => {
    // A successful answer carries the one-time `file` blob for docs.save; when the
    // save call fails, the whole answer is in the trace. The blob must not reach
    // the log at any level.
    const blob = "x".repeat(300);
    process.env.VK_DIAG_LEVEL = "full";
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument.mockReset().mockImplementation(postThenFileUndefined({ file: blob }));
    try {
      await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();
    } finally {
      delete process.env.VK_DIAG_LEVEL;
    }

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    const answer = String((fields as { uploadAnswer?: unknown }).uploadAnswer);
    expect(fields).toMatchObject({ uploadPost: "answered", uploadHasPayload: true, uploadKeys: ["file"] });
    expect(answer).toContain("<redacted, 300 chars>");
    expect(answer).not.toContain("x".repeat(65));
  });

  it("shows another long value of the upload server's answer by its length at full", async () => {
    process.env.VK_DIAG_LEVEL = "full";
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument
      .mockReset()
      .mockImplementation(postThenFileUndefined({ error: "ERR_UPLOAD_FILE", note: "y".repeat(300), short: "ok" }));
    try {
      await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();
    } finally {
      delete process.env.VK_DIAG_LEVEL;
    }

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({
      uploadAnswer: '{"error":"ERR_UPLOAD_FILE","note":"<300 chars>","short":"ok"}',
    });
  });

  it("drops a short `file` from the upload server's answer by name, even at full", async () => {
    // The review's input: a length cutoff let a short credential through.
    process.env.VK_DIAG_LEVEL = "full";
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument
      .mockReset()
      .mockImplementation(postThenFileUndefined({ file: "SYNTHETIC_FILE", note: "kept" }));
    try {
      await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();
    } finally {
      delete process.env.VK_DIAG_LEVEL;
    }

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({
      uploadHasPayload: true,
      uploadAnswer: '{"file":"<redacted, 14 chars>","note":"kept"}',
    });
    expect(JSON.stringify(fields)).not.toContain("SYNTHETIC_FILE");
  });

  it("names an answer that is not an object by its type, and hides its text below full", async () => {
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument.mockReset().mockImplementation(postThenFileUndefined("upstream refused /srv/doc"));

    await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({
      uploadPost: "answered",
      uploadAnswerType: "string",
      uploadAnswer: "<text>",
    });
    expect(JSON.stringify(fields)).not.toContain("/srv/doc");
  });

  it("logs an answer that is a string by its length only, even at full", async () => {
    // vk-io hands a non-object answer to the save call as it is: the string is
    // the credential, with no field name to drop it by.
    process.env.VK_DIAG_LEVEL = "full";
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument.mockReset().mockImplementation(postThenFileUndefined("SYNTHETIC_UPLOAD_STRING"));
    try {
      await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();
    } finally {
      delete process.env.VK_DIAG_LEVEL;
    }

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({ uploadAnswerType: "string", uploadAnswer: "<23 chars>" });
    expect(JSON.stringify(fields)).not.toContain("SYNTHETIC");
  });

  it("does not describe a later attempt with an earlier attempt's answer", async () => {
    // The first attempt reached the upload server; the second failed before its
    // POST. Its line must say so, not repeat the first answer.
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset();
    mockUploadDocument
      .mockReset()
      .mockImplementationOnce(postThenFileUndefined({ error: "ERR_UPLOAD_FIRST" }))
      .mockRejectedValue(Object.assign(new Error("Code №100 - file is undefined"), { code: 100 }));

    await expect(sendDocumentVk("456", Buffer.from("pdf"), "a.pdf", undefined, { cfg })).rejects.toThrow();

    const failures = mockUploadLogger.error.mock.calls
      .filter(([event]) => event === "vk upload failed")
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(failures.length).toBeGreaterThanOrEqual(2);
    expect(failures[0]).toMatchObject({ attempt: 1, uploadPost: "answered", uploadError: "ERR_UPLOAD_FIRST" });
    for (const later of failures.slice(1)) {
      expect(later).toMatchObject({ uploadPost: "not-started" });
      expect(later).not.toHaveProperty("uploadError");
    }
  });

  it("sends empty message text when no caption", async () => {
    mockMessagesSend.mockResolvedValueOnce(1);

    await sendDocumentVk("123", "src", "file.txt", undefined, { cfg });

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ message: "" }),
    );
  });

  it("throws when token is not configured", async () => {
    await expect(
      sendDocumentVk("123", "src", "file.txt", undefined, { cfg: {} as never }),
    ).rejects.toThrow("VK token not configured");
  });

  it("throws when peer ID is invalid", async () => {
    await expect(
      sendDocumentVk("abc", "src", "file.txt", undefined, { cfg }),
    ).rejects.toThrow("Invalid VK peer ID: abc");
  });
});

describe("sendAudioMessageVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesSend.mockReset();
    mockUploadAudioMessage.mockReset().mockResolvedValue("audio_message123_789");
  mockGetMessagesUploadServer
    .mockReset()
    .mockResolvedValue({ upload_url: "https://upload.vk.example/audio" });
    mockProbeAudioDurationMs.mockReset().mockResolvedValue(null);
    mockSplitAudioAtSilence.mockReset().mockResolvedValue([]);
    mockCleanupAudioSegments.mockReset().mockResolvedValue(undefined);
    vi.mocked(VK).mockClear();
  });

  it("uploads audio as VK audio_message and sends it as attachment", async () => {
    mockMessagesSend.mockResolvedValueOnce(88);
    stubAudioDownload();

    const result = await sendAudioMessageVk("456", "https://example.com/voice.mp3", "voice.mp3", "caption", {
      cfg,
    });

    // The upload server is fetched by a separate request (with its own narrow
    // retry) and the transfer uses the ready uploadUrl — vk-io no longer goes
    // for the server itself.
    expect(mockGetMessagesUploadServer).toHaveBeenCalledWith({
      type: "audio_message",
      peer_id: 456,
    });
    // Uploaded from the downloaded copy, never from the URL: the copy is what
    // was measured, and vk-io fetching the URL itself would bypass the ceiling.
    expect(mockUploadAudioMessage).toHaveBeenCalledWith({
      peer_id: 456,
      source: {
        uploadUrl: "https://upload.vk.example/audio",
        values: [
          {
            value: expect.stringContaining("vk-media-src-"),
            filename: "voice.mp3",
          },
        ],
      },
      title: "voice.mp3",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        peer_id: 456,
        message: "caption",
        attachment: "audio_message123_789",
      }),
    );
    expect(result).toEqual({ messageId: "88", chatId: "456" });
    // Measured within the limit (the probe returns null here), so no split.
    expect(mockSplitAudioAtSilence).not.toHaveBeenCalled();
  });

  it("скачивает удалённое аудио, чтобы длинную запись можно было порезать", async () => {
    // A URL used not to be split at all: materialization returned null for
    // http, and a long recording went as one piece, which VK rejected.
    const audio = Buffer.alloc(2048, 7);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: (k: string) => (k === "content-length" ? String(audio.length) : null) },
      body: (async function* () {
        yield new Uint8Array(audio);
      })(),
    } as unknown as Response);
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockMessagesSend.mockResolvedValue(91);

    await sendAudioMessageVk("456", "https://example.com/long.ogg", "voice.ogg", "caption", {
      cfg,
    });

    expect(mockFetch).toHaveBeenCalledWith("https://example.com/long.ogg", expect.anything());
    expect(mockSplitAudioAtSilence).toHaveBeenCalled();
    // Two segments mean two voice messages.
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(2);
  });

  it("refuses a remote source over the declared ceiling and never hands the URL to vk-io", async () => {
    // The refusal used to fail open: materialization returned null, the URL
    // stayed the upload source, and vk-io fetched the very bytes the ceiling
    // had just refused — with no ceiling at all.
    process.env.VK_REMOTE_AUDIO_MAX_BYTES = "1024";
    try {
      stubAudioDownload(10, "999999999");

      await expect(
        sendAudioMessageVk("456", "https://example.com/huge.ogg", "voice.ogg", undefined, { cfg }),
      ).rejects.toMatchObject({ name: "VkMediaRejectedError", reason: "too-large" });

      expect(mockSplitAudioAtSilence).not.toHaveBeenCalled();
      expect(mockGetMessagesUploadServer).not.toHaveBeenCalled();
      expect(mockUploadAudioMessage).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
    } finally {
      delete process.env.VK_REMOTE_AUDIO_MAX_BYTES;
    }
  });

  it("refuses a remote source whose body outgrows the ceiling while streaming", async () => {
    // No content-length: only the counter can catch it, and it must end the
    // path the same way the declared size does.
    process.env.VK_REMOTE_AUDIO_MAX_BYTES = "1024";
    try {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        headers: { get: () => null },
        body: (async function* () {
          yield new Uint8Array(700);
          yield new Uint8Array(700);
        })(),
      } as unknown as Response);

      await expect(
        sendAudioMessageVk("456", "https://example.com/huge.ogg", "voice.ogg", undefined, { cfg }),
      ).rejects.toMatchObject({ name: "VkMediaRejectedError", reason: "too-large" });

      expect(mockUploadAudioMessage).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
    } finally {
      delete process.env.VK_REMOTE_AUDIO_MAX_BYTES;
    }
  });

  it("refuses a remote source that cannot be downloaded instead of letting vk-io fetch it", async () => {
    mockFetch.mockRejectedValueOnce(new Error("connection refused"));

    await expect(
      sendAudioMessageVk("456", "https://example.com/gone.ogg", "voice.ogg", undefined, { cfg }),
    ).rejects.toMatchObject({ name: "VkMediaRejectedError", reason: "unavailable" });

    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
  });

  it("retries only the upload-server request on a transient code=15", async () => {
    // Review asked for a narrower retry: code 15 used to replay the whole
    // pipeline (get server → upload → save), and a retry after a successful
    // upload could create the document twice.
    const batchedError = Object.assign(new Error("Access denied"), { code: 15 });
    mockGetMessagesUploadServer
      .mockReset()
      .mockRejectedValueOnce(batchedError)
      .mockResolvedValueOnce({ upload_url: "https://upload.vk.example/audio" });
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk(
      "456",
      "/tmp/voice.mp3",
      "voice.mp3",
      "caption",
      { cfg },
    );

    expect(mockGetMessagesUploadServer).toHaveBeenCalledTimes(2);
    // The file is uploaded exactly once — no duplicate document is possible.
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("берёт свежий upload_url на каждую попытку заливки", async () => {
    // VK's upload_url is single-use: replaying multipart against a spent address
    // would always fail, making the "file is undefined" retry pointless.
    const fileUndefined = Object.assign(new Error("file is undefined"), { code: 100 });
    mockGetMessagesUploadServer
      .mockReset()
      .mockResolvedValueOnce({ upload_url: "https://upload.vk.example/first" })
      .mockResolvedValueOnce({ upload_url: "https://upload.vk.example/second" });
    mockUploadAudioMessage
      .mockReset()
      .mockRejectedValueOnce(fileUndefined)
      .mockResolvedValueOnce("audio_message123_789");
    mockMessagesSend.mockResolvedValueOnce(88);

    await sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", undefined, {
      cfg,
    });

    expect(mockGetMessagesUploadServer).toHaveBeenCalledTimes(2);
    expect(mockUploadAudioMessage.mock.calls[0]?.[0]?.source?.uploadUrl).toBe(
      "https://upload.vk.example/first",
    );
    expect(mockUploadAudioMessage.mock.calls[1]?.[0]?.source?.uploadUrl).toBe(
      "https://upload.vk.example/second",
    );
  });

  it("does not replay the upload when code=15 comes from a later stage", async () => {
    // A permanent permission failure on the upload itself: nothing to retry, and
    // extra attempts only delay the normal switch to sending a document.
    const scopeError = Object.assign(
      new Error("Access denied: no access to call this method with current scopes"),
      { code: 15 },
    );
    mockUploadAudioMessage.mockReset().mockRejectedValue(scopeError);

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", { cfg }),
    ).rejects.toThrow();

    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
  });

  it("retries audio upload on transient code=100 \"file is undefined\"", async () => {
    const fileUndefinedError = Object.assign(
      new Error("One of the parameters specified was missing or invalid: file is undefined"),
      { code: 100 },
    );
    mockUploadAudioMessage
      .mockRejectedValueOnce(fileUndefinedError)
      .mockResolvedValueOnce("audio_message123_789");
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", {
      cfg,
    });

    // Two upload attempts: transient failure then success — the voice is delivered.
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(2);
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ peer_id: 456, attachment: "audio_message123_789" }),
    );
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("logs what the upload server answered when a voice upload fails", async () => {
    // "file is undefined" is thrown by the save call; the answer that lacked the
    // field is what tells a refusal by VK from a cut transfer, and vk-io drops it.
    const fileUndefined = () =>
      Object.assign(new Error("One of the parameters specified was missing or invalid: file is undefined"), {
        code: 100,
      });
    mockUploadLogger.error.mockClear();
    mockUploadServerPost.mockReset().mockResolvedValue({
      error: "ERR_UPLOAD_TEST",
      error_descr: "upload refused for /secret/path",
    });
    mockUploadAudioMessage.mockReset().mockImplementation(async function (this: {
      upload: (url: string, options: object) => Promise<unknown>;
    }) {
      await this.upload("https://upload.vk.example/audio", {});
      throw fileUndefined();
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", { cfg }),
    ).rejects.toThrow();

    expect(mockUploadServerPost).toHaveBeenCalledTimes(3);
    const failures = mockUploadLogger.error.mock.calls.filter(([event]) => event === "vk upload failed");
    expect(failures).toHaveLength(3);
    for (const [, fields] of failures) {
      // Below `full` the keys and a code-shaped error stay; the answer's text,
      // with the path in it, does not.
      expect(fields).toMatchObject({
        uploadPost: "answered",
        uploadHasPayload: false,
        uploadKeys: ["error", "error_descr"],
        uploadError: "ERR_UPLOAD_TEST",
        uploadAnswer: "<text>",
      });
    }
  });

  it("says the upload server was never reached when the address request fails", async () => {
    const denied = Object.assign(new Error("Access denied"), { code: 15 });
    mockGetMessagesUploadServer.mockReset().mockRejectedValue(denied);
    mockUploadAudioMessage.mockReset();
    mockUploadServerPost.mockReset();

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", { cfg }),
    ).rejects.toThrow();

    expect(mockUploadLogger.error).toHaveBeenLastCalledWith(
      "vk upload failed",
      expect.objectContaining({ uploadPost: "not-started" }),
    );
  });

  it("says the POST failed when the upload server refuses it without a JSON answer", async () => {
    // vk-io throws `new Error(response.statusText)` on a non-2xx answer (the
    // upload server's "Not Allowed" limit, a gateway's "Gateway Time-out"). The
    // server did answer, just not with JSON: that is neither "never reached"
    // nor an answer with keys.
    mockUploadLogger.error.mockClear();
    mockGetMessagesUploadServer.mockReset().mockResolvedValue({ upload_url: "https://upload.vk.example/audio" });
    mockUploadServerPost.mockReset().mockRejectedValue(new Error("Not Allowed"));
    mockUploadAudioMessage.mockReset().mockImplementation(async function (this: {
      upload: (url: string, options: object) => Promise<unknown>;
    }) {
      return await this.upload("https://upload.vk.example/audio", {});
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", { cfg }),
    ).rejects.toThrow("Not Allowed");

    const [, fields] = mockUploadLogger.error.mock.calls.at(-1) ?? [];
    expect(fields).toMatchObject({ uploadPost: "failed", errorName: "Error" });
    expect(fields).not.toHaveProperty("uploadKeys");
  });

  it("does not retry audio upload on a genuine (non-file) code=100", async () => {
    const paramError = Object.assign(
      new Error("One of the parameters specified was missing or invalid: peer_id is invalid"),
      { code: 100 },
    );
    mockUploadAudioMessage.mockRejectedValue(paramError);

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.mp3", "voice.mp3", "caption", { cfg }),
    ).rejects.toThrow();
    // Only one attempt — an arbitrary code=100 must not be masked as transient.
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
  });

  it("keeps the single-message path for a short local file", async () => {
    mockMessagesSend.mockResolvedValueOnce(88);
    mockProbeAudioDurationMs.mockResolvedValueOnce(60_000); // 1 min ≤ limit

    const result = await sendAudioMessageVk("456", "/tmp/voice.ogg", "voice.ogg", "caption", {
      cfg,
    });

    expect(mockProbeAudioDurationMs).toHaveBeenCalledWith("/tmp/voice.ogg", undefined);
    expect(mockSplitAudioAtSilence).not.toHaveBeenCalled();
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("splits an over-limit local file into multiple voice messages", async () => {
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000); // 10 min > limit
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage
      .mockResolvedValueOnce("audio_part1")
      .mockResolvedValueOnce("audio_part2");
    mockMessagesSend.mockResolvedValueOnce(101).mockResolvedValueOnce(102);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
      cfg,
      replyTo: "777",
    });

    expect(mockSplitAudioAtSilence).toHaveBeenCalledWith("/tmp/long.ogg", 270_000, {
      // The duration was already measured by the caller — no second ffprobe run.
      knownDurationMs: 600_000,
    });
    // Two voice uploads, one per segment.
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(2);
    expect(mockUploadAudioMessage.mock.calls[0]?.[0]).toMatchObject({
      source: expect.objectContaining({
        values: [expect.objectContaining({ value: "/tmp/part-0.ogg" })],
      }),
    });
    // Two voice messages sent in order; caption + replyTo on first only.
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(getSendCall(0)).toMatchObject({
      message: "caption",
      attachment: "audio_part1",
      reply_to: 777,
    });
    expect(getSendCall(1)).toMatchObject({ attachment: "audio_part2" });
    expect(getSendCall(1)).not.toHaveProperty("reply_to");
    // Segment temp files cleaned up.
    expect(mockCleanupAudioSegments).toHaveBeenCalledWith(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    expect(result).toEqual({ messageId: "102", chatId: "456" });
  });

  it("sends tail text chunks after all voice segments", async () => {
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage
      .mockResolvedValueOnce("audio_part1")
      .mockResolvedValueOnce("audio_part2");
    // 2 voice sends + 1 tail text-chunk send (5000 chars → 4096 + 904; the
    // first 4096 chunk rides voice #1, the 904 remainder is the single tail).
    mockMessagesSend
      .mockResolvedValueOnce(101)
      .mockResolvedValueOnce(102)
      .mockResolvedValueOnce(103);

    const longTail = "a".repeat(5000);
    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", longTail, { cfg });

    // First voice carries chunk 0; remaining text chunk comes after both voices.
    expect(mockMessagesSend).toHaveBeenCalledTimes(3);
    expect(getSendCall(0).attachment).toBe("audio_part1");
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(getSendCall(1).attachment).toBe("audio_part2");
    expect(getSendCall(2)).not.toHaveProperty("attachment");
    expect(getSendCall(2).message).toBe("a".repeat(904));
    expect(result).toEqual({ messageId: "103", chatId: "456" });
  });

  it("sends a measured over-limit source as a document when the split yields nothing", async () => {
    // Measured over the limit, and no validated split: the original used to be
    // retried as a voice message, which VK rejects exactly as it rejected the
    // split. It goes as a document instead — the one thing VK will take.
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce([]);
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg });

    expect(mockSplitAudioAtSilence).toHaveBeenCalledTimes(1);
    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).toHaveBeenCalledTimes(1);
    expect(mockUploadDocument.mock.calls[0]?.[0]).toMatchObject({
      source: expect.objectContaining({ value: "/tmp/long.ogg" }),
      title: "long.ogg",
    });
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(getSendCall(0)).toMatchObject({ message: "caption", attachment: "doc123_789" });
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("sends a document when the splitter itself fails on a measured over-limit source", async () => {
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockRejectedValueOnce(new Error("ffmpeg exploded"));
    mockMessagesSend.mockResolvedValueOnce(88);

    await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg });

    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).toHaveBeenCalledTimes(1);
  });

  it("sends a document when a segment upload fails before the first send", async () => {
    // Every segment is uploaded before anything is sent, so a failed upload has
    // shown the recipient nothing — the document replaces the reply, it does not
    // duplicate part of it.
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockRejectedValue(new Error("upload exploded"));
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg });

    expect(mockUploadDocument).toHaveBeenCalledTimes(1);
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(getSendCall(0)).toMatchObject({ attachment: "doc123_789" });
    expect(mockCleanupAudioSegments).toHaveBeenCalledWith(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("reports a partial delivery when a later voice message fails after the first was sent", async () => {
    // Pre-uploading makes the uploads atomic, not the sends. Once the first
    // voice message is out, a failure is reported as what it is — not replaced
    // by a document on top of it, not counted as a full delivery.
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    mockMessagesSend.mockResolvedValueOnce(101).mockRejectedValueOnce(new Error("send exploded"));

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg }),
    ).rejects.toMatchObject({ name: "VkPartialDeliveryError", delivered: 1, total: 2 });

    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(mockCleanupAudioSegments).toHaveBeenCalledWith(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
  });

  it("stops during the initial probe without uploading or sending anything", async () => {
    // The stop arrives while ffprobe runs. It must end the path right there:
    // caught as an ordinary failure, it used to fall through to uploading the
    // original after the gateway had asked everything to end.
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError();
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockProbeAudioDurationMs).toHaveBeenCalledWith("/tmp/long.ogg", controller.signal);
    expect(mockSplitAudioAtSilence).not.toHaveBeenCalled();
    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  it("stops during splitting without uploading or sending anything", async () => {
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockImplementationOnce(async () => {
      controller.abort();
      return ["/tmp/part-0.ogg", "/tmp/part-1.ogg"];
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockSplitAudioAtSilence).toHaveBeenCalledWith("/tmp/long.ogg", 270_000, {
      knownDurationMs: 600_000,
      signal: controller.signal,
    });
    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
    // What the split produced is not left behind in /tmp.
    expect(mockCleanupAudioSegments).toHaveBeenCalledWith(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
  });

  it("stops between segment sends and reports what was delivered", async () => {
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    mockMessagesSend.mockImplementationOnce(async () => {
      controller.abort();
      return 101;
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "VkPartialDeliveryError", delivered: 1, total: 2 });

    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(mockUploadDocument).not.toHaveBeenCalled();
  });

  it("does not start queued uploads once the stop has come", async () => {
    // Uploads for one token go one at a time. A transfer waiting in that queue
    // used to start when its turn came, stop or no stop — whatever it carried.
    let finishFirst!: (attachment: string) => void;
    mockUploadAudioMessage.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishFirst = resolve;
        }),
    );
    mockMessagesSend.mockResolvedValue(88);
    const first = sendAudioMessageVk("456", "/tmp/first.ogg", "first.ogg", undefined, { cfg });
    await vi.waitFor(() => expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1));

    const controller = new AbortController();
    const stopped = { cfg, abortSignal: controller.signal };
    const queuedVoice = sendAudioMessageVk("456", "/tmp/second.ogg", "second.ogg", undefined, stopped).catch(
      (error: unknown) => error,
    );
    const queuedDocument = sendDocumentVk("456", "/tmp/report.pdf", "report.pdf", undefined, stopped).catch(
      (error: unknown) => error,
    );
    const queuedPhoto = sendPhotoVk("456", "/tmp/picture.png", undefined, stopped).catch(
      (error: unknown) => error,
    );
    // Let them all reach the queue behind the first transfer.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockProbeAudioDurationMs).toHaveBeenCalledTimes(2);
    controller.abort();
    finishFirst("audio_message123_789");

    await expect(first).resolves.toEqual({ messageId: "88", chatId: "456" });
    await expect(queuedVoice).resolves.toMatchObject({ name: "AbortError" });
    await expect(queuedDocument).resolves.toMatchObject({ name: "AbortError" });
    await expect(queuedPhoto).resolves.toMatchObject({ name: "AbortError" });
    // The first transfer is the only one: the queued ones never started.
    expect(mockGetMessagesUploadServer).toHaveBeenCalledTimes(1);
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
  });

  // With the jitter pinned, a retry pause is told apart from every other timer
  // by its delay alone. retryDelayMs(1): a 250 ms base plus the jitter's share.
  const JITTER = 0.99;
  const firstPauseMs = 250 + Math.floor(JITTER * 250);

  describe("a stop during the pause before a retry", () => {
    // "Cut short" is proven by the pause timer being cleared, not by the wall
    // clock.
    let random: { mockRestore: () => void };
    let setTimer: MockInstance;
    let clearTimer: MockInstance;
    beforeEach(() => {
      random = vi.spyOn(Math, "random").mockReturnValue(JITTER);
      setTimer = vi.spyOn(globalThis, "setTimeout");
      clearTimer = vi.spyOn(globalThis, "clearTimeout");
    });
    afterEach(() => {
      random.mockRestore();
      setTimer.mockRestore();
      clearTimer.mockRestore();
    });

    /** Fails an attempt and stops 20 ms into the pause that follows it. */
    const failThenStop = (controller: AbortController, error: unknown) => async () => {
      setTimeout(() => controller.abort(), 20);
      throw error;
    };
    const fileUndefined = () => Object.assign(new Error("file is undefined"), { code: 100 });
    const addressDenied = () => Object.assign(new Error("Access denied"), { code: 15 });

    it.each([
      {
        name: "the upload-address request",
        arrange: (controller: AbortController) => {
          mockGetMessagesUploadServer.mockImplementationOnce(failThenStop(controller, addressDenied()));
        },
        attempts: () => mockGetMessagesUploadServer.mock.calls.length,
      },
      {
        name: "a voice transfer",
        arrange: (controller: AbortController) => {
          mockUploadAudioMessage.mockImplementationOnce(failThenStop(controller, fileUndefined()));
        },
        attempts: () => mockUploadAudioMessage.mock.calls.length,
      },
      {
        name: "a segment transfer of a split reply",
        arrange: (controller: AbortController) => {
          mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
          mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
          mockUploadAudioMessage.mockImplementationOnce(failThenStop(controller, fileUndefined()));
        },
        attempts: () => mockUploadAudioMessage.mock.calls.length,
      },
    ])("ends the send there, with no further attempt at $name", async ({ arrange, attempts }) => {
      const controller = new AbortController();
      arrange(controller);
      mockMessagesSend.mockResolvedValue(88);

      await expect(
        sendAudioMessageVk("456", "/tmp/voice.ogg", "voice.ogg", "caption", {
          cfg,
          abortSignal: controller.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });

      // Cut short by the stop, not waited out: the one pause timer was cleared.
      const pauses = setTimer.mock.calls.flatMap((call, index) =>
        call[1] === firstPauseMs ? [setTimer.mock.results[index]?.value] : [],
      );
      expect(pauses).toHaveLength(1);
      expect(clearTimer).toHaveBeenCalledWith(pauses[0]);
      expect(attempts()).toBe(1);
      expect(mockUploadDocument).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
    });
  });

  it("does not start the transfer when the stop lands during the upload-address request", async () => {
    // Nor a retry pause: the stop's own AbortError reads as retryable ("abort"
    // is in the retryable set), and a pause on a signal already aborted would
    // run its full length before the next attempt noticed the stop.
    const random = vi.spyOn(Math, "random").mockReturnValue(JITTER);
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    try {
      const controller = new AbortController();
      let answerAddress!: (server: { upload_url: string }) => void;
      mockGetMessagesUploadServer.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answerAddress = resolve;
          }),
      );

      const sending = sendAudioMessageVk("456", "/tmp/voice.ogg", "voice.ogg", "caption", {
        cfg,
        abortSignal: controller.signal,
      });
      await vi.waitFor(() => expect(mockGetMessagesUploadServer).toHaveBeenCalledTimes(1));
      controller.abort();
      answerAddress({ upload_url: "https://upload.vk.example/audio" });

      await expect(sending).rejects.toMatchObject({ name: "AbortError" });
      expect(mockUploadAudioMessage).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
      expect(setTimer.mock.calls.some((call) => call[1] === firstPauseMs)).toBe(false);
    } finally {
      random.mockRestore();
      setTimer.mockRestore();
    }
  });

  it("stops between the caption messages that follow a single voice", async () => {
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(60_000);
    // 9000 characters: the first chunk rides the voice, two more follow as text.
    mockMessagesSend.mockResolvedValueOnce(101).mockImplementationOnce(async () => {
      controller.abort();
      return 102;
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/voice.ogg", "voice.ogg", "a".repeat(9000), {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
  });

  it("counts the caption messages already sent when a stop cuts a split reply short", async () => {
    // A stop between tail chunks is a partial delivery, and the chunks that
    // went out are part of what was delivered.
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    mockMessagesSend
      .mockResolvedValueOnce(101)
      .mockResolvedValueOnce(102)
      .mockImplementationOnce(async () => {
        controller.abort();
        return 103;
      });

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "a".repeat(9000), {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "VkPartialDeliveryError", delivered: 3, total: 4 });

    // Two voices and the first tail chunk; the second tail chunk never went out.
    expect(mockMessagesSend).toHaveBeenCalledTimes(3);
    expect(mockUploadDocument).not.toHaveBeenCalled();
  });

  it("sends no document when the first segment send fails without an answer from VK", async () => {
    // VK may already show the first part of the reply; the whole recording as
    // a document on top would repeat it.
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    const failure = new Error("boom");
    mockMessagesSend.mockRejectedValueOnce(failure);

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg }),
    ).rejects.toMatchObject({ name: "VkSendOutcomeUnknownError", cause: failure });

    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockCleanupAudioSegments).toHaveBeenCalledWith(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
  });

  it("still sends a document when VK refuses the first segment with an error code", async () => {
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    mockMessagesSend
      .mockRejectedValueOnce(
        Object.assign(new Error("Can't send messages for users without permission"), { code: 901 }),
      )
      .mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg });

    expect(mockUploadDocument).toHaveBeenCalledTimes(1);
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(getSendCall(1)).toMatchObject({ message: "caption", attachment: "doc123_789" });
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("sends a document when the splitter runs out of its own deadline", async () => {
    // The splitter's private deadline reaches us as an AbortError (cause
    // TimeoutError) while the gateway keeps running. That is a failed split,
    // and a failed split of an over-limit source goes as a document.
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockRejectedValueOnce(
      Object.assign(
        new Error("The operation was aborted", {
          cause: new DOMException("The operation timed out.", "TimeoutError"),
        }),
        { name: "AbortError", code: "ABORT_ERR" },
      ),
    );
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
      cfg,
      abortSignal: controller.signal,
    });

    expect(controller.signal.aborted).toBe(false);
    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).toHaveBeenCalledTimes(1);
    expect(getSendCall(0)).toMatchObject({ message: "caption", attachment: "doc123_789" });
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });

  it("stops without a document when the gateway stop interrupts the splitter", async () => {
    const controller = new AbortController();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError();
    });

    await expect(
      sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", {
        cfg,
        abortSignal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  it("does not crash and falls back when probe throws", async () => {
    mockProbeAudioDurationMs.mockRejectedValueOnce(new Error("ffprobe missing"));
    mockMessagesSend.mockResolvedValueOnce(88);

    const result = await sendAudioMessageVk("456", "/tmp/long.ogg", "long.ogg", "caption", { cfg });

    expect(mockSplitAudioAtSilence).not.toHaveBeenCalled();
    expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ messageId: "88", chatId: "456" });
  });
});

describe("sendFormattedMediaVk", () => {
  it("sends media with the first formatted chunk and returns the final tail result", async () => {
    mockMessagesSend.mockResolvedValueOnce(1).mockResolvedValueOnce(2);

    const result = await sendFormattedMediaVk("123", "a".repeat(5000), "https://example.com/img.png", { cfg });

    expect(result).toEqual({ messageId: "2", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "img.png",
        contentType: "image/png",
      },
    });
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(getSendCall(0).attachment).toBe("photo123_456");
    expect(getSendCall(1).message).toBe("a".repeat(904));
    expect(getSendCall(1)).not.toHaveProperty("attachment");
  });
});

// ── sendTypingVk ─────────────────────────────────────────────────────────────

describe("sendTypingVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesMarkAsRead.mockReset().mockResolvedValue(1);
    mockSetActivity.mockReset().mockResolvedValue(1);
    mockGroupsGetById.mockReset().mockResolvedValue({ groups: [{ id: 12345678, name: "Test Group" }] });
    vi.mocked(VK).mockClear();
  });

  it("sends typing indicator", async () => {
    await sendTypingVk("123", makeAccount());

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockSetActivity).toHaveBeenCalledWith({
      group_id: 12345678,
      peer_id: 123,
      type: "typing",
    });
  });

  it("sends chat typing through execute without looking up a group_id", async () => {
    await sendTypingVk("vk:chat:2000000001", makeAccount());

    expectChatExecute("setActivity", { peer_id: 2000000001, type: "typing" });
    expect(mockGroupsGetById).not.toHaveBeenCalled();
    expect(mockSetActivity).not.toHaveBeenCalled();
  });

  it("propagates a failed execute request so the caller can log it", async () => {
    const error = Object.assign(new Error("Access denied"), { code: 15 });
    mockExecute.mockRejectedValueOnce(error);

    await expect(sendTypingVk("2000000001", makeAccount())).rejects.toBe(error);
    expect(mockExecute).toHaveBeenCalledOnce();
  });

  it("retries a transient VKScript error before confirming typing", async () => {
    const error = Object.assign(new Error("Internal error"), { code: 10 });
    mockExecute.mockResolvedValueOnce({ response: false, errors: [error] });

    await sendTypingVk("2000000001", makeAccount());
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  it("silently returns when token is empty", async () => {
    await sendTypingVk("123", makeAccount({ token: "" }));

    expect(mockSetActivity).not.toHaveBeenCalled();
  });

  it("silently returns when peer ID is not a number", async () => {
    await sendTypingVk("abc", makeAccount());

    expect(mockSetActivity).not.toHaveBeenCalled();
  });

  it("normalizes vk-prefixed peer IDs", async () => {
    await sendTypingVk("vk:user:123", makeAccount());

    expect(mockSetActivity).toHaveBeenCalledWith(
      expect.objectContaining({ peer_id: 123 }),
    );
  });

  it("throws typing errors so the caller can log them", async () => {
    mockSetActivity.mockRejectedValueOnce(new Error("VK API error"));

    await expect(sendTypingVk("123", makeAccount())).rejects.toThrow("VK API error");
  });

  it("omits group_id when the token group cannot be resolved", async () => {
    mockGroupsGetById.mockRejectedValueOnce(new Error("groups.getById failed"));

    await sendTypingVk("123", makeAccount());

    expect(mockSetActivity).toHaveBeenCalledWith({
      peer_id: 123,
      type: "typing",
    });
  });
});

describe("markMessageReadVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesMarkAsRead.mockReset().mockResolvedValue(1);
    vi.mocked(VK).mockClear();
  });

  it("marks the incoming VK message as read", async () => {
    await markMessageReadVk("123", "77", makeAccount());

    expect(mockMessagesMarkAsRead).toHaveBeenCalledWith({
      peer_id: 123,
      start_message_id: 77,
      mark_conversation_as_read: true,
    });
  });

  it("returns early when peer or message id is invalid", async () => {
    await markMessageReadVk("abc", "77", makeAccount());
    await markMessageReadVk("123", "nope", makeAccount());

    expect(mockMessagesMarkAsRead).not.toHaveBeenCalled();
  });

  it("normalizes vk-prefixed peer IDs before marking messages read", async () => {
    await markMessageReadVk("vk:chat:123", "77", makeAccount());

    expect(mockMessagesMarkAsRead).toHaveBeenCalledWith({
      peer_id: 123,
      start_message_id: 77,
      mark_conversation_as_read: true,
    });
  });
});

describe("mapEmojiToVkReactionId", () => {
  it("maps known emojis to their VK reaction ids", () => {
    expect(mapEmojiToVkReactionId("❤️")).toBe(1);
    expect(mapEmojiToVkReactionId("🔥")).toBe(2);
    expect(mapEmojiToVkReactionId("😂")).toBe(3);
    expect(mapEmojiToVkReactionId("👍")).toBe(4);
    expect(mapEmojiToVkReactionId("💩")).toBe(5);
    expect(mapEmojiToVkReactionId("😡")).toBe(8);
    expect(mapEmojiToVkReactionId("🤔")).toBe(12);
    expect(mapEmojiToVkReactionId("🎉")).toBe(16);
  });

  it("falls back to thumbs up for unsupported emoji", () => {
    expect(mapEmojiToVkReactionId("👀")).toBe(4);
    expect(mapEmojiToVkReactionId("🧠")).toBe(4);
    expect(mapEmojiToVkReactionId("not-an-emoji")).toBe(4);
  });
});

describe("sendReactionVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockSendReaction.mockReset().mockResolvedValue(1);
    vi.mocked(VK).mockClear();
  });

  it("posts the mapped reaction id to VK", async () => {
    const ok = await sendReactionVk("123", 42, "👍", makeAccount());

    expect(ok).toBe(true);
    expect(mockSendReaction).toHaveBeenCalledWith({
      peer_id: 123,
      cmid: 42,
      reaction_id: 4,
    });
  });

  it("normalizes vk-prefixed peer IDs", async () => {
    await sendReactionVk("vk:chat:9", 7, "❤️", makeAccount());

    expect(mockSendReaction).toHaveBeenCalledWith({
      peer_id: 9,
      cmid: 7,
      reaction_id: 1,
    });
  });

  it("silently returns false when token is empty", async () => {
    const ok = await sendReactionVk("123", 42, "👍", makeAccount({ token: "" }));

    expect(ok).toBe(false);
    expect(mockSendReaction).not.toHaveBeenCalled();
  });

  it("silently returns false when peer or cmid is invalid", async () => {
    await sendReactionVk("abc", 42, "👍", makeAccount());
    await sendReactionVk("123", Number.NaN, "👍", makeAccount());

    expect(mockSendReaction).not.toHaveBeenCalled();
  });
});

describe("deleteReactionVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockDeleteReaction.mockReset().mockResolvedValue(1);
    vi.mocked(VK).mockClear();
  });

  it("posts deleteReaction with peer_id and cmid", async () => {
    await deleteReactionVk("123", 42, makeAccount());

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockDeleteReaction).toHaveBeenCalledWith({
      peer_id: 123,
      cmid: 42,
    });
  });

  it("removes a chat reaction through execute using the conversation message id", async () => {
    await deleteReactionVk("2000000001", 42, makeAccount());

    expectChatExecute("deleteReaction", { peer_id: 2000000001, cmid: 42 });
    expect(mockDeleteReaction).not.toHaveBeenCalled();
  });

  it("propagates VKScript errors even with a success response", async () => {
    const error = Object.assign(new Error("Invalid cmid"), { code: 100 });
    mockExecute.mockResolvedValueOnce({ response: 1, errors: [error] });

    await expect(deleteReactionVk("2000000001", 42, makeAccount())).rejects.toBe(error);
    expect(mockExecute).toHaveBeenCalledOnce();
  });

  it.each([0, 2, "1", true])("rejects an unconfirmed execute response of %j", async (response) => {
    mockExecute.mockResolvedValueOnce({ response, errors: [] });
    await expect(deleteReactionVk("2000000001", 42, makeAccount())).rejects.toThrow("deleteReaction");
  });

  it("skips missing credentials, invalid peers and non-finite cmids before execute", async () => {
    await deleteReactionVk("2000000001", 42, makeAccount({ token: "" }));
    await deleteReactionVk("abc", 42, makeAccount());
    await deleteReactionVk("2000000001", Number.NaN, makeAccount());
    await deleteReactionVk("2000000001", Number.POSITIVE_INFINITY, makeAccount());

    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockDeleteReaction).not.toHaveBeenCalled();
  });
});

describe("editMessageVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesEdit.mockReset().mockResolvedValue(1);
    vi.mocked(VK).mockClear();
  });

  it("edits the message in place by message_id", async () => {
    const ok = await editMessageVk("123", 42, "🛠️ Bash", makeAccount());

    expect(ok).toBe(true);
    expect(mockMessagesEdit).toHaveBeenCalledWith({
      peer_id: 123,
      message_id: 42,
      message: "🛠️ Bash",
      keep_forward_messages: 1,
      keep_snippets: 1,
    });
  });

  it("normalizes vk-prefixed peer IDs", async () => {
    await editMessageVk("vk:chat:9", 7, "🔎 Web Search", makeAccount());

    expect(mockMessagesEdit).toHaveBeenCalledWith(
      expect.objectContaining({ peer_id: 9, message_id: 7 }),
    );
  });

  it("returns false without calling VK when token is empty", async () => {
    const ok = await editMessageVk("123", 42, "x", makeAccount({ token: "" }));

    expect(ok).toBe(false);
    expect(mockMessagesEdit).not.toHaveBeenCalled();
  });

  it("returns false when peer or message_id is invalid", async () => {
    expect(await editMessageVk("abc", 42, "x", makeAccount())).toBe(false);
    expect(await editMessageVk("123", 0, "x", makeAccount())).toBe(false);
    expect(await editMessageVk("123", Number.NaN, "x", makeAccount())).toBe(false);
    expect(mockMessagesEdit).not.toHaveBeenCalled();
  });

  it("passes format_data (serialized) when rich-text runs are provided", async () => {
    await editMessageVk("123", 42, "bold", makeAccount(), {
      formatData: { version: 1, items: [{ type: "bold", offset: 0, length: 4 }] },
    });
    const call = mockMessagesEdit.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.peer_id).toBe(123);
    expect(call.message_id).toBe(42);
    expect(typeof call.format_data).toBe("string");
    expect(JSON.parse(call.format_data as string)).toEqual({
      version: 1,
      items: [{ type: "bold", offset: 0, length: 4 }],
    });
  });

  it("omits format_data when there are no rich-text runs", async () => {
    await editMessageVk("123", 42, "plain", makeAccount(), {
      formatData: { version: 1, items: [] },
    });
    const call = mockMessagesEdit.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call.format_data).toBeUndefined();
  });
});

describe("deleteMessageVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesDelete.mockReset().mockResolvedValue(1);
    vi.mocked(VK).mockClear();
  });

  it("deletes the message for everyone by id", async () => {
    await deleteMessageVk("123", 42, makeAccount());

    expect(mockMessagesDelete).toHaveBeenCalledWith({
      peer_id: 123,
      message_ids: [42],
      delete_for_all: 1,
    });
  });

  it("no-ops on empty token or invalid id", async () => {
    await deleteMessageVk("123", 42, makeAccount({ token: "" }));
    await deleteMessageVk("123", 0, makeAccount());

    expect(mockMessagesDelete).not.toHaveBeenCalled();
  });
});

describe("sendPayloadVk", () => {
  beforeEach(() => {
    clearVkInstances();
    mockMessagesSend.mockReset().mockResolvedValue(22);
    vi.mocked(VK).mockClear();
  });

  it("sends explicit vk buttons through sendMessageVk", async () => {
    const result = await sendPayloadVk(
      "123",
      {
        text: "Select a provider:",
        channelData: {
          vk: {
            buttons: [[{ text: "OpenAI", callback_data: "/models openai", style: "primary" }]],
          },
        },
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "22", chatId: "123" });
    const call = getSendCall();
    expect(call.message).toBe("Select a provider:");
    const keyboard = parseVkKeyboard(call.keyboard);
    expect(keyboard.buttons[0]?.[0]?.action.label).toBe("OpenAI");
    expect(keyboard.buttons[0]?.[0]?.action.payload).toBe(JSON.stringify({ oc: "/models openai" }));
  });

  it("enriches parsed model text with keyboard buttons containing correct labels", async () => {
    await sendPayloadVk(
      "123",
      {
        text: [
          "Providers:",
          "- anthropic (2)",
          "- openai (3)",
          "",
          "Use: /models <provider>",
        ].join("\n"),
      },
      { cfg },
    );

    const call = getSendCall();
    const parsed = parseVkKeyboard(call.keyboard);
    const labels = parsed.buttons.flat().map((b) => b.action.label);
    expect(labels).toContain("anthropic");
    expect(labels).toContain("openai");

    const payloads = parsed.buttons.flat().map((b) => JSON.parse(b.action.payload));
    expect(payloads).toContainEqual({ oc: "/models anthropic" });
    expect(payloads).toContainEqual({ oc: "/models openai" });
  });

  it("returns null when payload has no text or media", async () => {
    const result = await sendPayloadVk("123", { text: "   " }, { cfg });
    expect(result).toBeNull();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  it("sends an explicit empty keyboard when clearKeyboard=true and no new buttons exist", async () => {
    await sendPayloadVk(
      "123",
      {
        text: "Done.",
      },
      { cfg, clearKeyboard: true },
    );

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        keyboard: JSON.stringify({ one_time: false, buttons: [] }),
      }),
    );
  });

  it("sends chunked text and only attaches the keyboard to the final chunk", async () => {
    mockMessagesSend.mockResolvedValue(22);
    const text = "a".repeat(4100);

    await sendPayloadVk(
      "123",
      {
        text,
        channelData: {
          vk: {
            buttons: [[{ text: "OpenAI", callback_data: "/models openai", style: "primary" }]],
          },
        },
      },
      { cfg },
    );

    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    const firstCall = getSendCall(0);
    expect(firstCall.message).toBe("a".repeat(4096));
    expect(firstCall).not.toHaveProperty("keyboard");

    const secondCall = getSendCall(1);
    expect(secondCall.message).toBe("a".repeat(4));
    const keyboard = parseVkKeyboard(secondCall.keyboard);
    expect(keyboard.buttons[0]?.[0]?.action.label).toBe("OpenAI");
    expect(keyboard.buttons[0]?.[0]?.action.payload).toBe(JSON.stringify({ oc: "/models openai" }));
  });

  it("sends image media through VK upload flow instead of appending a link to text", async () => {
    mockMessagesSend.mockResolvedValueOnce(24);

    await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "photo.png",
        contentType: "image/png",
      },
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "caption",
        attachment: "photo123_456",
      }),
    );
  });

  it("refuses a remote photo that exceeds the media ceiling", async () => {
    // The limit applies before the first VK upload, including its fallback.
    process.env.VK_REMOTE_AUDIO_MAX_BYTES = "4";
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: { get: () => "image/png" },
      body: (async function* () {
        yield new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      })(),
    } as unknown as Response);
    mockMessagesSend.mockResolvedValue(77);

    try {
      await sendPayloadVk(
        "123",
        { text: "caption", mediaUrl: "https://example.com/big.png" },
        { cfg },
      );
      expect(mockUploadPhoto).not.toHaveBeenCalled();
      expect(mockUploadDocument).not.toHaveBeenCalled();
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockReleaseRemoteMedia).toHaveBeenCalledTimes(1);
      expect(getSendCall().message).toBe("caption\nhttps://example.com/big.png");
    } finally {
      delete process.env.VK_REMOTE_AUDIO_MAX_BYTES;
    }
  });

  it("retries image upload with the same guarded bytes without downloading again", async () => {
    const invalidPhotoError = Object.assign(
      new Error("Code №100 - One of the parameters specified was missing or invalid: photo is undefined"),
      { code: 100 },
    );
    mockUploadPhoto.mockRejectedValueOnce(invalidPhotoError).mockResolvedValueOnce("photo321_654");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: {
        get: () => "image/png",
      },
      // The reader streams: it takes `body`, not `arrayBuffer()`.
      body: (async function* () {
        yield new Uint8Array(Uint8Array.from([1, 2, 3, 4]));
      })(),
      arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer,
    } as unknown as Response);
    mockMessagesSend.mockResolvedValueOnce(34);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "34", chatId: "123" });
    expect(mockFetch).toHaveBeenCalledWith("https://example.com/photo.png", expect.any(Object));
    expect(mockGuardedFetch).toHaveBeenCalledTimes(1);
    expect(mockUploadPhoto).toHaveBeenCalledTimes(2);
    expect(mockUploadPhoto.mock.calls[0]?.[0]).toEqual({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "photo.png",
        contentType: "image/png",
      },
    });
    expect(mockUploadPhoto.mock.calls[1]?.[0]).toEqual(mockUploadPhoto.mock.calls[0]?.[0]);
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "caption",
        attachment: "photo321_654",
      }),
    );
  });

  it("reuses the guarded photo bytes as a document after photo retries are exhausted", async () => {
    const invalidPhotoError = Object.assign(
      new Error("Code №100 - One of the parameters specified was missing or invalid: photo is undefined"),
      { code: 100 },
    );
    mockUploadPhoto.mockRejectedValue(invalidPhotoError);
    mockUploadDocument.mockResolvedValueOnce("doc321_654");
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: {
        get: () => "image/png",
      },
      // The reader streams: it takes `body`, not `arrayBuffer()`.
      body: (async function* () {
        yield new Uint8Array(Uint8Array.from([1, 2, 3, 4]));
      })(),
      arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer,
    } as unknown as Response);
    mockMessagesSend.mockResolvedValueOnce(38);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "38", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledTimes(3);
    expect(mockGuardedFetch).toHaveBeenCalledTimes(1);
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "photo.png",
        contentType: "image/png",
      },
      title: "photo.png",
    });
  });

  it("falls back to URL text without uploading when the guarded photo download fails", async () => {
    mockFetch.mockRejectedValueOnce(new Error("download failed"));
    mockMessagesSend.mockResolvedValueOnce(35);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "35", chatId: "123" });
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "caption\nhttps://example.com/photo.png",
      }),
    );
    expect(getSendCall(mockMessagesSend.mock.calls.length - 1)).not.toHaveProperty("attachment");
  });

  it("rethrows non-fallback photo upload errors", async () => {
    const photoError = new Error("photo upload exploded");
    mockUploadPhoto.mockRejectedValueOnce(photoError);

    await expect(
      sendPayloadVk(
        "123",
        {
          text: "caption",
          mediaUrl: "https://example.com/photo.png",
        },
        { cfg },
      ),
    ).rejects.toThrow("photo upload exploded");
  });

  it("falls back to URL text when fetched URL is not an image content-type", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: {
        get: () => "text/html; charset=utf-8",
      },
      // The reader streams: it takes `body`, not `arrayBuffer()`.
      body: (async function* () {
        yield new Uint8Array(Buffer.from("<html>not image</html>"));
      })(),
      arrayBuffer: async () => Buffer.from("<html>not image</html>").buffer,
    } as unknown as Response);
    mockMessagesSend.mockResolvedValueOnce(36);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "36", chatId: "123" });
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockReleaseRemoteMedia).toHaveBeenCalledTimes(1);
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "caption\nhttps://example.com/photo.png",
      }),
    );
    expect(getSendCall(mockMessagesSend.mock.calls.length - 1)).not.toHaveProperty("attachment");
  });

  it("falls back to document upload when photo upload is denied by token scopes", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    mockUploadPhoto.mockRejectedValueOnce(scopeError);
    mockUploadDocument.mockResolvedValueOnce("doc123_789");
    mockMessagesSend.mockResolvedValueOnce(29);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "29", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "photo.png",
        contentType: "image/png",
      },
    });
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "photo.png",
        contentType: "image/png",
      },
      title: "photo.png",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "caption",
        attachment: "doc123_789",
      }),
    );
  });

  it("falls back to URL text when both photo and document uploads are denied by token scopes", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    mockUploadPhoto.mockRejectedValueOnce(scopeError);
    mockUploadDocument.mockRejectedValueOnce(scopeError);
    mockMessagesSend.mockResolvedValueOnce(30);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "30", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
          filename: "photo.png",
          contentType: "image/png",
        },
      }),
    );
    expect(mockUploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
          filename: "photo.png",
          contentType: "image/png",
        },
        title: "photo.png",
      }),
    );
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "caption\nhttps://example.com/photo.png",
      }),
    );
    expect(getSendCall(mockMessagesSend.mock.calls.length - 1)).not.toHaveProperty(
      "attachment",
    );
  });

  it("rethrows non-fallback errors from document upload after photo rejection", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    const documentError = new Error("document upload exploded");
    mockUploadPhoto.mockRejectedValueOnce(scopeError);
    mockUploadDocument.mockRejectedValueOnce(documentError);

    await expect(
      sendPayloadVk(
        "123",
        {
          text: "caption",
          mediaUrl: "https://example.com/photo.png",
        },
        { cfg },
      ),
    ).rejects.toThrow("document upload exploded");
  });

  it("sends explanatory text fallback when media has no public URL and upload is denied", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    mockUploadPhoto.mockRejectedValueOnce(scopeError);
    mockUploadDocument.mockRejectedValueOnce(scopeError);
    mockMessagesSend.mockResolvedValueOnce(33);

    const result = await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "data:image/png;base64,iVBORw0KGgo=",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "33", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ value: expect.any(Buffer) }),
      }),
    );
    expect(mockUploadDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        source: expect.objectContaining({ value: expect.any(Buffer) }),
      }),
    );
    const fallbackCall = getSendCall(mockMessagesSend.mock.calls.length - 1);
    expect(fallbackCall.message).toContain("caption");
    expect(fallbackCall.message).toContain(
      "Attachment could not be delivered; sent as text instead.",
    );
    expect(fallbackCall).not.toHaveProperty("attachment");
  });

  it("sends audio media through VK audio_message upload flow", async () => {
    mockMessagesSend.mockResolvedValueOnce(28);
    stubAudioDownload();

    await sendPayloadVk(
      "123",
      {
        text: "voice caption",
        mediaUrl: "https://example.com/voice.mp3",
      },
      { cfg },
    );

    expect(mockUploadAudioMessage).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        uploadUrl: "https://upload.vk.example/audio",
        values: [
          {
            value: expect.stringContaining("vk-media-src-"),
            filename: "voice.mp3",
            contentType: "audio/mpeg",
          },
        ],
      },
      title: "voice.mp3",
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "voice caption",
        attachment: "audio_message123_789",
      }),
    );
  });

  it("falls back to URL text when audio_message upload is denied by token scopes", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    // Error 15 is retried (transient under batching); reject every attempt so
    // the retries are exhausted and the URL-text fallback is exercised.
    mockUploadAudioMessage.mockRejectedValue(scopeError);
    mockMessagesSend.mockResolvedValueOnce(37);
    stubAudioDownload();

    const result = await sendPayloadVk(
      "123",
      {
        text: "voice caption",
        mediaUrl: "https://example.com/voice.mp3",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "37", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "voice caption\nhttps://example.com/voice.mp3",
      }),
    );
  });

  it("falls back to text when audio_message upload fails (voice is best-effort)", async () => {
    const audioError = new Error("audio upload exploded");
    mockUploadAudioMessage.mockRejectedValue(audioError);
    mockMessagesSend.mockResolvedValueOnce(41);
    stubAudioDownload();

    const result = await sendPayloadVk(
      "123",
      {
        text: "voice caption",
        mediaUrl: "https://example.com/voice.mp3",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "41", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "voice caption\nhttps://example.com/voice.mp3",
      }),
    );
  });

  it("falls back to the link, not to a vk-io fetch, when the remote audio is refused", async () => {
    // The refused download ends the media path; the reply still carries the
    // link as text, which is not a second download.
    process.env.VK_REMOTE_AUDIO_MAX_BYTES = "4";
    try {
      stubAudioDownload(16);
      mockMessagesSend.mockResolvedValueOnce(42);

      const result = await sendPayloadVk(
        "123",
        { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
        { cfg },
      );

      expect(result).toEqual({ messageId: "42", chatId: "123" });
      expect(mockUploadAudioMessage).not.toHaveBeenCalled();
      expect(mockMessagesSend).toHaveBeenCalledTimes(1);
      expect(getSendCall(0).message).toBe("voice caption\nhttps://example.com/voice.mp3");
    } finally {
      delete process.env.VK_REMOTE_AUDIO_MAX_BYTES;
    }
  });

  it("does not fall back to text when the send was cancelled", async () => {
    const controller = new AbortController();
    stubAudioDownload();
    mockProbeAudioDurationMs.mockImplementationOnce(async () => {
      controller.abort();
      throw abortError();
    });

    await expect(
      sendPayloadVk(
        "123",
        { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
        { cfg, abortSignal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  it("sends nothing once a stop lands while the voice is uploading", async () => {
    // The stop comes while the upload is in flight. VK keeps that upload — it
    // was already accepted — but no new request may start after the stop:
    // neither the voice message nor a text fallback in its place.
    const controller = new AbortController();
    stubAudioDownload();
    let finishUpload!: (attachment: string) => void;
    mockUploadAudioMessage.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          finishUpload = resolve;
        }),
    );
    mockMessagesSend.mockResolvedValue(88);

    const sending = sendPayloadVk(
      "123",
      { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
      { cfg, abortSignal: controller.signal },
    );
    await vi.waitFor(() => expect(mockUploadAudioMessage).toHaveBeenCalledTimes(1));
    controller.abort();
    finishUpload("audio_message123_789");

    await expect(sending).rejects.toMatchObject({ name: "AbortError" });
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  describe("a voice message VK may already have accepted", () => {
    // The send failed without an answer from VK. The retries reuse one
    // random_id, so VK may have taken the voice, and the caption with the link
    // sent as text on top would reach the recipient twice.
    it.each([
      { failure: "a failure with no VK code", error: () => new Error("boom"), attempts: 1 },
      {
        // What vk-io's own request timeout throws: node-fetch's AbortError.
        failure: "vk-io's request timeout",
        error: () => Object.assign(new Error("The operation was aborted."), { name: "AbortError", type: "aborted" }),
        attempts: 3,
      },
      {
        // A numeric `code` that is not VK's: 20, the legacy DOM code of AbortError.
        failure: "a DOMException from the transport",
        error: () => new DOMException("The operation was aborted.", "AbortError"),
        attempts: 3,
      },
    ])("sends no fallback after $failure", async ({ error, attempts }) => {
      stubAudioDownload();
      const failure = error();
      mockMessagesSend.mockRejectedValue(failure);

      // Remote materialization uses real filesystem I/O. Keep the retry clock
      // real too, so it cannot race the download and leak work into the next test.
      await expect(sendPayloadVk(
        "123",
        { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
        { cfg },
      )).rejects.toMatchObject({ name: "VkSendOutcomeUnknownError", cause: failure });

      // Only the voice itself, retried under one random_id — no text after it.
      expect(mockMessagesSend).toHaveBeenCalledTimes(attempts);
      const calls = mockMessagesSend.mock.calls.map(([call]) => call as VkSendCall);
      expect(calls.every((call) => call.attachment === "audio_message123_789")).toBe(true);
      expect(new Set(calls.map((call) => call.random_id)).size).toBe(1);
    });

    it("still falls back to text when VK refused the voice with an error code", async () => {
      // A coded failure is VK's definite answer: the voice was not delivered.
      stubAudioDownload();
      mockMessagesSend
        .mockRejectedValueOnce(
          Object.assign(new Error("Can't send messages for users without permission"), { code: 901 }),
        )
        .mockResolvedValueOnce(44);

      const result = await sendPayloadVk(
        "123",
        { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
        { cfg },
      );

      expect(result).toEqual({ messageId: "44", chatId: "123" });
      expect(mockMessagesSend).toHaveBeenCalledTimes(2);
      expect(getSendCall(1)).not.toHaveProperty("attachment");
      expect(getSendCall(1).message).toBe("voice caption\nhttps://example.com/voice.mp3");
    });
  });

  it("falls back to text when the voice upload times out on its own while the gateway runs", async () => {
    // vk-io reports its own request timeout as an AbortError. With no stop from
    // the gateway that is a failed voice like any other, and the reply still
    // goes out as text.
    const controller = new AbortController();
    stubAudioDownload();
    mockUploadAudioMessage.mockRejectedValue(
      Object.assign(new Error("The operation was aborted."), { name: "AbortError" }),
    );
    mockMessagesSend.mockResolvedValueOnce(43);

    const result = await sendPayloadVk(
      "123",
      { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
      { cfg, abortSignal: controller.signal },
    );

    expect(controller.signal.aborted).toBe(false);
    expect(result).toEqual({ messageId: "43", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
    expect(getSendCall(0).message).toBe("voice caption\nhttps://example.com/voice.mp3");
  });

  it("does not re-send a partially delivered voice reply as text", async () => {
    stubAudioDownload();
    mockProbeAudioDurationMs.mockResolvedValueOnce(600_000);
    mockSplitAudioAtSilence.mockResolvedValueOnce(["/tmp/part-0.ogg", "/tmp/part-1.ogg"]);
    mockUploadAudioMessage.mockResolvedValueOnce("audio_part1").mockResolvedValueOnce("audio_part2");
    mockMessagesSend.mockResolvedValueOnce(101).mockRejectedValueOnce(new Error("send exploded"));

    await expect(
      sendPayloadVk(
        "123",
        { text: "voice caption", mediaUrl: "https://example.com/voice.mp3" },
        { cfg },
      ),
    ).rejects.toMatchObject({ name: "VkPartialDeliveryError", delivered: 1, total: 2 });

    // Exactly the two voice sends: no text fallback on top of what went out.
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
  });

  it("sends remaining text chunks after media as plain messages", async () => {
    mockMessagesSend.mockResolvedValue(31);
    const text = "a".repeat(9000);

    const result = await sendPayloadVk(
      "123",
      {
        text,
        mediaUrl: "https://example.com/photo.png",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "31", chatId: "123" });
    expect(mockMessagesSend).toHaveBeenCalledTimes(3);
    expect(getSendCall(0).message).toBe("a".repeat(4096));
    expect(getSendCall(0).attachment).toBe("photo123_456");
    expect(getSendCall(1).message).toBe("a".repeat(4096));
    expect(getSendCall(1)).not.toHaveProperty("attachment");
    expect(getSendCall(2).message).toBe("a".repeat(808));
    expect(getSendCall(2)).not.toHaveProperty("attachment");
  });

  it("falls back to URL text when document upload is denied by token scopes", async () => {
    const scopeError = Object.assign(
      new Error("Code №15 - Access denied: no access to call this method. It cannot be called with current scopes."),
      { code: 15 },
    );
    mockUploadDocument.mockRejectedValueOnce(scopeError);
    mockMessagesSend.mockResolvedValueOnce(32);

    const result = await sendPayloadVk(
      "123",
      {
        text: "doc caption",
        mediaUrl: "https://example.com/report.pdf",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "32", chatId: "123" });
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "report.pdf",
        contentType: "application/pdf",
      },
      title: "report.pdf",
    });
    expect(mockMessagesSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        message: "doc caption\nhttps://example.com/report.pdf",
      }),
    );
  });

  it("uses remote metadata to keep document filenames on extensionless URLs", async () => {
    const cancel = vi.fn();
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "content-type"
            ? "application/pdf"
            : name.toLowerCase() === "content-disposition"
              ? 'attachment; filename="report.pdf"'
              : null,
      },
      body: { cancel },
    } as unknown as Response);
    mockMessagesSend.mockResolvedValueOnce(47);

    const result = await sendPayloadVk(
      "123",
      {
        text: "doc caption",
        mediaUrl: "https://example.com/download?id=42",
      },
      { cfg },
    );

    expect(result).toEqual({ messageId: "47", chatId: "123" });
    expect(mockUploadDocument).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
        filename: "report.pdf",
        contentType: "application/pdf",
      },
      title: "report.pdf",
    });
    expect(cancel).toHaveBeenCalled();
  });

  it("rethrows non-scope document upload errors", async () => {
    const documentError = new Error("document upload exploded");
    mockUploadDocument.mockRejectedValueOnce(documentError);

    await expect(
      sendPayloadVk(
        "123",
        {
          text: "doc caption",
          mediaUrl: "https://example.com/report.pdf",
        },
        { cfg },
      ),
    ).rejects.toThrow("document upload exploded");
  });

  it("resolves relative local document paths against mediaLocalRoots", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-relative-doc-"));
    const cwd = process.cwd();
    const otherDir = await mkdtemp(join(tmpdir(), "openclaw-vk-relative-cwd-"));
    try {
      await writeFile(join(tempDir, "test-file.pdf"), Buffer.from("pdf"));
      mockMessagesSend.mockResolvedValueOnce(48);
      process.chdir(otherDir);

      const result = await sendPayloadVk(
        "123",
        {
          text: "doc caption",
          mediaUrl: "./test-file.pdf",
        },
        { cfg, mediaLocalRoots: [tempDir] },
      );

      expect(result).toEqual({ messageId: "48", chatId: "123" });
      expect(mockUploadDocument).toHaveBeenCalledWith({
        peer_id: 123,
        source: {
          value: expect.any(Buffer),
          filename: "test-file.pdf",
          contentType: "application/pdf",
        },
        title: "test-file.pdf",
      });
    } finally {
      process.chdir(cwd);
      await rm(tempDir, { recursive: true, force: true });
      await rm(otherDir, { recursive: true, force: true });
    }
  });

  it("deduplicates mediaUrls", async () => {
    mockUploadPhoto.mockReset().mockResolvedValue("photo123_456");
    mockMessagesSend.mockResolvedValue(25);

    await sendPayloadVk(
      "123",
      {
        text: "two same images",
        mediaUrls: ["https://example.com/a.png", "https://example.com/a.png"],
      },
      { cfg },
    );

    expect(mockUploadPhoto).toHaveBeenCalledTimes(1);
  });

  it("prefers mediaUrls over mediaUrl when both present", async () => {
    mockMessagesSend.mockResolvedValue(26);

    await sendPayloadVk(
      "123",
      {
        text: "caption",
        mediaUrl: "https://example.com/ignored.png",
        mediaUrls: ["https://example.com/used.png"],
      },
      { cfg },
    );

    expect(mockUploadPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        source: {
          value: expect.stringContaining(join(tmpdir(), "vk-media-src-")),
          filename: "used.png",
          contentType: "image/png",
        },
      }),
    );
  });

  it("forwards replyToId from payload", async () => {
    mockMessagesSend.mockResolvedValueOnce(27);

    await sendPayloadVk(
      "123",
      { text: "reply", replyToId: "77" },
      { cfg },
    );

    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({ reply_to: 77 }),
    );
  });

  it("extracts markdown image syntax from payload text and sends it as media", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "openclaw-vk-image-"));
    const filePath = join(tempDir, "reply-back.jpg");
    await writeFile(filePath, Buffer.from([1, 2, 3, 4]));
    mockMessagesSend.mockResolvedValueOnce(44);

    const result = await sendPayloadVk(
      "123",
      {
        text: `Держи:\n\n![картинка](${pathToFileURL(filePath).toString()})`,
      },
      {
        cfg,
        mediaLocalRoots: [tempDir],
      },
    );

    expect(result).toEqual({ messageId: "44", chatId: "123" });
    expect(mockUploadPhoto).toHaveBeenCalledWith({
      peer_id: 123,
      source: {
        value: expect.any(Buffer),
        filename: "reply-back.jpg",
        contentType: "image/jpeg",
      },
    });
    expect(mockMessagesSend).toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Держи:",
        attachment: "photo123_456",
      }),
    );
  });
});

// ── isVkGroupPeerId ─────────────────────────────────────────────────────────

describe("isVkGroupPeerId", () => {
  it("returns true for group peer IDs (>= 2_000_000_000)", () => {
    expect(isVkGroupPeerId(2_000_000_000)).toBe(true);
    expect(isVkGroupPeerId(2_000_000_001)).toBe(true);
    expect(isVkGroupPeerId("2000000005")).toBe(true);
  });

  it("returns false for DM peer IDs (< 2_000_000_000)", () => {
    expect(isVkGroupPeerId(123456)).toBe(false);
    expect(isVkGroupPeerId(1_999_999_999)).toBe(false);
    expect(isVkGroupPeerId("555000")).toBe(false);
  });

  it("returns false for NaN / non-numeric strings", () => {
    expect(isVkGroupPeerId("abc")).toBe(false);
    expect(isVkGroupPeerId("")).toBe(false);
  });
});

// ── normalizeVkTargetId ─────────────────────────────────────────────────────

describe("normalizeVkTargetId", () => {
  it("strips vk: prefix variants", () => {
    expect(normalizeVkTargetId("vk:123")).toBe("123");
    expect(normalizeVkTargetId("vk:user:456")).toBe("456");
    expect(normalizeVkTargetId("vk:chat:789")).toBe("789");
    expect(normalizeVkTargetId("VK:USER:100")).toBe("100");
  });

  it("trims whitespace", () => {
    expect(normalizeVkTargetId("  555  ")).toBe("555");
  });

  it("passes through plain numeric ids", () => {
    expect(normalizeVkTargetId(123456)).toBe("123456");
  });
});

// ── normalizeVkSenderAllowEntry ─────────────────────────────────────────────

describe("normalizeVkSenderAllowEntry", () => {
  it("strips vk: and vk:user: prefixes", () => {
    expect(normalizeVkSenderAllowEntry("vk:123")).toBe("123");
    expect(normalizeVkSenderAllowEntry("vk:user:456")).toBe("456");
  });

  it("does not strip vk:chat: (only user prefix)", () => {
    expect(normalizeVkSenderAllowEntry("vk:chat:789")).toBe("chat:789");
  });

  it("converts numbers to string", () => {
    expect(normalizeVkSenderAllowEntry(42)).toBe("42");
  });
});

// ── normalizeVkDirectoryEntries ─────────────────────────────────────────────

describe("normalizeVkDirectoryEntries", () => {
  it("returns user entries that are not group peer IDs", () => {
    const result = normalizeVkDirectoryEntries([123, 456], { kind: "user" });
    expect(result).toEqual([
      { kind: "user", id: "123" },
      { kind: "user", id: "456" },
    ]);
  });

  it("returns group entries that are group peer IDs", () => {
    const result = normalizeVkDirectoryEntries([2_000_000_001], { kind: "group" });
    expect(result).toEqual([{ kind: "group", id: "2000000001" }]);
  });

  it("excludes wildcard '*' entries", () => {
    const result = normalizeVkDirectoryEntries(["*", 123], { kind: "user" });
    expect(result).toEqual([{ kind: "user", id: "123" }]);
  });

  it("deduplicates entries", () => {
    const result = normalizeVkDirectoryEntries([123, 123, 123], { kind: "user" });
    expect(result).toEqual([{ kind: "user", id: "123" }]);
  });

  it("filters by query", () => {
    const result = normalizeVkDirectoryEntries([100, 200, 300], {
      kind: "user",
      query: "20",
    });
    expect(result).toEqual([{ kind: "user", id: "200" }]);
  });

  it("limits results", () => {
    const result = normalizeVkDirectoryEntries([100, 200, 300], {
      kind: "user",
      limit: 2,
    });
    expect(result).toHaveLength(2);
  });

  it("ignores invalid limit values", () => {
    const result = normalizeVkDirectoryEntries([100], { kind: "user", limit: -1 });
    expect(result).toHaveLength(1);

    const result2 = normalizeVkDirectoryEntries([100], { kind: "user", limit: 0 });
    expect(result2).toHaveLength(1);
  });

  it("filters out user-range IDs when kind=group", () => {
    const result = normalizeVkDirectoryEntries([123, 2_000_000_001], { kind: "group" });
    expect(result).toEqual([{ kind: "group", id: "2000000001" }]);
  });

  it("filters out group-range IDs when kind=user", () => {
    const result = normalizeVkDirectoryEntries([123, 2_000_000_001], { kind: "user" });
    expect(result).toEqual([{ kind: "user", id: "123" }]);
  });
});

// ── primeVkGroupId ──────────────────────────────────────────────────────────

describe("primeVkGroupId", () => {
  beforeEach(() => {
    clearVkInstances();
    vi.mocked(VK).mockClear();
  });

  it("primes the group ID for subsequent typing calls", async () => {
    mockMessagesSend.mockResolvedValue(1);

    primeVkGroupId("test-token", 12345678);
    await sendTypingVk("123", makeAccount());

    expect(mockSetActivity).toHaveBeenCalledWith(
      expect.objectContaining({ group_id: 12345678 }),
    );
  });

  it("gives back the community it was primed with, name included", async () => {
    primeVkGroupId("test-token", 12345678, " Карамелька ");

    await expect(resolveVkOwnGroup("test-token")).resolves.toEqual({
      id: 12345678,
      name: "Карамелька",
    });
    expect(mockGroupsGetById).not.toHaveBeenCalled();
  });

  it("looks the community up once when nothing primed it", async () => {
    mockGroupsGetById.mockClear().mockResolvedValueOnce({ groups: [{ id: 777, name: "Группа" }] });

    await expect(resolveVkOwnGroup("test-token")).resolves.toEqual({ id: 777, name: "Группа" });
    await resolveVkOwnGroup("test-token");
    expect(mockGroupsGetById).toHaveBeenCalledOnce();
  });

  it("does not prime group ID for empty token", async () => {
    mockSetActivity.mockReset().mockResolvedValue(1);
    primeVkGroupId("", 123);

    // sendTypingVk with empty token returns early — no setActivity call
    await sendTypingVk("123", makeAccount({ token: "" }));
    expect(mockSetActivity).not.toHaveBeenCalled();
  });

  it("does not prime group ID for non-positive values", async () => {
    primeVkGroupId("test-token", 0);
    primeVkGroupId("test-token", -1);

    // Without a valid prime, group_id is resolved via groups.getById
    mockGroupsGetById.mockRejectedValueOnce(new Error("no group"));
    await sendTypingVk("123", makeAccount());

    // group_id should be absent since getById failed and prime was rejected
    expect(mockSetActivity).toHaveBeenCalledWith(
      expect.not.objectContaining({ group_id: expect.anything() }),
    );
  });

  it("does not prime group ID for non-integer values", async () => {
    primeVkGroupId("test-token", 1.5);

    mockGroupsGetById.mockRejectedValueOnce(new Error("no group"));
    await sendTypingVk("123", makeAccount());

    expect(mockSetActivity).toHaveBeenCalledWith(
      expect.not.objectContaining({ group_id: expect.anything() }),
    );
  });
});

// ── readVkAllowlistConfig ───────────────────────────────────────────────────

describe("readVkAllowlistConfig", () => {
  it("returns allowlist config from account", () => {
    const result = readVkAllowlistConfig(
      makeAccount({
        config: {
          dmPolicy: "allowlist",
          allowFrom: [123, "456"],
          groupPolicy: "open",
          groupAllowFrom: [789],
        },
      }),
    );

    expect(result.dmAllowFrom).toEqual(["123", "456"]);
    expect(result.groupAllowFrom).toEqual(["789"]);
    expect(result.dmPolicy).toBe("allowlist");
    expect(result.groupPolicy).toBe("open");
  });

  it("returns empty arrays when not configured", () => {
    const result = readVkAllowlistConfig(makeAccount({ config: {} }));
    expect(result.dmAllowFrom).toEqual([]);
    expect(result.groupAllowFrom).toEqual([]);
    expect(result.groupOverrides).toEqual([]);
  });

  it("includes group overrides with allowFrom", () => {
    const result = readVkAllowlistConfig(
      makeAccount({
        config: {
          groups: {
            "2000000001": { allowFrom: [100] },
            "2000000002": { requireMention: true },
          },
        },
      }),
    );

    expect(result.groupOverrides).toEqual([
      { label: "2000000001", entries: ["100"] },
    ]);
  });
});

// ── applyVkAllowlistConfigEdit ──────────────────────────────────────────────

describe("applyVkAllowlistConfigEdit", () => {
  it("adds a DM allowFrom entry", () => {
    const parsedConfig: Record<string, unknown> = {};
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "add",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.changed).toBe(true);
      expect(result.pathLabel).toBe("channels.vk.allowFrom");
    }
  });

  it("removes a DM allowFrom entry", () => {
    const parsedConfig: Record<string, unknown> = {
      channels: { vk: { allowFrom: ["123", "456"] } },
    };
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "remove",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.changed).toBe(true);
    }
  });

  it("returns unchanged when adding an existing entry", () => {
    const parsedConfig: Record<string, unknown> = {
      channels: { vk: { allowFrom: ["123"] } },
    };
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "add",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.changed).toBe(false);
    }
  });

  it("returns unchanged when removing a non-existent entry", () => {
    const parsedConfig: Record<string, unknown> = {
      channels: { vk: { allowFrom: ["456"] } },
    };
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "remove",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.changed).toBe(false);
    }
  });

  it("returns invalid-entry for empty entry", () => {
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig: {},
      scope: "dm",
      action: "add",
      entry: "   ",
    });
    expect(result.kind).toBe("invalid-entry");
  });

  it("uses group scope with groupAllowFrom path", () => {
    const parsedConfig: Record<string, unknown> = {};
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "group",
      action: "add",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.pathLabel).toBe("channels.vk.groupAllowFrom");
    }
  });

  it("targets account record when accountId is non-default", () => {
    const parsedConfig: Record<string, unknown> = {};
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      accountId: "sales",
      scope: "dm",
      action: "add",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.pathLabel).toBe("channels.vk.accounts.sales.allowFrom");
      expect(result.writeTarget).toEqual({
        kind: "account",
        scope: { channelId: "vk", accountId: "sales" },
      });
    }
  });

  it("targets default account when accounts map already exists", () => {
    const parsedConfig: Record<string, unknown> = {
      channels: {
        vk: {
          accounts: {
            default: {
              allowFrom: ["111"],
            },
          },
        },
      },
    };
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "add",
      entry: "222",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.pathLabel).toBe("channels.vk.accounts.default.allowFrom");
      expect(result.writeTarget).toEqual({
        kind: "account",
        scope: { channelId: "vk", accountId: "default" },
      });
      const vk = (parsedConfig as any).channels.vk;
      expect(vk.accounts.default.allowFrom).toEqual(["111", "222"]);
    }
  });

  it("deletes the key when removing the last entry", () => {
    const parsedConfig: Record<string, unknown> = {
      channels: { vk: { allowFrom: ["123"] } },
    };
    const result = applyVkAllowlistConfigEdit({
      cfg: {} as never,
      parsedConfig,
      scope: "dm",
      action: "remove",
      entry: "123",
    });

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.changed).toBe(true);
      const vk = (parsedConfig as any).channels.vk;
      expect(vk.allowFrom).toBeUndefined();
    }
  });
});

// ── resolveVkDirectoryPeers ─────────────────────────────────────────────────

describe("resolveVkDirectoryPeers", () => {
  it("returns user-range entries from allowFrom and defaultTo", () => {
    const result = resolveVkDirectoryPeers({
      account: makeAccount({
        config: { allowFrom: [100, 200], defaultTo: "300" },
      }),
    });
    expect(result).toEqual([
      { kind: "user", id: "100" },
      { kind: "user", id: "200" },
      { kind: "user", id: "300" },
    ]);
  });

  it("excludes group-range IDs", () => {
    const result = resolveVkDirectoryPeers({
      account: makeAccount({
        config: { allowFrom: [100, 2_000_000_001] },
      }),
    });
    expect(result).toEqual([{ kind: "user", id: "100" }]);
  });

  it("supports query filtering", () => {
    const result = resolveVkDirectoryPeers({
      account: makeAccount({ config: { allowFrom: [100, 200] } }),
      query: "20",
    });
    expect(result).toEqual([{ kind: "user", id: "200" }]);
  });
});

// ── resolveVkDirectoryGroups ────────────────────────────────────────────────

describe("resolveVkDirectoryGroups", () => {
  it("returns group-range entries from group keys and defaultTo", () => {
    const result = resolveVkDirectoryGroups({
      account: makeAccount({
        config: {
          groups: { "2000000001": { enabled: true }, "*": { requireMention: true } },
          defaultTo: "2000000002",
        },
      }),
    });
    expect(result).toEqual([
      { kind: "group", id: "2000000001" },
      { kind: "group", id: "2000000002" },
    ]);
  });

  it("excludes wildcard key and user-range IDs", () => {
    const result = resolveVkDirectoryGroups({
      account: makeAccount({
        config: {
          groups: { "*": {}, "123": {} },
        },
      }),
    });
    expect(result).toEqual([]);
  });
});

// ── Retry logic ─────────────────────────────────────────────────────────────

describe("retry logic", () => {
  it("retries on VK error code 6 (too many requests)", async () => {
    const error = Object.assign(new Error("Too many requests"), { code: 6 });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
  });

  it("uses the same random_id across retries for idempotent sends", async () => {
    const error = Object.assign(new Error("Too many requests"), { code: 6 });
    mockGetRandomId.mockReset().mockReturnValueOnce(1001).mockReturnValueOnce(1002);
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });

    expect(result.messageId).toBe("42");
    expect(mockGetRandomId).toHaveBeenCalledTimes(1);
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(mockMessagesSend.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({ random_id: 1001 }),
    );
    expect(mockMessagesSend.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({ random_id: 1001 }),
    );
  });

  it("retries on timeout-like error messages", async () => {
    const error = new Error("Connection timed out");
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("does not retry on non-retryable errors", async () => {
    const error = new Error("Access denied");
    mockMessagesSend.mockRejectedValueOnce(error);

    await expect(sendMessageVk("123", "hello", { cfg })).rejects.toThrow("Access denied");
    expect(mockMessagesSend).toHaveBeenCalledTimes(1);
  });

  it("retries on VK error code 9 (flood control)", async () => {
    const error = Object.assign(new Error("Flood control"), { code: 9 });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on VK error code 10 (internal server error)", async () => {
    const error = Object.assign(new Error("Internal server error"), { code: 10 });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on ECONNRESET errors", async () => {
    const error = Object.assign(new Error("ECONNRESET"), { name: "Error" });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on error_code field (VK API style)", async () => {
    const error = { error_code: 6, message: "Too many requests per second" };
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on AbortError (connection dropped by VK upload server)", async () => {
    const error = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on Not Allowed (VK upload server rate-limit)", async () => {
    const error = new Error("Not Allowed");
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("retries on Gateway Time-out (hyphenated timeout from VK proxy)", async () => {
    const error = new Error("Gateway Time-out");
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    const result = await sendMessageVk("123", "hello", { cfg });
    expect(result.messageId).toBe("42");
  });

  it("gives up after max retry attempts", async () => {
    const error = Object.assign(new Error("rate limit"), { code: 6 });
    mockMessagesSend.mockRejectedValue(error);

    await expect(sendMessageVk("123", "hello", { cfg })).rejects.toThrow("rate limit");
    expect(mockMessagesSend).toHaveBeenCalledTimes(3);
  });

  it("leaves no stop listener on the account signal after a pause that ran its course", async () => {
    // The account's stop signal lives as long as the gateway: a pause that
    // left its listener there would add one per retry, for good.
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, "addEventListener");
    const removed = vi.spyOn(controller.signal, "removeEventListener");
    const error = Object.assign(new Error("Too many requests"), { code: 6 });
    mockMessagesSend.mockRejectedValueOnce(error).mockResolvedValueOnce(42);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const sending = sendMessageVk("123", "hello", { cfg, abortSignal: controller.signal });
      await vi.runAllTimersAsync();
      await expect(sending).resolves.toMatchObject({ messageId: "42" });
    } finally {
      vi.useRealTimers();
    }

    const aborts = (spy: MockInstance) => spy.mock.calls.filter((call) => call[0] === "abort").length;
    expect(mockMessagesSend).toHaveBeenCalledTimes(2);
    expect(aborts(added)).toBe(1);
    expect(aborts(removed)).toBe(1);
  });
});

describe("remote upload policy", () => {
  const senders = [
    {
      name: "photo", extension: ".png", upload: mockUploadPhoto,
      send: (url: string, title = "photo.png") => sendPhotoVk("123", url, undefined, { cfg }, { filename: title }),
    },
    {
      name: "document", extension: ".pdf", upload: mockUploadDocument,
      send: (url: string, title = "file.pdf") => sendDocumentVk("123", url, title, undefined, { cfg }),
    },
    {
      name: "audio", extension: ".mp3", upload: mockUploadAudioMessage,
      send: (url: string, title = "voice.mp3") => sendAudioMessageVk("123", url, title, undefined, { cfg }),
    },
  ];

  it.each(senders)("keeps a long $name title out of its portable temporary path", async ({ send, upload, extension }) => {
    const title = `report:question?star*${"a".repeat(300)}${extension}`;
    let path = "";
    upload.mockImplementationOnce(async ({ source }) => {
      const file = source.values?.[0] ?? source;
      path = file.value;
      expect(file.filename).toBe(title);
      expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
      expect(basename(path)).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
      // Audio splitting selects its output container from this extension.
      expect(extname(path)).toBe(extension);
      expect(await readFile(path)).toEqual(REMOTE_MEDIA_BYTES);
      return "attachment123_456";
    });
    mockMessagesSend.mockResolvedValueOnce(42);

    await expect(send("https://example.com/media", title)).resolves.toEqual({ messageId: "42", chatId: "123" });
    expect(mockGuardedFetch).toHaveBeenCalledOnce();
    expect(upload).toHaveBeenCalledOnce();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each([
    { name: "overlong extension", title: `report.${"x".repeat(300)}` },
    { name: "Windows-forbidden extension", title: "report.p?d*f" },
  ])("uploads a document with an $name without using that extension on disk", async ({ title }) => {
    let path = "";
    mockUploadDocument.mockImplementationOnce(async ({ source, title: uploadTitle }) => {
      path = source.value;
      expect(source.filename).toBe(title);
      expect(uploadTitle).toBe(title);
      expect(Buffer.byteLength(basename(path))).toBeLessThanOrEqual(255);
      expect(basename(path)).not.toMatch(/[<>:"/\\|?*\u0000-\u001f]/);
      expect(await readFile(path)).toEqual(REMOTE_MEDIA_BYTES);
      return "doc123_789";
    });
    mockMessagesSend.mockResolvedValueOnce(42);

    await expect(sendDocumentVk("123", "https://example.com/file", title, undefined, { cfg }))
      .resolves.toEqual({ messageId: "42", chatId: "123" });
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(senders)("ends $name delivery when the SDK blocks its destination", async ({ send }) => {
    mockGuardedFetch.mockRejectedValueOnce(new SsrFBlockedError("private address"));

    await expect(send("https://files.example.com/media")).rejects.toMatchObject({
      name: "VkMediaRejectedError",
      reason: "unsafe-url",
    });
    expect(mockGuardedFetch).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://files.example.com/media",
      mode: "strict",
      pinDns: true,
    }));
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockUploadAudioMessage).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "unavailable", response: () => new Response("error", { status: 503 }) },
    { reason: "unavailable", response: () => new Response(null) },
    { reason: "empty", response: () => new Response(new Uint8Array()) },
    { reason: "too-large", response: () => new Response("small", { headers: { "content-length": "129" } }) },
    { reason: "too-large", response: () => new Response(Buffer.alloc(129)) },
  ])("releases a document response rejected as $reason before uploading", async ({ reason, response }) => {
    vi.stubEnv("VK_REMOTE_AUDIO_MAX_BYTES", "128");
    const rejectedResponse = response();
    mockFetch.mockResolvedValueOnce(rejectedResponse);
    try {
      await expect(sendDocumentVk("123", "https://example.com/file.pdf", "file.pdf", undefined, { cfg }))
        .rejects.toMatchObject({ name: "VkMediaRejectedError", reason });
      expect(mockGuardedFetch).toHaveBeenCalledOnce();
      expect(mockReleaseRemoteMedia).toHaveBeenCalledWith(rejectedResponse);
      expect(mockUploadDocument).not.toHaveBeenCalled();
      expect(mockMessagesSend).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uploads the complete guarded document from disk and removes its copy afterwards", async () => {
    let path = "";
    mockUploadDocument.mockImplementationOnce(async ({ source }) => {
      path = source.value;
      expect(typeof path).toBe("string");
      expect(path).not.toMatch(/^https?:\/\//i);
      expect(await readFile(path)).toEqual(REMOTE_MEDIA_BYTES);
      return "doc123_789";
    });
    mockMessagesSend.mockResolvedValueOnce(42);

    await expect(sendDocumentVk("123", "https://example.com/file.pdf", "file.pdf", undefined, { cfg }))
      .resolves.toEqual({ messageId: "42", chatId: "123" });
    expect(mockGuardedFetch).toHaveBeenCalledOnce();
    await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not bypass the guard when an image is forced to a document", async () => {
    mockGuardedFetch.mockRejectedValueOnce(new SsrFBlockedError("private address"));

    await expect(sendPayloadVk("123", { mediaUrl: "https://example.com/file.png" }, { cfg, forceDocument: true }))
      .rejects.toMatchObject({ name: "VkMediaRejectedError", reason: "unsafe-url" });
    expect(mockGuardedFetch).toHaveBeenCalledOnce();
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
  });

  it("propagates a stop during photo download without uploading or sending a text fallback", async () => {
    const controller = new AbortController();
    mockGuardedFetch.mockImplementationOnce(async () => {
      controller.abort();
      throw controller.signal.reason;
    });

    await expect(sendPayloadVk("123", { mediaUrl: "https://example.com/file.png" }, {
      cfg,
      abortSignal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(mockUploadPhoto).not.toHaveBeenCalled();
    expect(mockUploadDocument).not.toHaveBeenCalled();
    expect(mockMessagesSend).not.toHaveBeenCalled();
  });
});
