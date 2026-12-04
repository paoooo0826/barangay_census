import CapturePortal from "./CapturePortal";
import { useDialogFocus } from "../hooks/useDialogFocus";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  Loader2,
  FlipHorizontal2,
  RefreshCw,
  ShieldCheck,
  X,
} from "lucide-react";
import { inspectCaptureCrop } from "../lib/captureQuality";
import * as faceapi from "face-api.js";
import VideoGuide from "./VideoGuide";
import { faceInsideGuide } from "../lib/captureGuide";
import { drawCameraFrame } from "../lib/cameraFrame";
import { detectsHeadTurn } from "../lib/cameraOrientation";
import {
  cameraPermissionMessage,
  isCameraPermissionDenied,
} from "../lib/cameraPermission";
import { checkIdDocument } from "../lib/idDocumentOcr";
import type { IdDocumentCheck } from "../lib/idDocument";
import {
  LIVENESS_LIMITS,
  detectsSmile,
  detectsMoveCloser,
  initialBlinkState,
  updateBlink,
  interruptBlink,
} from "../lib/liveness";

export type LivenessAction =
  | "blink_twice"
  | "turn_left"
  | "turn_right"
  | "smile"
  | "move_closer";

export interface FaceVerificationResult {
  file: File | null;
  matched: boolean;
  matchDistance: number;
  similarityScore: number;
  livenessPassed: boolean;
  livenessActions: LivenessAction[];
  recommendation: "match" | "manual_review" | "retry";
  verificationStatus: "passed" | "skipped";
  verificationReason?: string;
  deviceType: "Mobile" | "Desktop/Laptop";
  idQuality: {
    brightness: number;
    blurVariance: number;
    faceAreaRatio: number;
    detectedFaces: number;
  };
}

export interface FaceVerificationProps {
  idType?: string;
  idFrontFile: File | null;
  idFrontPreview?: string;
  disabled?: boolean;
  onVerified: (result: FaceVerificationResult) => void | Promise<void>;
  onReset?: () => void;
  autoStart?: boolean;
}

const MODEL_URL =
  "https://cdn.jsdelivr.net/gh/justadudewhohacks/face-api.js@master/weights";
const MATCH_THRESHOLD = 0.55;
const STRONG_MATCH_THRESHOLD = 0.45;
const MAX_MANUAL_REVIEW_DISTANCE = 0.6;
const MIN_ID_FACE_AREA = 0.018;
const SMALL_ID_FACE_AREA = 0.025;
const MOVE_CLOSER_PREPARATION = "Face the camera and hold still briefly.";

const ACTION_LABELS: Record<LivenessAction, string> = {
  blink_twice: "Blink twice slowly",
  turn_left: "Turn your head left",
  turn_right: "Turn your head right",
  smile: "Smile",
  move_closer: "Move closer to the camera",
};

function randomActions(): LivenessAction[] {
  const pool: LivenessAction[] = [
    "turn_left",
    "turn_right",
    "smile",
    "move_closer",
  ];
  for (let index = pool.length - 1; index > 0; index -= 1) {
    const randomIndex = Math.floor(Math.random() * (index + 1));
    [pool[index], pool[randomIndex]] = [pool[randomIndex], pool[index]];
  }
  return pool.slice(0, 3);
}

function eyeAspectRatio(points: Array<{ x: number; y: number }>) {
  const distance = (a: { x: number; y: number }, b: { x: number; y: number }) =>
    Math.hypot(a.x - b.x, a.y - b.y);
  return (
    (distance(points[1], points[5]) + distance(points[2], points[4])) /
    (2 * distance(points[0], points[3]))
  );
}

async function sourceToImage(file: File | null, preview?: string) {
  if (file) return faceapi.bufferToImage(file);
  if (!preview) throw new Error("Upload the front of the government ID first.");
  const response = await fetch(preview);
  if (!response.ok)
    throw new Error("Unable to read the existing government ID image.");
  return faceapi.bufferToImage(await response.blob());
}

function analyzePixels(image: HTMLImageElement) {
  const canvas = document.createElement("canvas");
  const max = 900;
  const scale = Math.min(
    1,
    max / Math.max(image.naturalWidth, image.naturalHeight),
  );
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Unable to inspect ID image quality.");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const gray = new Float32Array(canvas.width * canvas.height);
  let brightnessTotal = 0;
  for (let i = 0, p = 0; i < data.length; i += 4, p += 1) {
    const value = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    gray[p] = value;
    brightnessTotal += value;
  }
  const brightness = brightnessTotal / gray.length;
  let lapTotal = 0;
  let lapSquared = 0;
  let count = 0;
  for (let y = 1; y < canvas.height - 1; y += 1) {
    for (let x = 1; x < canvas.width - 1; x += 1) {
      const index = y * canvas.width + x;
      const lap =
        gray[index - canvas.width] +
        gray[index + canvas.width] +
        gray[index - 1] +
        gray[index + 1] -
        4 * gray[index];
      lapTotal += lap;
      lapSquared += lap * lap;
      count += 1;
    }
  }
  const mean = lapTotal / Math.max(1, count);
  const blurVariance = lapSquared / Math.max(1, count) - mean * mean;
  return { brightness, blurVariance };
}

export default function FaceIdentityVerification({
  idType = "",
  idFrontFile,
  idFrontPreview,
  disabled,
  onVerified,
  onReset,
  autoStart = false,
}: FaceVerificationProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const idDescriptorRef = useRef<Float32Array | null>(null);
  const idQualityRef = useRef<FaceVerificationResult["idQuality"] | null>(null);
  const idFaceAvailableRef = useRef(false);
  const documentCheckRef = useRef<IdDocumentCheck | null>(null);
  const documentAbortRef = useRef<AbortController | null>(null);
  const blinkRef = useRef(initialBlinkState());
  const fullscreenRequestedRef = useRef(false);
  const monitorSessionRef = useRef(0);
  const attemptRef = useRef(0);
  const mountedRef = useRef(true);
  const validatingRef = useRef(false);
  const completingRef = useRef(false);
  const autoStartKeyRef = useRef("");
  const capturePreviewRef = useRef("");
  const retryCameraRef = useRef<HTMLButtonElement>(null);

  const [modelsReady, setModelsReady] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [mirroredPreview, setMirroredPreview] = useState(false);
  const [pendingResult, setPendingResult] =
    useState<FaceVerificationResult | null>(null);
  const facingRef = useRef<"user" | "environment">("user");
  const dialogRef = useDialogFocus<HTMLDivElement>(
    cameraOpen,
    resetVerification,
    null,
  );
  const [cameraReady, setCameraReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState(
    "Upload the ID front, then validate it.",
  );
  const [actions, setActions] = useState<LivenessAction[]>([]);
  const [actionIndex, setActionIndex] = useState(0);
  const [moveCloserReady, setMoveCloserReady] = useState(false);
  const [passed, setPassed] = useState<LivenessAction[]>([]);
  const [complete, setComplete] = useState(false);
  const [needsManualReview, setNeedsManualReview] = useState(false);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const [capturePreview, setCapturePreview] = useState("");

  const currentAction = actions[actionIndex];
  const currentActionLabel =
    currentAction === "move_closer" && !moveCloserReady
      ? MOVE_CLOSER_PREPARATION
      : ACTION_LABELS[currentAction];
  const actionSummary = useMemo(
    () => actions.map((item) => ACTION_LABELS[item]).join(" → "),
    [actions],
  );

  useEffect(() => {
    if (cameraUnavailable && !cameraOpen && !busy && !disabled)
      retryCameraRef.current?.focus();
  }, [busy, cameraOpen, cameraUnavailable, disabled]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attemptRef.current += 1;
      documentAbortRef.current?.abort();
      stopCamera();
      exitBrowserFullscreen();
      clearCapturePreview();
    };
  }, []);
  useEffect(() => {
    resetVerification();
    autoStartKeyRef.current = "";
  }, [idType, idFrontFile, idFrontPreview]);
  useEffect(() => {
    const imageKey = idFrontFile
      ? `${idFrontFile.name}:${idFrontFile.size}:${idFrontFile.lastModified}`
      : (idFrontPreview ?? "");
    const key = `${idType}:${imageKey}`;
    if (
      !autoStart ||
      disabled ||
      !idType.trim() ||
      !imageKey ||
      autoStartKeyRef.current === key
    )
      return;
    autoStartKeyRef.current = key;
    const attempt = attemptRef.current;
    const timer = window.setTimeout(() => {
      if (activeAttempt(attempt)) void validateIdAndStart();
    }, 350);
    return () => window.clearTimeout(timer);
  }, [autoStart, disabled, idType, idFrontFile, idFrontPreview]);

  function stopCamera() {
    monitorSessionRef.current += 1;
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    if (mountedRef.current) setCameraReady(false);
  }

  function activeAttempt(attempt: number) {
    return mountedRef.current && attempt === attemptRef.current;
  }

  function clearCapturePreview() {
    if (capturePreviewRef.current)
      URL.revokeObjectURL(capturePreviewRef.current);
    capturePreviewRef.current = "";
    if (mountedRef.current) setCapturePreview("");
  }

  async function enterBrowserFullscreen() {
    if (
      document.fullscreenElement ||
      !document.documentElement.requestFullscreen
    )
      return;
    try {
      await document.documentElement.requestFullscreen({
        navigationUI: "hide",
      });
      fullscreenRequestedRef.current = true;
    } catch {
      fullscreenRequestedRef.current = false;
    }
  }

  function exitBrowserFullscreen() {
    if (!fullscreenRequestedRef.current) return;
    fullscreenRequestedRef.current = false;
    if (document.fullscreenElement && document.exitFullscreen) {
      void document.exitFullscreen().catch(() => undefined);
    }
  }

  function resetVerification() {
    attemptRef.current += 1;
    documentAbortRef.current?.abort();
    documentAbortRef.current = null;
    documentCheckRef.current = null;
    validatingRef.current = false;
    stopCamera();
    exitBrowserFullscreen();
    clearCapturePreview();
    idDescriptorRef.current = null;
    idQualityRef.current = null;
    idFaceAvailableRef.current = false;
    blinkRef.current = initialBlinkState();
    completingRef.current = false;
    setActions([]);
    setActionIndex(0);
    setMoveCloserReady(false);
    setPassed([]);
    setComplete(false);
    setNeedsManualReview(false);
    setCameraOpen(false);
    setPendingResult(null);
    setBusy(false);
    setCameraUnavailable(false);
    setError("");
    setStatus("Upload the ID front, then validate it.");
    onReset?.();
  }

  function restartVerification() {
    resetVerification();
    void validateIdAndStart();
  }

  async function loadModels() {
    if (modelsReady) return;
    setStatus("Loading facial verification models...");
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri(MODEL_URL),
      faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
      faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
      faceapi.nets.faceExpressionNet.loadFromUri(MODEL_URL),
    ]);
    if (mountedRef.current) setModelsReady(true);
  }

  async function validateIdAndStart() {
    if (disabled || validatingRef.current) return;
    validatingRef.current = true;
    const attempt = ++attemptRef.current;
    documentAbortRef.current?.abort();
    const documentAbort = new AbortController();
    documentAbortRef.current = documentAbort;
    documentCheckRef.current = null;
    idDescriptorRef.current = null;
    idQualityRef.current = null;
    idFaceAvailableRef.current = false;
    setCameraOpen(true);
    setCameraUnavailable(false);
    setPendingResult(null);
    setBusy(true);
    setError("");
    setStatus(
      "Initializing fullscreen capture. Preparing verification and camera permission…",
    );
    let startingCamera = false;
    try {
      await enterBrowserFullscreen();
      if (!activeAttempt(attempt)) return;
      if (!idType.trim())
        throw new Error(
          "Select the government ID type before checking the picture.",
        );
      setStatus("Checking the ID image quality…");
      const image = await sourceToImage(idFrontFile, idFrontPreview);
      if (!activeAttempt(attempt)) return;
      const pixelQuality = analyzePixels(image);
      if (pixelQuality.brightness < 45)
        throw new Error(
          "The ID image is too dark. Retake it in brighter, even lighting.",
        );
      if (pixelQuality.brightness > 242)
        throw new Error(
          "The ID image is overexposed. Retake it without strong glare.",
        );
      if (pixelQuality.blurVariance < 35)
        throw new Error(
          "The ID image appears blurry. Hold the camera steady and retake it.",
        );

      const documentCheck = await checkIdDocument(
        image,
        idType,
        documentAbort.signal,
        (message) => {
          if (activeAttempt(attempt)) setStatus(message);
        },
      );
      if (!activeAttempt(attempt)) return;
      documentCheckRef.current = documentCheck;
      await loadModels();
      if (!activeAttempt(attempt)) return;
      setStatus("Checking the photograph on the ID…");
      const options = new faceapi.TinyFaceDetectorOptions({
        inputSize: 608,
        scoreThreshold: 0.45,
      });
      const faces = await faceapi
        .detectAllFaces(image, options)
        .withFaceLandmarks()
        .withFaceDescriptors();
      if (!activeAttempt(attempt)) return;
      if (faces.length > 1)
        throw new Error(
          "More than one face was detected on the ID. Only the cardholder photo should be visible.",
        );

      let faceAreaRatio = 0;
      if (faces.length === 1) {
        const box = faces[0].detection.box;
        faceAreaRatio =
          (box.width * box.height) / (image.naturalWidth * image.naturalHeight);
        if (faceAreaRatio < MIN_ID_FACE_AREA)
          throw new Error(
            "The face on the ID is too small. Move closer or upload a higher-resolution ID photo.",
          );
        idDescriptorRef.current = faces[0].descriptor;
        idFaceAvailableRef.current = true;
      } else {
        idDescriptorRef.current = null;
        idFaceAvailableRef.current = false;
      }

      idQualityRef.current = {
        ...pixelQuality,
        faceAreaRatio,
        detectedFaces: faces.length,
      };
      const selected = randomActions();
      setActions(selected);
      setStatus(
        faces.length === 1
          ? documentCheck.status === "manual_review"
            ? "ID details need administrator review. Starting live verification…"
            : "ID details detected. Starting live verification; administrator approval is still required…"
          : "No face photo was found on the ID. Liveness will continue and the application will require manual administrator review.",
      );
      startingCamera = true;
      await startCamera(selected, attempt);
    } catch (caught) {
      if (!activeAttempt(attempt)) return;
      if (startingCamera) {
        failCamera(caught);
      } else {
        stopCamera();
        exitBrowserFullscreen();
        setError(
          caught instanceof Error ? caught.message : "The ID could not be checked.",
        );
        setStatus("ID validation failed.");
      }
    } finally {
      if (activeAttempt(attempt)) {
        validatingRef.current = false;
        setBusy(false);
      }
    }
  }

  function deviceType(): "Mobile" | "Desktop/Laptop" {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
      ? "Mobile"
      : "Desktop/Laptop";
  }

  function failCamera(caught: unknown) {
    stopCamera();
    exitBrowserFullscreen();
    setCameraOpen(false);
    setCameraUnavailable(true);
    setError(cameraErrorMessage(caught));
    setStatus("Live verification needs a working camera. Retry when it is available.");
  }

  function cameraErrorMessage(caught: unknown) {
    if (isCameraPermissionDenied(caught)) return cameraPermissionMessage;
    if (!navigator.mediaDevices?.getUserMedia)
      return "Camera access requires HTTPS and a supported browser.";
    const name = caught instanceof Error ? caught.name : "";
    if (name === "NotFoundError" || name === "DevicesNotFoundError")
      return "No webcam was detected on this device.";
    if (name === "NotReadableError" || name === "TrackStartError")
      return "The camera is busy or unavailable. Close other apps using it, then retry.";
    return caught instanceof Error
      ? caught.message
      : "The camera could not be opened.";
  }

  async function startCamera(
    selectedActions: LivenessAction[],
    attempt = attemptRef.current,
  ) {
    if (!activeAttempt(attempt)) return;
    setCameraOpen(true);
    setMirroredPreview(false);
    if (!navigator.mediaDevices?.getUserMedia)
      throw new DOMException("Camera unsupported", "NotFoundError");
    stopCamera();
    const sessionId = monitorSessionRef.current;
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: facingRef.current },
        width: { ideal: 1280 },
        height: { ideal: 960 },
        aspectRatio: { ideal: 4 / 3 },
        frameRate: { ideal: 20, max: 30 },
      },
      audio: false,
    });
    if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }
    streamRef.current = stream;
    setCameraReady(true);

    // cameraReady mounts the video element. Wait for React to commit it before attaching the stream.
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current)
      return;
    const video = videoRef.current;
    if (!video) {
      stream.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
      setCameraReady(false);
      throw new Error(
        "The camera preview could not be initialized. Please retry.",
      );
    }

    video.srcObject = stream;
    await video.play();
    if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current)
      return;
    setStatus(
      selectedActions[0] === "move_closer"
        ? MOVE_CLOSER_PREPARATION
        : `Automatic detection active: ${ACTION_LABELS[selectedActions[0]]}`,
    );
    void monitorLiveness(selectedActions, sessionId, attempt);
  }

  async function monitorLiveness(
    selectedActions: LivenessAction[],
    sessionId: number,
    attempt: number,
  ) {
    let index = 0;
    let consecutiveMatches = 0;
    let missedFrames = 0;
    let moveCloserBaseline: number | null = null;

    const wait = (milliseconds: number) =>
      new Promise<void>((resolve) => window.setTimeout(resolve, milliseconds));

    try {
      while (
        index < selectedActions.length &&
        activeAttempt(attempt) &&
        sessionId === monitorSessionRef.current &&
        streamRef.current
      ) {
        const requestedAction = selectedActions[index];
        const video = videoRef.current;
        if (!video || video.readyState < 2) {
          await wait(250);
          continue;
        }

        const options = new faceapi.TinyFaceDetectorOptions({
          inputSize: 416,
          scoreThreshold: LIVENESS_LIMITS.faceConfidence,
        });
        const detections = await faceapi
          .detectAllFaces(video, options)
          .withFaceLandmarks()
          .withFaceExpressions();

        if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current)
          return;

        if (detections.length !== 1) {
          consecutiveMatches = 0;
          blinkRef.current = interruptBlink(blinkRef.current);
          missedFrames += 1;
          if (missedFrames >= 3 || detections.length > 1)
            setError(
              detections.length === 0
                ? "No live face detected. Face the camera."
                : "Multiple faces detected. Only the applicant should be visible.",
            );
          await wait(150);
          continue;
        }

        missedFrames = 0;
        setError("");
        const detection = detections[0];
        const landmarks = detection.landmarks;
        const box = detection.detection.box;
        if (!faceInsideGuide(box, video.videoWidth, video.videoHeight)) {
          consecutiveMatches = 0;
          blinkRef.current = interruptBlink(blinkRef.current);
          setError(
            box.x < 0 ||
              box.y < 0 ||
              box.x + box.width > video.videoWidth ||
              box.y + box.height > video.videoHeight
              ? "Part of your face is outside the frame. Move slightly back."
              : box.width < video.videoWidth * 0.15
                ? "Your face is too far away. Move a little closer."
                : "Center your entire face inside the oval guide and move slightly back.",
          );
          setStatus("Waiting for correct face position...");
          await wait(300);
          continue;
        }
        const frameArea = video.videoWidth * video.videoHeight;
        const areaRatio = (box.width * box.height) / Math.max(1, frameArea);
        const nose = landmarks.getNose()[3];
        const leftEye = landmarks.getLeftEye();
        const rightEye = landmarks.getRightEye();
        const eyeCenterX =
          [...leftEye, ...rightEye].reduce((sum, point) => sum + point.x, 0) /
          12;
        const eyeDistance = Math.abs(rightEye[3].x - leftEye[0].x);
        const yaw = (nose.x - eyeCenterX) / Math.max(1, eyeDistance);
        let actionDetected = false;

        if (requestedAction === "smile") {
          actionDetected = detectsSmile(detection.expressions.happy ?? 0);
        }
        if (requestedAction === "turn_left" || requestedAction === "turn_right")
          actionDetected = detectsHeadTurn(requestedAction, yaw);
        if (requestedAction === "move_closer") {
          if (moveCloserBaseline === null) {
            // Measure the starting position before telling the user to move.
            moveCloserBaseline = areaRatio;
            setMoveCloserReady(true);
          } else {
            actionDetected = detectsMoveCloser(areaRatio, moveCloserBaseline);
          }
        }
        if (requestedAction === "blink_twice") {
          const ear = (eyeAspectRatio(leftEye) + eyeAspectRatio(rightEye)) / 2;
          blinkRef.current = updateBlink(blinkRef.current, ear);
          actionDetected = blinkRef.current.count >= 2;
        }

        if (requestedAction === "blink_twice") {
          consecutiveMatches = actionDetected ? 2 : 0;
        } else {
          consecutiveMatches = actionDetected ? consecutiveMatches + 1 : 0;
        }

        if (consecutiveMatches >= 2) {
          index += 1;
          consecutiveMatches = 0;
          setPassed(selectedActions.slice(0, index));
          setActionIndex(index);
          blinkRef.current = initialBlinkState();

          if (index < selectedActions.length) {
            setStatus(
              selectedActions[index] === "move_closer"
                ? MOVE_CLOSER_PREPARATION
                : `Movement detected. Next: ${ACTION_LABELS[selectedActions[index]]}`,
            );
            await wait(900);
          }
        } else {
          setStatus(
            requestedAction === "blink_twice" &&
              blinkRef.current.baseline === null
              ? "Look at the camera with your eyes open briefly, then blink twice slowly."
              : requestedAction === "blink_twice" && blinkRef.current.count > 0
                ? `Blink detected: ${blinkRef.current.count} of 2. Blink once more.`
                : `Automatic detection active: ${ACTION_LABELS[requestedAction]}`,
          );
          await wait(
            requestedAction === "blink_twice"
              ? LIVENESS_LIMITS.blinkPollMs
              : LIVENESS_LIMITS.gesturePollMs,
          );
        }
      }

      if (
        index === selectedActions.length &&
        activeAttempt(attempt) &&
        sessionId === monitorSessionRef.current
      ) {
        setPassed(selectedActions);
        setStatus("All movements detected. Completing face comparison...");
        await wait(500);
        if (activeAttempt(attempt) && sessionId === monitorSessionRef.current) {
          await captureAndCompare(selectedActions, attempt, sessionId);
        }
      }
    } catch (caught) {
      if (activeAttempt(attempt) && sessionId === monitorSessionRef.current) {
        setError(
          caught instanceof Error
            ? caught.message
            : "Automatic liveness detection stopped unexpectedly.",
        );
        setStatus(
          "Automatic detection paused. Restart verification to try again.",
        );
      }
    }
  }

  async function captureAndCompare(
    completedActions: LivenessAction[] = actions,
    attempt = attemptRef.current,
    sessionId = monitorSessionRef.current,
  ) {
    if (
      !activeAttempt(attempt) ||
      sessionId !== monitorSessionRef.current ||
      completingRef.current
    )
      return;
    completingRef.current = true;
    try {
      if (!videoRef.current || !canvasRef.current || !idQualityRef.current)
        throw new Error(
          "Verification data is incomplete. Restart verification.",
        );
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const idQuality = idQualityRef.current;
      const idDescriptor = idDescriptorRef.current;
      const idFaceAvailable = idFaceAvailableRef.current;
      const documentCheck = documentCheckRef.current;
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      if (!canvas.width || !canvas.height)
        throw new Error("The live camera has no image. Restart verification.");
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Unable to capture the live face.");
      drawCameraFrame(
        ctx,
        video,
        { x: 0, y: 0, width: video.videoWidth, height: video.videoHeight },
        canvas.width,
        canvas.height,
      );
      const options = new faceapi.TinyFaceDetectorOptions({
        inputSize: 608,
        scoreThreshold: LIVENESS_LIMITS.faceConfidence,
      });
      const capturedFaces = await faceapi
        .detectAllFaces(canvas, options)
        .withFaceLandmarks()
        .withFaceDescriptors();
      if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current)
        return;
      if (capturedFaces.length !== 1) {
        throw new Error(
          capturedFaces.length === 0
            ? "The final photo did not contain a clear face. Please restart verification."
            : "The final photo contained multiple faces. Please restart with only the applicant visible.",
        );
      }
      if (
        !faceInsideGuide(
          capturedFaces[0].detection.box,
          canvas.width,
          canvas.height,
        )
      ) {
        throw new Error(
          "Your face moved outside the guide before capture. Please restart verification.",
        );
      }
      const quality = inspectCaptureCrop(
        canvas,
        capturedFaces[0].detection.box,
      );
      if (!quality.acceptable)
        throw new Error(
          quality.brightness < 35 || quality.brightness > 247
            ? "The captured face needs more even lighting. Avoid strong glare and try again."
            : "The captured face is too blurry. Hold the camera steady and retake the photo.",
        );
      const liveDescriptor = capturedFaces[0].descriptor;
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) =>
            value
              ? resolve(value)
              : reject(new Error("Live face capture failed.")),
          "image/jpeg",
          0.92,
        ),
      );
      if (!activeAttempt(attempt) || sessionId !== monitorSessionRef.current)
        return;
      const file = new File([blob], `captured-face-${Date.now()}.jpg`, {
        type: "image/jpeg",
      });
      if (file.size === 0)
        throw new Error("The live face image is empty. Restart verification.");
      clearCapturePreview();
      capturePreviewRef.current = URL.createObjectURL(file);
      setCapturePreview(capturePreviewRef.current);

      if (!idFaceAvailable || !idDescriptor) {
        stopCamera();
        setBusy(true);
        setStatus("Review the captured photo, then confirm or retake.");
        setPendingResult({
          file,
          matched: false,
          matchDistance: 0,
          similarityScore: 0,
          livenessPassed: true,
          livenessActions: completedActions,
          recommendation: "manual_review",
          idQuality,
          verificationStatus: "passed",
          verificationReason: [
            documentCheck?.status === "manual_review"
              ? documentCheck.reason
              : "",
            "Government ID has no usable face photograph. Face comparison was skipped.",
          ]
            .filter(Boolean)
            .join(" "),
          deviceType: deviceType(),
        });
        if (!activeAttempt(attempt)) return;
        setComplete(false);
        setStatus(
          "Liveness passed. The ID has no usable face photo, so manual administrator verification is required.",
        );
        return;
      }

      const distance = faceapi.euclideanDistance(idDescriptor, liveDescriptor);
      if (
        !Number.isFinite(distance) ||
        distance < 0 ||
        distance > MAX_MANUAL_REVIEW_DISTANCE
      ) {
        throw new Error(
          "The live face is not sufficiently similar to the face on the ID. Please retry with better lighting and a front-facing position.",
        );
      }
      const similarityScore = Math.max(0, Math.min(100, (1 - distance) * 100));
      const matched = distance <= MATCH_THRESHOLD;
      const reviewReasons = [
        documentCheck?.status === "manual_review" ? documentCheck.reason : "",
        idQuality.faceAreaRatio < SMALL_ID_FACE_AREA
          ? "The ID photo is small. Compare the ID and live photo manually."
          : "",
        !matched
          ? "The automated comparison was inconclusive. Compare the ID and live photo manually."
          : "",
      ].filter(Boolean);
      const recommendation =
        distance <= STRONG_MATCH_THRESHOLD && !reviewReasons.length
          ? "match"
          : "manual_review";
      stopCamera();
      setBusy(true);
      setStatus("Review the captured photo, then confirm or retake.");
      setPendingResult({
        file,
        matched,
        matchDistance: distance,
        similarityScore,
        livenessPassed: true,
        livenessActions: completedActions,
        recommendation,
        idQuality,
        verificationStatus: "passed",
        verificationReason: reviewReasons.join(" ") || undefined,
        deviceType: deviceType(),
      });
      if (!activeAttempt(attempt)) return;
      setComplete(false);
      setStatus(
        recommendation === "match"
          ? "Strong face match. Awaiting administrator review."
          : "Administrator review is required. Confirm the photo to continue.",
      );
    } catch (caught) {
      if (!activeAttempt(attempt)) return;
      stopCamera();
      exitBrowserFullscreen();
      setComplete(false);
      setError(
        caught instanceof Error
          ? caught.message
          : "Unable to save live verification. Please retry.",
      );
      setStatus(
        "Verification did not finish. Restart verification to try again.",
      );
    } finally {
      if (activeAttempt(attempt)) {
        completingRef.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <div className="rounded-2xl border border-pine-200 bg-pine-50/50 p-5">
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-pine-100 p-2 text-pine-700">
          <ShieldCheck size={22} />
        </div>
        <div>
          <h3 className="font-bold text-slate-900">
            Live identity and liveness verification
          </h3>
          <p className="mt-1 text-sm text-slate-600">
            Your ID type and printed details are checked before the required
            live face capture. Selfies and unrelated pictures cannot be used as
            an ID. Final ID approval is done by the administrator.
          </p>
        </div>
      </div>

      {error && (
        <div
          role={cameraOpen ? undefined : "alert"}
          className="mt-4 flex gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700"
        >
          <AlertCircle className="mt-0.5 shrink-0" size={18} />
          {error}
        </div>
      )}
      <p className="mt-4 rounded-xl bg-white p-3 text-sm font-medium text-slate-700">
        {status}
      </p>

      {cameraUnavailable && !complete && (
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            ref={retryCameraRef}
            type="button"
            disabled={busy || disabled}
            onClick={() => void validateIdAndStart()}
            className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-semibold text-slate-700"
          >
            <RefreshCw size={18} />
            Retry camera
          </button>
        </div>
      )}

      {!cameraReady && !complete && !cameraUnavailable && (
        <button
          type="button"
          disabled={
            busy ||
            disabled ||
            !idType.trim() ||
            (!idFrontFile && !idFrontPreview)
          }
          onClick={() => void validateIdAndStart()}
          className="mt-4 inline-flex items-center gap-2 rounded-xl bg-pine-700 px-4 py-2.5 text-sm font-semibold text-white disabled:cursor-not-allowed disabled:opacity-50"
        >
          {busy ? (
            <Loader2 className="animate-spin" size={18} />
          ) : (
            <Camera size={18} />
          )}
          Validate ID and start camera
        </button>
      )}

      {(cameraOpen || cameraReady || complete || capturePreview) && (
        <CapturePortal active={cameraOpen}>
          <div
            ref={dialogRef}
            role={cameraOpen ? "dialog" : undefined}
            aria-modal={cameraOpen ? true : undefined}
            aria-label="Fullscreen identity capture"
            className={
              cameraOpen
                ? "camera-dialog camera-edge-to-edge fixed inset-0 z-[260] bg-black"
                : "mt-4"
            }
          >
            {cameraOpen && (
              <div className="capture-header flex items-start justify-between gap-3 text-white">
                <div>
                  <p className="text-sm font-bold sm:text-base">
                    Full-screen identity verification
                  </p>
                  <p className="mt-1 text-xs text-slate-300 sm:text-sm">
                    {status}
                  </p>
                  {error && (
                    <p className="mt-1 text-xs font-semibold text-red-300 sm:text-sm">
                      {error}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={resetVerification}
                  className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-white/10 px-3 py-2 text-sm font-bold text-white transition hover:bg-white/20"
                  aria-label="Exit full-screen camera"
                >
                  <X size={18} />
                  <span className="hidden sm:inline">Exit camera</span>
                </button>
              </div>
            )}
            <div
              className={
                cameraOpen
                  ? "camera-preview absolute inset-0 overflow-hidden bg-black"
                  : "camera-preview relative overflow-hidden bg-slate-950"
              }
            >
              {capturePreview ? (
                <img
                  src={capturePreview}
                  alt="Captured live verification photo"
                  className="h-full w-full object-contain"
                />
              ) : (
                <video
                  ref={videoRef}
                  muted
                  playsInline
                  style={{ transform: mirroredPreview ? "scaleX(-1)" : "none" }}
                  data-orientation={mirroredPreview ? "mirrored" : "unmirrored"}
                  className={
                    cameraOpen
                      ? "h-full w-full object-contain"
                      : "aspect-[4/3] min-h-[320px] w-full object-contain sm:min-h-[460px]"
                  }
                />
              )}
              {!complete && !capturePreview && (
                <VideoGuide
                  videoRef={videoRef}
                  kind="face"
                  ready={!error}
                  borderless
                />
              )}
              {!complete && !capturePreview && currentAction && (
                <div className="absolute inset-x-3 top-[20%] bg-black/60 p-3 text-center text-sm font-bold text-white">
                  {currentActionLabel}
                </div>
              )}
            </div>
            <canvas ref={canvasRef} className="hidden" />
            <div className={cameraOpen ? "capture-controls" : undefined}>
              {cameraOpen && (
                <div className="mt-3 flex shrink-0 flex-wrap justify-center gap-3 text-white">
                  {pendingResult ? (
                    <>
                      <button
                        type="button"
                        className="btn-secondary"
                        disabled={busy}
                        onClick={restartVerification}
                      >
                        Retake
                      </button>
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busy}
                        onClick={async () => {
                          const attempt = attemptRef.current;
                          setBusy(true);
                          try {
                            await onVerified(pendingResult);
                            if (!activeAttempt(attempt)) return;
                            setNeedsManualReview(
                              pendingResult.recommendation === "manual_review",
                            );
                            setPendingResult(null);
                            setComplete(true);
                            setCameraOpen(false);
                            exitBrowserFullscreen();
                          } catch (caught) {
                            if (activeAttempt(attempt))
                              setError(
                                caught instanceof Error
                                  ? caught.message
                                  : "Unable to save photo. Retry confirmation.",
                              );
                          } finally {
                            if (activeAttempt(attempt)) setBusy(false);
                          }
                        }}
                      >
                        Confirm Photo
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        aria-label="Mirror Preview"
                        aria-pressed={mirroredPreview}
                        onClick={() => setMirroredPreview((value) => !value)}
                        className="inline-flex items-center gap-2 rounded-xl bg-white/10 px-4 py-2"
                      >
                        <FlipHorizontal2 size={18} />
                        Mirror Preview: {mirroredPreview ? "On" : "Off"}
                      </button>
                      <button
                        type="button"
                        className="rounded-xl bg-white/10 px-4 py-2"
                        disabled={busy}
                        onClick={() => {
                          facingRef.current =
                            facingRef.current === "user"
                              ? "environment"
                              : "user";
                          restartVerification();
                        }}
                      >
                        Switch camera
                      </button>
                      {error && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={restartVerification}
                        >
                          Retry camera
                        </button>
                      )}
                      {!cameraReady && !error && <p role="status">{status}</p>}
                    </>
                  )}
                </div>
              )}
              {!complete && !capturePreview && (
                <p
                  className={`mt-3 text-center text-xs ${cameraOpen ? "text-slate-300" : "text-slate-500"}`}
                >
                  {mirroredPreview
                    ? "Selfie preview follows your movements. "
                    : "Normal camera preview. "}
                  Saved photos use the normal camera orientation. Follow
                  head-turn instructions using your own left and right.
                </p>
              )}
              {actionSummary && (
                <div
                  className={
                    cameraOpen
                      ? "mt-3 text-center text-xs text-slate-300"
                      : "mt-3 text-xs text-slate-500"
                  }
                >
                  <p>Random challenge: {actionSummary}</p>
                  {cameraReady && !complete && (
                    <p className="mt-1 font-semibold text-sage-300">
                      Automatic monitoring · {passed.length} of {actions.length}{" "}
                      movements detected
                    </p>
                  )}
                </div>
              )}
            </div>
          </div>
        </CapturePortal>
      )}

      {complete && (
        <div
          className={`mt-4 rounded-xl border p-4 text-sm ${cameraUnavailable ? "border-amber-200 bg-amber-50 text-amber-800" : "border-sage-200 bg-sage-50 text-sage-800"}`}
        >
          <div className="flex items-center gap-2 font-bold">
            {cameraUnavailable ? (
              <AlertCircle size={18} />
            ) : (
              <CheckCircle2 size={18} />
            )}
            {cameraUnavailable
              ? "Live verification skipped"
              : needsManualReview
                ? "Liveness passed — manual ID review required"
                : "Liveness and face comparison passed"}
          </div>
          <p className="mt-1">
            {cameraUnavailable
              ? "Manual administrator identity verification is required."
              : idFaceAvailableRef.current
                ? "Final approval still requires administrator review."
                : "The ID has no usable face photo, so face comparison was skipped."}
          </p>
        </div>
      )}
      {(cameraReady || complete || error) && (
        <button
          type="button"
          onClick={resetVerification}
          className="mt-4 inline-flex items-center gap-2 text-sm font-semibold text-slate-600 hover:text-slate-900"
        >
          <RefreshCw size={16} />
          Restart verification
        </button>
      )}
    </div>
  );
}
