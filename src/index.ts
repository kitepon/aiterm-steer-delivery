// aiterm-steer-delivery: Aitermの親配送（steer配送）を製品から使うためのライブラリ。
// 親AIが作業中ならそのturnへ差し込み、idleなら同じ会話へ普通に届ける。受信方式は親ごとに公式の仕組みを使う。
export * from "./profile.js";
export * from "./errors.js";
export { withDeliveryEffect, DeliveryAdmissionError, DELIVERY_ADMISSION_CONTRACT, type DeliveryEffect } from "./delivery-effect.js";
export { writeJson0600, writeHookJson, waitForFileState, withoutBom } from "./files.js";
export { readRuntimeProcesses, readProcessIdentities, readProcessLineage, processExists, processIsRunning, parsePosixProcessTable, hookOwnerProcess, type RuntimeProcess, type NativeProcessIdentity } from "./process.js";
export { resolveWindowsPowerShell7, quotePowerShell, windowsPowerShellSync, windowsStartProcessArgumentList } from "./windows.js";
export { setupNodeExecutable, liveNodeExecutable } from "./setup-node.js";

export {
  realCodexHome, resolveCodexExecutable, codexSpawnEnv, desktopBundledCodex, findDesktopBinary, findWindowsCodexCache,
  findWindowsCodexBinary, findLinuxDesktopBinary, findCliBinary, findSteerBinary, platformDesktopFinder, currentCodexDesktopBinary, type DesktopBinaryFinder,
} from "./codex-binary.js";
export {
  codexHookConfigSchema, readCodexHookConfig, codexInputDirectory, hookInputSchema, answerDigest,
  registerCodexHookInput, withdrawCodexHookInput, finishCodexHookSubmission, codexHookDeliveryState, ownedCodexHooks,
  assertCodexHooksReady, assertCodexHookParentCurrent, type CodexHookConfig,
} from "./codex-hook-state.js";
export {
  codexParentFromRequest, withCodexReceiver, verifyCodexParent, submitCodexParentAnswer,
  type CodexParent, type CodexParentThread, type CodexReceiverRuntime,
} from "./codex-receiver.js";
export { runCodexResultHook } from "./codex-hooks.js";
export {
  readCodexTurnTail, codexThreadUrl, codexThreadOpener, windowsInteractiveSession, codexWakeDirectory, readCodexWakeResult, wakeCodexParentIfAsleep,
  codexWakeWatchEnabled, startCodexWakeWatch, runCodexWakeMain, serializeWakeProfile, CODEX_WAKE_PAYLOAD_ENV,
  type CodexTurnTail, type CodexThreadOpener, type CodexWakeOutcome, type CodexWakeResult, type CodexWakeOptions,
} from "./codex-wake.js";
export {
  findAitermDeliveryProvider, verifyCodexParentViaAiterm, submitCodexParentAnswerViaAiterm, codexDeliveryStateViaAiterm, codexDeliveryDetailViaAiterm,
  AITERM_PARENT_DELIVERY_SCHEMA, AITERM_DELIVERY_PROVIDER_SCHEMA,
  type AitermDeliveryProvider, type AitermProviderOptions, type AitermDeliveryDetail,
} from "./aiterm-provider.js";
export {
  codexHookCommand, processCodexHome, mergeCodexParentHooks, planCodexParentHooks, writeCodexHookPlan, applyCodexHookPlan, verifyCodexHookRegistration, configureCodexSteer,
  type CodexHookMove, type CodexHookPlan,
  type CodexSteerAction, type CodexSteerResult, type CodexSteerRuntime,
} from "./codex-setup.js";

export {
  claudeParentSchema, prepareClaudeHookRequest, claudeParentFromRequest, verifyClaudeParent, bindClaudeParentDelivery,
  closeClaudeParentSession, submitClaudeParentAnswer, runClaudeResultHook, discardClaudeHookRequest, type ClaudeParent,
} from "./claude-receiver.js";
export {
  sendClaudeInbox, type ClaudeInboxTarget, type ClaudeInboxSendOptions, type ClaudeInboxSendResult,
} from "./claude-inbox.js";
export {
  cursorParentSchema, isCursorMcpClient, cursorHooksFile, cursorParentHooksRegistered, verifyCursorParent,
  cursorParentFromRequest, prepareCursorDelivery, submitCursorParentAnswer, handleCursorHook, receiveCursorAnswer,
  type CursorParent, type CursorReceiveResult, type CursorReceiveReader,
} from "./cursor-receiver.js";
export { cursorReceiveProcess, runCursorReceive, stdoutOutput, waitProcessCommandLine, type WaitProcess, type ReceiveOutput } from "./cursor-receive.js";
export {
  antigravityParentSchema, isAntigravityMcpClient, antigravityConfigDir, antigravityHooksFile, antigravityConfigFile,
  antigravityHookGroupName, antigravitySidecarId, antigravitySidecarFile, antigravityParentHooksRegistered, antigravitySidecarEnabled,
  verifyAntigravityParent, antigravityParentFromRequest, antigravityCallDigest, extractAntigravityToolCall,
  sweepAntigravityPending, resolveAntigravityAgentApi,
  prepareAntigravityDelivery, submitAntigravityParentAnswer, handleAntigravityHook, deliverAntigravityMessage,
  drainAntigravityDeliveries, runAntigravitySidecar,
  type AntigravityParent, type AntigravityCallCorrelation, type AntigravityDeliverOptions, type AntigravityDeliverFn,
} from "./antigravity-receiver.js";
export {
  claudeParentHookCommand, claudeParentHookEntries, claudeParentHooksRegistered, claudeParentHookScripts, mergeClaudeParentHooks, removeClaudeParentHooks,
  cursorParentHookCommand, mergeCursorParentHooks, removeCursorParentHooks,
  antigravityParentHookCommand, mergeAntigravityParentHooks, removeAntigravityParentHooks, mergeAntigravitySidecar, removeAntigravitySidecar,
  commandNamesFile, type HookRuntime,
} from "./hook-setup.js";
export { runCodexHookMain, runClaudeHookMain, runCursorHookMain, runCursorReceiveMain, runAntigravityHookMain, runAntigravitySidecarMain, isDirectExecution } from "./hook-main.js";
export { runChannelReceiveMain } from "./hook-main.js";
export {
  openChannel, readChannel, channelClosed, closeChannel, sendToChannel, channelDeliveryState, withdrawFromChannel, runClaudeChannelWaiter,
  closeClaudeSessionChannels, channelIdFromResult, channelMarker, handleCursorChannelHook, channelReceiveProcess, receiveFromChannel,
  bindAntigravityChannel, drainAntigravityChannels,
  ChannelError, type Channel, type ChannelKind, type ChannelDeliveryState, type ChannelReceiveResult,
} from "./channel.js";
