export { createDefaultAudioDecoder, createVoxSpindle } from "./sdk/index.js";
export type { AudioDecoderOptions, AudioInput, Director, OwnedSpeechStore, ProjectConfiguration, TransformOptions, VoxSpindle, VoxSpindleOptions,
  Workspace } from "./sdk/index.js";

export { FrameworkError, directorModuleSlots, independentModuleSlots, moduleSlots } from "./contracts/index.js";
export type {
  CharacterAttributeChanges, CharacterAttributeDefinition, CharacterAttributeInput, CharacterAttributeType,
  ConfigurationDefaults, ConfigurationDocumentV1, ConfigurationFileInfo, ConfigurationOrigin, ConfigurationProtection,
  DirectorChanges, DirectorConfiguration, DirectorModuleSlot, LlmRequest, LlmResult, LlmSettings, ModuleBinding,
  ModuleBindingInput, ModuleInfo, ModuleRegistration, ModuleSlot, OpenConfigurationOptions, PresetGenerationOptions,
  DirectorReadiness, PromptDefinition, PromptOutput, PromptPurpose,
  PromptVariable, SaveConfigurationOptions, VoiceCatalog, VoiceProfile,
  AssetInput, AssetIntegrity, AudioAsset, AudioAssetFacts, AudioDecoderStatus, AudioDecoderStrategy, AudioInfo, AudioTrim,
  AudioValidation, AudioValidationIssue, CapabilityOptions, CapabilitySupport, ConfigurationDocumentV2, ModelCapabilities,
  ModelDiscovery, NativeVoiceSource, PcmAudio, PreparedAudio, PrepareAudioOptions, ReadinessIssue, ReferenceAudioInput,
  ReferenceAudioRequirements, ReferenceVoiceSource, ServiceDiscovery, SpeechCheckOptions, SpeechReadiness, SpeechTarget, TtsReference, VoiceChanges,
  VoiceDraft, VoiceFilter, VoiceIdentity, VoiceImportOptions, VoiceImportResult, VoiceInput, VoicePresetV2, VoiceSource,
  VoiceSourceInput, Waveform,
  DetectionInput, ProviderCandidate, ProviderDetection, ProviderRecognition, RemoteVoice, ServiceEvidence, VoiceCatalogEntry,
  VoiceDiscovery,
  Character, CharacterAttributeValue, CharacterChanges, CharacterFilter, CharacterInput, CharacterResolution, CharacterSpeech,
  CharacterSpeechRequest, ConfigurationReference, GenerationRecord, VoiceAssignment, VoiceAssignmentInput, WorkspaceCreateOptions,
  WorkspaceInfo, WorkspaceMetadata, WorkspaceOpenOptions, WorkspaceValidation,
  AudioFacts, AudioProvider, Capabilities, CloseReport, ConfigurationDocument, ConfigurationMetadata,
  EffectiveSpeechSettings, ErrorCode, FrameworkErrorOptions, ImplementationInfo, Json, Lifecycle, LlmProvider,
  OperationContext, PresetChanges, PresetInput, ProviderDefinition, ProviderFamilies, ProviderInstance, ProviderKind,
  ProviderRegistration, Registrations, SecretResolver, ServiceAuthentication, ServiceChanges,
  ServiceDefinition, ServiceInput, ServiceKind, ServiceTestResult, SpeechAudio, SpeechRequest, StrategyFamilies,
  TechnicalSegmentationStrategy, TtsProvider, TtsRequest, TtsResult, ValidationIssue, ValidationReport, VoicePreset, PresetDirectorPermissions,
  // M6 Director runtime
  AnalyzedCharacter, ApplyOptions, ApplyResult, AssembledAudio, AudioOutput, AudioPart, AudioProcessingInput, CacheMode, CacheStats,
  CharacterAnalysisInput, CharacterAnalysisOutput, DefaultPrompt, DirectorOptions, DirectorProgress, DirectorRun, DirectorStage,
  CharacterLongSpeech, ExecuteRequest, KnownCharacter, LongSpeech, LongSpeechOptions, ModuleContext, ModulePromptResult, ModuleRunners, PlanCharacter,
  PlanIssue, PlanModule, PlanRequest, PlanRevision, PlanSegment, PlanValidation, PlanVoice, ProposedSegment, RegenerateRequest,
  RunChunk, RunSegment, RunSummary, SegmentDirection, SegmentKind, SegmentStatus, SemanticSegmentationInput,
  SemanticSegmentationOutput, SpeakRequest, SpeakResult, SpeechDelivery, SpeechDirectionInput, SpeechDirectionOutput, SpeechPlan,
  TechnicalSegmentationInput, TechnicalSegmentationOutput, TextChunks, VoiceCandidate, VoiceSelectionCharacter, VoiceSelectionInput,
  VoiceSelectionOutput,
  // M7 Scripts, transient runtime, Director Context and first save
  ArrangeOptions, ArrangeResult, DirectorContext, ImportCharacterDecision, ImportConflict, ImportRequest, ImportResult, PauseRule, Script,
  ScriptAssignment, ScriptChange, ScriptChanges, ScriptInput, ScriptOmission, ScriptPacing, ScriptPause, ScriptRange, ScriptResult,
  ScriptSummary, ScriptTarget, TextRange, TransientWorkspaceOptions,
  // 038 speech runtime: scheduling, streams, batches, pre-generation, stores
  CachedSpeech, SegmentBoundary, SegmentationMode, SpeechBatchItem, SpeechFailure, SpeechIdentity, SpeechItemResult, SpeechLookup,
  SpeechOperation, SpeechOperationOptions, SpeechOperationProgress, SpeechOperationSummary, SpeechPriority, SpeechResourceLimit,
  SpeechResultStatus, SpeechRuntimeOptions, SpeechRuntimeStats, SpeechSegment, SpeechSource, SpeechStore, SpeechStream,
  SpeechStreamRequest, SpeechUnitFacts, SuppliedSegment,
  // Execution visibility: manifests, unit states, source mapping, events, runtime defaults, Script streams
  ScriptStream, ScriptStreamOptions, SpeechManifest, SpeechOperationDefaults, SpeechOperationEvent, SpeechOperationSnapshot,
  SpeechResultPlan, SpeechSourceMapping, SpeechSourceSnapshot, SpeechUnitPlan, SpeechUnitState, SpeechUnitStatus,
} from "./contracts/index.js";

