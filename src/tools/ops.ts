import { openBus } from "../bus/core.js";
import { OPERATIONS, jsonSchemaOf, validateInput, type Operation } from "../ops.js";
import { text, type ToolDef } from "../types.js";

// ─── Tools generated from the operation table ────────────────────────────────

export const toolName = (op: Operation) => `bridge_${op.name}`;

export function opTool(op: Operation): ToolDef {
  return {
    name: toolName(op),
    description: op.description,
    inputSchema: jsonSchemaOf(op),
    async handler(args) {
      const input = validateInput(op, args ?? {});
      const { text: out } = await op.run({ bus: () => openBus("tool") }, input);
      return { content: [text(out)] };
    },
  };
}

export const OP_TOOLS: ToolDef[] = OPERATIONS.map(opTool);
