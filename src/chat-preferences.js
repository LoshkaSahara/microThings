export const REASONING_MODES = Object.freeze(['default', 'low', 'medium', 'high', 'xhigh', 'off']);
export function normalizeReasoningMode(mode) {
  return mode === 'on' ? 'medium' : REASONING_MODES.includes(mode) ? mode : 'default';
}
// Claude model families documented as supporting XHigh; dates/aliases may follow the family ID.
export function supportsClaudeXHigh(modelId) {
  return /^claude-(?:(?:opus-(?:4-[78]|5)|sonnet-5|haiku-5-5|fable-5|mythos-5))(?:-|$)/i.test(String(modelId || ''));
}
export function commandPrompt(command, override) {
  return override?.id === command.id ? override.prompt : command.prompt;
}
