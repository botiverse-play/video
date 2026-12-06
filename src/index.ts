export {
  VOICE_PITCH_RANGES,
  defineVideoProject,
  resolveExpectedPitchHz,
  type CognitiveBudgetOptions,
  type FactCheckLedger,
  type FactClaimEntry,
  type ShotSpec,
  type StoryboardElementKind,
  type StoryboardElementSpec,
  type VideoProjectManifest,
  type VisualGrammarMode,
  type VoiceGenderPreset,
  type VoiceProfileSpec,
} from './manifest.ts';

export {
  VoiceProfileMismatchError,
  analyzeAudioFilePitchHz,
  analyzePcmPitchHz,
  compileVideoScript,
  validateStoryboardAttention,
  verifyFactLedger,
  verifyVoiceAudioGate,
  type AnalyzePitchOptions,
  type CompileVideoScriptOptions,
  type CompileVideoScriptResult,
  type CompiledClauseInfo,
  type CompiledShotScript,
  type FactLedgerVerificationResult,
  type StoryboardAttentionResult,
  type VideoGateIssue,
  type VideoGateIssueCode,
  type VoiceAudioGateResult,
  type VoicePitchStats,
} from './gates.ts';

export {
  createDeterministicToneTtsAdapter,
  createJsonRestTtsAdapter,
  createPassthroughWordAligner,
  createStreamingWsTtsAdapter,
  encodeMonoWavPcm16,
  measureAudioFileDurationSec,
  type DeterministicToneTtsOptions,
  type JsonRestTtsAdapterConfig,
  type JsonRestTtsParsedResponse,
  type StreamingWsTtsAdapterConfig,
  type TtsProviderAdapter,
  type TtsSynthesizeRequest,
  type TtsSynthesizeResult,
  type WordAlignerAdapter,
  type WordAlignerInput,
} from './tts.ts';

export {
  computeShotAudioHash,
  promoteImmutableRelease,
  runVideoAudioPipeline,
  type AnchorTimelineEntry,
  type ComputeShotHashInput,
  type RunVideoAudioPipelineOptions,
  type RunVideoAudioPipelineResult,
  type ShotTimelineEntry,
  type VideoJobEvent,
  type VideoPipelineStageName,
  type VideoTimelineManifest,
} from './pipeline.ts';

export {
  exportReviewWorkbench,
  type ExportReviewWorkbenchOptions,
  type ExportReviewWorkbenchResult,
} from './workbench.ts';
