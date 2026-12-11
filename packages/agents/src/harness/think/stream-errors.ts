import { InvalidToolInputError, NoSuchToolError } from "ai";

const MODEL_FIXABLE = /^AI_(InvalidToolInput|NoSuchTool)Error: /;

/**
 * The `onError` for a reply's `toUIMessageStream`. The model may read the
 * reason a tool call was rejected before it ran (input that fails the tool's
 * schema, or an unknown tool name) so it can correct the call. Every other
 * error stays masked, so no provider output reaches the model.
 *
 * For invalid input the SDK calls this twice: with the error on the
 * input-error part, then with its message string on the output-error part.
 */
export function toolCallErrorText(error: unknown): string {
  if (InvalidToolInputError.isInstance(error)) return error.toString();
  if (NoSuchToolError.isInstance(error)) return error.toString();
  if (typeof error === "string" && MODEL_FIXABLE.test(error)) return error;
  return "An error occurred.";
}
