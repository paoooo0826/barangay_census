export interface StoredVerification {
  userId?: string;
  idType: string;
  frontImagePath: string;
  backImagePath: string;
  capturedFacePath?: string | null;
  isMatched: boolean;
  matchDistance: number;
  similarityScore?: number;
  livenessPassed?: boolean;
  livenessActions?: string[];
  recommendation?: string;
  idQuality?: Record<string, number>;
  verificationStatus?: "passed" | "skipped";
  verificationReason?: string;
  deviceType?: string;
  expiresAt?: number;
}

const RESUME_MS = 7 * 24 * 60 * 60 * 1000;
const key = (userId: string) => `pendingResidentVerification:${userId}`;

function read(storage: Storage, userId: string): StoredVerification | null {
  try {
    const value = JSON.parse(storage.getItem(key(userId)) ?? "null");
    return value?.userId === userId ? value : null;
  } catch {
    return null;
  }
}

export function verificationExpired(value: StoredVerification | null) {
  return value?.expiresAt !== undefined && !(value.expiresAt > Date.now());
}

export function readPendingResidentVerification(userId: string) {
  const record = read(localStorage, userId) ?? read(sessionStorage, userId);
  if (
    !record || verificationExpired(record) ||
    record.verificationStatus !== "passed" || record.livenessPassed !== true ||
    typeof record.idType !== "string" || !record.idType.trim() ||
    ![record.frontImagePath, record.backImagePath, record.capturedFacePath].every(
      (path) => typeof path === "string" && path.startsWith(`${userId}/`),
    )
  ) return null;
  // Older in-progress tabs can resume too. Start their retention clock once.
  if (record.expiresAt === undefined) {
    try {
      return savePendingResidentVerification(userId, record);
    } catch {
      // Preserve a usable legacy checkpoint even if the browser blocks writes.
    }
  }
  return record;
}

export function savePendingResidentVerification(
  userId: string,
  record: StoredVerification,
) {
  const saved = { ...record, userId, expiresAt: Date.now() + RESUME_MS };
  const serialized = JSON.stringify(saved);
  try {
    localStorage.setItem(key(userId), serialized);
  } catch {
    sessionStorage.setItem(key(userId), serialized);
    return saved;
  }
  try { sessionStorage.removeItem(key(userId)); } catch { /* Legacy copy only. */ }
  return saved;
}

export function clearSubmittedResidentVerification(
  userId: string,
  submitted: StoredVerification | null,
) {
  if (!submitted) return;
  for (const storage of [localStorage, sessionStorage]) {
    try {
      if (read(storage, userId)?.frontImagePath === submitted.frontImagePath)
        storage.removeItem(key(userId));
    } catch {
      // A browser storage error does not undo a submitted census.
    }
  }
}
