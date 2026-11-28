// Only TAP result records are evidence. Diagnostics and stderr are never evidence.
export function observeSecurityTapLine(
  line: string,
  outcomes: Map<string, "Passed" | "Failed">,
): void {
  const match = /^(not )?ok \d+ - (.+?)(?:\s+#\s+(SKIP|TODO)\b.*)?$/i.exec(line.trim());
  if (!match) return;
  const name = match[2]!;
  const status = match[1] || match[3] ? "Failed" : "Passed";
  // A rerun must never erase the first failure.
  outcomes.set(name, outcomes.get(name) === "Failed" ? "Failed" : status);
}

export function createSecurityTapConsumer(outcomes: Map<string, "Passed" | "Failed">) {
  let partial = "";
  let discarding = false;
  return {
    consume(chunk: string): void {
      for (const fragment of chunk.split(/(?<=\n)/)) {
        const complete = fragment.endsWith("\n");
        if (!discarding) {
          partial += fragment;
          if (partial.length > 8192) {
            partial = "";
            discarding = true;
          } else if (complete) {
            observeSecurityTapLine(partial, outcomes);
          }
        }
        if (complete) { partial = ""; discarding = false; }
      }
    },
    finish(): void {
      if (!discarding) observeSecurityTapLine(partial, outcomes);
      partial = "";
    },
  };
}
