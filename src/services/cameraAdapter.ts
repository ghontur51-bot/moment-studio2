import { AppSettings, CameraCapabilitiesInfo, DeviceConnectionState } from '../../shared/types';

export interface CameraDeviceOption {
  deviceId: string;
  label: string;
}

export interface CameraAdapterEvents {
  onStatusChange: (
    state: DeviceConnectionState,
    label: string,
    detail?: string,
    capabilities?: CameraCapabilitiesInfo | null
  ) => void;
  onStreamReady: (stream: MediaStream) => void;
}

export interface CameraAdapter {
  start(settings: AppSettings['camera']): Promise<void>;
  stop(): void;
  listDevices(): Promise<CameraDeviceOption[]>;
  applySettings(settings: AppSettings['camera']): Promise<CameraCapabilitiesInfo | null>;
  captureFrame(videoElement: HTMLVideoElement, mirror?: boolean): {
    dataUrl: string;
    width: number;
    height: number;
  };
  getCapabilities(): CameraCapabilitiesInfo | null;
}

export class WebcamCameraAdapter implements CameraAdapter {
  private stream: MediaStream | null = null;
  private activeTrack: MediaStreamTrack | null = null;
  private capabilities: CameraCapabilitiesInfo | null = null;
  private listeners: CameraAdapterEvents;
  private captureCanvas: HTMLCanvasElement | null = null;
  private startSeq = 0;
  private lastStatus: {
    state: DeviceConnectionState;
    label: string;
    detail?: string;
    capabilities?: CameraCapabilitiesInfo | null;
  } = {
    state: 'initialising',
    label: 'Initialising Camera',
    detail: 'Requesting webcam access...',
    capabilities: null,
  };

  constructor(listeners: CameraAdapterEvents) {
    this.listeners = listeners;
  }

  private emitStatus(
    state: DeviceConnectionState,
    label: string,
    detail?: string,
    capabilities?: CameraCapabilitiesInfo | null
  ): void {
    this.lastStatus = { state, label, detail, capabilities: capabilities ?? null };
    this.listeners.onStatusChange(state, label, detail, capabilities);
  }

  public hasLiveStream(): boolean {
    return Boolean(this.stream && this.activeTrack && this.activeTrack.readyState === 'live');
  }

  public getCurrentStatus(): {
    state: DeviceConnectionState;
    label: string;
    detail?: string;
    capabilities?: CameraCapabilitiesInfo | null;
  } {
    if (this.hasLiveStream() && this.lastStatus.state !== 'connected') {
      const caps = this.capabilities;
      return {
        state: 'connected',
        label: this.activeTrack?.label || 'Webcam Connected',
        detail: caps?.currentSettings.width
          ? `${caps.currentSettings.width}×${caps.currentSettings.height} · ${Math.round(caps.currentSettings.frameRate ?? 30)} fps`
          : 'Live preview active',
        capabilities: caps,
      };
    }
    return this.lastStatus;
  }

  public async listDevices(): Promise<CameraDeviceOption[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'videoinput')
      .map((d, idx) => ({
        deviceId: d.deviceId,
        label: d.label || `Camera ${idx + 1}`,
      }));
  }

  public async start(cameraSettings: AppSettings['camera']): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.emitStatus(
        'error',
        'Camera API Unavailable',
        'Use HTTPS or localhost in a modern browser to access the webcam.',
        null
      );
      return;
    }

    const requestId = ++this.startSeq;
    this.stopStreamOnly();
    this.emitStatus('initialising', 'Initialising Camera', 'Requesting webcam access...', null);

    const isStale = () => requestId !== this.startSeq;

    const buildPreferredConstraints = (includeDeviceId: boolean): MediaTrackConstraints => {
      const vc: MediaTrackConstraints = {
        frameRate: { ideal: cameraSettings.frameRate },
      };
      if (includeDeviceId && cameraSettings.deviceId && cameraSettings.deviceId !== 'default') {
        vc.deviceId = { exact: cameraSettings.deviceId };
      }
      if (cameraSettings.resolution === '3840x2160') {
        vc.width = { ideal: 3840 };
        vc.height = { ideal: 2160 };
      } else if (cameraSettings.resolution === '1920x1080') {
        vc.width = { ideal: 1920 };
        vc.height = { ideal: 1080 };
      } else if (cameraSettings.resolution === '1280x720') {
        vc.width = { ideal: 1280 };
        vc.height = { ideal: 720 };
      } else {
        // Prefer highest suitable resolution supported by the webcam
        vc.width = { ideal: 1920 };
        vc.height = { ideal: 1080 };
      }
      return vc;
    };

    const hasSpecificDevice = Boolean(cameraSettings.deviceId && cameraSettings.deviceId !== 'default');
    const attempts: Array<MediaStreamConstraints> = [
      { video: buildPreferredConstraints(true), audio: false },
    ];
    if (hasSpecificDevice) {
      attempts.push({ video: buildPreferredConstraints(false), audio: false });
    }
    attempts.push({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
    attempts.push({ video: true, audio: false });

    let stream: MediaStream | null = null;
    let lastError: unknown = null;

    for (let i = 0; i < attempts.length; i++) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(attempts[i]);
        break;
      } catch (err) {
        if (isStale()) return;
        lastError = err;
        const errName = err instanceof DOMException ? err.name : '';
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
          break;
        }
        if (errName === 'NotReadableError' || errName === 'TrackStartError') {
          // Give Windows single-handle camera drivers a brief moment to release when switching pages
          if (i === 0) {
            await new Promise((r) => setTimeout(r, 350));
            if (isStale()) return;
            try {
              stream = await navigator.mediaDevices.getUserMedia(attempts[0]);
              break;
            } catch (retryErr) {
              if (isStale()) return;
              lastError = retryErr;
              const retryName = retryErr instanceof DOMException ? retryErr.name : '';
              if (retryName === 'NotAllowedError' || retryName === 'PermissionDeniedError') {
                break;
              }
            }
          }
          continue;
        }
      }
    }

    if (isStale()) {
      if (stream) {
        stream.getTracks().forEach((t) => t.stop());
      }
      return;
    }

    if (!stream) {
      this.capabilities = null;
      const err = lastError;
      const name = err instanceof DOMException ? err.name : 'CameraError';
      let label = 'Camera Error';
      let detail = 'Unable to start webcam.';

      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        label = 'Camera Permission Denied';
        detail = 'Allow camera permission in your browser address bar, then click Reconnect Camera.';
      } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        label = 'No Camera Detected';
        detail = 'Connect a USB webcam or enable your laptop camera, then click Reconnect Camera.';
      } else if (name === 'NotReadableError' || name === 'TrackStartError') {
        label = 'Camera In Use';
        detail = 'Close other apps using the webcam and click Reconnect Camera.';
      } else if (err instanceof Error) {
        detail = err.message;
      }

      this.emitStatus('error', label, detail, null);
      return;
    }

    this.stream = stream;
    const track = stream.getVideoTracks()[0];
    this.activeTrack = track ?? null;

    if (track) {
      track.onended = () => {
        if (this.activeTrack !== track) return;
        this.stream = null;
        this.activeTrack = null;
        this.capabilities = null;
        this.emitStatus(
          'disconnected',
          'Camera Disconnected',
          'The webcam stream ended or was unplugged. Click Reconnect Camera.',
          null
        );
      };
    }

    const caps = await this.applySettings(cameraSettings);
    if (isStale()) {
      if (this.stream === stream) {
        this.stopStreamOnly();
      } else {
        stream.getTracks().forEach((t) => t.stop());
      }
      return;
    }

    this.listeners.onStreamReady(stream);
    this.emitStatus(
      'connected',
      track?.label || 'Webcam Connected',
      caps?.currentSettings.width
        ? `${caps.currentSettings.width}×${caps.currentSettings.height} · ${Math.round(caps.currentSettings.frameRate ?? 30)} fps`
        : 'Live preview active',
      caps
    );
  }

  public async applySettings(
    cameraSettings: AppSettings['camera']
  ): Promise<CameraCapabilitiesInfo | null> {
    if (!this.activeTrack) return null;

    const rawCaps =
      typeof this.activeTrack.getCapabilities === 'function'
        ? (this.activeTrack.getCapabilities() as MediaTrackCapabilities & Record<string, unknown>)
        : ({} as MediaTrackCapabilities & Record<string, unknown>);

    const advancedConstraint: Record<string, unknown> = {};
    if (
      typeof cameraSettings.exposureCompensation === 'number' &&
      'exposureCompensation' in rawCaps
    ) {
      advancedConstraint.exposureCompensation = cameraSettings.exposureCompensation;
    }
    if (typeof cameraSettings.brightness === 'number' && 'brightness' in rawCaps) {
      advancedConstraint.brightness = cameraSettings.brightness;
    }
    if (cameraSettings.focusMode && 'focusMode' in rawCaps) {
      advancedConstraint.focusMode = cameraSettings.focusMode;
    }
    if (cameraSettings.whiteBalanceMode && 'whiteBalanceMode' in rawCaps) {
      advancedConstraint.whiteBalanceMode = cameraSettings.whiteBalanceMode;
    }

    if (Object.keys(advancedConstraint).length > 0) {
      try {
        await this.activeTrack.applyConstraints({
          advanced: [advancedConstraint as MediaTrackConstraintSet],
        });
      } catch {
        // Ignore individual unsupported constraint failures without crashing stream
      }
    }

    const rawSettings =
      typeof this.activeTrack.getSettings === 'function'
        ? (this.activeTrack.getSettings() as MediaTrackSettings & Record<string, unknown>)
        : ({} as MediaTrackSettings & Record<string, unknown>);

    const supported: CameraCapabilitiesInfo['supportedConstraints'] = {};

    const exp = rawCaps.exposureCompensation as { min?: number; max?: number; step?: number } | undefined;
    if (exp && typeof exp.min === 'number' && typeof exp.max === 'number') {
      supported.exposureCompensation = {
        min: exp.min,
        max: exp.max,
        step: exp.step ?? 0.1,
      };
    }

    const bright = rawCaps.brightness as { min?: number; max?: number; step?: number } | undefined;
    if (bright && typeof bright.min === 'number' && typeof bright.max === 'number') {
      supported.brightness = {
        min: bright.min,
        max: bright.max,
        step: bright.step ?? 1,
      };
    }

    if (Array.isArray(rawCaps.focusMode)) {
      supported.focusMode = rawCaps.focusMode.map(String);
    }
    if (Array.isArray(rawCaps.whiteBalanceMode)) {
      supported.whiteBalanceMode = rawCaps.whiteBalanceMode.map(String);
    }
    if (rawCaps.frameRate && typeof rawCaps.frameRate.min === 'number' && typeof rawCaps.frameRate.max === 'number') {
      supported.frameRate = { min: rawCaps.frameRate.min, max: rawCaps.frameRate.max };
    }
    if (rawCaps.width && typeof rawCaps.width.min === 'number' && typeof rawCaps.width.max === 'number') {
      supported.width = { min: rawCaps.width.min, max: rawCaps.width.max };
    }
    if (rawCaps.height && typeof rawCaps.height.min === 'number' && typeof rawCaps.height.max === 'number') {
      supported.height = { min: rawCaps.height.min, max: rawCaps.height.max };
    }

    const info: CameraCapabilitiesInfo = {
      deviceId: String(rawSettings.deviceId ?? cameraSettings.deviceId),
      label: this.activeTrack.label || 'Webcam',
      supportedConstraints: supported,
      currentSettings: {
        width: rawSettings.width,
        height: rawSettings.height,
        frameRate: rawSettings.frameRate,
        exposureCompensation:
          typeof rawSettings.exposureCompensation === 'number'
            ? rawSettings.exposureCompensation
            : undefined,
        brightness:
          typeof rawSettings.brightness === 'number' ? rawSettings.brightness : undefined,
        focusMode:
          typeof rawSettings.focusMode === 'string' ? rawSettings.focusMode : undefined,
        whiteBalanceMode:
          typeof rawSettings.whiteBalanceMode === 'string'
            ? rawSettings.whiteBalanceMode
            : undefined,
      },
    };

    this.capabilities = info;
    return info;
  }

  public captureFrame(
    videoElement: HTMLVideoElement,
    mirror = false
  ): { dataUrl: string; width: number; height: number } {
    const width = videoElement.videoWidth || 1280;
    const height = videoElement.videoHeight || 720;
    const canvas = this.captureCanvas ?? (this.captureCanvas = document.createElement('canvas'));
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Canvas 2D context unavailable for frame capture');
    }

    ctx.save();
    if (mirror) {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(videoElement, 0, 0, width, height);
    ctx.restore();

    return {
      dataUrl: canvas.toDataURL('image/jpeg', 0.96),
      width,
      height,
    };
  }

  public getCapabilities(): CameraCapabilitiesInfo | null {
    return this.capabilities;
  }

  private stopStreamOnly(): void {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.onended = null;
        track.stop();
      }
      this.stream = null;
      this.activeTrack = null;
    }
  }

  public stop(): void {
    this.startSeq++;
    this.stopStreamOnly();
    this.capabilities = null;
    this.emitStatus('disconnected', 'Camera Stopped', 'Camera paused', null);
  }
}
