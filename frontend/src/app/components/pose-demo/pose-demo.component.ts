import { CommonModule } from '@angular/common';
import { AfterViewInit, Component, ElementRef, HostListener, OnDestroy, ViewChild, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { PoseReferenceActivitySummary, PoseReferenceDiscipline, PoseReferenceLibraryService } from '../../services/pose-reference-library.service';
import { WebcamGestureService } from '../../services/webcam-gesture.service';


export interface PoseLandmark {
  x: number;
  y: number;
  z: number;
  visibility?: number;
}

type PoseCoachVoiceEventDetail = {
  mode?: CoachDiscipline;
  transcript?: string;
};

type CoachDiscipline = PoseReferenceDiscipline;

type CoachSequenceFrame = {
  label: string;
  pose: PoseLandmark[];
  durationMs: number;
};

type CoachState = {
  enabled: boolean;
  discipline: CoachDiscipline;
  referencePose: PoseLandmark[] | null;
  sequenceFrames: CoachSequenceFrame[];
  sequenceStartedAt: number | null;
  sequenceStepLabel: string | null;
  sequenceStepIndex: number | null;
  sequenceStepCount: number;
  matchPercent: number | null;
  feedback: string;
};

type PoseResult = {
  landmarks?: PoseLandmark[][];
};

type PoseLandmarkerApi = {
  detectForVideo(video: HTMLVideoElement, timestamp: number): PoseResult;
};

@Component({
  selector: 'app-pose-demo',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './pose-demo.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrl: './pose-demo.component.css',
})
export class PoseDemoComponent implements AfterViewInit, OnDestroy {
  @ViewChild('webcam', { static: true }) webcamRef!: ElementRef<HTMLVideoElement>;
  @ViewChild('overlay', { static: true }) overlayRef!: ElementRef<HTMLCanvasElement>;
  private readonly poseReferenceLibrary = inject(PoseReferenceLibraryService);
  /** Public: the controls row reads `enabled()`/`status()` off it directly. */
  readonly gestureNav = inject(WebcamGestureService);
  private referenceLoadRequestSeq = 0;

  private readonly voiceCoachCommandHandler = (event: Event): void => {
    const customEvent = event as CustomEvent<PoseCoachVoiceEventDetail>;
    const mode = customEvent.detail?.mode;
    if (!mode) {
      return;
    }

    if (!this.coachMode().enabled) {
      this.coachMode.update((state) => ({ ...state, enabled: true }));
    }

    this.setCoachDiscipline(mode);
    this.log(`Voice switched coach mode to ${mode}.`, true);
  };

  readonly lmNames = [
    'nose', 'left eye (inner)', 'left eye', 'left eye (outer)',
    'right eye (inner)', 'right eye', 'right eye (outer)',
    'left ear', 'right ear', 'mouth (left)', 'mouth (right)',
    'left shoulder', 'right shoulder', 'left elbow', 'right elbow',
    'left wrist', 'right wrist', 'left pinky', 'right pinky',
    'left index', 'right index', 'left thumb', 'right thumb',
    'left hip', 'right hip', 'left knee', 'right knee',
    'left ankle', 'right ankle', 'left heel', 'right heel',
    'left foot index', 'right foot index'
  ];

  state = signal('loading...');
  referenceActivities = signal<PoseReferenceActivitySummary[]>([]);
  selectedReferenceActivityId = signal<string | null>(null);
  selectedReferenceTitle = signal('None');
  referenceLibraryLoading = signal(false);

  // Coach mode signals
  coachMode = signal<CoachState>({
    enabled: true,
    discipline: 'boxing',
    referencePose: null,
    sequenceFrames: [],
    sequenceStartedAt: null,
    sequenceStepLabel: null,
    sequenceStepIndex: null,
    sequenceStepCount: 0,
    matchPercent: null,
    feedback: 'Boxing mode: capture a guard or punch pose as your reference.',
  });

  readonly coachDisciplines: CoachDiscipline[] = ['boxing', 'dance', 'yoga'];

  /**
   * Gesture navigation rides THIS page's camera permission: a person is
   * already looking at a camera here, so the switch that turns swipes into
   * arrow keys lives beside the other HUD controls. Once on, it keeps working
   * after leaving the page (the service owns the stream, app-wide).
   */
  async toggleGestureNav(): Promise<void> {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    const on = await this.gestureNav.toggle();
    this.log(
      on
        ? 'Gesture navigation ON — swipe left/right/up/down to press the arrows.'
        : 'Gesture navigation OFF.',
      true,
    );
  }

  toggleCoachMode(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.coachMode.update((c) => ({
      ...c,
      enabled: !c.enabled,
      feedback: !c.enabled || c.referencePose ? c.feedback : this.getDisciplinePrompt(c.discipline),
    }));
  }

  setCoachDiscipline(discipline: CoachDiscipline): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.coachMode.update((c) => ({
      ...c,
      discipline,
      sequenceFrames: [],
      sequenceStartedAt: null,
      sequenceStepLabel: null,
      sequenceStepIndex: null,
      sequenceStepCount: 0,
      matchPercent: c.referencePose ? c.matchPercent : null,
      feedback: this.getDisciplinePrompt(discipline),
    }));
    this.log(`Coach discipline set to ${discipline}.`, true);
    void this.loadDefaultReferenceForDiscipline(discipline);
  }

  saveCurrentAsReference(): void {
    const pose = this.getCurrentPoseLandmarks();
    if (pose) {
      const sequenceFrames = this.buildSequenceFrames(this.coachMode().discipline, pose);
      this.coachMode.update((c) => ({
        ...c,
        referencePose: pose,
        sequenceFrames,
        sequenceStartedAt: null,
        sequenceStepLabel: sequenceFrames[0]?.label ?? null,
        sequenceStepIndex: sequenceFrames.length > 0 ? 1 : null,
        sequenceStepCount: sequenceFrames.length,
      }));
      this.selectedReferenceActivityId.set(null);
      this.selectedReferenceTitle.set('Live capture');
      this.log(`Reference pose saved for ${this.coachMode().discipline}.`, true);
    }
  }

  clearReferencePose(): void {
    this.coachMode.update((c) => ({
      ...c,
      referencePose: null,
      sequenceFrames: [],
      sequenceStartedAt: null,
      sequenceStepLabel: null,
      sequenceStepIndex: null,
      sequenceStepCount: 0,
      matchPercent: null,
      feedback: this.getDisciplinePrompt(c.discipline),
    }));
    this.selectedReferenceActivityId.set(null);
    this.selectedReferenceTitle.set('None');
    this.log('Reference pose cleared.', true);
  }

  activitiesForDiscipline(discipline: CoachDiscipline): PoseReferenceActivitySummary[] {
    return this.referenceActivities().filter((activity) => activity.discipline === discipline);
  }

  async loadReferenceActivity(activityId: string): Promise<void> {
    this.referenceLibraryLoading.set(true);
    const requestSeq = ++this.referenceLoadRequestSeq;

    try {
      const activity = await this.poseReferenceLibrary.loadActivity(activityId);
      if (requestSeq !== this.referenceLoadRequestSeq) {
        return;
      }
      const discipline = activity.discipline as CoachDiscipline;
      const sequenceFrames = this.buildSequenceFrames(discipline, activity.referencePose);

      this.coachMode.update((state) => ({
        ...state,
        discipline,
        referencePose: activity.referencePose,
        sequenceFrames,
        sequenceStartedAt: null,
        sequenceStepLabel: sequenceFrames[0]?.label ?? null,
        sequenceStepIndex: sequenceFrames.length > 0 ? 1 : null,
        sequenceStepCount: sequenceFrames.length,
        matchPercent: null,
        feedback: activity.prompt ?? this.getDisciplinePrompt(discipline),
      }));
      this.selectedReferenceActivityId.set(activity.id);
      this.selectedReferenceTitle.set(activity.title);
      this.log(`Loaded reference activity: ${activity.title}.`, true);
    } catch (error) {
      if (requestSeq !== this.referenceLoadRequestSeq) {
        return;
      }
      this.log(`ERROR loading pose reference: ${String(error)}`, true);
      this.coachMode.update((state) => ({
        ...state,
        referencePose: null,
        sequenceFrames: [],
        sequenceStartedAt: null,
        sequenceStepLabel: null,
        sequenceStepIndex: null,
        sequenceStepCount: 0,
        matchPercent: null,
        feedback: this.getDisciplinePrompt(state.discipline),
      }));
      this.selectedReferenceActivityId.set(null);
      this.selectedReferenceTitle.set('None');
    } finally {
      if (requestSeq === this.referenceLoadRequestSeq) {
        this.referenceLibraryLoading.set(false);
      }
    }
  }

  private async initializeReferenceLibrary(): Promise<void> {
    this.referenceLibraryLoading.set(true);

    try {
      const activities = await this.poseReferenceLibrary.listActivities();
      this.referenceActivities.set(activities);
      await this.loadDefaultReferenceForDiscipline(this.coachMode().discipline);
    } catch (error) {
      this.log(`ERROR loading pose reference library: ${String(error)}`, true);
    } finally {
      this.referenceLibraryLoading.set(false);
    }
  }

  private async loadDefaultReferenceForDiscipline(discipline: CoachDiscipline): Promise<void> {
    const activity = this.activitiesForDiscipline(discipline)[0];
    if (!activity) {
      this.coachMode.update((state) => ({
        ...state,
        referencePose: null,
        sequenceFrames: [],
        sequenceStartedAt: null,
        sequenceStepLabel: null,
        sequenceStepIndex: null,
        sequenceStepCount: 0,
        matchPercent: null,
        feedback: this.getDisciplinePrompt(discipline),
      }));
      this.selectedReferenceActivityId.set(null);
      this.selectedReferenceTitle.set('None');
      return;
    }

    await this.loadReferenceActivity(activity.id);
  }

  getCurrentPoseLandmarks(): PoseLandmark[] | null {
    if (this.landmarker && this.webcamRef?.nativeElement) {
      return this._lastDetectedLandmarks ?? null;
    }
    return null;
  }

  private getDisciplinePrompt(discipline: CoachDiscipline): string {
    switch (discipline) {
      case 'boxing':
        return 'Boxing mode: capture a guard or punch pose as your reference.';
      case 'dance':
        return 'Dance mode: save a step or shape, then match timing and lines.';
      case 'yoga':
        return 'Yoga mode: save an aligned pose, then focus on balance and extension.';
    }
  }

  private clonePose(landmarks: PoseLandmark[]): PoseLandmark[] {
    return landmarks.map((landmark) => ({ ...landmark }));
  }

  private shiftLandmark(landmarks: PoseLandmark[], index: number, dx: number, dy: number): void {
    const landmark = landmarks[index];
    if (!landmark) {
      return;
    }
    landmark.x += dx;
    landmark.y += dy;
  }

  private buildSequenceFrames(discipline: CoachDiscipline, referencePose: PoseLandmark[]): CoachSequenceFrame[] {
    const base = this.clonePose(referencePose);

    if (discipline === 'boxing') {
      const jabLeft = this.clonePose(base);
      this.shiftLandmark(jabLeft, 15, -0.07, -0.02);
      this.shiftLandmark(jabLeft, 13, -0.04, -0.02);

      const jabRight = this.clonePose(base);
      this.shiftLandmark(jabRight, 16, 0.07, -0.02);
      this.shiftLandmark(jabRight, 14, 0.04, -0.02);

      return [
        { label: 'Guard', pose: base, durationMs: 900 },
        { label: 'Left jab', pose: jabLeft, durationMs: 700 },
        { label: 'Guard reset', pose: this.clonePose(base), durationMs: 700 },
        { label: 'Right jab', pose: jabRight, durationMs: 700 },
      ];
    }

    if (discipline === 'dance') {
      const reachLeft = this.clonePose(base);
      this.shiftLandmark(reachLeft, 15, -0.09, -0.05);
      this.shiftLandmark(reachLeft, 13, -0.06, -0.03);
      this.shiftLandmark(reachLeft, 12, -0.02, 0.02);

      const reachRight = this.clonePose(base);
      this.shiftLandmark(reachRight, 16, 0.09, -0.05);
      this.shiftLandmark(reachRight, 14, 0.06, -0.03);
      this.shiftLandmark(reachRight, 11, 0.02, 0.02);

      return [
        { label: 'Open line', pose: base, durationMs: 900 },
        { label: 'Reach left', pose: reachLeft, durationMs: 800 },
        { label: 'Open line', pose: this.clonePose(base), durationMs: 700 },
        { label: 'Reach right', pose: reachRight, durationMs: 800 },
      ];
    }

    const armsUp = this.clonePose(base);
    this.shiftLandmark(armsUp, 15, -0.03, -0.15);
    this.shiftLandmark(armsUp, 16, 0.03, -0.15);
    this.shiftLandmark(armsUp, 13, -0.02, -0.08);
    this.shiftLandmark(armsUp, 14, 0.02, -0.08);

    const sideBend = this.clonePose(base);
    this.shiftLandmark(sideBend, 11, -0.03, 0.02);
    this.shiftLandmark(sideBend, 12, -0.01, -0.01);
    this.shiftLandmark(sideBend, 23, 0.02, 0.01);
    this.shiftLandmark(sideBend, 24, 0.03, -0.01);

    return [
      { label: 'Mountain', pose: base, durationMs: 1100 },
      { label: 'Arms overhead', pose: armsUp, durationMs: 1000 },
      { label: 'Mountain', pose: this.clonePose(base), durationMs: 800 },
      { label: 'Gentle side bend', pose: sideBend, durationMs: 1000 },
    ];
  }

  private resolveActiveReferencePose(timestamp: number, coachState: CoachState): {
    pose: PoseLandmark[];
    stepLabel: string | null;
    stepIndex: number | null;
    stepCount: number;
    startedAt: number | null;
  } | null {
    if (!coachState.referencePose) {
      return null;
    }

    const frames = coachState.sequenceFrames;
    if (!frames || frames.length === 0) {
      return {
        pose: coachState.referencePose,
        stepLabel: null,
        stepIndex: null,
        stepCount: 0,
        startedAt: coachState.sequenceStartedAt,
      };
    }

    const totalDurationMs = frames.reduce((sum, frame) => sum + frame.durationMs, 0);
    if (totalDurationMs <= 0) {
      return {
        pose: coachState.referencePose,
        stepLabel: null,
        stepIndex: null,
        stepCount: frames.length,
        startedAt: coachState.sequenceStartedAt,
      };
    }

    const startedAt = coachState.sequenceStartedAt ?? timestamp;
    const elapsedMs = (timestamp - startedAt) % totalDurationMs;
    let cursorMs = 0;

    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      cursorMs += frame.durationMs;
      if (elapsedMs <= cursorMs) {
        return {
          pose: frame.pose,
          stepLabel: frame.label,
          stepIndex: i + 1,
          stepCount: frames.length,
          startedAt,
        };
      }
    }

    const last = frames[frames.length - 1];
    return {
      pose: last.pose,
      stepLabel: last.label,
      stepIndex: frames.length,
      stepCount: frames.length,
      startedAt,
    };
  }

  private comparePoses(user: PoseLandmark[], ref: PoseLandmark[]): number {
    if (!user || !ref || user.length !== ref.length) return 0;
    let sum = 0;
    let count = 0;
    for (let i = 0; i < user.length; i++) {
      const u = user[i];
      const r = ref[i];
      if (!u || !r) continue;
      if ((u.visibility ?? 1) < 0.3 || (r.visibility ?? 1) < 0.3) continue;
      const dx = u.x - r.x;
      const dy = u.y - r.y;
      const dz = u.z - r.z;
      sum += Math.sqrt(dx * dx + dy * dy + dz * dz);
      count++;
    }
    if (count === 0) return 0;
    const avg = sum / count;
    return Math.max(0, 100 - avg * 400);
  }

  private getCoachFeedback(user: PoseLandmark[], ref: PoseLandmark[], discipline: CoachDiscipline): string {
    if (!user || !ref || user.length !== ref.length) return '';

    switch (discipline) {
      case 'boxing':
        return this.getBoxingFeedback(user, ref);
      case 'dance':
        return this.getDanceFeedback(user, ref);
      case 'yoga':
        return this.getYogaFeedback(user, ref);
    }
  }

  private getBoxingFeedback(user: PoseLandmark[], ref: PoseLandmark[]): string {
    const shoulderCenterY = this.averageY(user, [11, 12]);
    const wristCenterY = this.averageY(user, [15, 16]);
    const elbowSpan = this.horizontalDistance(user, 13, 14);
    const refWristCenterY = this.averageY(ref, [15, 16]);

    if (wristCenterY > shoulderCenterY + 0.08) {
      return 'Bring your hands higher to protect your head.';
    }
    if (elbowSpan > 0.32) {
      return 'Keep your elbows tighter to your body.';
    }
    if (Math.abs(wristCenterY - refWristCenterY) > 0.08) {
      return 'Match the reference guard height more closely.';
    }
    return 'Good boxing guard. Stay compact and balanced.';
  }

  private getDanceFeedback(user: PoseLandmark[], ref: PoseLandmark[]): string {
    const userArmSpread = this.horizontalDistance(user, 15, 16);
    const refArmSpread = this.horizontalDistance(ref, 15, 16);
    const userShoulderTilt = Math.abs(this.deltaY(user, 11, 12));
    const refShoulderTilt = Math.abs(this.deltaY(ref, 11, 12));

    if (userArmSpread + 0.08 < refArmSpread) {
      return 'Open your arms more to match the dance line.';
    }
    if (userShoulderTilt > refShoulderTilt + 0.06) {
      return 'Level your shoulders for a cleaner shape.';
    }
    return 'Nice dance shape. Keep the line long and expressive.';
  }

  private getYogaFeedback(user: PoseLandmark[], ref: PoseLandmark[]): string {
    const hipCenterX = this.averageX(user, [23, 24]);
    const ankleCenterX = this.averageX(user, [27, 28]);
    const shoulderCenterX = this.averageX(user, [11, 12]);
    const refShoulderCenterX = this.averageX(ref, [11, 12]);

    if (Math.abs(hipCenterX - ankleCenterX) > 0.1) {
      return 'Stack your hips more directly over your base.';
    }
    if (Math.abs(shoulderCenterX - refShoulderCenterX) > 0.08) {
      return 'Adjust your torso to align with the reference.';
    }
    return 'Good yoga alignment. Breathe and hold steady.';
  }

  private averageX(landmarks: PoseLandmark[], indices: number[]): number {
    const values = indices
      .map((index) => landmarks[index])
      .filter((landmark): landmark is PoseLandmark => !!landmark && (landmark.visibility ?? 1) > 0.3)
      .map((landmark) => landmark.x);
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  }

  private averageY(landmarks: PoseLandmark[], indices: number[]): number {
    const values = indices
      .map((index) => landmarks[index])
      .filter((landmark): landmark is PoseLandmark => !!landmark && (landmark.visibility ?? 1) > 0.3)
      .map((landmark) => landmark.y);
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
  }

  private deltaY(landmarks: PoseLandmark[], leftIndex: number, rightIndex: number): number {
    const left = landmarks[leftIndex];
    const right = landmarks[rightIndex];
    if (!left || !right) {
      return 0;
    }
    return left.y - right.y;
  }

  private horizontalDistance(landmarks: PoseLandmark[], leftIndex: number, rightIndex: number): number {
    const left = landmarks[leftIndex];
    const right = landmarks[rightIndex];
    if (!left || !right) {
      return 0;
    }
    return Math.abs(left.x - right.x);
  }
  fps = signal('—');
  pose = signal('—');
  landmarkCount = signal('—');
  confidence = signal('—');
  poseLabel = signal('—');
  mirror = signal(true);
  skeleton = signal(true);
  tableVisible = signal(false);
  hudVisible = signal(true);
  logs = signal<string[]>([]);
  tableRows = signal<Array<{ index: number; name: string; x: string; y: string; z: string; vis: string }>>([]);

  private ctx: CanvasRenderingContext2D | null = null;
  private landmarker: PoseLandmarkerApi | null = null;
  private stream: MediaStream | null = null;
  private animationFrameId: number | null = null;
  private hudHideTimer: ReturnType<typeof setTimeout> | null = null;
  private previousFrameTs = -1;
  private lastFpsTick = 0;
  private frameCount = 0;
  private readonly hudHideDelayMs = 3500;

  async ngAfterViewInit(): Promise<void> {
    if (typeof window === 'undefined' || typeof navigator === 'undefined') {
      this.state.set('unsupported');
      return;
    }

    window.addEventListener('voice-pose-coach-command', this.voiceCoachCommandHandler as EventListener);

    const canvas = this.overlayRef.nativeElement;
    this.ctx = canvas.getContext('2d');
    if (!this.ctx) {
      this.state.set('canvas error');
      return;
    }

    await this.initializeReferenceLibrary();
    this.scheduleHudAutoHide();
    await this.init();
  }

  ngOnDestroy(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('voice-pose-coach-command', this.voiceCoachCommandHandler as EventListener);
    }

    if (this.animationFrameId != null) {
      cancelAnimationFrame(this.animationFrameId);
      this.animationFrameId = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }

    if (this.hudHideTimer) {
      clearTimeout(this.hudHideTimer);
      this.hudHideTimer = null;
    }
  }

  @HostListener('window:mousemove')
  @HostListener('window:mousedown')
  @HostListener('window:touchstart')
  @HostListener('window:keydown')
  onUserActivity(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
  }

  toggleTable(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.tableVisible.update((v) => !v);
    if (!this.tableVisible()) {
      this.tableRows.set([]);
    }
  }

  toggleMirror(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.mirror.update((v) => !v);
  }

  toggleSkeleton(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.skeleton.update((v) => !v);
  }

  clearLog(): void {
    this.hudVisible.set(true);
    this.scheduleHudAutoHide();
    this.logs.set([]);
  }

  private scheduleHudAutoHide(): void {
    if (this.hudHideTimer) {
      clearTimeout(this.hudHideTimer);
    }

    this.hudHideTimer = setTimeout(() => {
      this.hudVisible.set(false);
      this.hudHideTimer = null;
    }, this.hudHideDelayMs);
  }

  private async init(): Promise<void> {
    this.log('Loading MediaPipe Tasks Vision WASM...');
    this.state.set('loading model...');

    try {
      const importDynamic = new Function('u', 'return import(u);') as (url: string) => Promise<any>;
      const visionBundle = await importDynamic('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
      const filesetResolver = visionBundle?.FilesetResolver;
      const poseLandmarkerApi = visionBundle?.PoseLandmarker;

      if (!filesetResolver || !poseLandmarkerApi) {
        throw new Error('MediaPipe bundle missing expected exports');
      }

      const vision = await filesetResolver.forVisionTasks(
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm'
      );

      this.landmarker = await poseLandmarkerApi.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath:
            'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/latest/pose_landmarker_lite.task',
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });

      this.log('Model loaded (GPU delegate). Requesting camera...', true);
      this.state.set('requesting camera...');

      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 720, height: 480, frameRate: { ideal: 30 } },
        audio: false,
      });

      const video = this.webcamRef.nativeElement;
      const canvas = this.overlayRef.nativeElement;
      video.srcObject = this.stream;

      await new Promise<void>((resolve) => {
        video.onloadeddata = () => resolve();
      });

      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;

      const track = this.stream.getVideoTracks()[0];
      this.log(`Camera: ${track?.label ?? 'camera'} - ${video.videoWidth}x${video.videoHeight}`, true);
      this.state.set('running');

      this.animationFrameId = requestAnimationFrame((ts) => this.detect(ts));
    } catch (error) {
      this.log(`ERROR: ${String(error)}`, true);
      this.state.set('error - see log');
      console.error(error);
    }
  }

  private _lastDetectedLandmarks: PoseLandmark[] | null = null;
  private detect(timestamp: number): void {
    const video = this.webcamRef.nativeElement;
    const canvas = this.overlayRef.nativeElement;
    const ctx = this.ctx;

    if (!ctx || !this.landmarker) {
      return;
    }

    if (video.readyState < 2) {
      this.animationFrameId = requestAnimationFrame((ts) => this.detect(ts));
      return;
    }

    const width = canvas.width;
    const height = canvas.height;

    ctx.save();
    if (this.mirror()) {
      ctx.scale(-1, 1);
      ctx.translate(-width, 0);
    }
    ctx.drawImage(video, 0, 0, width, height);
    ctx.restore();

    if (timestamp !== this.previousFrameTs) {
      const result = this.landmarker.detectForVideo(video, timestamp);
      this.previousFrameTs = timestamp;

      if (result.landmarks && result.landmarks.length > 0) {
        const landmarks = result.landmarks[0];
        const displayLandmarks = this.mirror()
          ? landmarks.map((lm) => ({ ...lm, x: 1 - lm.x }))
          : landmarks;

        this._lastDetectedLandmarks = displayLandmarks;
        this.drawSkeleton(displayLandmarks, width, height, ctx);

        const poseText = this.classifyPose(landmarks);
        this.poseLabel.set(poseText);
        this.pose.set(poseText);

        const avgConf = landmarks.reduce((sum, lm) => sum + (lm.visibility ?? 1), 0) / landmarks.length;
        this.confidence.set(`${(avgConf * 100).toFixed(0)}%`);
        this.landmarkCount.set(String(landmarks.length));

        if (this.tableVisible()) {
          this.tableRows.set(displayLandmarks.map((lm, index) => ({
            index,
            name: this.lmNames[index] ?? '',
            x: lm.x.toFixed(3),
            y: lm.y.toFixed(3),
            z: lm.z.toFixed(3),
            vis: (lm.visibility ?? 0).toFixed(2),
          })));
        }

        // --- Coach mode logic ---
        const coachState = this.coachMode();
        if (coachState.enabled) {
          const activeReference = this.resolveActiveReferencePose(timestamp, coachState);
          if (activeReference) {
            const match = this.comparePoses(displayLandmarks, activeReference.pose);
            const disciplineFeedback = this.getCoachFeedback(displayLandmarks, activeReference.pose, coachState.discipline);
            const feedback = activeReference.stepLabel
              ? `Step ${activeReference.stepIndex}/${activeReference.stepCount}: ${activeReference.stepLabel}. ${disciplineFeedback}`
              : disciplineFeedback;

            this.coachMode.update((c) => ({
              ...c,
              sequenceStartedAt: activeReference.startedAt,
              sequenceStepLabel: activeReference.stepLabel,
              sequenceStepIndex: activeReference.stepIndex,
              sequenceStepCount: activeReference.stepCount,
              matchPercent: match,
              feedback,
            }));
          }
        }
      } else {
        this.poseLabel.set('No person detected');
        this.pose.set('—');
        this.confidence.set('—');
        this.landmarkCount.set('0');
        this.tableRows.set([]);
        if (this.coachMode().enabled) {
          this.coachMode.update((c) => ({ ...c, matchPercent: null, feedback: 'No person detected.' }));
        }
      }
    }

    this.tickFps();
    this.animationFrameId = requestAnimationFrame((ts) => this.detect(ts));
  }

  private classifyPose(landmarks: PoseLandmark[]): string {
    if (!landmarks || landmarks.length < 25) {
      return 'Unknown';
    }

    const vis = (i: number) => landmarks[i]?.visibility ?? 0;
    const y = (i: number) => landmarks[i]?.y ?? 0;
    const x = (i: number) => landmarks[i]?.x ?? 0;

    if (vis(11) < 0.4 && vis(12) < 0.4) {
      return 'No body visible';
    }

    const leftWristAboveShoulder = vis(15) > 0.5 && y(15) < y(11) - 0.05;
    const rightWristAboveShoulder = vis(16) > 0.5 && y(16) < y(12) - 0.05;

    if (leftWristAboveShoulder && rightWristAboveShoulder) {
      return 'Both arms raised';
    }
    if (leftWristAboveShoulder) {
      return 'Left arm raised';
    }
    if (rightWristAboveShoulder) {
      return 'Right arm raised';
    }

    const leftHipVisible = vis(23) > 0.4;
    const rightHipVisible = vis(24) > 0.4;

    if (leftHipVisible && rightHipVisible) {
      const hipY = (y(23) + y(24)) / 2;
      const shoulderY = (y(11) + y(12)) / 2;
      const torsoLen = Math.abs(hipY - shoulderY);
      if (hipY > 0.65 && torsoLen < 0.2) {
        return 'Seated';
      }

      const shoulderMidX = (x(11) + x(12)) / 2;
      const hipMidX = (x(23) + x(24)) / 2;
      const lean = shoulderMidX - hipMidX;
      if (lean > 0.08) {
        return 'Leaning left';
      }
      if (lean < -0.08) {
        return 'Leaning right';
      }
    }

    return 'Standing';
  }

  private drawSkeleton(landmarks: PoseLandmark[], width: number, height: number, ctx: CanvasRenderingContext2D): void {
    if (!this.skeleton()) {
      return;
    }

    const connections: Array<[number, number]> = [
      [11, 12], [11, 13], [13, 15], [12, 14], [14, 16],
      [11, 23], [12, 24], [23, 24],
      [23, 25], [25, 27], [27, 31],
      [24, 26], [26, 28], [28, 32],
      [0, 1], [1, 3], [0, 2], [2, 4],
    ];

    ctx.strokeStyle = 'rgba(126,184,247,0.85)';
    ctx.lineWidth = 2;

    for (const [a, b] of connections) {
      const la = landmarks[a];
      const lb = landmarks[b];
      if (!la || !lb) {
        continue;
      }
      if ((la.visibility ?? 1) < 0.3 || (lb.visibility ?? 1) < 0.3) {
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(la.x * width, la.y * height);
      ctx.lineTo(lb.x * width, lb.y * height);
      ctx.stroke();
    }

    for (const lm of landmarks) {
      if (!lm || (lm.visibility ?? 1) < 0.3) {
        continue;
      }
      ctx.beginPath();
      ctx.arc(lm.x * width, lm.y * height, 4, 0, 2 * Math.PI);
      ctx.fillStyle = 'rgba(255,200,80,0.9)';
      ctx.fill();
    }
  }

  private tickFps(): void {
    this.frameCount += 1;
    const now = performance.now();
    if (now - this.lastFpsTick >= 1000) {
      this.fps.set(String(this.frameCount));
      this.frameCount = 0;
      this.lastFpsTick = now;
    }
  }

  private log(message: string, event = false): void {
    const timestamp = new Date().toLocaleTimeString();
    const prefix = event ? '[event]' : '[info]';
    this.logs.update((entries) => [`[${timestamp}] ${prefix} ${message}`, ...entries.slice(0, 199)]);
  }
}
