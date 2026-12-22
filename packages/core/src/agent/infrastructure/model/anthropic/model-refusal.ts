// Detects a Claude turn the provider refused because the login may not run its
// model, as a plan without Fable. Claude Code 2.1.354 words the API's two
// refusals as:
//
//   404 not_found_error, assistant error `model_not_found`: "There's an issue
//     with the selected model (claude-fable-5-1). It may not exist or you may
//     not have access to it."
//   403 permission_error, assistant error `authentication_failed`: "API Error:
//     403 Your account does not have access to model: claude-fable-5-1".
//     Older builds open it with "Failed to authenticate.".
//
// The 403 reads like a rejected credential, so it is checked before one: the
// login works, only the model is refused. Claude Code tells the two 403s
// apart the same way, by the `model:` the API names in a model refusal.

/** What a failed Claude turn says about its cause. */
export interface ClaudeTurnError {
  /** The result's error text. */
  text: string;
  /** The Agent SDK's assistant error, such as `model_not_found`. */
  providerError?: string;
  /** The status of the failed API request. */
  httpStatus?: number;
}

const MODEL_NOT_FOUND_RE = /\bissue with the selected model\b/i;
const MODEL_NAMED_RE = /\bmodel:\s*\S/i;
/** A 403 the text names, where the SDK gives no status: a failed result's errors, a thrown error. */
const API_403_RE = /\bAPI Error:\s*403\b/i;

/** Whether the provider refused the turn's model to this login. */
export function isAnthropicModelRefusal(error: ClaudeTurnError): boolean {
  if (error.providerError === "model_not_found") return true;
  const forbidden = error.httpStatus === 403 || API_403_RE.test(error.text);
  if (forbidden && MODEL_NAMED_RE.test(error.text)) return true;
  return MODEL_NOT_FOUND_RE.test(error.text);
}
