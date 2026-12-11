import { InvalidToolInputError, NoSuchToolError } from "ai";

const MODEL_FIXABLE = /^AI_(InvalidToolInput|NoSuchTool)Error: /;

/**
 * Makes the `onError` for one reply's `toUIMessageStream`. The model may read
 * the reason a tool call was rejected before it ran (input that fails the
 * tool's schema, or an unknown tool name) so it can correct the call. Every
 * other error stays masked, so no provider output reaches the model.
 *
 * The SDK calls it twice for a rejected call: with the error on the
 * input-error part, then with a string on the output-error part. AI SDK 7
 * passes `error.toString()` (`AI_...Error: ...`), AI SDK 6 only
 * `error.message`, so the messages of errors already shown are remembered.
 */
export function createToolCallErrorText(): (error: unknown) => string {
  const shown = new Set<string>();
  return (error) => {
    if (
      InvalidToolInputError.isInstance(error) ||
      NoSuchToolError.isInstance(error)
    ) {
      shown.add(error.message);
      return error.toString();
    }
    if (
      typeof error === "string" &&
      (MODEL_FIXABLE.test(error) || shown.has(error))
    )
      return error;
    return "An error occurred.";
  };
}
