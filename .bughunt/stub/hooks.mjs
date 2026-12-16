const SDK = '@anthropic-ai/claude-agent-sdk';
const STUB = new URL('./hunt-sdk.mjs', import.meta.url).href;
export function resolve(specifier, context, nextResolve) {
  if (specifier === SDK) return { url: STUB, shortCircuit: true, format: 'module' };
  return nextResolve(specifier, context);
}
