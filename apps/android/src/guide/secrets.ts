import { requireNativeModule } from "expo";

export { playlistSecrets, playlistUncertain } from "@mrstreamer/core/playlist/login";

export interface SecretStore {
  read(id: string): Promise<string | null>;
  write(id: string, link: string): Promise<void>;
  remove(id: string): Promise<void>;
}

interface SealedLinks {
  readLink(id: string): Promise<string | null>;
  writeLink(id: string, link: string): Promise<void>;
  removeLink(id: string): Promise<void>;
}

// A separate sealed namespace survives the source registry's credential retention at launch.
export const sealedLinks: SecretStore = {
  read: (id) => requireNativeModule<SealedLinks>("Guide").readLink(id),
  write: (id, link) => requireNativeModule<SealedLinks>("Guide").writeLink(id, link),
  remove: (id) => requireNativeModule<SealedLinks>("Guide").removeLink(id),
};
