import { Schema } from "effect";
import { Tool } from "effect/ai";

export const projectJsonTool = <
  const Name extends string,
  Input extends Schema.Constraint,
>(contract: {
  readonly description: string;
  readonly input: Input;
  readonly name: Name;
  readonly readOnly: boolean;
}) => {
  const tool = Tool.make(contract.name, {
    description: contract.description,
    parameters: contract.input,
    success: Schema.Json,
  }).annotate(Tool.Destructive, false);

  return contract.readOnly ? tool.annotate(Tool.Readonly, true) : tool;
};
