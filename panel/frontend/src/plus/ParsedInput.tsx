import { useState } from "react";
import { follow, type Shape } from "./listText";

/** 输入一组值的文本框：框里留着用户打的原文，只把解析后的值交给页面。rows 给了就是多行。 */
export default function ParsedInput<T>({ value, onChange, shape, rows, ...rest }: {
  value: T; onChange: (v: T) => void; shape: Shape<T>; rows?: number; className?: string; placeholder?: string;
}) {
  const [text, setText] = useState(() => shape.format(value));
  const now = JSON.stringify(value);
  const [seen, setSeen] = useState(now);
  if (now !== seen) {
    setSeen(now);
    setText(follow(text, value, shape));
  }
  const typed = (s: string) => { setText(s); onChange(shape.parse(s)); };
  return rows
    ? <textarea {...rest} rows={rows} spellCheck={false} value={text} onChange={(e) => typed(e.target.value)} />
    : <input {...rest} spellCheck={false} value={text} onChange={(e) => typed(e.target.value)} />;
}
