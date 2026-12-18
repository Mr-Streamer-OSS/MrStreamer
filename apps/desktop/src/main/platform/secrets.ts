import { safeStorage } from "electron";
import { AppFailure } from "@mrstreamer/contracts/errors";

/** Seal provider, guide and subtitle credentials before they reach disk. */
export interface Secrets {
  seal(plain: string): string | Promise<string>;
  open(sealed: string): string | Promise<string>;
}

/**
 * Chromium 156's SecretPortalKeyProvider uses v12. The async API can report availability
 * and encrypt with the fixed v10 key when the portal is unavailable. Accept only the
 * portal provider, including on read. Recheck this tag when upgrading Electron.
 */
function portalCiphertext(bytes: Buffer) {
  return bytes.subarray(0, 3).toString() === "v12";
}

const portalSecrets: Secrets = {
  async seal(plain) {
    try {
      const bytes = await safeStorage.encryptStringAsync(plain);

      if (portalCiphertext(bytes)) return bytes.toString("base64");
    } catch {
      // Discard provider details, which may contain secrets.
    }

    throw new AppFailure({ kind: "keychain-refused", portal: "save" });
  },
  async open(sealed) {
    try {
      const bytes = Buffer.from(sealed, "base64");

      // Reading a login never rewrites it, even if Chromium recommends re-encryption.
      if (portalCiphertext(bytes)) return (await safeStorage.decryptStringAsync(bytes)).result;
    } catch {
      // An unavailable key and an obsolete ciphertext both leave the stored login intact.
    }

    throw new AppFailure({ kind: "keychain-refused", portal: "open" });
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
