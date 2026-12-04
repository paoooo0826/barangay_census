const denied = new Set(["NotAllowedError", "PermissionDeniedError", "SecurityError"]);

export function isCameraPermissionDenied(error: unknown) {
  return error instanceof Error && denied.has(error.name);
}

export const cameraPermissionMessage =
  "Camera access was denied. Open this site's permissions in your browser, allow Camera, then try again. If BRIMS is open inside another app, try opening it directly in your browser.";
