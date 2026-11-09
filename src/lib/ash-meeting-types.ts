export type AshMeetingSegment = { start: number; end: number; text: string };
export type AshMeetingStep = { id: string; title: string; owner: string | null; dueDate: string | null; dependsOn: string | null; evidence: string; done: boolean };
export type AshMeeting = {
  id: string; title: string; createdAt: string; updatedAt: string;
  status: 'recording' | 'queued' | 'transcribing' | 'summarizing' | 'ready' | 'failed';
  systemAudio: boolean; microphone: boolean; nextSequence: number; bytes: number;
  durationSeconds: number | null; error: string | null;
  transcript: AshMeetingSegment[]; summary: string; decisions: string[]; steps: AshMeetingStep[];
};
export type AshMeetingList = { available: boolean; transcriptionReady: boolean; reason?: string; meetings: AshMeeting[] };
