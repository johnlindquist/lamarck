import { z } from "zod";
import {
  AddDeltaSchema,
  HelpfulDeltaSchema,
  HarmfulDeltaSchema,
  ReplaceDeltaSchema,
  DeprecateDeltaSchema,
  MergeDeltaSchema,
} from "./types.js";

/**
 * Loose schema for LLM output where sourceSession is optional for 'add' deltas.
 * We inject sourceSession systematically in the code, saving tokens and reducing
 * validation errors from the LLM.
 */
const LLMAddDeltaSchema = AddDeltaSchema.extend({
  sourceSession: z.string().optional(),
});

const LLMPlaybookDeltaSchema = z.discriminatedUnion("type", [
  LLMAddDeltaSchema,
  HelpfulDeltaSchema,
  HarmfulDeltaSchema,
  ReplaceDeltaSchema,
  DeprecateDeltaSchema,
  MergeDeltaSchema,
]);

export function makeReflectorOutputSchema(maxDeltas: number) {
  return z.object({
    deltas: z.array(LLMPlaybookDeltaSchema).max(maxDeltas),
  });
}
