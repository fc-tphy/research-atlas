import { onDemand } from "./onDemand";

const mathSyntax = /\\(?:\(|\[|begin\{)|\$/;
const MathText = onDemand<{ text: string; inline?: boolean }>(
  () => import("./Answer").then(({ PlainMath }) => ({ default: PlainMath })),
  ({ text }) => text,
);

export function ChatText({ text }: { text: string }) {
  return mathSyntax.test(text) ? <MathText text={text} /> : text;
}

export function WorkTitle({ text }: { text: string }) {
  return text && mathSyntax.test(text) ? <MathText text={text} inline /> : text;
}
