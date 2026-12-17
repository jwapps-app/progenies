import { useMemo } from "react";
import { PhotoCache } from "../utils/photoCache";

/** The photo cache for one tree, identified by `key` (its id, or the share
 * token): a new key starts a new, empty cache. `fetchPhotos` must be stable. */
export function usePhotoCache(
  key: string,
  fetchPhotos: (key: string, ids: string[]) => Promise<Record<string, string>>
): PhotoCache {
  return useMemo(() => new PhotoCache((ids) => fetchPhotos(key, ids)), [key, fetchPhotos]);
}
