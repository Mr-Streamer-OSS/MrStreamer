import { safeStorage } from "electron";
import { AppFailure } from "@mrstreamer/contracts/errors";

/** Seal provider, guide and subtitle credentials before they reach disk. */
export interface Secrets {
  seal(plain: string): string | Promise<string>;
  open(sealed: string): string | Promise<string>;
}

const refused = () => new AppFailure({ kind: "keychain-refused", portal: true });

/**
 * Chromium 156's SecretPortalKeyProvider uses v12. The async API can report availability
 * and encrypt with the fixed v10 key when the portal is unavailable. Accept only the
 * portal provider, including on read. Recheck this tag when upgrading Electron.
 */
function portalCiphertext(bytes: Buffer) {
  if (bytes.subarray(0, 3).toString() !== "v12") throw refused();
  return bytes;
}

const portalSecrets: Secrets = {
  async seal(plain) {
    try {
      return portalCiphertext(await safeStorage.encryptStringAsync(plain)).toString("base64");
    } catch {
      throw refused();
    }
  },
  async open(sealed) {
    try {
      const bytes = portalCiphertext(Buffer.from(sealed, "base64"));
      return (await safeStorage.decryptStringAsync(bytes)).result;
    } catch {
      throw refused();
    }
  },
};

/** The Snap uses the Secret Portal. Other installs keep their existing safeStorage format. */
export function keychainSecrets(snap: string | null): Secrets {
  if (snap) return portalSecrets;

  return {
    seal(plain) {
      if (!safeStorage.isEncryptionAvailable()) throw new AppFailure({ kind: "keychain-refused" });

      try {
        return safeStorage.encryptString(plain).toString("base64");
      } catch {
        throw new AppFailure({ kind: "keychain-refused" });
      }
    },
    open(sealed) {
      try {
        return safeStorage.decryptString(Buffer.from(sealed, "base64"));
      } catch {
        throw new AppFailure({ kind: "keychain-refused" });
      }
    },
  };
}
