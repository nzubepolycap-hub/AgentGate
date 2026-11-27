"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";

const VALID = /^(0x[0-9a-fA-F]{40}|[a-z0-9-]{2,32}(\.ai)?)$/i;

export function LookupForm() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    const v = value.trim();
    if (!VALID.test(v)) {
      setError("Enter a 0x address or a name like atlas.ai");
      return;
    }
    setError(null);
    router.push(`/agent/${encodeURIComponent(v.toLowerCase().startsWith("0x") ? v : v.toLowerCase())}`);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2 sm:flex-row" noValidate>
      <label htmlFor="lookup-input" className="sr-only">
        Agent name or address
      </label>
      <input
        id="lookup-input"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="atlas.ai or 0x…"
        autoComplete="off"
        spellCheck={false}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "lookup-error" : undefined}
        className="min-w-0 flex-1 rounded-lg border border-line bg-surface px-3.5 py-2.5 font-mono text-sm placeholder:text-muted"
      />
      <button type="submit" className="rounded-lg bg-brand px-4 py-2.5 text-sm font-medium text-brand-ink hover:opacity-90">
        View passport
      </button>
      {error ? (
        <p id="lookup-error" className="text-sm text-bad sm:basis-full">
          {error}
        </p>
      ) : null}
    </form>
  );
}
