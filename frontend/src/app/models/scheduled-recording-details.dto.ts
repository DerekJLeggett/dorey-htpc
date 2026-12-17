export interface ScheduledRecordingDetailsDto {
  id: number;
  stationId: string;
  programId: string;
  channelUrl: string;
  startTime: string; // ISO string
  endTime: string;   // ISO string
  status: string;
  description: string;
  filePath: string;
  ownerId: number;
  seriesRecordingId: number;
  channelName: string;
  showTitle: string;
  tunerConflict?: boolean;
  tunerConflictMessage?: string;
  overlappingOtaCount?: number;
  configuredTunerCount?: number;
}
