import { safeStorage } from "electron";
import { afterEach, expect, it, vi } from "vitest";
import { keychainSecrets } from "../src/main/platform/secrets.ts";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: vi.fn(),
    decryptString: vi.fn(),
    encryptStringAsync: vi.fn(),
    decryptStringAsync: vi.fn(),
  },
}));

afterEach(() => {
  vi.resetAllMocks();
});

const snap = keychainSecrets("mr-streamer");
const saveFailure = { error: { kind: "keychain-refused", portal: "save" } };
const openFailure = { error: { kind: "keychain-refused", portal: "open" } };

it("saves a Snap login only with the portal and reopens it after restart", async () => {
  const encrypted = Buffer.from("v12-example");
  vi.mocked(safeStorage.encryptStringAsync).mockResolvedValue(encrypted);
  vi.mocked(safeStorage.decryptStringAsync).mockResolvedValue({
    result: "example",
    shouldReEncrypt: false,
  });
  const stored = await snap.seal("example");
  expect(stored).toBe(encrypted.toString("base64"));
  expect(await keychainSecrets("mr-streamer").open(stored)).toBe("example");
  expect(safeStorage.decryptStringAsync).toHaveBeenCalledWith(encrypted);
});

it.each(["v10", "v11", "unknown", ""])(
  "refuses non-portal ciphertext %j on write and read",
  async (tag) => {
    const bytes = tag ? Buffer.from(tag + "-example") : Buffer.alloc(0);
    vi.mocked(safeStorage.encryptStringAsync).mockResolvedValue(bytes);
    await expect(snap.seal("example")).rejects.toMatchObject(saveFailure);
    await expect(snap.open(bytes.toString("base64"))).rejects.toMatchObject(openFailure);
    expect(safeStorage.decryptStringAsync).not.toHaveBeenCalled();
  },
);

it("reports an unavailable portal without exposing the underlying failure", async () => {
  vi.mocked(safeStorage.encryptStringAsync).mockRejectedValue(new Error("private"));
  vi.mocked(safeStorage.decryptStringAsync).mockRejectedValue(new Error("private"));
  await expect(snap.seal("example")).rejects.toMatchObject(saveFailure);
  await expect(snap.open(Buffer.from("v12-example").toString("base64"))).rejects.toMatchObject(
    openFailure,
  );
});
